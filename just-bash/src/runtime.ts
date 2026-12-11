import {
  fileFolderContent,
  type FolderContentStore,
} from "@outer/services/folder-content"
import {
  FolderWorkspaceIdSchema,
  TASK_FOLDER_TARGET_PATH,
} from "@outer/gate/contracts/space-folders"
import { nodeStreamingHashLayer } from "@outer/services/streaming-hash"
import { prepareFolderCaches } from "#just-bash/prepared-folder-caches"
import { prepareProcessorWorkspace } from "#just-bash/prepared-processor-workspace"
import { folderName } from "#just-bash/folder-name"
import crypto from "node:crypto"
import { lstat as nodeLstat } from "node:fs/promises"

import type { PluginPlaceProviderContext } from "@outer/authoring"
import {
  buildRunnerSessionInput,
  PlaceProviderOpsService,
  executableHostReadPaths,
  preparedWorkspaceRun,
  materializeFolderLogicalWorkspaceSet,
  removeWrittenFolderTree,
  folderLogicalWorkspaceFromEntries,
  validateFolderLogicalMaterializationSet,
  prepareWorkspaceIsolation,
  taskTemporaryHome,
  type RunnerEnvMkdirPayload,
  type RunnerEnvPathPayload,
  type RunnerEnvRmPayload,
  type RunnerEnvWriteFilePayload,
  type RunnerExternalMount,
  RunnerProviderMountLifecycleSchema,
  rewriteSandboxInputForHostRun,
  type SandboxRunInput,
  sandboxFolderExecutionHostCwd,
  sandboxFolderExecutionHostMounts,
  sandboxRunInputFromRunnerSessionInput,
  WorkspaceProviderService,
} from "@outer/services/sandbox"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { Effect, Layer, Option, Predicate, Schema } from "effect"
import * as FileSystem from "effect/FileSystem"
import * as EffectPath from "effect/Path"
import { type IFileSystem, InMemoryFs } from "just-bash"

import { SANDBOX_PROVIDER_ID } from "#just-bash/config"
import { EXECUTION_WORKSPACE_LEASE_SCHEMA_VERSION } from "@outer/gate/contracts/execution-host"
import * as Crypto from "@outer/utils/crypto"

const computerPlatformLayer = Layer.mergeAll(
  NodeFileSystem.layer,
  NodePath.layer,
)

const ErrorMessageRecordSchema = Schema.Union([
  Schema.Struct({ message: Schema.Trim.check(Schema.isMinLength(1)) }),
  Schema.Struct({ error: Schema.Trim.check(Schema.isMinLength(1)) }),
])

function toError(error: unknown): Error {
  if (Predicate.isError(error)) return error
  const messageRecord = Schema.decodeUnknownOption(ErrorMessageRecordSchema)(
    error,
  )
  if (Option.isSome(messageRecord)) {
    return new Error(
      "message" in messageRecord.value
        ? messageRecord.value.message
        : messageRecord.value.error,
    )
  }
  const stringError = Schema.decodeUnknownOption(Schema.String)(error)
  if (Option.isSome(stringError)) return new Error(stringError.value)
  const jsonError = Schema.decodeUnknownOption(Schema.Json)(error)
  if (Option.isSome(jsonError)) {
    const text = JSON.stringify(jsonError.value)
    if (text && text !== "{}") return new Error(text)
  }
  const fallback = String(error)
  return new Error(
    fallback === "[object Object]" ? "Unknown object error" : fallback,
  )
}

function tryPromise<T>(try_: () => Promise<T>): Effect.Effect<T, Error> {
  return Effect.tryPromise({ try: try_, catch: toError })
}

type RunnerEnvStatResult = {
  type: "file" | "directory" | "symlink" | "other"
  size?: number
  mode?: number
  mtimeMs?: number
}

const VIRTUAL_WORKSPACE_PRIMARY_DIR = "/workspace/data"
const VIRTUAL_WORKSPACE_LOCAL_DIR = "/workspace/space-local"
const VIRTUAL_WORKSPACE_EXTRA_DIR = "/workspace/extra"
const VIRTUAL_HOME_DIR = "/home/user"
const HOST_COPY_EXCLUDED_DIRECTORY_NAMES = new Set([".git", "node_modules"])

function shouldSkipHostCopyEntry(entry: string) {
  return HOST_COPY_EXCLUDED_DIRECTORY_NAMES.has(entry)
}

function isPathAtOrUnderRoot(input: {
  pathApi: EffectPath.Path
  entryPath: string
  root: string
}): boolean {
  const relative = input.pathApi.relative(input.root, input.entryPath)
  return relative === "" || (!relative.startsWith("..") && relative !== ".")
}

function ensureVirtualBaseDirsEffect(
  fs: IFileSystem,
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    for (const dir of ["/workspace", "/home", VIRTUAL_HOME_DIR, "/tmp"]) {
      yield* tryPromise(() => fs.mkdir(dir, { recursive: true }))
    }
  })
}

const MAX_VIRTUAL_FS_TOTAL_BYTES = 128 * 1024 * 1024
const MAX_VIRTUAL_FS_FILE_BYTES = 32 * 1024 * 1024
const MAX_VIRTUAL_FS_FILES = 20_000
const MAX_VIRTUAL_FS_DEPTH = 64

type VirtualCopyBudget = {
  totalBytes: number
  fileCount: number
}

function copyHostDirectoryToVirtualFsEffect(input: {
  fs: IFileSystem
  hostRoot: string
  virtualRoot: string
  resetRoot?: boolean
}): Effect.Effect<void, Error, FileSystem.FileSystem | EffectPath.Path> {
  return Effect.gen(function* () {
    const hostFileSystem = yield* FileSystem.FileSystem
    const pathApi = yield* EffectPath.Path
    if (input.resetRoot) {
      yield* tryPromise(() =>
        input.fs.rm(input.virtualRoot, { recursive: true, force: true }),
      )
    }
    yield* tryPromise(() =>
      input.fs.mkdir(input.virtualRoot, { recursive: true }),
    )

    const walk = (
      hostDir: string,
      virtualDir: string,
      depth: number,
      budget: VirtualCopyBudget,
    ): Effect.Effect<void, Error> =>
      Effect.gen(function* () {
        if (depth > MAX_VIRTUAL_FS_DEPTH)
          yield* Effect.fail(
            new Error(
              `Workspace directory nesting exceeded maximum depth (${MAX_VIRTUAL_FS_DEPTH}).`,
            ),
          )
        const entries = yield* hostFileSystem.readDirectory(hostDir)
        for (const entry of entries) {
          if (shouldSkipHostCopyEntry(entry)) continue
          const hostPath = pathApi.join(hostDir, entry)
          const virtualPath = pathApi.join(virtualDir, entry)
          const stat = yield* tryPromise(() => nodeLstat(hostPath))
          if (stat.isDirectory()) {
            yield* tryPromise(() =>
              input.fs.mkdir(virtualPath, { recursive: true }),
            )
            yield* walk(hostPath, virtualPath, depth + 1, budget)
            continue
          }
          if (stat.isSymbolicLink()) {
            const target = yield* hostFileSystem.readLink(hostPath)
            yield* tryPromise(() => input.fs.symlink(target, virtualPath))
            continue
          }
          if (stat.isFile()) {
            budget.fileCount += 1
            if (budget.fileCount > MAX_VIRTUAL_FS_FILES)
              yield* Effect.fail(
                new Error(
                  `Virtual workspace exceeded maximum file count (${MAX_VIRTUAL_FS_FILES}).`,
                ),
              )
            if (stat.size > MAX_VIRTUAL_FS_FILE_BYTES)
              yield* Effect.fail(
                new Error(
                  `File ${entry} exceeds virtual workspace per-file size limit (${MAX_VIRTUAL_FS_FILE_BYTES} bytes).`,
                ),
              )
            budget.totalBytes += stat.size
            if (budget.totalBytes > MAX_VIRTUAL_FS_TOTAL_BYTES)
              yield* Effect.fail(
                new Error(
                  `Virtual workspace exceeded maximum total size (${MAX_VIRTUAL_FS_TOTAL_BYTES} bytes).`,
                ),
              )
            const content = yield* hostFileSystem.readFile(hostPath)
            yield* tryPromise(() => input.fs.writeFile(virtualPath, content))
          }
        }
      })

    yield* walk(input.hostRoot, input.virtualRoot, 0, {
      totalBytes: 0,
      fileCount: 0,
    })
  })
}

function createSeededFileSystemEffect(input: {
  preparedWorkspace: {
    workspacePrimaryDir: string
    workspaceLocalDir?: string
    workspaceExtraDir: string
  } | null
}): Effect.Effect<IFileSystem, Error, FileSystem.FileSystem | EffectPath.Path> {
  return Effect.gen(function* () {
    const fs = new InMemoryFs(undefined, {
      maxTotalBytes: MAX_VIRTUAL_FS_TOTAL_BYTES,
    })
    yield* ensureVirtualBaseDirsEffect(fs)
    if (input.preparedWorkspace === null) return fs

    yield* copyHostDirectoryToVirtualFsEffect({
      fs,
      hostRoot: input.preparedWorkspace.workspacePrimaryDir,
      virtualRoot: VIRTUAL_WORKSPACE_PRIMARY_DIR,
      resetRoot: true,
    })
    if (input.preparedWorkspace.workspaceLocalDir) {
      yield* copyHostDirectoryToVirtualFsEffect({
        fs,
        hostRoot: input.preparedWorkspace.workspaceLocalDir,
        virtualRoot: VIRTUAL_WORKSPACE_LOCAL_DIR,
        resetRoot: true,
      })
    }
    yield* copyHostDirectoryToVirtualFsEffect({
      fs,
      hostRoot: input.preparedWorkspace.workspaceExtraDir,
      virtualRoot: VIRTUAL_WORKSPACE_EXTRA_DIR,
      resetRoot: true,
    })

    return fs
  })
}

class JustBashPlace {
  constructor(
    readonly fs: IFileSystem,
    readonly cwd: string,
    private readonly pathApi: EffectPath.Path,
  ) {}

  private resolvePath(candidate: string, cwd = this.cwd): string {
    const value = candidate.trim()
    if (!value) {
      throw new Error("Path is required.")
    }
    return value.startsWith("/")
      ? this.pathApi.normalize(value)
      : this.fs.resolvePath(cwd, value)
  }

  readFile(input: RunnerEnvPathPayload): Effect.Effect<string, Error> {
    return tryPromise(() => this.fs.readFile(this.resolvePath(input.path)))
  }

  writeFile(input: RunnerEnvWriteFilePayload): Effect.Effect<void, Error> {
    const resolvedPath = this.resolvePath(input.path)
    const dir = this.pathApi.dirname(resolvedPath)
    return tryPromise(async () => {
      await this.fs.mkdir(dir, { recursive: true })
      await this.fs.writeFile(resolvedPath, input.content)
    })
  }

  stat(input: RunnerEnvPathPayload): Effect.Effect<RunnerEnvStatResult, Error> {
    return tryPromise(async () => {
      const target = this.fs.resolvePath(this.cwd, input.path)
      const stat = await this.fs.lstat(target)
      const type: RunnerEnvStatResult["type"] = stat.isSymbolicLink
        ? "symlink"
        : stat.isFile
          ? "file"
          : stat.isDirectory
            ? "directory"
            : "other"
      return {
        type,
        size: stat.size,
        mode: stat.mode,
        mtimeMs: stat.mtime?.getTime(),
      }
    })
  }

  readdir(input: RunnerEnvPathPayload): Effect.Effect<string[], Error> {
    return tryPromise(() => this.fs.readdir(this.resolvePath(input.path)))
  }

  mkdir(input: RunnerEnvMkdirPayload): Effect.Effect<void, Error> {
    return tryPromise(() =>
      this.fs.mkdir(this.resolvePath(input.path), {
        recursive: input.recursive,
      }),
    )
  }

  rm(input: RunnerEnvRmPayload): Effect.Effect<void, Error> {
    return tryPromise(() =>
      this.fs.rm(this.resolvePath(input.path), {
        recursive: input.recursive,
        force: input.force,
      }),
    )
  }

  exists(input: RunnerEnvPathPayload): Effect.Effect<boolean, Error> {
    return tryPromise(() => this.fs.exists(this.resolvePath(input.path)))
  }
}

function materializeVirtualWorkspaceEffect(input: {
  place: JustBashPlace
  hostRoot: string
  virtualRoot?: string
}): Effect.Effect<void, Error, FileSystem.FileSystem | EffectPath.Path> {
  return Effect.gen(function* () {
    const hostFileSystem = yield* FileSystem.FileSystem
    const pathApi = yield* EffectPath.Path
    const virtualRoot = input.virtualRoot || VIRTUAL_WORKSPACE_PRIMARY_DIR
    yield* removeWrittenFolderTree(input.hostRoot)
    yield* hostFileSystem.makeDirectory(input.hostRoot, { recursive: true })

    const paths = input.place.fs
      .getAllPaths()
      .filter((entryPath) =>
        isPathAtOrUnderRoot({
          pathApi,
          entryPath,
          root: virtualRoot,
        }),
      )
      .sort((a, b) => a.localeCompare(b))

    for (const entryPath of paths) {
      const relative = pathApi.relative(virtualRoot, entryPath)
      if (!relative) continue
      const hostPath = pathApi.join(input.hostRoot, ...relative.split("/"))
      const stat = yield* input.place.stat({ path: entryPath })
      if (stat.type === "directory") {
        yield* hostFileSystem.makeDirectory(hostPath, { recursive: true })
        continue
      }
      if (stat.type !== "file") continue
      yield* hostFileSystem.makeDirectory(pathApi.dirname(hostPath), {
        recursive: true,
      })
      const content = yield* tryPromise(() =>
        input.place.fs.readFileBuffer(entryPath),
      )
      yield* hostFileSystem.writeFile(hostPath, content)
    }
  })
}

function captureVirtualWorkspaceInput(input: {
  readonly place: JustBashPlace
  readonly virtualRoot: string
  readonly content: Pick<FolderContentStore, "importBytes">
}) {
  return Effect.gen(function* () {
    const path = yield* EffectPath.Path
    const entries: Array<
      Parameters<typeof folderLogicalWorkspaceFromEntries>[0]["entries"][number]
    > = []
    const paths = input.place.fs
      .getAllPaths()
      .filter((entryPath) =>
        isPathAtOrUnderRoot({
          pathApi: path,
          entryPath,
          root: input.virtualRoot,
        }),
      )
      .sort()
    for (const entryPath of paths) {
      const relative = path.relative(input.virtualRoot, entryPath)
      if (relative === "") continue
      const stat = yield* input.place.stat({ path: entryPath })
      if (stat.type === "directory")
        entries.push({
          kind: "directory",
          path: relative,
          mode: (stat.mode ?? 0o755) & 0o777,
        })
      else if (stat.type === "file") {
        const bytes = yield* tryPromise(() =>
          input.place.fs.readFileBuffer(entryPath),
        )
        const stored = yield* input.content.importBytes(bytes)
        entries.push({
          kind: "file",
          path: relative,
          mode: (stat.mode ?? 0o644) & 0o777,
          byteLength: stored.byteLength,
          contentDigest: stored.contentDigest,
        })
      } else
        return yield* Effect.fail(
          new Error(
            "Native workspace initialization refuses linked or special files.",
          ),
        )
    }
    return yield* folderLogicalWorkspaceFromEntries({
      logicalTarget: input.virtualRoot,
      entries,
    })
  })
}

function isVirtualSandboxTargetPath(targetPath: string): boolean {
  return (
    targetPath === "/workspace" ||
    targetPath.startsWith("/workspace/") ||
    targetPath === "/home" ||
    targetPath.startsWith("/home/") ||
    targetPath === "/tmp" ||
    targetPath.startsWith("/tmp/")
  )
}

function shouldVirtualizeExternalMount(mount: RunnerExternalMount): boolean {
  if (mount.source === "external_directory") {
    return true
  }
  return (
    mount.hostPath !== mount.targetPath &&
    isVirtualSandboxTargetPath(mount.targetPath)
  )
}

function importExternalMountsIntoVirtualFsEffect(input: {
  fs: IFileSystem
  externalMounts: ReadonlyArray<RunnerExternalMount>
  placeOwnedStorage?: boolean
}): Effect.Effect<void, Error, FileSystem.FileSystem | EffectPath.Path> {
  return Effect.gen(function* () {
    const hostFileSystem = yield* FileSystem.FileSystem
    const pathApi = yield* EffectPath.Path

    for (const mount of input.externalMounts) {
      if (!shouldVirtualizeExternalMount(mount)) {
        continue
      }

      const hostExists = yield* hostFileSystem
        .exists(mount.hostPath)
        .pipe(Effect.mapError(toError))
      if (!hostExists) {
        if (!mount.readonly && !input.placeOwnedStorage) {
          yield* hostFileSystem
            .makeDirectory(mount.hostPath, { recursive: true })
            .pipe(Effect.mapError(toError))
        }
        yield* tryPromise(() =>
          input.fs.rm(mount.targetPath, { recursive: true, force: true }),
        )
        yield* tryPromise(() =>
          input.fs.mkdir(mount.targetPath, { recursive: true }),
        )
        continue
      }

      const stat = yield* tryPromise(() => nodeLstat(mount.hostPath))
      if (stat.isDirectory()) {
        yield* copyHostDirectoryToVirtualFsEffect({
          fs: input.fs,
          hostRoot: mount.hostPath,
          virtualRoot: mount.targetPath,
          resetRoot: true,
        })
        continue
      }

      yield* tryPromise(() =>
        input.fs.rm(mount.targetPath, { recursive: true, force: true }),
      )
      yield* tryPromise(() =>
        input.fs.mkdir(pathApi.dirname(mount.targetPath), { recursive: true }),
      )
      if (stat.isSymbolicLink()) {
        const target = yield* hostFileSystem
          .readLink(mount.hostPath)
          .pipe(Effect.mapError(toError))
        yield* tryPromise(() => input.fs.symlink(target, mount.targetPath))
        continue
      }
      if (stat.isFile()) {
        if (stat.size > MAX_VIRTUAL_FS_FILE_BYTES)
          yield* Effect.fail(
            new Error(
              `External mount file ${mount.targetPath} exceeds virtual workspace per-file size limit (${MAX_VIRTUAL_FS_FILE_BYTES} bytes).`,
            ),
          )
        const content = yield* hostFileSystem
          .readFile(mount.hostPath)
          .pipe(Effect.mapError(toError))
        yield* tryPromise(() => input.fs.writeFile(mount.targetPath, content))
      }
    }
  })
}

const VirtualWorkspaceExternalMountSchema = Schema.Struct({
  hostPath: Schema.String,
  targetPath: Schema.String,
  readonly: Schema.Boolean,
  source: Schema.optional(Schema.Literals(["user", "external_directory"])),
})
const VirtualWorkspaceResolvedProviderMountSchema = Schema.Struct({
  providerId: Schema.String,
  key: Schema.String,
  hostPath: Schema.String,
  path: Schema.String,
  readonly: Schema.Boolean,
  lifecycle: RunnerProviderMountLifecycleSchema,
  source: Schema.Literals(["managed", "external"]),
})
const VirtualWorkspaceHostMetadataSchema = Schema.Struct({
  workspaceHost: Schema.Struct({
    folderContentRoot: Schema.String,
    effectiveSpaceConfig: Schema.Struct({
      workingDirectory: Schema.optional(Schema.String),
    }),
    workspaceLayout: Schema.Struct({
      workspaceMode: Schema.Literals(["shared", "isolated", "hybrid"]),
      primaryWorkspaceRoot: Schema.optional(Schema.String),
      localWorkspaceRoot: Schema.optional(Schema.String),
    }),
    paths: Schema.Struct({
      sharedSpaceThreadDir: Schema.String,
      taskTemporaryDir: Schema.String,
      processorWorkspaceInput: Schema.Unknown,
    }),
    externalMounts: Schema.Array(VirtualWorkspaceExternalMountSchema),
    resolvedProviderMounts: Schema.Array(
      VirtualWorkspaceResolvedProviderMountSchema,
    ),
  }),
})

function virtualWorkspaceHostMetadata(value: unknown) {
  const metadata = Schema.decodeUnknownOption(
    VirtualWorkspaceHostMetadataSchema,
  )(value)
  if (Option.isNone(metadata)) {
    throw new Error(
      "just-bash workspace preparation requires host-resolved workspace metadata.",
    )
  }
  return metadata.value.workspaceHost
}

function virtualWorkspaceFingerprint(value: Schema.Json): `sha256:${string}` {
  return `sha256:${crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex")}`
}

function folderExecutionHostPaths(
  input: Pick<
    SandboxRunInput,
    "folderExecutionDirectory" | "temporaryAdditionalMounts"
  >,
) {
  const directory = input.folderExecutionDirectory
  if (!directory || directory.kind !== "folder_workspace") {
    return { readable: [], writable: [], mounts: [] }
  }
  const mounts = sandboxFolderExecutionHostMounts(input)
  const accessByFolderId = new Map(
    directory.mounts.map((mount) => [mount.folderId, mount.access]),
  )
  const hostBindingMounts = mounts.map((mount) => {
    const access = accessByFolderId.get(mount.folderId)
    if (!access) {
      throw new Error(
        `Folder mount ${mount.folderId} has no immutable access authority.`,
      )
    }
    return { ...mount, access }
  })
  return {
    readable: [...new Set(hostBindingMounts.map((mount) => mount.hostPath))],
    writable: [
      ...new Set(
        hostBindingMounts
          .filter((mount) => mount.access === "read_write")
          .map((mount) => mount.hostPath),
      ),
    ],
    mounts: hostBindingMounts,
  }
}

function validatePlaceOwnedFolderIsolation(
  input: Pick<SandboxRunInput, "folderExecutionDirectory">,
): Effect.Effect<void, Error> {
  const invalid =
    input.folderExecutionDirectory?.kind === "folder_workspace"
      ? input.folderExecutionDirectory.mounts.find(
          (mount) => mount.placement !== "copied_in",
        )
      : undefined
  return invalid
    ? Effect.fail(
        new Error(
          `just-bash works only on copies of its Folders, so it refuses ${invalid.folderId} read where it is.`,
        ),
      )
    : Effect.void
}

const VirtualWorkspaceProviderStateSchema = Schema.Struct({
  placeOwnedStorage: Schema.optional(Schema.Boolean),
  folderContentRoot: Schema.String,
  materializedRoot: Schema.String,
  folderRoots: Schema.Array(
    Schema.Struct({
      workspaceId: FolderWorkspaceIdSchema,
      logicalTarget: Schema.String,
      hostRoot: Schema.String,
      access: Schema.Literals(["read_only", "read_write"]),
    }),
  ),
})
type VirtualWorkspaceProviderState = Schema.Schema.Type<
  typeof VirtualWorkspaceProviderStateSchema
>

function virtualRunnerDirectories(
  path: EffectPath.Path,
  materializedRoot: string,
): NonNullable<SandboxRunInput["runnerDirectories"]> {
  return {
    workspacePrimaryDir: path.join(materializedRoot, "workspace", "data"),
    workspaceLocalDir: path.join(materializedRoot, "workspace", "space-local"),
    workspaceExtraDir: path.join(materializedRoot, "workspace", "extra"),
    workspaceProcessorDir: path.join(
      materializedRoot,
      "workspace",
      "processor",
    ),
    sharedAuthDir: path.join(materializedRoot, "auth"),
    exchangeDir: path.join(materializedRoot, "exchange"),
    ipcDir: path.join(materializedRoot, "ipc"),
    ipcInputRootDir: path.join(materializedRoot, "ipc-input"),
  }
}

function virtualInfrastructureMounts(
  path: EffectPath.Path,
  materializedRoot: string,
) {
  return [
    {
      hostPath: path.join(materializedRoot, "workspace", "processor"),
      targetPath: "/workspace/processor",
      access: "read_only" as const,
    },
    {
      hostPath: path.join(materializedRoot, "auth"),
      targetPath: "/workspace/shared-auth",
      access: "read_write" as const,
    },
    {
      hostPath: path.join(materializedRoot, "exchange"),
      targetPath: "/exchange",
      access: "read_write" as const,
    },
    {
      hostPath: path.join(materializedRoot, "ipc"),
      targetPath: "/ipc",
      access: "read_write" as const,
    },
    {
      hostPath: path.join(materializedRoot, "ipc-input"),
      targetPath: "/ipc-input",
      access: "read_write" as const,
    },
  ]
}

function decodeVirtualWorkspaceProviderState(
  value: unknown,
): VirtualWorkspaceProviderState {
  return Schema.decodeUnknownSync(VirtualWorkspaceProviderStateSchema, {
    onExcessProperty: "error",
  })(value)
}

function inPrimaryFolder(input: SandboxRunInput): SandboxRunInput {
  const directory = input.folderExecutionDirectory
  if (
    directory?.kind !== "folder_workspace" ||
    directory.cwd !== TASK_FOLDER_TARGET_PATH
  )
    return input
  const primary = directory.mounts.find(
    (mount) => mount.folderId === directory.primaryFolderId,
  )
  return primary === undefined
    ? input
    : {
        ...input,
        folderExecutionDirectory: { ...directory, cwd: primary.targetPath },
      }
}

export function createVirtualWorkspaceProviderLayer(
  input: PluginPlaceProviderContext,
) {
  if (!input.personId?.trim()) {
    throw new Error("just-bash workspace provider requires a person id.")
  }
  return Layer.effect(
    WorkspaceProviderService,
    Effect.gen(function* () {
      const digestCrypto = yield* Crypto.Crypto
      const providePlatform = <A, E>(
        effect: Effect.Effect<
          A,
          E,
          FileSystem.FileSystem | EffectPath.Path | Crypto.Crypto
        >,
      ) =>
        effect.pipe(
          Effect.provideService(Crypto.Crypto, digestCrypto),
          Effect.provide(computerPlatformLayer),
        )
      return WorkspaceProviderService.of({
        prepare: (prepareInput) =>
          Effect.gen(function* () {
            if (
              prepareInput.taskPlaceBinding.workspaceIsolationOwner !==
              "place_owned"
            ) {
              return yield* Effect.fail(
                new Error(
                  "just-bash refuses workspace preparation unless the admitted Task binding assigns place-owned isolation.",
                ),
              )
            }
            const path = yield* EffectPath.Path
            const host = virtualWorkspaceHostMetadata(prepareInput.metadata)
            const runnerInput = sandboxRunInputFromRunnerSessionInput(
              prepareInput.init,
            )
            yield* validatePlaceOwnedFolderIsolation(runnerInput)
            const placeOwnedStorage =
              prepareInput.workspaceMaterialization === "place"
            const primaryWorkspaceRoot =
              host.workspaceLayout.primaryWorkspaceRoot
            const preparedWorkspace =
              placeOwnedStorage && primaryWorkspaceRoot
                ? {
                    workspacePrimaryDir: primaryWorkspaceRoot,
                    workspaceLocalDir: host.workspaceLayout.localWorkspaceRoot,
                    workspaceExtraDir: taskTemporaryHome(
                      host.paths.taskTemporaryDir,
                      path,
                    ),
                  }
                : yield* prepareWorkspaceIsolation({
                    workspaceLayout: host.workspaceLayout,
                    taskTemporaryDir: host.paths.taskTemporaryDir,
                    workspaceIsolation:
                      runnerInput.folderExecutionDirectory ||
                      !primaryWorkspaceRoot
                        ? null
                        : runnerInput.workspaceIsolation,
                    attemptId: runnerInput.attemptId,
                  })
            const place = new JustBashPlace(
              yield* createSeededFileSystemEffect({
                preparedWorkspace:
                  placeOwnedStorage && runnerInput.workspaceIsolation === null
                    ? null
                    : preparedWorkspace,
              }),
              VIRTUAL_WORKSPACE_PRIMARY_DIR,
              path,
            )
            yield* importExternalMountsIntoVirtualFsEffect({
              fs: place.fs,
              externalMounts: host.externalMounts,
              placeOwnedStorage,
            })
            const safeAttemptDir = yield* folderName(
              prepareInput.init.attempt.attemptId,
            )
            const materializedRoot = path.join(
              host.paths.sharedSpaceThreadDir,
              "sandbox",
              "materialized",
              safeAttemptDir,
            )
            const primaryDir = path.join(materializedRoot, "workspace", "data")
            const localDir = path.join(
              materializedRoot,
              "workspace",
              "space-local",
            )
            const extraDir = path.join(materializedRoot, "workspace", "extra")
            const homeDir = path.join(materializedRoot, "home", "user")
            const tmpDir = path.join(materializedRoot, "tmp")
            const infrastructureMounts = placeOwnedStorage
              ? virtualInfrastructureMounts(path, materializedRoot).filter(
                  ({ targetPath }) => targetPath === "/workspace/processor",
                )
              : virtualInfrastructureMounts(path, materializedRoot)
            const fileSystem = yield* FileSystem.FileSystem
            yield* Effect.forEach(
              placeOwnedStorage ? [] : infrastructureMounts,
              ({ hostPath }) =>
                fileSystem.makeDirectory(hostPath, { recursive: true }),
              { discard: true },
            )
            const placeWorkspaceInputs: Array<
              Effect.Success<
                ReturnType<typeof folderLogicalWorkspaceFromEntries>
              >
            > = []
            const processorDirectory = virtualRunnerDirectories(
              path,
              materializedRoot,
            ).workspaceProcessorDir
            const folderContent = yield* fileFolderContent(
              host.folderContentRoot,
            ).pipe(Effect.provide(nodeStreamingHashLayer))
            const processorWorkspaceInput = yield* prepareProcessorWorkspace({
              materializations: host.paths.processorWorkspaceInput,
              hostRoot: processorDirectory,
              deferred: placeOwnedStorage,
              content: folderContent,
            })
            if (placeOwnedStorage)
              placeWorkspaceInputs.push(processorWorkspaceInput)
            for (const [hostRoot, virtualRoot] of [
              [primaryDir, VIRTUAL_WORKSPACE_PRIMARY_DIR],
              [localDir, VIRTUAL_WORKSPACE_LOCAL_DIR],
              [extraDir, VIRTUAL_WORKSPACE_EXTRA_DIR],
              [homeDir, VIRTUAL_HOME_DIR],
              [tmpDir, "/tmp"],
            ] as const) {
              if (placeOwnedStorage)
                placeWorkspaceInputs.push(
                  yield* captureVirtualWorkspaceInput({
                    place,
                    virtualRoot,
                    content: folderContent,
                  }),
                )
              else
                yield* materializeVirtualWorkspaceEffect({
                  place,
                  hostRoot,
                  virtualRoot,
                })
            }
            const deferFolderMaterialization = placeOwnedStorage
            const folderRoots =
              runnerInput.folderExecutionDirectory?.kind === "folder_workspace"
                ? yield* Effect.forEach(
                    runnerInput.folderExecutionDirectory.mounts,
                    (mount) =>
                      Effect.gen(function* () {
                        if (
                          mount.placement !== "copied_in" ||
                          mount.taskPlaceBinding.bindingFingerprint !==
                            prepareInput.taskPlaceBinding.bindingFingerprint
                        ) {
                          return yield* Effect.fail(
                            new Error(
                              `just-bash refused substituted Folder ${mount.folderId}.`,
                            ),
                          )
                        }
                        const hostRoot = path.join(
                          materializedRoot,
                          "folders",
                          yield* folderName(mount.workspaceId),
                        )
                        const materializations =
                          yield* validateFolderLogicalMaterializationSet(
                            mount.isolation.logicalInputs,
                          )
                        if (
                          materializations.some(
                            (materialization) =>
                              materialization.logicalTarget !==
                              mount.targetPath,
                          )
                        ) {
                          return yield* Effect.fail(
                            new Error(
                              `just-bash refused substituted logical target for ${mount.workspaceId}.`,
                            ),
                          )
                        }
                        if (!deferFolderMaterialization) {
                          yield* materializeFolderLogicalWorkspaceSet({
                            root: hostRoot,
                            materializations,
                            content: folderContent,
                          })
                        }
                        return {
                          workspaceId: mount.workspaceId,
                          logicalTarget: mount.targetPath,
                          hostRoot,
                          access: mount.access,
                        }
                      }),
                    { concurrency: 1 },
                  )
                : []
            const preparedCacheRoots = yield* prepareFolderCaches({
              directory: runnerInput.folderExecutionDirectory,
              materializedRoot,
              deferred: deferFolderMaterialization,
              content: folderContent,
            })
            if (deferFolderMaterialization)
              placeWorkspaceInputs.push(
                ...preparedCacheRoots.map((root) => root.materializations),
              )
            const runtimeInputWithFolderRoots: SandboxRunInput = {
              ...runnerInput,
              temporaryAdditionalMounts: [
                ...(runnerInput.temporaryAdditionalMounts ?? []),
                ...folderRoots.map((root) => ({
                  hostPath: root.hostRoot,
                  targetPath: root.logicalTarget,
                  readonly: root.access === "read_only",
                  source: "external_directory" as const,
                })),
                ...preparedCacheRoots.map((root) => ({
                  hostPath: root.hostRoot,
                  targetPath: root.logicalTarget,
                  readonly: false,
                  source: "external_directory" as const,
                })),
              ],
            }
            const folderHostPaths = folderExecutionHostPaths(
              runtimeInputWithFolderRoots,
            )
            const folderExecutionCwd =
              runtimeInputWithFolderRoots.folderExecutionDirectory
                ? sandboxFolderExecutionHostCwd(
                    inPrimaryFolder(runtimeInputWithFolderRoots),
                  )
                : null
            const runnerDirectories = virtualRunnerDirectories(
              path,
              materializedRoot,
            )
            const runtimeInput = rewriteSandboxInputForHostRun({
              ...runtimeInputWithFolderRoots,
              hostHomeDirectory: homeDir,
              sandboxHomeDirectory: homeDir,
              runnerDirectories: {
                ...runnerDirectories,
                ...(folderExecutionCwd
                  ? { workspacePrimaryDir: folderExecutionCwd }
                  : {}),
              },
              resolvedProviderMounts: [...host.resolvedProviderMounts],
              mountedPaths: [
                ...(runnerInput.mountedPaths ?? []).filter(
                  ({ source }) => source !== "processor_skills",
                ),
                {
                  hostPath: path.join(processorDirectory, "skills"),
                  targetPath: "/workspace/processor/skills",
                  readonly: true,
                  source: "processor_skills",
                },
              ],
              externalMounts: [],
            })
            const attempt = prepareInput.init.attempt
            const preparedInit = yield* buildRunnerSessionInput({
              attempt: {
                taskId: attempt.taskId,
                attemptId: attempt.attemptId,
                runtimeInventoryRevision: attempt.runtimeInventoryRevision,
                execution: attempt.execution,
                deadlineAt: attempt.deadlineAt,
                runtimePackBinding: attempt.runtimePackBinding,
                createdAt: attempt.createdAt,
                authorityRefs: attempt.execution.authorityRefs,
                evidenceRefs: attempt.evidenceRefs,
              },
              runInput: runtimeInput,
            })
            const state: VirtualWorkspaceProviderState = {
              placeOwnedStorage,
              folderContentRoot: host.folderContentRoot,
              materializedRoot,
              folderRoots,
            }
            const issuedAt = new Date().toISOString()
            const workspaceRootMounts: ReadonlyArray<{
              readonly hostPath: string
              readonly targetPath: string
              readonly access: "read_only" | "read_write"
            }> = [
              {
                hostPath: primaryDir,
                targetPath: "/workspace/data",
                access: "read_write" as const,
              },
              {
                hostPath: localDir,
                targetPath: "/workspace/space-local",
                access: "read_write" as const,
              },
              {
                hostPath: extraDir,
                targetPath: "/workspace/extra",
                access: "read_write" as const,
              },
              {
                hostPath: homeDir,
                targetPath: "/home/user",
                access: "read_write" as const,
              },
              {
                hostPath: tmpDir,
                targetPath: "/tmp",
                access: "read_write" as const,
              },
              ...infrastructureMounts,
            ].filter(
              ({ targetPath }) =>
                !placeOwnedStorage ||
                !folderRoots.some((root) => root.logicalTarget === targetPath),
            )
            const leaseBody = {
              schemaVersion: EXECUTION_WORKSPACE_LEASE_SCHEMA_VERSION,
              leaseId: `workspace-lease:${crypto.randomUUID()}`,
              generation: 1,
              ownerPrincipal: prepareInput.ownerPrincipal,
              spaceId: prepareInput.space.id,
              providerId: SANDBOX_PROVIDER_ID,
              providerFingerprint: virtualWorkspaceFingerprint({
                providerId: SANDBOX_PROVIDER_ID,
                version: 1,
              }),
              workspaceKind: "virtual_snapshot" as const,
              roots: [
                ...workspaceRootMounts.map(
                  ({ hostPath, targetPath, access }) => ({
                    folderRef: `workspace-root:${virtualWorkspaceFingerprint(hostPath).slice(7)}`,
                    targetPath,
                    access,
                  }),
                ),
                ...folderHostPaths.mounts.map(
                  ({ hostPath, targetPath, access }) => ({
                    folderRef: `folder-workspace:${virtualWorkspaceFingerprint({ hostPath, targetPath }).slice(7)}`,
                    targetPath,
                    access,
                  }),
                ),
              ],
              locusAffinity: { kind: "any_compatible" as const },
              compatibleConfinementClasses: [
                "container_confined" as const,
                "kernel_confined" as const,
                "unconfined" as const,
                "vm_confined" as const,
              ],
              issuedAt,
              expiresAt: new Date(Date.now() + 60 * 60 * 1_000).toISOString(),
            }
            const writableHostPaths = [
              primaryDir,
              localDir,
              extraDir,
              homeDir,
              tmpDir,
              ...preparedCacheRoots.map((root) => root.hostRoot),
              ...infrastructureMounts
                .filter((mount) => mount.access === "read_write")
                .map((mount) => mount.hostPath),
              ...folderHostPaths.writable,
            ]
            return preparedWorkspaceRun({
              init: preparedInit,
              lease: {
                ...leaseBody,
                leaseFingerprint: virtualWorkspaceFingerprint(leaseBody),
              },
              workspaceIsolationOwner: "place_owned",
              hostBinding: {
                cwd: folderExecutionCwd ?? primaryDir,
                allowedReadPaths: [
                  materializedRoot,
                  ...folderHostPaths.readable,
                  ...executableHostReadPaths(path, runnerInput),
                ],
                allowedWritePaths: writableHostPaths,
                allowedExecutablePaths: [
                  "/bin",
                  "/usr/bin",
                  "/usr/local/bin",
                  "/opt/homebrew/bin",
                ],
                mounts: [
                  ...preparedCacheRoots.map((root) => ({
                    hostPath: root.hostRoot,
                    targetPath: root.logicalTarget,
                    access: "read_write" as const,
                  })),
                  ...workspaceRootMounts,
                  ...folderHostPaths.mounts.map(
                    ({ hostPath, targetPath, access }) => ({
                      hostPath,
                      targetPath,
                      access,
                    }),
                  ),
                ],
                environment: { HOME: homeDir, TMPDIR: tmpDir },
              },
              providerState: state,
              ...(placeWorkspaceInputs.length > 0
                ? {
                    placeWorkspaceInputs: placeWorkspaceInputs.filter(
                      (pages) =>
                        !folderRoots.some(
                          (root) =>
                            root.logicalTarget === pages[0].logicalTarget,
                        ),
                    ),
                  }
                : {}),
              logicalWorkspaceInputs: deferFolderMaterialization
                ? runnerInput.folderExecutionDirectory?.kind ===
                  "folder_workspace"
                  ? runnerInput.folderExecutionDirectory.mounts.flatMap(
                      (mount) =>
                        mount.placement === "copied_in"
                          ? [
                              {
                                workspaceId: mount.workspaceId,
                                materializations: mount.isolation.logicalInputs,
                              },
                            ]
                          : [],
                    )
                  : []
                : undefined,
            })
          }).pipe(
            providePlatform,
            Effect.mapError(
              (cause) =>
                new Error(
                  `Virtual workspace preparation failed (materialization=${prepareInput.workspaceMaterialization ?? "host"}): ${cause.message}`,
                  { cause },
                ),
            ),
          ),
        release: ({ prepared }) =>
          Effect.gen(function* () {
            const state = decodeVirtualWorkspaceProviderState(
              prepared.providerState,
            )
            if (state.placeOwnedStorage) return
            yield* removeWrittenFolderTree(state.materializedRoot)
          }).pipe(providePlatform, Effect.ignore),
      })
    }),
  )
}

export function createPlaceProviderOpsLayer(
  _input: PluginPlaceProviderContext,
) {
  return Layer.succeed(
    PlaceProviderOpsService,
    PlaceProviderOpsService.of({
      onSupervisorStart() {},
      onSupervisorStop() {},
    }),
  )
}
