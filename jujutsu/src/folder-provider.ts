import { cloneFiles, cloneTree } from "@outer/services/clone-tree"
import {
  bringIntoCopy,
  checkedCopyRoot,
  CopyTreeRefused,
  removeFromCopy,
} from "@outer/services/folder-kind/copy-tree"
import {
  checkedCommitFiles,
  CommitFilesRefused,
} from "@outer/services/folder-kind/commit-files"
import {
  changedPathsOnDisk,
  commitFilesOnDisk,
  releaseVersionsOnDisk,
  copyObjectsAsFetched,
  exportGitFolder,
  leftOutOfEditCopy,
  privateGitRepository,
  showingLife,
  gitReadDirectories,
  type GitText,
  lineChangesOnDisk,
  RAW_TREE_DIFF_ARGS,
  rawTreeDiff,
  treeWithout,
  writeCommitObject,
  writeLooseRef,
} from "@outer/plugin-helpers/git-commit-on-disk"
import {
  commitFilesBlobs,
  commitFilesIdentity,
  commitFilesOver,
} from "@outer/plugin-helpers/git-commit-files"
import {
  confinedToCopy,
  type CopyLens,
  type CopyLensCheck,
  type CopySandbox,
  personCopySettings,
  type PersonCopySettings,
  personExcludesFile,
  personHome,
  inCopyLens,
  JUJUTSU_COPY_CONFIG,
  leavingIntentsToAdd,
  leftOutSparsePatterns,
  openCopyLens,
  sparseCheckoutThroughLens,
  taskCopyGit,
  taskCopyJujutsu,
  type TaskCopyRepository,
  transferredIntoCustody,
  withCopyLens,
  GATEWAY_GIT_FLAGS,
  type TaskCopyRefused,
} from "@outer/plugin-helpers/task-copy-git"
import { folderCommitSettings } from "@outer/plugin-helpers/folder-commits"
import {
  authoredCommits,
  authoredNote,
  commitIdentityOr,
  keptIds,
  LIST_REMOTE_TIPS,
  madeAs,
  pushedCommits,
  remoteTips,
  sealedIds,
  strayCommits,
  strayCommitsMessage,
} from "@outer/plugin-helpers/own-commits"
import {
  carriedBaseTree,
  fetchedRef,
  fetchedRefRemoved,
  namesChangedBetween,
  packedIntoTaskCopy,
  refPlacedInTaskCopy,
} from "@outer/plugin-helpers/task-copy-base"
import {
  CarriedRefsSchema,
  carriedRefUpdates,
  LIST_COPY_REFS,
  refsOnOwnCommits,
} from "@outer/plugin-helpers/copy-refs"
import {
  carriedHistory,
  carriedHistoryHeldBack,
  carriedHistoryScan,
  changedPathList,
  type CarriedHistoryLanding,
  type CarriedHistoryScan,
  heldBackHistory,
  heldBackReason,
  historyBytesLeft,
} from "@outer/plugin-helpers/carried-history"
import {
  type FolderSettlementHeldBackReason,
  folderRefSegment,
  folderReviewRef,
  folderRegistrationReviewRef,
  type SpaceFolderVersionRef,
} from "@outer/gate/contracts/space-folders"
import { Provider } from "@outer/authoring/runtime"
import { ACCOUNT_COPY_DIRECTORY } from "@outer/gate/contracts/account-settings"
import { RuntimePackCredentialBindingRefSchema } from "@outer/gate/contracts/runtime-packs"
import type {
  ProtocolProviderRuntimeInputWithoutStorage,
  ProtocolProviderRuntimePackEntrypoint,
} from "@outer/services/protocol"

import {
  type CommitIdentity,
  isCommitIdentity,
  OUTER_COMMIT_IDENTITY,
} from "@outer/gate/contracts/folder-commits"
import {
  FOLDER_KIND_METADATA_SCHEMA_VERSION,
  FOLDER_KIND_PROVIDER_PROTOCOL_ID,
  FOLDER_KIND_PROVIDER_PROTOCOL_RANGE,
  FOLDER_KIND_PROVIDER_PROTOCOL_VERSION,
  FolderKindMetadataSchema,
  type FolderProviderOpaqueValue,
} from "@outer/gate/contracts/folder-kind-provider"
import {
  FetchExchangeError,
  FOLDER_LINE_COMMITS_LISTED,
  FOLDER_SETTLEMENT_MAX_FULL_DIFF_BYTES,
  FOLDER_VERSION_BUNDLE_FILE,
  FolderKindProviderFailureSchema,
  FolderKindProviderProtocol,
  RuntimeFolderKindProviderService,
  type FolderSettlementChangeSet,
  type PreparedFolderVersion,
  type FolderKindProviderFailure,
  type RuntimeFolderKindProviderServiceApi,
  runtimePackSessions,
  settlementSummaryBudget,
  streamRuntimePackCommand,
  strictRuntimeFolderKindProvider,
} from "@outer/services/folder-kind"
import {
  foldingFolderPaths,
  folderTreeFoldingMessage,
} from "@outer/services/sandbox"
import { BunFileSystem, BunPath } from "@effect/platform-bun"
import { CryptoHasher } from "bun"
import {
  Clock,
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import type { PlatformError } from "effect/PlatformError"
import * as Crypto from "@outer/utils/crypto"
import * as NodeCrypto from "@outer/utils/node-crypto"

const JujutsuRemoteSchema = Schema.NonEmptyString.check(
  Schema.makeFilter((value) => {
    try {
      const remote = new URL(value)
      if (remote.protocol !== "https:" && remote.protocol !== "ssh:") {
        return "Jujutsu Git remotes must use https or ssh."
      }
      if (
        remote.password ||
        (remote.protocol === "https:" && remote.username)
      ) {
        return "Jujutsu remote credentials must use a host-side credential binding."
      }
      return undefined
    } catch {
      return "Expected a canonical remote URL."
    }
  }),
)
const JujutsuBookmarkSchema = Schema.NonEmptyString.check(
  Schema.isMaxLength(255),
)

const JujutsuRemoteDescriptorSchema = Schema.Struct({
  remote: JujutsuRemoteSchema,
  defaultBookmark: JujutsuBookmarkSchema,
})
const JujutsuFolderDescriptorSchema = Schema.Struct({
  folder: Schema.Struct({ parent: Schema.optional(Schema.NonEmptyString) }),
})
export const JujutsuDescriptorSchema = Schema.Union([
  JujutsuRemoteDescriptorSchema,
  JujutsuFolderDescriptorSchema,
]).annotate({ identifier: "JujutsuFolderDescriptor" })
export type JujutsuFolderDescriptor = Schema.Schema.Type<
  typeof JujutsuDescriptorSchema
>

const JujutsuFolderProviderSettingsSchema = Schema.Struct({
  tlsCertificateAuthorityFile: Schema.optional(Schema.NonEmptyString),
  transportAuthorization: Schema.optional(
    RuntimePackCredentialBindingRefSchema,
  ),
})

const JujutsuCommitIdSchema = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{40,64}$/u),
)
const isCommitId = Schema.is(JujutsuCommitIdSchema)

export const JujutsuProviderRefSchema = Schema.Struct({
  kind: Schema.Literal("jj_commit"),
  commitId: JujutsuCommitIdSchema,
}).annotate({ identifier: "JujutsuProviderRef" })

export const JujutsuConflictStateSchema = Schema.Literals([
  "true",
  "false",
]).annotate({ identifier: "JujutsuConflictState" })

const platformLayer = Layer.merge(BunFileSystem.layer, BunPath.layer)
type JujutsuToolchainApi = {
  readonly jjExecutable: string
  readonly gitExecutable: string
  readonly gitCommand: string
  readonly execute: (
    input: JujutsuCommandInput,
  ) => Effect.Effect<Buffer, JujutsuCommandFailure>
}

type GitStreamedCommandInput = {
  readonly args: ReadonlyArray<string>
  readonly stdinPath: string | null
  readonly stdoutPath: string
}
type JujutsuCommandFailure = FolderKindProviderFailure | PlatformError | Error

class JujutsuToolchain extends Context.Service<
  JujutsuToolchain,
  JujutsuToolchainApi
>()("@outer/plugin-jujutsu/JujutsuToolchain") {}
const decodeFailure = Schema.decodeUnknownSync(FolderKindProviderFailureSchema)
const decodeFailureOption = Schema.decodeUnknownOption(
  FolderKindProviderFailureSchema,
)
function providerFailure(
  code: Schema.Schema.Type<typeof FolderKindProviderFailureSchema>["code"],
  message: string,
  retryable = false,
) {
  return decodeFailure({
    _tag: "FolderKindProviderFailure",
    code,
    message,
    retryable,
  })
}

function unlessCommandDidNotRun<A>(answer: A) {
  return <E>(refusal: E): Effect.Effect<A, E> =>
    Option.exists(decodeFailureOption(refusal), (failed) => failed.retryable)
      ? Effect.fail(refusal)
      : Effect.succeed(answer)
}

function commandAnswer<A, E, R>(asked: Effect.Effect<A, E, R>) {
  return asked.pipe(
    Effect.map(Option.some),
    Effect.catch(unlessCommandDidNotRun(Option.none<A>())),
  )
}

function commandOutcome<A, E, R>(asked: Effect.Effect<A, E, R>) {
  return asked.pipe(
    Effect.map((value): Exit.Exit<A, E> => Exit.succeed(value)),
    Effect.catch((refusal) =>
      unlessCommandDidNotRun<Exit.Exit<A, E>>(Exit.fail(refusal))(refusal),
    ),
  )
}

function hostRefusalCode(refused: unknown) {
  const refusal = Predicate.hasProperty(refused, "cause") ? refused.cause : null
  const data = Predicate.hasProperty(refusal, "data") ? refusal.data : null
  return Predicate.hasProperty(data, "code") && Predicate.isString(data.code)
    ? data.code
    : null
}

function commandNotRunByHost(refused: unknown) {
  return providerFailure(
    "provider_failed",
    Predicate.isError(refused) && refused.message.trim()
      ? refused.message
      : "The host did not run the Jujutsu runtime-pack command.",
    hostRefusalCode(refused) === "spawn_failed",
  )
}

export function resolveJujutsuCommandExecutable(
  executable: "jj" | "git",
  jjExecutable: string,
  gitExecutable: string,
) {
  return executable === "jj" ? jjExecutable : gitExecutable
}

export function jujutsuCommandArguments(
  executable: "jj" | "git",
  args: ReadonlyArray<string>,
  gitExecutable: string,
) {
  return executable === "jj"
    ? [
        "--config",
        `git.executable-path=${JSON.stringify(gitExecutable)}`,
        "--config",
        'fsmonitor.backend="none"',
        ...args,
      ]
    : [...GATEWAY_GIT_FLAGS, ...args]
}

export function assertJujutsuSettlementConflictFree(raw: unknown) {
  return Schema.decodeUnknownEffect(JujutsuConflictStateSchema)(raw).pipe(
    Effect.mapError(() =>
      providerFailure(
        "provider_failed",
        "Jujutsu returned an invalid structural-conflict state.",
      ),
    ),
    Effect.flatMap((conflicted) =>
      conflicted === "true"
        ? Effect.fail(
            providerFailure(
              "settlement_conflict",
              "Jujutsu settlement contains structurally committed conflicts.",
            ),
          )
        : Effect.void,
    ),
  )
}

function runPlatformEffect<A, E>(
  effect: Effect.Effect<A, E, FileSystem | Path | JujutsuToolchain>,
  toolchain: JujutsuToolchainApi,
) {
  return effect.pipe(
    Effect.provideService(JujutsuToolchain, toolchain),
    Effect.provide(platformLayer),
    Effect.mapError((cause) => {
      const decoded = decodeFailureOption(cause)
      return Option.isSome(decoded)
        ? decoded.value
        : providerFailure(
            "provider_failed",
            cause instanceof Error ? cause.message : String(cause),
          )
    }),
  )
}

export type JujutsuCommandCredentialBinding = {
  readonly reference: string
  readonly versionFingerprint: string
}
type JujutsuCommandInput = {
  readonly executable: "jj" | "git"
  readonly args: ReadonlyArray<string>
  readonly cwd?: string
  readonly stdin?: Uint8Array
  readonly credentialBindings?: ReadonlyArray<JujutsuCommandCredentialBinding>
  readonly env?: Readonly<Record<string, string>>
  readonly maxOutputBytes?: number
  readonly untimed?: boolean
  readonly sandbox?: CopySandbox
  readonly before?: CopyLensCheck
}

function command(input: JujutsuCommandInput) {
  return Effect.scoped(
    Effect.gen(function* () {
      const toolchain = yield* JujutsuToolchain
      if (input.before !== undefined)
        yield* input.before.pipe(
          Effect.mapError((refusal) =>
            providerFailure("provider_failed", refusal.message),
          ),
        )
      const output = yield* toolchain.execute(input)
      if (
        input.maxOutputBytes !== undefined &&
        output.byteLength > input.maxOutputBytes
      ) {
        return yield* Effect.fail(
          providerFailure(
            "provider_failed",
            `Jujutsu command output exceeded the ${input.maxOutputBytes}-byte custody limit.`,
          ),
        )
      }
      return output
    }),
  )
}

const UNLANDED_COPY_EXCLUDED = [`/${ACCOUNT_COPY_DIRECTORY}/`]

function excludeAccountCopy(root: string) {
  return Effect.gen(function* () {
    const path = yield* Path
    yield* excludeUnlandedCopyIn(
      path.resolve(
        root,
        yield* textCommand({
          executable: "git",
          cwd: root,
          args: ["rev-parse", "--git-path", "info/exclude"],
        }),
      ),
    )
  })
}

function excludeUnlandedCopyIn(file: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const held = (yield* fileSystem.exists(file))
      ? yield* fileSystem.readFileString(file)
      : ""
    const lines = held.split("\n")
    const missing = UNLANDED_COPY_EXCLUDED.filter(
      (excluded) => !lines.includes(excluded),
    )
    if (missing.length === 0) return
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true })
    yield* fileSystem.writeFileString(
      file,
      `${held}${held === "" || held.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`,
    )
  })
}

function textCommand(input: {
  readonly executable: "jj" | "git"
  readonly args: ReadonlyArray<string>
  readonly cwd?: string
  readonly stdin?: Uint8Array
  readonly credentialBindings?: ReadonlyArray<JujutsuCommandCredentialBinding>
  readonly env?: Readonly<Record<string, string>>
  readonly untimed?: boolean
  readonly sandbox?: CopySandbox
  readonly before?: CopyLensCheck
}) {
  return command(input).pipe(
    Effect.map((bytes) => bytes.toString("utf8").trim()),
  )
}

function foldingPaths(input: {
  readonly git: (args: ReadonlyArray<string>) => ReturnType<typeof textCommand>
  readonly canonical: string
  readonly tree: string
  readonly added?: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    const listed = (args: ReadonlyArray<string>) =>
      input
        .git(args)
        .pipe(
          Effect.map((output) =>
            output.split("\0").filter((path) => path !== ""),
          ),
        )
    const added = new Set(
      input.added ??
        (yield* listed([
          "diff-tree",
          "-r",
          "-t",
          "-z",
          "--name-only",
          "--diff-filter=A",
          input.canonical,
          input.tree,
        ])),
    )
    const parentOf = (path: string) => path.split("/").slice(0, -1).join("/")
    const parents = new Set([...added].map(parentOf))
    const nested = [...parents].filter((parent) => parent !== "")
    const listings = [
      ...(parents.has("")
        ? yield* listed(["ls-tree", "-z", "--name-only", input.tree])
        : []),
      ...(nested.length === 0
        ? []
        : yield* listed([
            "ls-tree",
            "-z",
            "--name-only",
            input.tree,
            "--",
            ...nested.map((parent) => `${parent}/`),
          ])),
    ]
    const byParent = new Map<string, Array<string>>()
    for (const path of listings) {
      const parent = parentOf(path)
      if (!parents.has(parent)) continue
      const listing = byParent.get(parent) ?? []
      listing.push(path)
      byParent.set(parent, listing)
    }
    const paths: Array<string> = []
    for (const listing of byParent.values())
      paths.push(...foldingFolderPaths(listing, (path) => added.has(path)))
    return paths.sort()
  })
}

function digest(value: Schema.Json) {
  return Effect.sync(
    () =>
      `sha256:${new CryptoHasher("sha256")
        .update(JSON.stringify(value))
        .digest("hex")}`,
  )
}

const repositoryPath = (custodyRoot: string) => `${custodyRoot}/repository`
const gitPath = (custodyRoot: string) => `${repositoryPath(custodyRoot)}/.git`
const settlementStagingRef = (preparationId: string) =>
  `refs/outer/prepared/${preparationId.replaceAll(":", "-")}`
const baseImportRef = (versionId: string) =>
  `refs/heads/outer-internal-base-${versionId.replace(/[^A-Za-z0-9._-]/gu, "-")}`

function decodeDescriptor(value: unknown) {
  return Schema.decodeUnknownEffect(JujutsuDescriptorSchema, {
    onExcessProperty: "error",
  })(value).pipe(
    Effect.mapError(() =>
      providerFailure(
        "descriptor_invalid",
        "Jujutsu Folder descriptor is invalid.",
      ),
    ),
  )
}

function decodeProviderRef(value: unknown) {
  return Schema.decodeUnknownEffect(JujutsuProviderRefSchema, {
    onExcessProperty: "error",
  })(value).pipe(
    Effect.mapError(() =>
      providerFailure(
        "version_incompatible",
        "Jujutsu provider ref is invalid.",
      ),
    ),
  )
}

const JJ_COMMIT_REF_FORMAT_VERSION = "jj-commit.v1" as const
const JUJUTSU_FOLDER_DESCRIPTOR_SCHEMA_VERSION =
  "jujutsu-folder-descriptor.v1" as const
const VERSION_REFS = "refs/outer/versions/*"
const incomingVersionRefs = (versionId: string) =>
  `refs/outer/incoming/${versionId.replace(/[^A-Za-z0-9._-]/gu, "-")}/`
const versionRef = (versionId: string) =>
  `refs/outer/versions/${versionId.replace(/[^A-Za-z0-9._-]/gu, "-")}`
const LANDING_REFS = "refs/remotes/outer-merge/"
const landedLooseRef = (commitId: string) => `refs/outer/landed/${commitId}`
const landingRef = (commitId: string) => `${LANDING_REFS}landing-${commitId}`
const KEEP_UNREACHABLE_COMMITS = [
  "--config",
  "git.abandon-unreachable-commits=false",
] as const

const JujutsuOptionBookmarkSchema = Schema.NonEmptyString.check(
  Schema.isMaxLength(255),
  Schema.isPattern(/^[A-Za-z0-9._/-]+$/u),
)

const JujutsuMergeOptionsSchema = Schema.Struct({
  description: Schema.optional(Schema.NonEmptyString),
  rebased: Schema.optional(Schema.Literal("true")),
  bookmark: Schema.optional(JujutsuOptionBookmarkSchema),
})

const JUJUTSU_MERGE_OPTIONS =
  'A Jujutsu folder\'s merge takes {"message": the change\'s description, "branch": a bookmark of letters, digits, dots, dashes, underscores and slashes to put the changes on instead of the working copy\'s line, "rebased": "true" to land a copy that rewrote the folder\'s commits}.'

function jujutsuMergeOptions(value: unknown) {
  return Schema.decodeUnknownOption(JujutsuMergeOptionsSchema, {
    onExcessProperty: "error",
  })(value ?? {})
}

const JujutsuPullOptionsSchema = Schema.Struct({
  bookmark: JujutsuOptionBookmarkSchema,
})

const JUJUTSU_PULL_OPTIONS =
  'A Jujutsu folder\'s pull takes {"branch": a bookmark of letters, digits, dots, dashes, underscores and slashes to take changes from}.'

const JUJUTSU_HAS_NO_BRANCHES =
  'A Jujutsu folder has bookmarks, not branches: name one with {"branch": <name>}, and its bookmark of that name is used.'

const JUJUTSU_LINE_OPTIONS =
  'A Jujutsu folder\'s checkout starts from {"branch": a bookmark of letters, digits, dots, dashes, underscores and slashes to start from}.'

const JUJUTSU_DROP_OPTIONS =
  'A Jujutsu folder\'s drop takes {"branch": a bookmark of letters, digits, dots, dashes, underscores and slashes to delete}.'

function lineRefs(bookmark: string) {
  return `refs/outer/lines/${new CryptoHasher("sha256")
    .update(bookmark)
    .digest("hex")
    .slice(0, 24)}/`
}

function jujutsuPullOptions(value: unknown) {
  return Schema.decodeUnknownOption(JujutsuPullOptionsSchema, {
    onExcessProperty: "error",
  })(value)
}

type MadeUnder = {
  readonly committer?: CommitIdentity | undefined
  readonly author?: CommitIdentity | undefined
}

function ownerIdentity(folderPath: string, store: string, tip: string) {
  return Effect.gen(function* () {
    const { identity } = yield* folderCommitSettings({
      remotes: Effect.succeed([]),
      settings: jujutsuSettingsIn(folderPath),
    })
    if (identity !== null) return identity
    const committed = yield* commandAnswer(
      textCommand({
        executable: "git",
        args: [
          "--git-dir",
          store,
          "log",
          "-1",
          "--no-mailmap",
          "--format=%cn%x00%ce",
          tip,
        ],
      }),
    )
    const [name = "", email = ""] = Option.getOrElse(committed, () => "").split(
      "\0",
    )
    const made = { name, email }
    return isCommitIdentity(made) ? made : undefined
  })
}

function ownersCommit(input: {
  readonly folder: string
  readonly store: string
  readonly tip: string
  readonly occurredAt: string
  readonly made: MadeUnder
}) {
  return Effect.gen(function* () {
    const { committer, author } = input.made
    const owner =
      committer === undefined
        ? yield* ownerIdentity(input.folder, input.store, input.tip)
        : undefined
    return {
      ...commitIdentityOr(JUJUTSU_SEAL_IDENTITY, {
        committer: committer ?? owner,
        author: author ?? owner,
      }),
      GIT_AUTHOR_DATE: input.occurredAt,
      GIT_COMMITTER_DATE: input.occurredAt,
    }
  })
}

function commitsAs(identity: CommitIdentity | undefined) {
  return identity === undefined
    ? []
    : [
        "--config",
        `user.name=${JSON.stringify(identity.name)}`,
        "--config",
        `user.email=${JSON.stringify(identity.email)}`,
      ]
}

function askedOfPerson(folderPath: string) {
  return (executable: "jj" | "git", args: ReadonlyArray<string>) =>
    commandAnswer(
      textCommand({ executable, cwd: folderPath, env: personHome(), args }),
    )
}

function jujutsuSettingsIn(folderPath: string) {
  const asked = askedOfPerson(folderPath)
  return [
    (key: string) =>
      asked("jj", ["--ignore-working-copy", "config", "get", key]),
    (key: string) => asked("git", ["config", "--get", key]),
  ]
}

function jujutsuCommitSettings(folderPath: string) {
  const asked = askedOfPerson(folderPath)
  return folderCommitSettings({
    remotes: asked("jj", [
      "--ignore-working-copy",
      "git",
      "remote",
      "list",
    ]).pipe(
      Effect.map((listed) =>
        Option.getOrElse(listed, () => "")
          .split(/\r?\n/u)
          .flatMap((line) => {
            const space = line.indexOf(" ")
            return space < 0
              ? []
              : [{ name: line.slice(0, space), url: line.slice(space + 1) }]
          }),
      ),
    ),
    settings: jujutsuSettingsIn(folderPath),
  })
}

function requireFolder(descriptor: JujutsuFolderDescriptor) {
  return "folder" in descriptor
    ? Effect.succeed(descriptor.folder.parent)
    : Effect.fail(
        providerFailure(
          "action_unsupported",
          "Only a Jujutsu repository in the owner's folder is written into a folder.",
        ),
      )
}

function ownerGitStore(folderPath: string) {
  return textCommand({
    executable: "jj",
    cwd: folderPath,
    args: ["--ignore-working-copy", "git", "root"],
  })
}

function intoPlace<A, E, R>(
  target: string,
  make: (incoming: string) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const incoming = `${target}.incoming`
    yield* fileSystem.remove(incoming, { recursive: true, force: true })
    yield* make(incoming)
    yield* fileSystem.rename(incoming, target)
  })
}

function localColocatedClone(
  source: string,
  target: string,
  keep?: {
    readonly gitDir: string
    readonly commitId: string
    readonly versionId: string
  },
) {
  return Effect.gen(function* () {
    yield* textCommand({
      executable: "git",
      untimed: true,
      args: ["clone", "--no-checkout", "--quiet", source, target],
    })
    yield* textCommand({
      executable: "git",
      cwd: target,
      args: ["symbolic-ref", "HEAD", "refs/heads/outer-internal-unborn"],
    })
    if (keep !== undefined)
      yield* textCommand({
        executable: "git",
        untimed: true,
        cwd: target,
        args: [
          "fetch",
          "--quiet",
          "--no-auto-maintenance",
          keep.gitDir,
          `${keep.commitId}:${baseImportRef(keep.versionId)}`,
        ],
      })
    yield* textCommand({
      executable: "jj",
      untimed: true,
      cwd: target,
      args: ["git", "init", "--colocate"],
    })
  })
}

function commitIds(folderPath: string, revset: string) {
  return textCommand({
    executable: "jj",
    cwd: folderPath,
    args: [
      "--ignore-working-copy",
      "log",
      "-r",
      revset,
      "--no-graph",
      "-T",
      'commit_id ++ "\\n"',
    ],
  }).pipe(
    Effect.map((output) =>
      output.split("\n").filter((line) => line.length > 0),
    ),
  )
}

function lostParent(folderPath: string, parents: ReadonlyArray<string>) {
  return Effect.forEach(parents, (parent) =>
    textCommand({
      executable: "jj",
      cwd: folderPath,
      args: [
        "--ignore-working-copy",
        "log",
        "-r",
        parent,
        "--no-graph",
        "-T",
        'commit_id.short() ++ " " ++ description.first_line()',
      ],
    }).pipe(
      Effect.map((label) => ({
        label: label.length > 0 ? label : parent,
        descriptor: { folder: { parent } },
      })),
    ),
  ).pipe(
    Effect.map((candidates) => ({
      outcome: "unpinned" as const,
      message:
        "The working copy in the owner's folder has more than one parent, so nothing is merged into it until you choose the parent to merge into.",
      candidates,
    })),
  )
}

function workingCopyBase(folderPath: string, pinned: string | undefined) {
  return commitIds(folderPath, "@-").pipe(
    Effect.flatMap((parents) => baseAmong(folderPath, parents, pinned)),
  )
}

function workingCopyChange(folderPath: string, pinned: string | undefined) {
  return Effect.gen(function* () {
    const [parents = "", ...editing] = (yield* textCommand({
      executable: "jj",
      cwd: folderPath,
      args: [
        "log",
        "-r",
        "@",
        "--no-graph",
        "-T",
        'parents.map(|parent| parent.commit_id()).join(" ") ++ "\\n" ++ if(self.empty(), "", self.diff().files().map(|file| file.path().display()).join("\\n"))',
      ],
    })).split("\n")
    return {
      based: yield* baseAmong(
        folderPath,
        parents.split(" ").filter((parent) => parent.length > 0),
        pinned,
      ),
      editing: editing.filter((path) => path.length > 0),
    }
  })
}

function baseAmong(
  folderPath: string,
  parents: ReadonlyArray<string>,
  pinned: string | undefined,
) {
  return Effect.gen(function* () {
    const [only] = parents
    if (parents.length === 1 && only !== undefined)
      return { kind: "base" as const, parent: only, others: [] }
    const along =
      pinned === undefined
        ? []
        : yield* commitIds(folderPath, `@- & (${pinned}::)`).pipe(
            Effect.catch(unlessCommandDidNotRun<ReadonlyArray<string>>([])),
          )
    const [chosen] = along
    if (along.length === 1 && chosen !== undefined)
      return {
        kind: "base" as const,
        parent: chosen,
        others: parents.filter((parent) => parent !== chosen),
      }
    return { kind: "unpinned" as const, parents }
  })
}

const checkedWorkingCopies = new Map<
  string,
  Effect.Success<ReturnType<typeof baseAmong>>
>()

const capturedWorkingCopies = new Map<
  string,
  Effect.Success<ReturnType<typeof workingCopyChange>>
>()

function folderMarks(folderPath: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const pointer = path.join(folderPath, ".jj", "repo")
    const repo =
      (yield* fileSystem.stat(pointer)).type === "File"
        ? path.resolve(
            path.dirname(pointer),
            (yield* fileSystem.readFileString(pointer)).trim(),
          )
        : pointer
    const heads = yield* fileSystem.readDirectory(
      path.join(repo, "op_heads", "heads"),
    )
    const gitHead = yield* fileSystem
      .readFileString(path.join(folderPath, ".git", "HEAD"))
      .pipe(Effect.orElseSucceed(() => ""))
    return `${[...heads].sort().join(" ")}\n${gitHead.trim()}`
  }).pipe(Effect.option)
}

const SEALED_SNAPSHOT_FRESH_MS = 30_000

const sealedFolderSnapshots = new Map<
  string,
  {
    readonly workingCopy: Effect.Success<ReturnType<typeof workingCopyChange>>
    readonly marks: string
    readonly takenAt: number
  }
>()

function snapshotForMerge(folderPath: string, pinned: string | undefined) {
  return Effect.gen(function* () {
    const workingCopy = yield* workingCopyChange(folderPath, pinned)
    const marks = yield* folderMarks(folderPath)
    if (Option.isSome(marks))
      sealedFolderSnapshots.set(folderPath, {
        workingCopy,
        marks: marks.value,
        takenAt: yield* Clock.currentTimeMillis,
      })
  }).pipe(Effect.ignore)
}

function workingCopyForMerge(
  folderPath: string,
  pinned: string | undefined,
  taken: "taken" | "kept",
) {
  return Effect.gen(function* () {
    const ahead = sealedFolderSnapshots.get(folderPath)
    if (taken === "taken") sealedFolderSnapshots.delete(folderPath)
    if (
      ahead !== undefined &&
      (yield* Clock.currentTimeMillis) - ahead.takenAt <=
        SEALED_SNAPSHOT_FRESH_MS
    ) {
      const marks = yield* folderMarks(folderPath)
      if (Option.contains(marks, ahead.marks)) return ahead.workingCopy
    }
    return yield* workingCopyChange(folderPath, pinned)
  })
}

function gitPaths(gitDir: string, from: string, to: string) {
  return command({
    executable: "git",
    args: ["--git-dir", gitDir, "diff", "--name-only", "-z", from, to],
  }).pipe(
    Effect.map((bytes) =>
      bytes
        .toString("utf8")
        .split("\0")
        .filter((entry) => entry.length > 0),
    ),
  )
}

const ownerFolderRef = "refs/outer/owner-folder"

function mergeOwnerCommit(input: {
  readonly gitDir: string
  readonly custodyRoot: string
  readonly head: string
  readonly owners: string
  readonly identity: Readonly<Record<string, string>>
}) {
  const env = input.identity
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    textCommand({ executable: "git", cwd, env, args })
  const paths = (cwd: string, args: ReadonlyArray<string>) =>
    command({ executable: "git", cwd, args }).pipe(
      Effect.map((bytes) =>
        bytes
          .toString("utf8")
          .split("\0")
          .filter((entry) => entry.length > 0),
      ),
    )
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    return yield* Effect.acquireUseRelease(
      fileSystem.makeTempDirectory({
        directory: input.custodyRoot,
        prefix: "owner-folder-",
      }),
      (root) =>
        Effect.gen(function* () {
          yield* textCommand({
            executable: "git",
            untimed: true,
            args: ["clone", "--no-checkout", input.gitDir, root],
          })
          yield* git(root, ["checkout", "--detach", input.head])
          const merged = yield* commandOutcome(
            git(root, [
              "-c",
              "core.hooksPath=/dev/null",
              "merge",
              "--no-commit",
              "--no-ff",
              "--allow-unrelated-histories",
              input.owners,
            ]),
          )
          const kept = Exit.isFailure(merged)
            ? yield* paths(root, [
                "diff",
                "--name-only",
                "--diff-filter=U",
                "-z",
              ])
            : []
          if (Exit.isFailure(merged) && kept.length === 0)
            return yield* Effect.failCause(merged.cause)
          for (const path of kept) {
            const inOwners = yield* paths(root, [
              "ls-tree",
              "-z",
              "--name-only",
              input.owners,
              "--",
              path,
            ])
            yield* git(
              root,
              inOwners.length > 0
                ? ["checkout", input.owners, "--", path]
                : ["rm", "-q", "-f", "--", path],
            )
          }
          const tree = yield* git(root, ["write-tree"])
          const commitId = yield* git(root, [
            "commit-tree",
            tree,
            "-p",
            input.head,
            "-p",
            input.owners,
            "-m",
            "Merge the owner's folder",
          ])
          yield* git(root, [
            "push",
            "--quiet",
            input.gitDir,
            `+${commitId}:refs/outer/owner-folder-merge`,
          ])
          return { commitId, kept }
        }),
      (root) =>
        fileSystem.remove(root, { recursive: true }).pipe(Effect.ignore),
    )
  })
}

function fetchCommit(input: {
  readonly into: string
  readonly from: string
  readonly commitId: string
  readonly ref: string
}) {
  return textCommand({
    executable: "git",
    untimed: true,
    args: [
      "--git-dir",
      input.into,
      "-c",
      "uploadpack.allowAnySHA1InWant=true",
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      input.from,
      `+${input.commitId}:${input.ref}`,
    ],
  })
}

type ChangePlace = {
  readonly cwd: string
  readonly copyCustody?: string
  readonly sealedIn?: string
}

const PERSON_SETTINGS_KEPT_MILLIS = 5 * 60 * 1000
const PERSON_SETTING_MOST_CHARACTERS = 1024
const PERSON_JUJUTSU_SETTINGS: ReadonlySet<string> = new Set([
  "user.name",
  "user.email",
  "snapshot.max-new-file-size",
  "snapshot.auto-track",
])
type PersonSettingsRead = {
  at: number
  read:
    | {
        readonly excludesFile: Option.Option<string>
        readonly jujutsuConfig: ReadonlyArray<string>
      }
    | undefined
}
const personSettingsRead: PersonSettingsRead = { at: 0, read: undefined }

function personSettingsNow() {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    if (
      personSettingsRead.read !== undefined &&
      now - personSettingsRead.at < PERSON_SETTINGS_KEPT_MILLIS
    )
      return personSettingsRead.read
    const [listed, excludesFile] = yield* Effect.all(
      [
        textCommand({
          executable: "jj",
          env: personHome(),
          args: [
            "--no-pager",
            "--ignore-working-copy",
            "config",
            "list",
            "--user",
            "-T",
            'name ++ "\\t" ++ value ++ "\\n"',
          ],
        }).pipe(Effect.orElseSucceed(() => "")),
        personExcludesFile((args) =>
          textCommand({ executable: "git", env: personHome(), args }),
        ),
      ],
      { concurrency: 2 },
    )
    const jujutsuConfig = listed.split("\n").flatMap((line) => {
      const tab = line.indexOf("\t")
      const name = line.slice(0, tab)
      const value = line.slice(tab + 1)
      return tab > 0 &&
        PERSON_JUJUTSU_SETTINGS.has(name) &&
        value.length <= PERSON_SETTING_MOST_CHARACTERS
        ? ["--config", `${name}=${value}`]
        : []
    })
    const read = { excludesFile, jujutsuConfig }
    personSettingsRead.at = now
    personSettingsRead.read = read
    return read
  })
}

function personSettings(custodyRoot: string) {
  return personSettingsNow().pipe(
    Effect.flatMap((read) =>
      personCopySettings({ custody: custodyRoot, ...read }),
    ),
  )
}

function copySettings(input: {
  readonly custody: string
  readonly copy: string
  readonly committer?: CommitIdentity | undefined
}) {
  return Effect.gen(function* () {
    const person = yield* personSettings(input.custody)
    const committer =
      input.committer ?? (yield* committerOfChange(input.copy, person))
    return committer === undefined
      ? person
      : {
          ...person,
          jujutsuConfig: [...person.jujutsuConfig, ...commitsAs(committer)],
        }
  })
}

function committerOfChange(copy: string, person: PersonCopySettings) {
  return jujutsuInCopy(
    copy,
    [
      "--ignore-working-copy",
      "log",
      "-r",
      "@",
      "--no-graph",
      "-T",
      'committer.name() ++ "\\n" ++ committer.email()',
    ],
    person,
  ).pipe(
    Effect.map((read) => {
      const [name = "", email = ""] = read.split("\n")
      const committer = { name, email }
      return isCommitIdentity(committer) ? committer : undefined
    }),
    Effect.orElseSucceed(() => undefined),
  )
}

function jujutsuInCopy(
  copy: string,
  args: ReadonlyArray<string>,
  person: PersonCopySettings,
) {
  return Effect.gen(function* () {
    const repository = yield* taskCopyJujutsu(copy)
    return yield* leavingIntentsToAdd(
      repository,
      textCommand(
        confinedToCopy(
          repository,
          {
            executable: "jj",
            args: [...JUJUTSU_COPY_CONFIG, ...person.jujutsuConfig, ...args],
          },
          person,
        ),
      ),
    )
  })
}

type JujutsuSealDetails = {
  commitId: string
  base: string
  carried?: string
  sealedAs?: string
  pushed?: string
  stray?: string
  note?: string
  refs?: string
  title?: string
}

const DEFAULT_MAX_NEW_FILE_SIZE = "1MiB"
const DEFAULT_AUTO_TRACK = "all()"
const UNTRACKED_LISTED = 20

function jujutsuSetting(
  copy: string,
  person: PersonCopySettings,
  name: string,
  otherwise: string,
) {
  return jujutsuInCopy(copy, ["config", "get", name], person).pipe(
    Effect.map((value) => value.trim().replace(/^"|"$/gu, "")),
    Effect.orElseSucceed(() => otherwise),
  )
}

function untrackedInCopy(
  copy: string,
  person: PersonCopySettings,
  when: "sealed" | "asked",
) {
  return Effect.gen(function* () {
    const status = yield* jujutsuInCopy(
      copy,
      ["status", "--color=never"],
      person,
    )
    const lines = status.split("\n")
    const start = lines.indexOf("Untracked paths:")
    if (start === -1) return undefined
    const untracked: Array<string> = []
    for (const line of lines.slice(start + 1)) {
      if (!line.startsWith("? ")) break
      untracked.push(line.slice(2))
    }
    if (untracked.length === 0) return undefined
    const [limit, autoTrack] = yield* Effect.all([
      jujutsuSetting(
        copy,
        person,
        "snapshot.max-new-file-size",
        DEFAULT_MAX_NEW_FILE_SIZE,
      ),
      jujutsuSetting(copy, person, "snapshot.auto-track", DEFAULT_AUTO_TRACK),
    ])
    const reason =
      autoTrack === DEFAULT_AUTO_TRACK
        ? `Jujutsu does not track a new file larger than its snapshot.max-new-file-size, which is ${limit} here`
        : `Jujutsu tracks only the new files its snapshot.auto-track takes, which is ${autoTrack} here, and none larger than its snapshot.max-new-file-size, which is ${limit} here`
    const listed = untracked.slice(0, UNTRACKED_LISTED).join(", ")
    const more =
      untracked.length > UNTRACKED_LISTED
        ? ` and ${untracked.length - UNTRACKED_LISTED} more`
        : ""
    const one = untracked.length === 1
    const opening =
      when === "sealed"
        ? `Jujutsu left ${one ? "this new file" : "these new files"} untracked, so ${one ? "it was" : "they were"} not merged`
        : `Jujutsu leaves ${one ? "this new file" : "these new files"} untracked, so ${one ? "it won't" : "they won't"} merge unless you change ${one ? "it" : "them"}`
    return `${opening}: ${listed}${more}. ${reason}. These are the person's Jujutsu settings; ask your person to change them if the files belong in the folder, or keep the files out of it.`
  }).pipe(Effect.orElseSucceed(() => undefined))
}

const COPY_STATE_TEMPLATE =
  'commit_id ++ " " ++ if(empty, "empty", "changed") ++ " " ++ if(description, "described", "undescribed") ++ parents.map(|parent| " " ++ parent.commit_id()).join("")'

function copyState(copy: string, person: PersonCopySettings) {
  return jujutsuInCopy(
    copy,
    ["log", "-r", "@", "--no-graph", "-T", COPY_STATE_TEMPLATE],
    person,
  ).pipe(
    Effect.flatMap((read) => {
      const [commit = "", content, description, ...parents] = read.split(" ")
      return isCommitId(commit) && parents.every((id) => isCommitId(id))
        ? Effect.succeed({
            commit,
            parents,
            empty: content === "empty",
            described: description === "described",
          })
        : Effect.fail(
            providerFailure(
              "provider_failed",
              "Jujutsu did not name the copy's working-copy commit.",
            ),
          )
    }),
  )
}

function currentCopyCommit(copy: string, person: PersonCopySettings) {
  return copyState(copy, person).pipe(Effect.map((state) => state.commit))
}

function jujutsuCommitHeaders(object: string) {
  const end = object.indexOf("\n\n")
  const headers = (end === -1 ? object : object.slice(0, end)).split("\n")
  return {
    parents: headers.flatMap((line) =>
      line.startsWith("parent ") ? [line.slice("parent ".length)] : [],
    ),
    conflicted: headers.some(
      (line) =>
        line.startsWith("jj:trees ") && line.trim().split(" ").length > 2,
    ),
  }
}

function jujutsuCommitIn(git: typeof gitText, gitDir: string, commit: string) {
  return git({
    args: ["--git-dir", gitDir, "cat-file", "commit", commit],
  }).pipe(Effect.map(jujutsuCommitHeaders))
}

function batchCheck(gitDir: string, specs: ReadonlyArray<string>) {
  return textCommand({
    executable: "git",
    args: ["--git-dir", gitDir, "cat-file", "--batch-check"],
    stdin: Buffer.from(`${specs.join("\n")}\n`),
  })
}

function storedFileSizes(place: ChangePlace, specs: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    if (specs.length === 0) return new Map<string, number>()
    const custody = place.copyCustody
    const output =
      place.sealedIn !== undefined
        ? yield* batchCheck(place.sealedIn, specs)
        : custody === undefined
          ? yield* batchCheck(yield* workspaceGitDir(place.cwd), specs)
          : yield* withCopyLens(
              { copy: yield* taskCopyJujutsu(place.cwd), custody },
              (lens) =>
                textCommand(
                  inCopyLens(lens, {
                    executable: "git",
                    args: ["cat-file", "--batch-check"],
                    stdin: Buffer.from(`${specs.join("\n")}\n`),
                  }),
                ),
            )
    const sizes = new Map<string, number>()
    for (const [index, line] of output.split("\n").entries()) {
      const [, type, size] = line.split(" ")
      const value = Number.parseInt(size ?? "", 10)
      const spec = specs[index]
      if (spec !== undefined && type === "blob" && Number.isSafeInteger(value))
        sizes.set(spec, value)
    }
    return sizes
  }).pipe(Effect.catch(unlessCommandDidNotRun(new Map<string, number>())))
}

function headerPath(header: string) {
  const named = header.slice("diff --git ".length)
  const length = (named.length - 5) / 2
  const path = named.slice(2, 2 + length)
  return Number.isInteger(length) &&
    named.startsWith("a/") &&
    named.slice(2 + length) === ` b/${path}`
    ? path
    : null
}

function diffByPath(patch: string) {
  const sections = new Map<string, Array<string>>()
  let current: Array<string> | null = null
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const path = headerPath(line)
      current = path === null ? null : (sections.get(path) ?? [])
      if (path !== null && current !== null) {
        current.push(line)
        sections.set(path, current)
      }
      continue
    }
    current?.push(line)
  }
  return new Map(
    [...sections].map(([path, lines]) => [path, lines.join("\n").trim()]),
  )
}

const KEPT_CHANGE_SETS = 32
const changeSets = new Map<
  string,
  Effect.Success<ReturnType<typeof computedChangeSet>>
>()

function changeSetKey(
  place: ChangePlace,
  before: string,
  after: string,
  budget: {
    readonly maxPaths: number
    readonly maxBytes: number
    readonly durableArtifacts: boolean
    readonly leaveOut?: ReadonlyArray<string>
    readonly custody?: string
  },
) {
  return JSON.stringify([
    place.cwd,
    place.copyCustody,
    place.sealedIn,
    before,
    after,
    budget,
  ])
}

function keptChangeSet(
  place: ChangePlace,
  before: string,
  after: string,
  budget: {
    readonly maxPaths: number
    readonly maxBytes: number
    readonly durableArtifacts: boolean
    readonly leaveOut?: ReadonlyArray<string>
    readonly custody?: string
  },
) {
  return changeSets.get(changeSetKey(place, before, after, budget))
}

function changeSet(
  place: ChangePlace,
  before: string,
  after: string,
  budget: {
    readonly maxPaths: number
    readonly maxBytes: number
    readonly durableArtifacts: boolean
    readonly leaveOut?: ReadonlyArray<string>
    readonly custody?: string
  } = {
    maxPaths: 100,
    maxBytes: 512 * 1024,
    durableArtifacts: true,
  },
) {
  return Effect.gen(function* () {
    const known = keptChangeSet(place, before, after, budget)
    if (known !== undefined) return known
    const computed = yield* computedChangeSet(place, before, after, budget)
    changeSets.set(changeSetKey(place, before, after, budget), computed)
    for (const [oldest] of changeSets) {
      if (changeSets.size <= KEPT_CHANGE_SETS) break
      changeSets.delete(oldest)
    }
    return computed
  })
}

function computedChangeSet(
  place: ChangePlace,
  before: string,
  after: string,
  budget: {
    readonly maxPaths: number
    readonly maxBytes: number
    readonly durableArtifacts: boolean
    readonly leaveOut?: ReadonlyArray<string>
    readonly custody?: string
  } = {
    maxPaths: 100,
    maxBytes: 512 * 1024,
    durableArtifacts: true,
  },
) {
  return Effect.gen(function* () {
    const read = (patch: boolean) =>
      place.sealedIn !== undefined
        ? changeText(
            (args) =>
              gitText({ args: ["--git-dir", place.sealedIn ?? "", ...args] }),
            before,
            after,
            patch,
          )
        : place.copyCustody === undefined
          ? textCommand({
              executable: "jj",
              cwd: place.cwd,
              args: [
                "--ignore-working-copy",
                "diff",
                "--from",
                before,
                "--to",
                after,
                "--summary",
                ...(patch ? ["--git"] : []),
              ],
            })
          : copyChangeText(place.cwd, place.copyCustody, before, after, patch)
    const output = yield* read(true).pipe(Effect.catch(() => read(false)))
    const lines = output.split("\n")
    const patchStart = lines.findIndex((line) => line.startsWith("diff --git "))
    const patch = patchStart === -1 ? "" : lines.slice(patchStart).join("\n")
    const leaveOut = budget.leaveOut ?? []
    const listed = (patchStart === -1 ? lines : lines.slice(0, patchStart))
      .map((line) => line.replace(/\r$/u, ""))
      .filter(Boolean)
      .map((line) => ({
        path: line.slice(2),
        status:
          line[0] === "A"
            ? ("added" as const)
            : line[0] === "D"
              ? ("deleted" as const)
              : ("modified" as const),
      }))
    const discovered = listed.filter(
      (change) =>
        !leaveOut.some(
          (left) => change.path === left || change.path.startsWith(`${left}/`),
        ),
    )
    const boundedChanges = discovered.slice(0, budget.maxPaths)
    const sizes = yield* storedFileSizes(
      place,
      boundedChanges.flatMap((change) => [
        ...(change.status === "added" ? [] : [`${before}:${change.path}`]),
        ...(change.status === "deleted" ? [] : [`${after}:${change.path}`]),
      ]),
    )
    const changes = boundedChanges.map((change) => ({
      ...change,
      previousByteLength:
        change.status === "added"
          ? null
          : (sizes.get(`${before}:${change.path}`) ?? null),
      nextByteLength:
        change.status === "deleted"
          ? null
          : (sizes.get(`${after}:${change.path}`) ?? null),
    }))
    const whole = discovered.length === listed.length
    const unifiedDiffs = diffByPath(patch)
    const summaryBudget = settlementSummaryBudget({
      changes,
      maxBytes: budget.maxBytes,
    })
    const textDiffs = changes.map((change) => {
      const unifiedDiff = unifiedDiffs.get(change.path)
      const rendered = {
        path: change.path,
        disposition: "rendered" as const,
        beforeText: null,
        afterText: null,
        unifiedDiff: unifiedDiff ?? "",
        fullDiffArtifactId: null,
      }
      if (unifiedDiff === undefined)
        return {
          path: change.path,
          disposition: "failed" as const,
          beforeText: null,
          afterText: null,
          unifiedDiff: null,
          fullDiffArtifactId: null,
        }
      if (summaryBudget.admits(rendered)) return rendered
      return {
        path: change.path,
        disposition: "oversized" as const,
        beforeText: null,
        afterText: null,
        unifiedDiff: null,
        fullDiffArtifactId: null,
        ...(budget.durableArtifacts &&
        unifiedDiff !== undefined &&
        Buffer.byteLength(unifiedDiff) <= FOLDER_SETTLEMENT_MAX_FULL_DIFF_BYTES
          ? { fullDiffContent: unifiedDiff }
          : {}),
      }
    })
    const truncated =
      discovered.length > boundedChanges.length ||
      textDiffs.some((diff) => diff.disposition === "oversized")
    const unboundedFullDiffContent =
      truncated && budget.durableArtifacts && whole ? patch : null
    const fullDiffContent =
      unboundedFullDiffContent !== null &&
      Buffer.byteLength(unboundedFullDiffContent) <=
        FOLDER_SETTLEMENT_MAX_FULL_DIFF_BYTES
        ? unboundedFullDiffContent
        : null
    return {
      changes,
      textDiffs,
      truncated,
      fullDiffArtifactId: null,
      ...(budget.durableArtifacts ? { fullDiffContent } : {}),
      ...(yield* changedPathList({
        paths: discovered,
        listed: boundedChanges.length,
        custody: budget.durableArtifacts ? budget.custody : undefined,
        key: `${before}..${after}`,
      })),
    }
  })
}

function changeText<E, R>(
  run: (args: ReadonlyArray<string>) => Effect.Effect<string, E, R>,
  before: string,
  after: string,
  patch = true,
) {
  return run([
    "--no-replace-objects",
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    patch ? "--patch-with-raw" : "--raw",
    before,
    after,
    "--",
  ]).pipe(
    Effect.map((output) => {
      const lines = output.split("\n")
      const raw = lines.findIndex((line) => !line.startsWith(":"))
      const listed = raw === -1 ? lines : lines.slice(0, raw)
      const summary = listed.map((line) => {
        const tab = line.indexOf("\t")
        const status = line.slice(0, tab).split(" ").at(-1)?.[0] ?? "M"
        return `${status}\t${line.slice(tab + 1)}`
      })
      return `${summary.join("\n")}\n${raw === -1 ? "" : lines.slice(raw).join("\n")}`
    }),
  )
}

function copyChangeText(
  copy: string,
  custody: string,
  before: string,
  after: string,
  patch: boolean,
) {
  return Effect.gen(function* () {
    const repository = yield* taskCopyJujutsu(copy)
    return yield* withCopyLens({ copy: repository, custody }, (lens) =>
      changeText(
        (args) => gitText(inCopyLens(lens, { args })),
        before,
        after,
        patch,
      ),
    )
  })
}

function cloneAlternative(folderId: string) {
  const suffix = folderId.replace(/[^A-Za-z0-9]/gu, "").slice(-10)
  return `outer-${(suffix || "folder").toLowerCase()}`
}

function inspectJujutsuClone(clonePath: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const root = yield* textCommand({
      executable: "jj",
      cwd: clonePath,
      args: ["--ignore-working-copy", "root"],
    })
    const selected = yield* fileSystem.realPath(clonePath)
    const canonicalRoot = yield* fileSystem.realPath(root)
    if (selected !== canonicalRoot) {
      return yield* Effect.fail(
        providerFailure(
          "fetch_refused",
          "The computer-local path handle must resolve to the exact Jujutsu clone root.",
        ),
      )
    }
    const repositoryDirectory = path.join(canonicalRoot, ".jj", "repo")
    const identityPath = (yield* fileSystem.exists(repositoryDirectory))
      ? repositoryDirectory
      : path.join(canonicalRoot, ".jj")
    const identityInfo = yield* fileSystem.stat(identityPath)
    if (identityInfo.ino._tag === "None") {
      return yield* Effect.fail(
        providerFailure(
          "fetch_refused",
          "The Jujutsu clone filesystem cannot provide a stable repository identity.",
        ),
      )
    }
    return {
      root: canonicalRoot,
      identity: `jujutsu:${identityInfo.dev}:${identityInfo.ino.value}:${yield* fileSystem.realPath(identityPath)}`,
    }
  })
}

function jujutsuCloneFingerprint(clonePath: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const clone = yield* inspectJujutsuClone(clonePath)
    const entries: Array<readonly [string, string, string]> = []
    const visit = (
      absolutePath: string,
      relativePath: string,
    ): Effect.Effect<void, PlatformError> =>
      Effect.gen(function* () {
        const linkTarget = yield* fileSystem
          .readLink(absolutePath)
          .pipe(Effect.option)
        if (linkTarget._tag === "Some") {
          entries.push([relativePath, "symlink", linkTarget.value])
          return
        }
        const info = yield* fileSystem.stat(absolutePath)
        if (info.type === "Directory") {
          for (const name of (yield* fileSystem.readDirectory(
            absolutePath,
          )).sort()) {
            if (relativePath === "" && (name === ".jj" || name === ".git")) {
              continue
            }
            yield* visit(
              path.join(absolutePath, name),
              relativePath ? path.join(relativePath, name) : name,
            )
          }
          return
        }
        if (info.type === "File") {
          const bytes = yield* fileSystem.readFile(absolutePath)
          entries.push([
            relativePath,
            "file",
            new CryptoHasher("sha256").update(bytes).digest("hex"),
          ])
          return
        }
        entries.push([relativePath, info.type, ""])
      })
    const [workingCopyCommit] = yield* Effect.all(
      [
        textCommand({
          executable: "jj",
          cwd: clone.root,
          args: [
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            "@",
            "-T",
            "commit_id",
          ],
        }),
        visit(clone.root, ""),
      ],
      { concurrency: 2 },
    )
    return JSON.stringify({ workingCopyCommit, entries })
  })
}

function jujutsuCloneRemotes(clonePath: string) {
  return textCommand({
    executable: "jj",
    cwd: clonePath,
    args: ["--ignore-working-copy", "git", "remote", "list"],
  }).pipe(
    Effect.map(
      (output) =>
        new Map(
          output
            .split(/\r?\n/u)
            .filter(Boolean)
            .map((line) => {
              const separator = line.indexOf(" ")
              return separator < 0
                ? [line, ""]
                : [line.slice(0, separator), line.slice(separator + 1).trim()]
            }),
        ),
    ),
  )
}

function gitCommitPresent(gitDir: string, commit: string) {
  return textCommand({
    executable: "git",
    args: ["--git-dir", gitDir, "cat-file", "-e", `${commit}^{commit}`],
  }).pipe(Effect.as(true), Effect.catch(unlessCommandDidNotRun(false)))
}

function gitIsAncestor(gitDir: string, ancestor: string, descendant: string) {
  return textCommand({
    executable: "git",
    args: [
      "--git-dir",
      gitDir,
      "merge-base",
      "--is-ancestor",
      ancestor,
      descendant,
    ],
  }).pipe(Effect.as(true), Effect.catch(unlessCommandDidNotRun(false)))
}

function ownChangeStart(input: {
  readonly custody: string
  readonly version: SpaceFolderVersionRef
  readonly change: string
  readonly otherwise: string
}) {
  return Effect.gen(function* () {
    const base = input.version.providerAttestation.details["base"]
    if (!isCommitId(base) || base === input.otherwise) return input.otherwise
    return (yield* gitIsAncestor(input.custody, base, input.change))
      ? base
      : input.otherwise
  })
}

type JujutsuReadViewInput = Parameters<
  RuntimeFolderKindProviderServiceApi["readView"]
>[0]
type JujutsuEditCopyInput = Parameters<
  RuntimeFolderKindProviderServiceApi["editCopy"]
>[0]

function ownerWorkingCopy(input: JujutsuReadViewInput) {
  return Effect.gen(function* () {
    const descriptor = yield* decodeDescriptor(input.context.descriptor)
    if (!("folder" in descriptor) || input.folder === undefined)
      return yield* Effect.fail(
        providerFailure(
          "action_unsupported",
          "A Jujutsu repository is read where it is only from the owner's folder on this computer.",
        ),
      )
    return input.folder.mountPath
  })
}

const gitText: GitText<
  Effect.Error<ReturnType<typeof textCommand>>,
  Effect.Services<ReturnType<typeof textCommand>>
> = (input) => textCommand({ ...input, executable: "git" })

function versionOnDisk(input: JujutsuReadViewInput) {
  return Effect.gen(function* () {
    const path = yield* Path
    const { commitId } = yield* decodeProviderRef(input.version.providerRef)
    return yield* commitFilesOnDisk({
      git: gitText,
      gitDir: gitPath(input.custody.mountPath),
      commit: commitId,
      versions: path.join(input.custody.mountPath, "versions"),
    })
  })
}

function jujutsuReadView(input: JujutsuReadViewInput) {
  return Effect.gen(function* () {
    if (input.folder === undefined)
      return {
        path: yield* versionOnDisk(input),
        sharedReadPaths: [],
        sharedWritePaths: [],
      }
    const fs = yield* FileSystem
    const path = yield* Path
    const folderPath = yield* ownerWorkingCopy(input)
    const root = yield* fs.realPath(folderPath)
    const workspace = yield* textCommand({
      executable: "jj",
      cwd: folderPath,
      args: ["--ignore-working-copy", "root"],
    })
    const marker = path.join(workspace, ".jj", "repo")
    const repository = yield* fs.realPath(
      (yield* fs.stat(marker)).type === "File"
        ? path.resolve(
            workspace,
            ".jj",
            (yield* fs.readFileString(marker)).trim(),
          )
        : marker,
    )
    const directories = [
      repository,
      ...(yield* gitReadDirectories({
        git: gitText,
        gitDir: yield* workspaceGitDir(workspace),
      })),
    ]
    return {
      path: folderPath,
      sharedReadPaths: directories.filter(
        (directory) =>
          directory !== root &&
          !directory.startsWith(`${root}/`) &&
          !directories.some(
            (other) => other !== directory && directory.startsWith(`${other}/`),
          ),
      ),
      sharedWritePaths: [],
    }
  })
}

const EDIT_COPY_BASE_DESCRIPTION =
  "The owner's working copy when this edit copy was made"

const MERGED_BEFORE_DESCRIPTION = "What this Task merged before"

function workspaceGitDir(workspace: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const pointer = path.join(workspace, ".jj", "repo")
    const repo =
      (yield* fileSystem.stat(pointer)).type === "File"
        ? path.resolve(
            path.dirname(pointer),
            (yield* fileSystem.readFileString(pointer)).trim(),
          )
        : pointer
    const store = path.join(repo, "store")
    return path.resolve(
      store,
      (yield* fileSystem.readFileString(path.join(store, "git_target"))).trim(),
    )
  })
}

function sparseIncludes(root: string, leftOut: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const included: Array<string> = []
    const changedMeanwhile = (folderPath: string) =>
      providerFailure(
        "materialization_failed",
        `${folderPath === "" ? "The Task's copy" : `${folderPath} in the Task's copy`} changed while its Jujutsu sparse patterns were being set, such as by a command moving it or replacing it with a link, so they were not set and Jujutsu does not see the folders brought in yet; make ${folderPath === "" ? "the copy" : folderPath} a folder again and check out again.`,
      )
    const visit = (
      folderPath: string,
    ): Effect.Effect<
      void,
      ReturnType<typeof providerFailure>,
      FileSystem | Path
    > =>
      Effect.gen(function* () {
        const folder = path.join(
          root,
          ...(folderPath === "" ? [] : folderPath.split("/")),
        )
        const linked = yield* fileSystem.readLink(folder).pipe(Effect.option)
        if (folderPath !== "" && Option.isSome(linked))
          return yield* Effect.fail(changedMeanwhile(folderPath))
        if (
          folderPath !== "" &&
          !(yield* fileSystem
            .exists(folder)
            .pipe(Effect.orElseSucceed(() => false)))
        )
          return yield* Effect.void
        const names = yield* fileSystem
          .readDirectory(folder)
          .pipe(Effect.mapError(() => changedMeanwhile(folderPath)))
        for (const name of [...names].sort()) {
          const relative = folderPath === "" ? name : `${folderPath}/${name}`
          if (folderPath === "" && (name === ".jj" || name === ".git")) continue
          if (leftOut.includes(relative)) continue
          if (leftOut.some((out) => out.startsWith(`${relative}/`)))
            yield* visit(relative)
          else included.push(relative)
        }
        return yield* Effect.void
      })
    yield* visit("")
    return included
  })
}

function sparseWithout(input: {
  readonly copy: string
  readonly leftOut: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    if (input.leftOut.length === 0) return
    const included = yield* sparseIncludes(input.copy, input.leftOut)
    yield* textCommand({
      executable: "jj",
      cwd: input.copy,
      args: [
        "sparse",
        "set",
        "--clear",
        ...included.map((pattern) => `--add=${pattern}`),
      ],
    })
  })
}

function gitIndexWithout(copy: string, leftOut: ReadonlyArray<string>) {
  return gitText({
    cwd: copy,
    args:
      leftOut.length === 0
        ? ["sparse-checkout", "disable"]
        : [
            "sparse-checkout",
            "set",
            "--no-cone",
            ...leftOutSparsePatterns(leftOut),
          ],
  })
}

function copyGitIndexWithout(input: {
  readonly copy: string
  readonly custody: string
  readonly leftOut: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    const repository = yield* taskCopyGit(input.copy)
    return yield* withCopyLens(
      { copy: repository, custody: input.custody, index: true },
      (lens) =>
        sparseCheckoutThroughLens({
          copy: repository,
          lens,
          leftOut: input.leftOut,
          run: (args) =>
            gitText(inCopyLens(lens, { args }, { workTree: true })),
        }),
    )
  })
}

type JujutsuWidenEditCopyInput = Parameters<
  NonNullable<RuntimeFolderKindProviderServiceApi["widenEditCopy"]>
>[0]

function insideAny(folders: ReadonlyArray<string>, relative: string) {
  return folders.some(
    (folderPath) =>
      relative === folderPath ||
      relative.startsWith(`${folderPath}/`) ||
      folderPath.startsWith(`${relative}/`),
  )
}

function sparsePatterns(copy: string, person: PersonCopySettings) {
  return jujutsuInCopy(copy, ["sparse", "list"], person).pipe(
    Effect.map((listed) =>
      listed
        .split("\n")
        .map((pattern) => (pattern === "." ? "" : pattern))
        .filter((pattern, index, all) => pattern !== "" || all.length === 1),
    ),
  )
}

function sparseCovering(
  copy: string,
  leftOut: ReadonlyArray<string>,
  person: PersonCopySettings,
) {
  return Effect.gen(function* () {
    if (leftOut.length === 0) return
    const held = yield* sparsePatterns(copy, person)
    const onDisk = yield* sparseIncludes(copy, leftOut)
    const missing = onDisk.filter(
      (relative) =>
        !held.some(
          (pattern) =>
            pattern === "" ||
            relative === pattern ||
            relative.startsWith(`${pattern}/`),
        ),
    )
    if (missing.length > 0)
      yield* jujutsuInCopy(
        copy,
        ["sparse", "set", ...missing.map((pattern) => `--add=${pattern}`)],
        person,
      )
  })
}

function jujutsuWidenEditCopy(input: JujutsuWidenEditCopyInput) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const copy = input.copy.mountPath
    const base = (yield* decodeProviderRef(
      input.baseVersion ?? input.version.providerRef,
    )).commitId
    const source = gitPath(input.custody.mountPath)
    const person = yield* personSettings(input.custody.mountPath)
    yield* transferredIntoCustody({
      lens: yield* openCopyLens({
        copy: yield* taskCopyJujutsu(copy),
        custody: input.custody.mountPath,
      }),
      custody: source,
      scratch: input.custody.mountPath,
      commits: [base],
      held: [base],
      git: (asked) => gitText(asked),
    }).pipe(
      Effect.catchTag("TaskCopyRefused", (refusal) =>
        Effect.fail(providerFailure("materialization_failed", refusal.message)),
      ),
    )
    const leftOut = input.leftOutOfCheckout ?? []
    const heldAside = input.heldAside?.mountPath
    if (heldAside === undefined)
      return yield* Effect.fail(
        providerFailure(
          "materialization_failed",
          "No folder to hold folders aside in was granted, so nothing was brought into the Task's copy.",
        ),
      )
    for (const folderPath of input.folders) {
      const kind = yield* gitText({
        args: ["--git-dir", source, "cat-file", "-t", `${base}:${folderPath}`],
      }).pipe(Effect.orElseSucceed(() => ""))
      const placed =
        kind === "tree"
          ? bringIntoCopy({
              heldAside,
              copyRoot: copy,
              taskFolder: input.taskFolder,
              copyId: input.copyId,
              folder: folderPath,
              fill: (staged) =>
                exportGitFolder({
                  git: gitText,
                  gitDir: source,
                  commit: base,
                  folderPath,
                  leftOut,
                  staged,
                }),
            })
          : removeFromCopy({
              heldAside,
              copyRoot: copy,
              taskFolder: input.taskFolder,
              copyId: input.copyId,
              folder: folderPath,
            })
      yield* placed.pipe(
        Effect.catchTag("CopyTreeRefused", (cause: CopyTreeRefused) =>
          Effect.fail(providerFailure("materialization_failed", cause.message)),
        ),
      )
    }
    const copyAt = yield* checkedCopyRoot({
      heldAside,
      copyRoot: copy,
      taskFolder: input.taskFolder,
    })
    if (copyAt === null)
      return yield* Effect.fail(
        providerFailure(
          "materialization_failed",
          `The Task's copy is not at ${copy} as Outer made it, or a part of that path is a link, so its Jujutsu sparse patterns were not changed.`,
        ),
      )
    const held = yield* sparsePatterns(copyAt, person)
    const included = yield* sparseIncludes(copyAt, leftOut)
    const patterns = [
      ...new Set([
        ...held.filter(
          (pattern) => pattern !== "" && !insideAny(leftOut, pattern),
        ),
        ...included,
      ]),
    ].sort()
    yield* jujutsuInCopy(
      copyAt,
      leftOut.length === 0
        ? ["sparse", "reset"]
        : [
            "sparse",
            "set",
            "--clear",
            ...patterns.map((pattern) => `--add=${pattern}`),
          ],
      person,
    )
    if (yield* fileSystem.exists(path.join(copyAt, ".git")))
      yield* copyGitIndexWithout({
        copy: copyAt,
        custody: input.custody.mountPath,
        leftOut,
      })
    return { widened: true }
  }).pipe(Effect.scoped)
}

function jujutsuVersionEditCopy(input: JujutsuEditCopyInput) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const { commitId } = yield* decodeProviderRef(input.version.providerRef)
    const staging = input.staging.mountPath
    for (const place of [staging, input.target.mountPath])
      yield* fileSystem.remove(place, { recursive: true, force: true })
    yield* fileSystem.makeDirectory(staging, { recursive: true })
    const gitDir = yield* privateGitRepository({
      git: gitText,
      source: gitPath(input.custody.mountPath),
      gitDir: path.join(staging, ".git"),
      hostedRemotesOnly: true,
    })
    yield* excludeUnlandedCopyIn(path.join(gitDir, "info", "exclude"))
    yield* gitText({
      args: ["--git-dir", gitDir, "config", "core.bare", "false"],
    })
    yield* gitText({
      cwd: staging,
      args: ["checkout", "--quiet", "--detach", commitId],
    })
    yield* textCommand({
      executable: "jj",
      untimed: true,
      cwd: staging,
      args: [
        ...commitsAs(input.author ?? OUTER_COMMIT_IDENTITY),
        "git",
        "init",
        "--colocate",
      ],
    })
    const leftOut = input.leftOutOfCheckout ?? []
    yield* sparseWithout({ copy: staging, leftOut })
    if (leftOut.length > 0) yield* gitIndexWithout(staging, leftOut)
    yield* fileSystem.rename(staging, input.target.mountPath)
    return {
      path: input.target.mountPath,
      baseVersion: { kind: "jj_commit", commitId },
      leftOutOfCheckout: leftOut,
    }
  })
}

const COPIED_METADATA = new Set(["working_copy", ".gitignore"])
const INDEX_SEGMENT_FORMAT = 6
const MOST_FILES_IN_A_STACK = 4096
const MOST_OPERATIONS_TO_WORKING_COPY = 64
const OPERATION_VIEW_FIELD = 1
const OPERATION_PARENT_FIELD = 2
const CHECKOUT_OPERATION_FIELD = 2

function lengthDelimitedFields(bytes: Uint8Array) {
  const fields: Array<{ readonly field: number; readonly value: string }> = []
  let at = 0
  const varint = () => {
    let value = 0
    let shift = 0
    while (at < bytes.length) {
      const byte = bytes[at]!
      at += 1
      value += (byte & 0x7f) * 2 ** shift
      if ((byte & 0x80) === 0) return value
      shift += 7
    }
    return value
  }
  while (at < bytes.length) {
    const tag = varint()
    const wire = tag % 8
    if (wire === 0) varint()
    else if (wire === 1) at += 8
    else if (wire === 5) at += 4
    else if (wire === 2) {
      const length = varint()
      fields.push({
        field: Math.floor(tag / 8),
        value: Buffer.from(bytes.subarray(at, at + length)).toString("hex"),
      })
      at += length
    } else return []
  }
  return fields
}

function stackedFiles(input: {
  readonly directory: string
  readonly newest: string
  readonly header: number
  readonly format?: number
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const names: Array<string> = []
    let name = input.newest
    while (name !== "") {
      if (names.length >= MOST_FILES_IN_A_STACK) return Option.none()
      const bytes = yield* fileSystem.readFile(path.join(input.directory, name))
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      )
      if (
        input.format !== undefined &&
        view.getUint32(0, true) !== input.format
      )
        return Option.none()
      const length = view.getUint32(input.header, true)
      if (length > 256) return Option.none()
      names.push(name)
      name = Buffer.from(
        bytes.subarray(input.header + 4, input.header + 4 + length),
      ).toString()
    }
    return Option.some(names)
  })
}

function operationsToWorkingCopy(input: {
  readonly operations: string
  readonly head: string
  readonly workingCopy: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const kept = new Map<string, string>()
    let name = input.head
    while (true) {
      if (kept.size >= MOST_OPERATIONS_TO_WORKING_COPY) return Option.none()
      const fields = lengthDelimitedFields(
        yield* fileSystem.readFile(path.join(input.operations, name)),
      )
      const view = fields.find((entry) => entry.field === OPERATION_VIEW_FIELD)
      if (view === undefined) return Option.none()
      kept.set(name, view.value)
      if (name === input.workingCopy) return Option.some(kept)
      const parents = fields.filter(
        (entry) => entry.field === OPERATION_PARENT_FIELD,
      )
      if (parents.length !== 1) return Option.none()
      name = parents[0]!.value
    }
  })
}

function filesOfRepositoryNow(input: {
  readonly source: string
  readonly workingCopy: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const at = (...parts: ReadonlyArray<string>) =>
      path.join(input.source, ...parts)
    const heads = yield* fileSystem.readDirectory(at("op_heads", "heads"))
    const checkoutOperation = lengthDelimitedFields(
      yield* fileSystem.readFile(input.workingCopy),
    ).find((entry) => entry.field === CHECKOUT_OPERATION_FIELD)
    if (heads.length !== 1 || checkoutOperation === undefined)
      return Option.none()
    const head = heads[0]!
    const operations = yield* operationsToWorkingCopy({
      operations: at("op_store", "operations"),
      head,
      workingCopy: checkoutOperation.value,
    })
    if (Option.isNone(operations)) return Option.none()
    const segment = (yield* fileSystem.readFileString(
      at("index", "operations", head),
    )).trim()
    const segments = yield* stackedFiles({
      directory: at("index", "segments"),
      newest: segment,
      header: 4,
      format: INDEX_SEGMENT_FORMAT,
    })
    const extraHeads = yield* fileSystem.readDirectory(
      at("store", "extra", "heads"),
    )
    const extraStacks = yield* Effect.forEach(extraHeads, (newest) =>
      stackedFiles({
        directory: at("store", "extra"),
        newest,
        header: 0,
      }),
    )
    if (Option.isNone(segments) || extraStacks.some(Option.isNone))
      return Option.none()
    const others = (
      directory: ReadonlyArray<string>,
      known: ReadonlySet<string>,
    ) =>
      fileSystem
        .readDirectory(at(...directory))
        .pipe(
          Effect.map((names) =>
            names
              .filter((name) => !known.has(name))
              .map((name) => path.join(...directory, name)),
          ),
        )
    return Option.some({
      folders: [
        "op_store/operations",
        "op_store/views",
        "index/operations",
        "index/op_links",
        "index/segments",
        "store/extra",
      ],
      files: [
        ...(yield* others([], new Set(["op_store", "index", "store"]))),
        ...(yield* others(["op_store"], new Set(["operations", "views"]))),
        ...(yield* others(
          ["index"],
          new Set(["operations", "op_links", "segments"]),
        )),
        ...(yield* others(["store"], new Set(["git", "extra"]))),
        ...[...operations.value].flatMap(([operation, view]) => [
          path.join("op_store", "operations", operation),
          path.join("op_store", "views", view),
        ]),
        path.join("index", "operations", head),
        path.join("index", "op_links", head),
        ...segments.value.map((name) => path.join("index", "segments", name)),
        path.join("store", "extra", "heads"),
        ...extraStacks.flatMap((stack) =>
          Option.isSome(stack)
            ? stack.value.map((name) => path.join("store", "extra", name))
            : [],
        ),
      ],
    })
  })
}

function cloneRepositoryForCopy(input: {
  readonly source: string
  readonly target: string
  readonly workingCopy: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const now = yield* filesOfRepositoryNow(input).pipe(
      Effect.orElseSucceed(() => Option.none()),
    )
    if (Option.isNone(now)) return yield* cloneTree(input.source, input.target)
    yield* Effect.forEach(
      now.value.folders,
      (folderPath) =>
        fileSystem.makeDirectory(path.join(input.target, folderPath), {
          recursive: true,
        }),
      { discard: true },
    )
    return yield* cloneFiles(
      [...new Set(now.value.files)].map((file) => ({
        from: path.join(input.source, file),
        to: path.join(input.target, file),
      })),
    )
  })
}

const COPY_START_REF = "refs/remotes/outer/start"

function startCopyAt(input: {
  readonly copy: string
  readonly gitDir: string
  readonly custody: string
  readonly commitId: string
}) {
  return Effect.gen(function* () {
    const inCopy = (args: ReadonlyArray<string>) =>
      textCommand({ executable: "jj", cwd: input.copy, args })
    const owners = yield* inCopy([
      "log",
      "-r",
      "@",
      "--no-graph",
      "-T",
      "commit_id",
    ])
    const known = yield* commandAnswer(
      commitIds(input.copy, `present(${input.commitId})`),
    )
    if (Option.isNone(known) || known.value.length === 0) {
      yield* fetchCommit({
        into: input.gitDir,
        from: input.custody,
        commitId: input.commitId,
        ref: COPY_START_REF,
      })
      yield* inCopy(["--ignore-working-copy", "git", "import"])
    }
    yield* inCopy(["new", input.commitId])
    yield* commandAnswer(
      inCopy([
        "abandon",
        "-r",
        `present(${owners}) & description(exact:"") ~ bookmarks() ~ ::@`,
      ]),
    )
  })
}

function jujutsuEditCopy(input: JujutsuEditCopyInput) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    if (input.folder === undefined) return yield* jujutsuVersionEditCopy(input)
    const folderPath = yield* ownerWorkingCopy(input)
    const root = yield* textCommand({
      executable: "jj",
      cwd: folderPath,
      args: ["--ignore-working-copy", "root"],
    })
    const ownerMarker = path.join(root, ".jj", "repo")
    const ownerRepository =
      (yield* fileSystem.stat(ownerMarker)).type === "File"
        ? path.resolve(
            root,
            ".jj",
            (yield* fileSystem.readFileString(ownerMarker)).trim(),
          )
        : ownerMarker
    const sourceGit = yield* workspaceGitDir(root)
    const staging = input.staging.mountPath
    for (const place of [staging, input.target.mountPath])
      yield* fileSystem.remove(place, { recursive: true, force: true })
    const scratchIndex = `${staging}.tracked-index`
    const ownerGit = ["--git-dir", sourceGit, "--work-tree", root]
    const scratchEnv = { GIT_INDEX_FILE: scratchIndex }
    yield* gitText({
      cwd: root,
      env: scratchEnv,
      args: [
        ...ownerGit,
        "read-tree",
        yield* textCommand({
          executable: "jj",
          cwd: root,
          args: [
            "--ignore-working-copy",
            "log",
            "-r",
            "@",
            "--no-graph",
            "-T",
            "commit_id",
          ],
        }),
      ],
    })
    const leftOut = yield* leftOutOfEditCopy({
      git: gitText,
      folder: root,
      repository: ownerGit,
      env: scratchEnv,
    }).pipe(
      Effect.ensuring(
        fileSystem.remove(scratchIndex, { force: true }).pipe(Effect.ignore),
      ),
    )
    yield* showingLife(
      gitText,
      cloneTree(root, staging, [".jj", ".git", ...leftOut]),
    )
    const metadata = path.join(staging, ".jj")
    const ownerMetadata = yield* fileSystem.realPath(path.join(root, ".jj"))
    yield* cloneTree(
      ownerMetadata,
      metadata,
      (yield* fileSystem.readDirectory(ownerMetadata)).filter(
        (name) => !COPIED_METADATA.has(name),
      ),
    )
    const repository = path.join(metadata, "repo")
    yield* cloneRepositoryForCopy({
      source: yield* fileSystem.realPath(ownerRepository),
      target: repository,
      workingCopy: path.join(ownerMetadata, "working_copy", "checkout"),
    })
    const store = path.join(repository, "store")
    yield* fileSystem.remove(path.join(store, "git"), {
      recursive: true,
      force: true,
    })
    const colocated =
      (yield* fileSystem.realPath(sourceGit)) ===
      (yield* fileSystem
        .realPath(path.join(root, ".git"))
        .pipe(Effect.orElseSucceed(() => "")))
    const gitDir = colocated
      ? path.join(staging, ".git")
      : path.join(store, "git")
    yield* privateGitRepository({ git: gitText, source: sourceGit, gitDir })
    yield* excludeUnlandedCopyIn(path.join(gitDir, "info", "exclude"))
    if (colocated)
      yield* gitText({
        args: ["--git-dir", gitDir, "config", "core.bare", "false"],
      })
    yield* fileSystem.writeFileString(
      path.join(store, "git_target"),
      path.relative(store, gitDir),
    )
    const checkoutLeftOut = input.leftOutOfCheckout ?? []
    yield* sparseWithout({ copy: staging, leftOut: checkoutLeftOut })
    if (input.startsAtVersion === true) {
      const { commitId } = yield* decodeProviderRef(input.version.providerRef)
      yield* startCopyAt({
        copy: staging,
        gitDir,
        custody: gitPath(input.custody.mountPath),
        commitId,
      })
      if (colocated && checkoutLeftOut.length > 0)
        yield* gitIndexWithout(staging, checkoutLeftOut)
      yield* fileSystem.rename(staging, input.target.mountPath)
      return {
        path: input.target.mountPath,
        baseVersion: { kind: "jj_commit", commitId },
        leftOutOfCheckout: checkoutLeftOut,
      }
    }
    const [onlyParent = "", ...others] = (yield* textCommand({
      executable: "jj",
      cwd: staging,
      args: [
        "log",
        "-r",
        "@",
        "--no-graph",
        "-T",
        'if(empty, parents.map(|parent| parent.commit_id()).join(" "))',
      ],
    })).split(" ")
    const unedited = isCommitId(onlyParent) && others.length === 0
    yield* textCommand({
      executable: "jj",
      cwd: staging,
      args: unedited
        ? [
            ...commitsAs(input.author ?? OUTER_COMMIT_IDENTITY),
            "new",
            onlyParent,
          ]
        : [
            ...commitsAs(input.committer),
            "describe",
            "-m",
            EDIT_COPY_BASE_DESCRIPTION,
          ],
    })
    if (!unedited)
      yield* textCommand({
        executable: "jj",
        cwd: staging,
        args: [...commitsAs(input.author ?? OUTER_COMMIT_IDENTITY), "new"],
      })
    if (colocated && checkoutLeftOut.length > 0)
      yield* gitIndexWithout(staging, checkoutLeftOut)
    const base = unedited
      ? onlyParent
      : yield* textCommand({
          executable: "jj",
          cwd: staging,
          args: ["log", "-r", "@-", "--no-graph", "-T", "commit_id"],
        })
    yield* fileSystem.rename(staging, input.target.mountPath)
    return {
      path: input.target.mountPath,
      baseVersion: { kind: "jj_commit", commitId: base },
      leftOutOfCheckout: checkoutLeftOut,
    }
  })
}

type JujutsuReleaseReadViewsInput = Parameters<
  NonNullable<RuntimeFolderKindProviderServiceApi["releaseReadViews"]>
>[0]

function jujutsuReleaseReadViews(input: JujutsuReleaseReadViewsInput) {
  return Effect.gen(function* () {
    const path = yield* Path
    return yield* releaseVersionsOnDisk({
      versions: path.join(input.custody.mountPath, "versions"),
      held: input.held,
    })
  })
}

type JujutsuReleaseEditCopyInput = Parameters<
  NonNullable<RuntimeFolderKindProviderServiceApi["releaseEditCopy"]>
>[0]

function jujutsuReleaseEditCopy(input: JujutsuReleaseEditCopyInput) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    yield* fileSystem.remove(input.target.mountPath, {
      recursive: true,
      force: true,
    })
    return { released: true }
  })
}

const JujutsuCopyBaseDetailsSchema = Schema.Struct({
  base: JujutsuCommitIdSchema,
  ...CarriedRefsSchema.fields,
})
const decodeCopyBaseDetails = Schema.decodeUnknownOption(
  JujutsuCopyBaseDetailsSchema,
)

type JujutsuResumeEditCopyInput = Parameters<
  NonNullable<RuntimeFolderKindProviderServiceApi["resumeEditCopy"]>
>[0]

function jujutsuResumeEditCopy(input: JujutsuResumeEditCopyInput) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const custody = gitPath(input.custody.mountPath)
    const sealed = (yield* decodeProviderRef(input.sealed.providerRef)).commitId
    const details = decodeCopyBaseDetails(
      input.sealed.providerAttestation.details,
    )
    if (Option.isNone(details))
      return {
        outcome: "unsupported" as const,
        message:
          "The sealed version does not say which commit its copy was based on.",
      }
    const base = details.value.base
    for (const commit of [base, sealed])
      if (!(yield* gitCommitPresent(custody, commit)))
        return {
          outcome: "unsupported" as const,
          message: `This computer does not hold commit ${commit} of the Task's copy.`,
        }
    const staging = input.staging.mountPath
    for (const place of [staging, input.target.mountPath])
      yield* fileSystem.remove(place, { recursive: true, force: true })
    yield* fileSystem.makeDirectory(staging, { recursive: true })
    const gitDir = yield* privateGitRepository({
      git: gitText,
      source: custody,
      gitDir: path.join(staging, ".git"),
      hostedRemotesOnly: true,
    })
    yield* excludeUnlandedCopyIn(path.join(gitDir, "info", "exclude"))
    yield* gitText({
      args: ["--git-dir", gitDir, "config", "core.bare", "false"],
    })
    yield* gitText({
      cwd: staging,
      args: ["checkout", "--quiet", "--detach", sealed],
    })
    for (const { commit, ref } of carriedRefUpdates(details.value.refs))
      if (yield* gitCommitPresent(custody, commit))
        yield* gitText({ cwd: staging, args: ["update-ref", ref, commit] })
    yield* textCommand({
      executable: "jj",
      untimed: true,
      cwd: staging,
      args: ["git", "init", "--colocate"],
    })
    yield* textCommand({
      executable: "jj",
      cwd: staging,
      args: ["--ignore-immutable", "edit", sealed],
    })
    const leftOut = input.leftOutOfCheckout ?? []
    yield* sparseWithout({ copy: staging, leftOut })
    if (leftOut.length > 0) yield* gitIndexWithout(staging, leftOut)
    yield* fileSystem.rename(staging, input.target.mountPath)
    return {
      outcome: "made" as const,
      path: input.target.mountPath,
      baseVersion: { kind: "jj_commit", commitId: base },
      leftOutOfCheckout: leftOut,
    }
  })
}

type JujutsuRebaseEditCopyInput = Parameters<
  NonNullable<RuntimeFolderKindProviderServiceApi["rebaseEditCopy"]>
>[0]

const FETCHED_REMOTE = "outer"
const MOVED_BASE_NAME = "base"
const OWN_JUJUTSU_COMMITS =
  "The copy holds changes of its own below its working-copy change, on an older version of the folder."

function gitBlobBytes(args: ReadonlyArray<string>) {
  return command({ executable: "git", args })
}

function importedIntoCopy(copy: string, person: PersonCopySettings) {
  return jujutsuInCopy(
    copy,
    [
      "--config",
      "git.abandon-unreachable-commits=false",
      "--config",
      "git.auto-local-bookmark=false",
      "git",
      "import",
    ],
    person,
  )
}

function knownInCopy(copy: string, commit: string, person: PersonCopySettings) {
  return jujutsuInCopy(
    copy,
    [
      "--ignore-working-copy",
      "log",
      "-r",
      `present(${commit})`,
      "--no-graph",
      "-T",
      "commit_id",
    ],
    person,
  ).pipe(Effect.map((found) => found === commit))
}

function jujutsuCopyStanding(input: {
  readonly repository: TaskCopyRepository
  readonly custody: string
  readonly parents: ReadonlyArray<string>
  readonly base: string
  readonly version: string
  readonly target: string
}) {
  return Effect.gen(function* () {
    if (input.parents.every((id) => id === input.base || id === input.version))
      return "movable" as const
    return yield* withCopyLens(
      {
        copy: input.repository,
        custody: input.custody,
        stores: [`${gitPath(input.custody)}/objects`],
      },
      (lens) =>
        Effect.gen(function* () {
          const reaches = (ancestor: string, descendant: string) =>
            ancestor === descendant
              ? Effect.succeed(true)
              : gitText(
                  inCopyLens(lens, {
                    args: ["merge-base", "--is-ancestor", ancestor, descendant],
                  }),
                ).pipe(
                  Effect.as(true),
                  Effect.catch(unlessCommandDidNotRun(false)),
                )
          const reached = yield* Effect.forEach(input.parents, (parent) =>
            reaches(input.target, parent),
          )
          if (
            reached.includes(true) &&
            (input.target === input.base ||
              !(yield* reaches(input.target, input.base)))
          )
            return "holds" as const
          const landed = yield* Effect.forEach(input.parents, (parent) =>
            parent === input.base
              ? Effect.succeed(true)
              : reaches(parent, input.target),
          )
          return landed.every((held) => held)
            ? ("movable" as const)
            : ("own_commits" as const)
        }),
    )
  })
}

function jujutsuMovedBase(input: {
  readonly custody: string
  readonly repository: TaskCopyRepository
  readonly base: string
  readonly version: string
  readonly target: string
}) {
  return Effect.gen(function* () {
    const gitDir = gitPath(input.custody)
    yield* withCopyLens(
      { copy: input.repository, custody: input.custody },
      (lens) =>
        transferredIntoCustody({
          lens,
          custody: gitDir,
          scratch: input.custody,
          commits: [input.base],
          held: [input.base, input.version],
          git: (asked) => gitText(asked),
        }),
    )
    const tree = yield* carriedBaseTree({
      git: (asked) => gitText(asked),
      gitBytes: gitBlobBytes,
      gitDir,
      scratch: input.custody,
      from: input.version,
      to: input.target,
      base: input.base,
    })
    const targetTree = yield* gitText({
      args: ["--git-dir", gitDir, "rev-parse", `${input.target}^{tree}`],
    })
    return tree === targetTree
      ? input.target
      : yield* gitText({
          env: JUJUTSU_SEAL_IDENTITY,
          args: [
            "--git-dir",
            gitDir,
            "commit-tree",
            tree,
            "-p",
            input.target,
            "-m",
            EDIT_COPY_BASE_DESCRIPTION,
          ],
        })
  })
}

function commitInCopy(input: {
  readonly repository: TaskCopyRepository
  readonly custody: string
  readonly commit: string
  readonly base: string
}) {
  return withCopyLens(
    { copy: input.repository, custody: input.custody },
    (lens) =>
      commandAnswer(
        gitText(
          inCopyLens(lens, {
            args: ["cat-file", "-e", `${input.commit}^{commit}`],
          }),
        ),
      ).pipe(
        Effect.flatMap((held) =>
          Option.isSome(held)
            ? Effect.void
            : packedIntoTaskCopy({
                copy: input.repository,
                lens,
                gitDir: gitPath(input.custody),
                want: [input.commit],
                have: [input.base],
                git: (asked) => gitText(asked),
              }),
        ),
      ),
  )
}

function heldAsBase(input: {
  readonly copy: string
  readonly repository: TaskCopyRepository
  readonly custody: string
  readonly before: string
  readonly base: string
  readonly leftOut: ReadonlyArray<string>
  readonly person: PersonCopySettings
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const now = yield* copyState(input.copy, input.person)
    const named = (lens: CopyLens, filter: string, from: string, to: string) =>
      gitText(
        inCopyLens(lens, {
          args: [
            "diff-tree",
            "-r",
            "-z",
            "--name-only",
            "--no-renames",
            `--diff-filter=${filter}`,
            from,
            to,
          ],
        }),
      ).pipe(
        Effect.map((listed) =>
          listed.split("\0").filter((name) => name !== ""),
        ),
      )
    const [missing, added] = yield* withCopyLens(
      { copy: input.repository, custody: input.custody },
      (lens) =>
        Effect.all([
          named(lens, "D", input.base, now.commit),
          named(lens, "A", input.before, input.base),
        ]),
    )
    const brought = new Set(added)
    const untracked = yield* Effect.filter(
      missing.filter((name) => brought.has(name)),
      (name) =>
        fileSystem.stat(path.join(input.copy, ...name.split("/"))).pipe(
          Effect.map((info) => info.type === "File"),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 8 },
    )
    const asBased = [
      ...input.leftOut.map((folder) => `root:${JSON.stringify(folder)}`),
      ...untracked.map((name) => `root-file:${JSON.stringify(name)}`),
    ]
    for (let at = 0; at < asBased.length; at += TRACKED_AT_ONCE)
      yield* jujutsuInCopy(
        input.copy,
        [
          "restore",
          "--from",
          input.base,
          "--into",
          "@",
          ...asBased.slice(at, at + TRACKED_AT_ONCE),
        ],
        input.person,
      )
    return yield* Effect.void
  })
}

const TRACKED_AT_ONCE = 500

function jujutsuMoveBase(input: {
  readonly copy: string
  readonly custody: string
  readonly repository: TaskCopyRepository
  readonly base: string
  readonly version: string
  readonly target: string
  readonly leftOut: ReadonlyArray<string>
  readonly person: PersonCopySettings
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const { copy, custody, person, repository } = input
    const moved = yield* jujutsuMovedBase(input)
    yield* commitInCopy({
      repository,
      custody,
      commit: moved,
      base: input.base,
    })
    const baseRef = fetchedRef(MOVED_BASE_NAME)
    if (!(yield* knownInCopy(copy, moved, person))) {
      yield* refPlacedInTaskCopy({
        copy: repository,
        ref: baseRef,
        commit: moved,
      })
      yield* importedIntoCopy(copy, person)
    } else if (
      moved === input.target &&
      (yield* fetchedRefRemoved(repository, MOVED_BASE_NAME))
    )
      yield* importedIntoCopy(copy, person)
    const before = yield* copyState(copy, person)
    yield* jujutsuInCopy(
      copy,
      ["--ignore-working-copy", "rebase", "-s", "@", "-d", moved],
      person,
    )
    yield* jujutsuInCopy(
      copy,
      [
        "--ignore-working-copy",
        "restore",
        "--from",
        before.commit,
        "--into",
        "@",
      ],
      person,
    )
    yield* heldAsBase({
      copy,
      repository,
      custody,
      before: input.base,
      base: moved,
      leftOut: input.leftOut,
      person,
    })
    yield* jujutsuInCopy(
      copy,
      [
        "--ignore-working-copy",
        "abandon",
        "-r",
        `(present(${input.base}) & heads(all()) & mutable() & (description(exact:${JSON.stringify(`${EDIT_COPY_BASE_DESCRIPTION}\n`)}) | description(exact:${JSON.stringify(`${MERGED_BEFORE_DESCRIPTION}\n`)}))) ~ bookmarks()`,
      ],
      person,
    ).pipe(Effect.catch(unlessCommandDidNotRun("")))
    if (
      input.leftOut.length > 0 &&
      (yield* fileSystem.exists(path.join(copy, ".git")))
    )
      yield* copyGitIndexWithout({ copy, custody, leftOut: input.leftOut })
    const after = yield* copyState(copy, person)
    if (after.parents.length !== 1 || after.parents[0] !== moved)
      return yield* Effect.fail(
        providerFailure(
          "provider_failed",
          "Jujutsu did not move the copy's working-copy change onto the pulled version.",
        ),
      )
    return moved
  })
}

function looseLandedAs(custody: string, sealed: string) {
  return Effect.gen(function* () {
    const gitDir = gitPath(custody)
    const landed = yield* commandAnswer(
      gitText({
        args: [
          "--git-dir",
          gitDir,
          "rev-parse",
          "--verify",
          "--quiet",
          `${landedLooseRef(sealed)}^{commit}`,
        ],
      }),
    )
    if (Option.isNone(landed))
      return yield* looseLandedInVersions(gitDir, sealed)
    const [landedTree = "", sealedTree] = (yield* gitText({
      args: [
        "--git-dir",
        gitDir,
        "rev-parse",
        `${landed.value}^{tree}`,
        `${sealed}^{tree}`,
      ],
    })).split("\n")
    return landedTree === sealedTree ? landed : Option.none<string>()
  })
}

const LANDED_VERSIONS_SEARCHED = 400

function looseLandedInVersions(gitDir: string, sealed: string) {
  return Effect.gen(function* () {
    const [sealedTree = "", ...sealedParents] = (yield* gitText({
      args: ["--git-dir", gitDir, "log", "-1", "--format=%T %P", sealed],
    }))
      .trim()
      .split(" ")
    if (sealedParents.length === 0) return Option.none<string>()
    const listed = yield* commandAnswer(
      gitText({
        args: [
          "--git-dir",
          gitDir,
          "log",
          `--max-count=${LANDED_VERSIONS_SEARCHED}`,
          "--format=%H %T %P",
          "--glob=refs/outer/versions/*",
        ],
      }),
    )
    if (Option.isNone(listed)) return Option.none<string>()
    const found = listed.value.split("\n").flatMap((line) => {
      const [commit = "", tree = "", ...parents] = line.trim().split(" ")
      return commit !== sealed &&
        tree === sealedTree &&
        parents.join(" ") === sealedParents.join(" ")
        ? [commit]
        : []
    })[0]
    if (found === undefined) return Option.none<string>()
    yield* writeLooseRef(gitDir, landedLooseRef(sealed), found)
    return Option.some(found)
  })
}

function jujutsuRebaseEditCopy(input: JujutsuRebaseEditCopyInput) {
  return Effect.gen(function* () {
    const copy = input.copy.mountPath
    const custody = input.custody.mountPath
    const person = yield* copySettings({
      custody,
      copy,
      committer: input.committer,
    })
    const basedOn = (commitId: string) => ({
      kind: "jj_commit" as const,
      commitId,
    })
    const base = (yield* decodeProviderRef(input.baseVersion)).commitId
    const version = (yield* decodeProviderRef(input.base.providerRef)).commitId
    const target = (yield* decodeProviderRef(input.version.providerRef))
      .commitId
    const state = yield* copyState(copy, person)
    const upon =
      state.empty && state.parents.length === 1 && state.parents[0] === target
    if (state.commit === target && input.probe !== true) {
      const merged =
        !state.described && (!state.empty || state.parents.length > 1)
      const landed = merged
        ? yield* looseLandedAs(custody, target)
        : Option.none<string>()
      if (Option.isSome(landed))
        return {
          outcome: "rebased" as const,
          baseVersion: basedOn(
            yield* jujutsuMoveBase({
              copy,
              custody,
              repository: yield* taskCopyJujutsu(copy),
              base,
              version,
              target: landed.value,
              leftOut: input.leftOutOfCheckout ?? [],
              person,
            }),
          ),
        }
      if (merged)
        yield* jujutsuInCopy(
          copy,
          ["describe", "-m", MERGED_BEFORE_DESCRIPTION],
          person,
        )
      yield* jujutsuInCopy(
        copy,
        [...commitsAs(input.author ?? OUTER_COMMIT_IDENTITY), "new"],
        person,
      )
      const [held = target] = merged
        ? (yield* copyState(copy, person)).parents
        : []
      return { outcome: "rebased" as const, baseVersion: basedOn(held) }
    }
    if (upon || state.commit === target)
      return {
        outcome: "rebased" as const,
        baseVersion: basedOn(target),
        ...(input.probe === true ? { holds: true } : {}),
      }
    const repository = yield* taskCopyJujutsu(copy)
    const standing = yield* jujutsuCopyStanding({
      repository,
      custody,
      parents: state.parents,
      base,
      version,
      target,
    })
    if (standing === "own_commits")
      return {
        outcome:
          input.probe === true ? ("own_commits" as const) : ("kept" as const),
        message: OWN_JUJUTSU_COMMITS,
      }
    if (standing === "holds")
      return {
        outcome: "rebased" as const,
        baseVersion: basedOn(target),
        ...(input.probe === true ? { holds: true } : {}),
      }
    if (input.probe === true)
      return {
        outcome: "rebased" as const,
        baseVersion: basedOn(target),
        replaces: [
          ".jj/repo/op_heads",
          ".jj/working_copy",
          ...["HEAD", "index", "packed-refs", "refs/heads"].map(
            (file) => `${repository.gitPath}/${file}`,
          ),
        ],
      }
    return {
      outcome: "rebased" as const,
      baseVersion: basedOn(
        yield* jujutsuMoveBase({
          copy,
          custody,
          repository,
          base,
          version,
          target,
          leftOut: input.leftOutOfCheckout ?? [],
          person,
        }),
      ),
    }
  })
}

function jujutsuFetchIntoCopy(input: {
  readonly copy: string
  readonly custody: string
  readonly base: string
  readonly commit: string
  readonly name: string
}) {
  return Effect.gen(function* () {
    const { commit, copy, custody } = input
    const gitDir = gitPath(custody)
    const person = yield* personSettings(custody)
    const repository = yield* taskCopyJujutsu(copy)
    yield* commitInCopy({ repository, custody, commit, base: input.base })
    const placed = yield* refPlacedInTaskCopy({
      copy: repository,
      ref: fetchedRef(input.name),
      commit,
    })
    if (placed) yield* importedIntoCopy(copy, person)
    const forkedAt = yield* commandAnswer(
      gitText({
        args: ["--git-dir", gitDir, "merge-base", input.base, commit],
      }),
    )
    return {
      outcome: "fetched" as const,
      revision: commit,
      named: `${input.name}@${FETCHED_REMOTE}`,
      paths: Option.isNone(forkedAt)
        ? []
        : yield* namesChangedBetween({
            git: (asked) => gitText(asked),
            gitDir,
            from: forkedAt.value,
            to: commit,
          }),
    }
  })
}

type JujutsuResetEditCopyInput = Parameters<
  NonNullable<RuntimeFolderKindProviderServiceApi["resetEditCopy"]>
>[0]

function jujutsuResetEditCopy(input: JujutsuResetEditCopyInput) {
  return Effect.gen(function* () {
    const copy = input.copy.mountPath
    const person = yield* personSettings(input.custody.mountPath)
    const base = (yield* decodeProviderRef(input.baseVersion)).commitId
    const state = yield* copyState(copy, person)
    if (
      !state.empty ||
      state.described ||
      state.parents.length !== 1 ||
      state.parents[0] !== base
    )
      yield* jujutsuInCopy(copy, ["new", base], person)
    return { reset: true }
  })
}

type JujutsuSealInput = Parameters<
  RuntimeFolderKindProviderServiceApi["seal"]
>[0]

const JUJUTSU_SEAL_IDENTITY = {
  GIT_AUTHOR_NAME: "Outer",
  GIT_AUTHOR_EMAIL: "receipts@outer.local",
  GIT_COMMITTER_NAME: "Outer",
  GIT_COMMITTER_EMAIL: "receipts@outer.local",
}

type SealedSource = {
  readonly from: string
  readonly to: string
  readonly leaveOut: ReadonlyArray<string>
  readonly version: string | null
  readonly tree: string
  readonly added: ReadonlyArray<string> | null
  readonly objects: ReadonlyArray<string>
  readonly carries?:
    | {
        readonly parents: ReadonlyArray<string>
        readonly rewrites: boolean
      }
    | undefined
  readonly history?:
    | {
        readonly scan: CarriedHistoryScan
        readonly reason: FolderSettlementHeldBackReason | null
        readonly landsAs: CarriedHistoryLanding | null
      }
    | undefined
  readonly landing?: string | undefined
}

const sealedSources = new Map<string, SealedSource>()

function landedHistory(input: {
  readonly gitDir: string
  readonly source: Parameters<typeof sealedSources.set>[1]
  readonly heads: ReadonlyArray<string>
  readonly rewritten: ReadonlyMap<string, string>
  readonly canonical: string
  readonly final: string
}) {
  return Effect.gen(function* () {
    const { history } = input.source
    if (history === undefined || input.rewritten.size === 0) return history
    return {
      ...history,
      scan: yield* carriedHistoryScan({
        git: custodyGit(input.gitDir),
        heads: input.heads,
        excluded: [input.canonical],
        base: input.source.from,
        final: input.final,
        leftOut: input.source.leaveOut,
      }),
    }
  })
}

function custodyGit(gitDir: string) {
  return (args: ReadonlyArray<string>, stdin?: Uint8Array) =>
    textCommand({
      executable: "git",
      args: ["--git-dir", gitDir, ...args],
      ...(stdin === undefined ? {} : { stdin }),
    })
}

function changeSetWithHistory(input: {
  readonly read: FolderSettlementChangeSet
  readonly source: SealedSource | undefined
  readonly custody: string
  readonly maxBytes: number
}) {
  return Effect.gen(function* () {
    const { read, source } = input
    const recorded = source?.history
    if (recorded === undefined || source === undefined) return read
    if (recorded.landsAs === null)
      return {
        ...read,
        history: heldBackHistory({
          ...recorded.scan,
          reason: recorded.reason ?? heldBackReason(recorded.scan),
        }),
      }
    const git = custodyGit(gitPath(input.custody))
    const landing =
      source.landing === undefined
        ? undefined
        : {
            commit: source.landing,
            subject: yield* git([
              "--no-replace-objects",
              "log",
              "-1",
              "--format=%s",
              source.landing,
            ]),
          }
    return {
      ...read,
      history: yield* carriedHistory({
        git,
        scan: recorded.scan,
        base: source.from,
        landsAs: recorded.landsAs,
        maxBytes: Math.floor(input.maxBytes / 2),
        fullBytesLeft: historyBytesLeft(read),
        ...(landing === undefined ? {} : { landing }),
      }),
    }
  })
}

function publishedUnderWorkingCopy(input: {
  readonly folderPath: string
  readonly target: string
  readonly bookmarks: ReadonlyArray<{
    readonly name: string
    readonly commit: string
  }>
}) {
  const under = `In ${input.folderPath} it sits under the person's working copy, which moved onto it keeping its edits`
  const [first] = input.bookmarks
  if (first === undefined) return `${under}.`
  const at = input.bookmarks
    .map((bookmark) => `${bookmark.name} at ${bookmark.commit.slice(0, 12)}`)
    .join(", ")
  return `${under}. No bookmark moved, as jj leaves bookmarks where they are: ${input.bookmarks.length === 1 ? "the nearest below it is" : "the nearest below it are"} ${at}. \`jj bookmark set ${first.name} -r ${input.target.slice(0, 12)}\` in ${input.folderPath} moves ${first.name} to the change, and a checkout with options {"branch": "${first.name}"} lands a later merge on it.`
}

function notesOf(notes: ReadonlyArray<string | undefined>) {
  const said = notes.filter((note) => note !== undefined)
  return said.length === 0 ? undefined : said.join(" ")
}

function landingNote(input: {
  readonly landed: "nothing" | "commits_as_made" | "commit"
  readonly described: boolean
}) {
  const unused = input.described ? " The message was not used." : ""
  if (input.landed === "nothing")
    return `Nothing landed: the folder already holds everything these changes hold.${unused}`
  if (input.landed === "commits_as_made" && input.described)
    return `The commits landed as they were made and hold everything, so no commit was added for the message.${unused}`
  return undefined
}

const SealCarriedDetailsSchema = Schema.Struct({ carried: Schema.String })
const SealTitleDetailsSchema = Schema.Struct({ title: Schema.NonEmptyString })

function landedEditsTitle(input: {
  readonly operationId: string
  readonly proposal: SpaceFolderVersionRef
}) {
  return Option.match(
    Schema.decodeUnknownOption(SealTitleDetailsSchema)(
      input.proposal.providerAttestation.details,
    ),
    {
      onNone: () => `Integrate ${input.operationId}`,
      onSome: ({ title }) => title,
    },
  )
}

function landedTitle(input: {
  readonly gitDir: string
  readonly commit: string
  readonly operationId: string
  readonly proposal: SpaceFolderVersionRef
}) {
  const recorded = Schema.decodeUnknownOption(SealTitleDetailsSchema)(
    input.proposal.providerAttestation.details,
  )
  if (Option.isSome(recorded)) return Effect.succeed(recorded.value.title)
  return gitText({
    args: ["--git-dir", input.gitDir, "log", "-1", "--format=%B", input.commit],
  }).pipe(
    Effect.map((message) =>
      message === "" ? `Integrate ${input.operationId}` : message,
    ),
    Effect.orElseSucceed(() => `Integrate ${input.operationId}`),
  )
}

function holdsOwnersEdits(input: {
  readonly gitDir: string
  readonly line: ReadonlyArray<string>
  readonly canonical: string
}) {
  return Effect.gen(function* () {
    if (input.line.length === 0) return false
    const git = custodyGit(input.gitDir)
    const bases = (yield* git([
      "--no-replace-objects",
      "log",
      "--format=%T %P",
      "--fixed-strings",
      `--grep=${EDIT_COPY_BASE_DESCRIPTION}`,
      ...input.line,
      "--not",
      input.canonical,
    ]))
      .split("\n")
      .filter((line) => line !== "")
    const edited = yield* Effect.forEach(bases, (entry) => {
      const [tree = "", parent] = entry.split(" ")
      return parent === undefined
        ? Effect.succeed(true)
        : git(["--no-replace-objects", "rev-parse", `${parent}^{tree}`]).pipe(
            Effect.map((held) => held !== tree),
          )
    })
    return edited.includes(true)
  })
}

function carriedOnSeal(
  details: SpaceFolderVersionRef["providerAttestation"]["details"],
) {
  return Option.match(
    Schema.decodeUnknownOption(SealCarriedDetailsSchema)(details),
    {
      onNone: (): ReadonlyArray<string> => [],
      onSome: ({ carried }) =>
        carried.split(" ").filter((id) => isCommitId(id)),
    },
  )
}

function parentsPastCopyBase(input: {
  readonly git: typeof gitText
  readonly gitDir: string
  readonly parents: ReadonlyArray<string>
}) {
  const gitText = input.git
  return Effect.forEach(input.parents, (parent) =>
    Effect.gen(function* () {
      const inRepository = ["--git-dir", input.gitDir]
      const description = yield* gitText({
        args: [...inRepository, "log", "-1", "--format=%B", parent],
      })
      if (description.trim() !== EDIT_COPY_BASE_DESCRIPTION) return [parent]
      const [tree = "", ...below] = (yield* gitText({
        args: [...inRepository, "rev-parse", `${parent}^{tree}`, `${parent}^@`],
      })).split("\n")
      const belowTree =
        below.length === 1
          ? yield* gitText({
              args: [...inRepository, "rev-parse", `${below[0]!}^{tree}`],
            })
          : ""
      return belowTree === tree ? below : [parent]
    }),
  ).pipe(Effect.map((parents) => parents.flat()))
}

const STRAY_KEPT = 64

const decodeSealedAs = Schema.decodeUnknownOption(
  Schema.Struct({ sealedAs: Schema.String }),
)

const COMMIT_AGAIN =
  "Check out again with task_files checkout so your shell commits under it, then commit them again, such as with jj metaedit --update-author -r <commit> for each, and merge again."

type SealedCommitters = {
  sealedAs?: string
  pushed?: string
  stray?: string
}

function sealedCommitters(sealed: {
  readonly copy: TaskCopyRepository
  readonly lens: CopyLens
  readonly gitDir: string
  readonly heads: ReadonlyArray<string>
  readonly excluded: ReadonlyArray<string>
  readonly input: Pick<JujutsuSealInput, "committer" | "author" | "committers">
}) {
  return Effect.gen(function* () {
    const { input, heads, excluded } = sealed
    const made = madeAs(input)
    const details: SealedCommitters = {}
    if (made === undefined || input.committers === undefined) return details
    details.sealedAs = made
    if (heads.length === 0) return details
    const listed = yield* commandAnswer(
      textCommand(
        confinedToCopy(sealed.copy, {
          executable: "git" as const,
          args: [
            "-c",
            "core.hooksPath=/dev/null",
            "--git-dir",
            sealed.copy.gitDir,
            ...LIST_REMOTE_TIPS,
          ],
        }),
      ),
    )
    const pushed = yield* pushedCommits({
      git: (args, stdin) =>
        gitText(
          inCopyLens(sealed.lens, {
            args,
            ...(stdin === undefined ? {} : { stdin }),
          }),
        ),
      heads,
      excluded,
      remotes: remoteTips(Option.getOrElse(listed, () => "")),
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const stray = yield* strayCommits({
      git: custodyGit(sealed.gitDir),
      heads,
      excluded: [...excluded, ...pushed],
      committers: input.committers,
    })
    const pushedIds = keptIds(pushed)
    const strayIds = keptIds(stray.slice(-STRAY_KEPT).map((c) => c.commit))
    if (pushedIds !== undefined) details.pushed = pushedIds
    if (strayIds !== undefined) details.stray = strayIds
    return details
  })
}

function ownLanding(landing: {
  readonly gitDir: string
  readonly heads: ReadonlyArray<string>
  readonly original: string
  readonly canonical: string
  readonly details: SpaceFolderVersionRef["providerAttestation"]["details"]
  readonly integration: Pick<
    Parameters<
      NonNullable<RuntimeFolderKindProviderServiceApi["prepareIntegration"]>
    >[0],
    "committer" | "author" | "committers"
  >
}) {
  return Effect.gen(function* () {
    const { gitDir, heads, details, canonical } = landing
    const { committer, author, committers } = landing.integration
    const asMade = {
      refused: undefined,
      heads,
      rewritten: new Map<string, string>(),
      note: undefined,
    }
    if (
      heads.length === 0 ||
      committer === undefined ||
      author === undefined ||
      committers === undefined
    )
      return asMade
    const git = custodyGit(gitDir)
    const checked = Option.isSome(decodeSealedAs(details))
    const sealed = sealedIds(details)
    const kept = new Set(sealed.stray)
    const { pushed } = sealed
    const stray =
      checked && kept.size === 0
        ? []
        : (yield* strayCommits({
            git,
            heads,
            excluded: [landing.original, canonical, ...pushed],
            committers,
          })).filter(({ commit }) => !checked || kept.has(commit))
    if (stray.length > 0)
      return {
        ...asMade,
        refused: strayCommitsMessage({ stray, committer, again: COMMIT_AGAIN }),
      }
    const authored = yield* authoredCommits({
      git,
      gitBytes: (args, stdin) =>
        command({
          executable: "git",
          args: ["--git-dir", gitDir, ...args],
          stdin,
        }),
      objects: `${gitDir}/objects`,
      heads,
      canonical,
      pushed,
      author,
      committers,
    })
    return {
      refused: undefined,
      heads: authored.heads,
      rewritten: authored.rewritten,
      note: authoredNote({ rewritten: authored.fresh, author }),
    }
  })
}

function jujutsuSeal(input: JujutsuSealInput) {
  const folderPath = input.folder
  if (input.mergeFollows !== true || folderPath === undefined)
    return sealedCopy(input)
  return Effect.gen(function* () {
    const descriptor = yield* decodeDescriptor(input.context.descriptor)
    if (!("folder" in descriptor)) return yield* sealedCopy(input)
    const [sealed] = yield* Effect.all(
      [
        sealedCopy(input),
        snapshotForMerge(folderPath.mountPath, descriptor.folder.parent),
      ],
      { concurrency: 2 },
    )
    return sealed
  })
}

function leftOutKeptIn(input: {
  readonly gitDir: string
  readonly base: string
  readonly sealed: string
  readonly leftOut: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    if (input.leftOut.length === 0) return input.leftOut
    const objects = (yield* textCommand({
      executable: "git",
      args: [
        "--no-replace-objects",
        "--git-dir",
        input.gitDir,
        "cat-file",
        "--batch-check=%(objectname)",
      ],
      stdin: Buffer.from(
        input.leftOut
          .flatMap((folderPath) => [
            `${input.base}:${folderPath}`,
            `${input.sealed}:${folderPath}`,
          ])
          .map((line) => `${line}\n`)
          .join(""),
      ),
    }))
      .split("\n")
      .map((line) => (line.endsWith(" missing") ? "" : line))
    const changed = input.leftOut.filter(
      (_, index) => objects[index * 2] !== objects[index * 2 + 1],
    )
    if (changed.length > 0)
      return yield* Effect.fail(
        providerFailure(
          "settlement_conflict",
          `The copy changes ${changed.join(", ")}, which its checkout left out, so it is not sealed: a change made in the copy removed or changed ${changed.length === 1 ? "that folder" : "those folders"} without having ${changed.length === 1 ? "it" : "them"}. Bring ${changed.length === 1 ? "it" : "them"} in with task_files checkout first, or undo that change.`,
        ),
      )
    return changed
  })
}

function sealedCopy(input: JujutsuSealInput) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const copy = input.copy.mountPath
    const base = yield* decodeProviderRef(input.baseVersion)
    const person = yield* copySettings({
      custody: input.custody.mountPath,
      copy,
      committer: input.committer,
    })
    yield* sparseCovering(copy, input.leftOutOfCheckout ?? [], person)
    const state = yield* copyState(copy, person)
    const [onlyParent = ""] = state.parents
    const untrackedNote = yield* untrackedInCopy(copy, person, "sealed")
    const repository = yield* taskCopyJujutsu(copy)
    const lens = yield* openCopyLens({
      copy: repository,
      custody: input.custody.mountPath,
    })
    const gitDir = gitPath(input.custody.mountPath)
    const version = (yield* decodeProviderRef(input.base.providerRef)).commitId
    const ownCommits = !state.parents.every(
      (id) => id === base.commitId || id === version,
    )
    const ownLine =
      !ownCommits || (state.empty && state.parents.length > 1)
        ? undefined
        : state.empty
          ? onlyParent
          : state.described
            ? state.commit
            : undefined
    const current = ownLine ?? state.commit
    yield* transferredIntoCustody({
      lens,
      custody: gitDir,
      scratch: input.custody.mountPath,
      commits: [current, base.commitId],
      held: [base.commitId, version],
      git: (asked) => gitText(asked),
    }).pipe(
      Effect.catchTag("TaskCopyRefused", (refusal) =>
        Effect.fail(providerFailure("settlement_conflict", refusal.message)),
      ),
    )
    const read = yield* jujutsuCommitIn(gitText, gitDir, current)
    yield* assertJujutsuSettlementConflictFree(
      read.conflicted ? "true" : "false",
    )
    const currentParents = read.parents.join(" ")
    yield* leftOutKeptIn({
      gitDir,
      base: base.commitId,
      sealed: current,
      leftOut: input.leftOutOfCheckout ?? [],
    })
    const treeDiff = (to: string) =>
      gitText({
        args: ["--git-dir", gitDir, ...RAW_TREE_DIFF_ARGS, version, to],
      })
    const [checked, currentDiff] = yield* Effect.all(
      [
        textCommand({
          executable: "git",
          args: [
            "--no-replace-objects",
            "--git-dir",
            gitDir,
            "cat-file",
            "--batch-check=%(objectname)",
          ],
          stdin: Buffer.from(
            [
              `${current}^{tree}`,
              `${base.commitId}^{tree}`,
              `${version}^{tree}`,
              `${base.commitId}^`,
              ...input.leaveOut.map((path) => `${current}:${path}`),
            ]
              .map((line) => `${line}\n`)
              .join(""),
          ),
        }),
        treeDiff(current).pipe(Effect.option),
      ],
      { concurrency: 2 },
    )
    const [
      currentTree = "",
      baseTree = "",
      versionTree = "",
      baseParent = "",
      ...leftOut
    ] = checked.split("\n")
    const sealedTree = leftOut.every((line) => line.endsWith(" missing"))
      ? currentTree
      : yield* Effect.acquireUseRelease(
          fileSystem.makeTempDirectory({
            directory: input.custody.mountPath,
            prefix: "seal-",
          }),
          (scratch) =>
            treeWithout({
              git: gitText,
              gitDir,
              commit: current,
              scratch,
              leaveOut: input.leaveOut,
            }),
          (scratch) =>
            fileSystem.remove(scratch, { recursive: true }).pipe(Effect.ignore),
        )
    const sealed =
      sealedTree === currentTree
        ? current
        : yield* gitText({
            env: commitIdentityOr(JUJUTSU_SEAL_IDENTITY, input),
            args: [
              "--git-dir",
              gitDir,
              "commit-tree",
              sealedTree,
              ...read.parents.flatMap((parent) => ["-p", parent]),
              "-m",
              input.title,
            ],
          })
    const copyBaseCommit =
      currentParents === base.commitId &&
      base.commitId !== version &&
      baseParent === version &&
      baseTree === versionTree
        ? [base.commitId]
        : []
    const onVersion =
      sealed === current &&
      (currentParents === version ||
        (copyBaseCommit.length === 1 && !ownCommits))
    const diff = onVersion
      ? rawTreeDiff(
          Option.isSome(currentDiff)
            ? currentDiff.value
            : yield* treeDiff(sealed),
        )
      : null
    const landingObjects = diff === null ? [] : [sealedTree, ...diff.objects]
    const moved = sealed === current && ownCommits
    const landingParents = !moved
      ? []
      : ownLine !== undefined
        ? [ownLine]
        : yield* parentsPastCopyBase({
            git: gitText,
            gitDir,
            parents: state.parents,
          })
    const started =
      versionTree === baseTree && base.commitId !== version
        ? [version, base.commitId]
        : [version]
    const reachesStart = yield* Effect.forEach(
      landingParents.flatMap((parent) =>
        started.map((start) => ({ start, parent })),
      ),
      ({ start, parent }) => gitIsAncestor(gitDir, start, parent),
    )
    const scan = moved
      ? yield* carriedHistoryScan({
          git: custodyGit(gitDir),
          heads: landingParents,
          excluded: started,
          base: base.commitId,
          final: sealed,
          leftOut: [...input.leaveOut, ...(input.leftOutOfCheckout ?? [])],
        })
      : undefined
    const held =
      scan === undefined
        ? null
        : yield* carriedHistoryHeldBack({
            git: custodyGit(gitDir),
            scan,
            base: base.commitId,
          })
    const carries =
      scan !== undefined && held === null
        ? {
            parents: landingParents,
            rewrites: !reachesStart.includes(true),
          }
        : undefined
    yield* writeLooseRef(gitDir, `refs/outer/sealed/${sealed}`, sealed)
    sealedSources.set(sealed, {
      from: base.commitId,
      to: current,
      leaveOut: input.leaveOut,
      version:
        version === base.commitId || versionTree === baseTree ? version : null,
      tree: sealedTree,
      added: diff?.added ?? null,
      objects: landingObjects,
      carries,
      history:
        scan === undefined
          ? undefined
          : {
              scan,
              reason: held,
              landsAs:
                carries === undefined
                  ? null
                  : carries.rewrites
                    ? "commits_if_rebased"
                    : "commits",
            },
    })
    for (const [oldest] of sealedSources) {
      if (sealedSources.size <= KEPT_CHANGE_SETS) break
      sealedSources.delete(oldest)
    }
    const sealDetails: JujutsuSealDetails = {
      commitId: sealed,
      base: base.commitId,
      ...(yield* sealedCommitters({
        copy: repository,
        lens,
        gitDir,
        heads: carries?.parents ?? [],
        excluded: started,
        input,
      })),
    }
    if (carries !== undefined && !carries.rewrites && versionTree === baseTree)
      sealDetails.carried = carries.parents.join(" ")
    if (untrackedNote !== undefined) sealDetails.note = untrackedNote
    sealDetails.title = input.title
    const refs = moved
      ? yield* refsOnOwnCommits({
          git: (args, stdin) => gitText(inCopyLens(lens, { args, stdin })),
          listed: yield* gitText(
            confinedToCopy(repository, {
              args: [
                "-c",
                "core.hooksPath=/dev/null",
                "--git-dir",
                repository.gitDir,
                ...LIST_COPY_REFS,
              ],
            }),
          ),
          heads: [sealed],
          excluded: [base.commitId, version],
        }).pipe(Effect.catch(unlessCommandDidNotRun(undefined)))
      : undefined
    if (refs !== undefined) sealDetails.refs = refs
    const providerRef = Schema.decodeUnknownSync(JujutsuProviderRefSchema)({
      kind: "jj_commit",
      commitId: sealed,
    })
    const providerRefDigest = yield* digest(providerRef)
    return {
      changed: sealedTree !== baseTree,
      version: {
        providerRef,
        providerRefDigest,
        attestation: {
          complete: true,
          conflictFree: true,
          writableContentAccountedFor: true,
          providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
          digest: providerRefDigest,
          details: sealDetails,
        },
      },
      changeSet: null,
    }
  }).pipe(Effect.scoped)
}

type JujutsuCommitFilesInput = Parameters<
  NonNullable<RuntimeFolderKindProviderServiceApi["commitFiles"]>
>[0]

function jujutsuCommitFilesOver(input: JujutsuCommitFilesInput) {
  return Effect.gen(function* () {
    const parent = (yield* decodeProviderRef(
      input.parentBaseVersion ?? input.parent.providerRef,
    )).commitId
    if (input.base.versionId === input.parent.versionId)
      return {
        base: parent,
        start: parent,
        parents: [parent],
        source: undefined,
        note: undefined,
      }
    const base = (yield* decodeProviderRef(input.base.providerRef)).commitId
    const { base: sealedOn, note } = input.base.providerAttestation.details
    const read = yield* jujutsuCommitIn(
      gitText,
      gitPath(input.custody.mountPath),
      base,
    )
    yield* assertJujutsuSettlementConflictFree(
      read.conflicted ? "true" : "false",
    )
    return {
      base,
      start: isCommitId(sealedOn) ? sealedOn : parent,
      parents: read.parents,
      source: sealedSources.get(base),
      note: Predicate.isString(note) ? note : undefined,
    }
  })
}

function jujutsuCommitFiles(input: JujutsuCommitFilesInput) {
  return Effect.gen(function* () {
    const gitDir = gitPath(input.custody.mountPath)
    const version = (yield* decodeProviderRef(input.parent.providerRef))
      .commitId
    const files = yield* checkedCommitFiles({
      changes: input.changes.mountPath,
      written: input.written,
      removed: input.removed,
      versionControl: "anywhere",
    })
    const place = {
      git: gitText,
      gitBytes: (asked: {
        readonly args: ReadonlyArray<string>
        readonly cwd?: string
        readonly env?: Readonly<Record<string, string>>
        readonly stdin: Uint8Array
      }) => command({ ...asked, executable: "git" }),
      gitDir,
    }
    const over = yield* jujutsuCommitFilesOver(input)
    const { baseTree, commit, tree } = yield* commitFilesOver(place, {
      base: over.base,
      parents: over.parents,
      written: yield* commitFilesBlobs(place, {
        base: over.base,
        changes: input.changes.mountPath,
        written: files.written,
        removed: files.removed,
        attributes: false,
      }),
      removed: files.removed,
      identity: commitFilesIdentity(JUJUTSU_SEAL_IDENTITY, input),
      title: input.title,
    })
    const onlyVersion = over.base === version && over.start === version
    const [trees, output] = yield* Effect.all(
      [
        onlyVersion
          ? Effect.succeed([baseTree, baseTree])
          : gitText({
              args: [
                "--git-dir",
                gitDir,
                "rev-parse",
                `${over.start}^{tree}`,
                `${version}^{tree}`,
              ],
            }).pipe(Effect.map((listed) => listed.split("\n"))),
        gitText({
          args: [
            "--git-dir",
            gitDir,
            ...RAW_TREE_DIFF_ARGS,
            over.start,
            commit,
          ],
        }),
      ],
      { concurrency: 2 },
    )
    const [startTree = "", versionTree = ""] = trees
    const diff = rawTreeDiff(output)
    const onVersion = startTree === versionTree && over.source === undefined
    yield* writeLooseRef(gitDir, `refs/outer/sealed/${commit}`, commit)
    sealedSources.set(commit, {
      from: over.start,
      to: commit,
      leaveOut: over.source?.leaveOut ?? [],
      version: startTree === versionTree ? version : null,
      tree,
      added: onVersion ? diff.added : null,
      objects: onVersion ? [tree, ...diff.objects] : [],
      carries: over.source?.carries,
      history: over.source?.history,
    })
    for (const [oldest] of sealedSources) {
      if (sealedSources.size <= KEPT_CHANGE_SETS) break
      sealedSources.delete(oldest)
    }
    const details: JujutsuSealDetails = { commitId: commit, base: over.start }
    if (over.note !== undefined) details.note = over.note
    if (input.base.versionId !== input.parent.versionId) {
      const copyBase = decodeCopyBaseDetails(
        input.base.providerAttestation.details,
      )
      if (Option.isSome(copyBase) && copyBase.value.refs !== undefined)
        details.refs = copyBase.value.refs
    }
    const providerRef = Schema.decodeUnknownSync(JujutsuProviderRefSchema)({
      kind: "jj_commit",
      commitId: commit,
    })
    const providerRefDigest = yield* digest(providerRef)
    return {
      changed: tree !== startTree,
      version: {
        providerRef,
        providerRefDigest,
        attestation: {
          complete: true,
          conflictFree: true,
          writableContentAccountedFor: true,
          providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
          digest: providerRefDigest,
          details,
        },
      },
      changeSet: null,
      ...(diff.paths.length <= input.maxPaths ? { paths: diff.paths } : {}),
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof CommitFilesRefused
        ? providerFailure("settlement_conflict", cause.message)
        : cause,
    ),
  )
}

export function makeJujutsuFolderProvider(options: {
  readonly digestCrypto: Crypto.Crypto
  readonly jjExecutable: string
  readonly gitExecutable: string
  readonly gitCommand?: string
  readonly executeCommand: (
    input: JujutsuCommandInput,
  ) => Effect.Effect<Buffer, JujutsuCommandFailure>
  readonly streamGitCommand?: (
    input: GitStreamedCommandInput,
  ) => Effect.Effect<
    { readonly byteLength: number },
    FetchExchangeError,
    FileSystem | Path
  >
  readonly resolveRegistrationRemote?: (remote: string) => string

  readonly tlsCertificateAuthorityFile?: string
  readonly transportAuthorization?: JujutsuCommandCredentialBinding
}): RuntimeFolderKindProviderServiceApi {
  if (typeof options.executeCommand !== "function") {
    throw new Error(
      "Jujutsu Folder provider requires a governed command executor.",
    )
  }
  const jjExecutable = options?.jjExecutable.trim()
  const gitExecutable = options?.gitExecutable.trim()
  if (!jjExecutable) {
    throw new Error(
      "Jujutsu Folder provider requires the selected-computer-attested jj executable.",
    )
  }
  if (!gitExecutable) {
    throw new Error(
      "Jujutsu Folder provider requires the selected-computer-attested git executable.",
    )
  }
  const runPlatform = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem | Path | JujutsuToolchain | Crypto.Crypto
    >,
  ) =>
    runPlatformEffect(
      effect.pipe(Effect.provideService(Crypto.Crypto, options.digestCrypto)),
      {
        jjExecutable,
        gitExecutable,
        gitCommand: options.gitCommand ?? gitExecutable,
        execute: options.executeCommand,
      },
    )
  const streamedGit = (input: GitStreamedCommandInput) =>
    options.streamGitCommand === undefined
      ? Effect.fail(
          providerFailure(
            "provider_failed",
            "Jujutsu fetch exchanges require a streamed command executor.",
          ),
        )
      : options
          .streamGitCommand(input)
          .pipe(
            Effect.mapError((refused) =>
              refused.code === "command_not_run"
                ? commandNotRunByHost(refused.cause)
                : providerFailure(
                    refused.code === "storage_insufficient"
                      ? "storage_insufficient"
                      : "provider_failed",
                    refused.message,
                  ),
            ),
          )
  const transportCredentialBindings = options.transportAuthorization
    ? [options.transportAuthorization]
    : []
  const transportTrustRefusal = options.tlsCertificateAuthorityFile
    ? providerFailure(
        "provider_failed",
        "tlsCertificateAuthorityFile names host trust material; the Jujutsu provider cannot supply GIT_SSL_CAINFO to its runtime-pack child. Remove the setting until host custody delivers transport trust roots.",
      )
    : undefined
  const committedVersion = (commitId: string) =>
    Effect.gen(function* () {
      const providerRef = Schema.decodeUnknownSync(JujutsuProviderRefSchema)({
        kind: "jj_commit",
        commitId,
      })
      const providerRefDigest = yield* digest(providerRef)
      return {
        providerRef,
        providerRefDigest,
        attestation: {
          complete: true,
          conflictFree: true,
          writableContentAccountedFor: true,
          providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
          digest: providerRefDigest,
          details: { commitId },
        },
      }
    })

  const inspectFolder: NonNullable<
    RuntimeFolderKindProviderServiceApi["inspectFolder"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        if (input.commits === true)
          return {
            descriptor: null,
            commits: yield* jujutsuCommitSettings(input.folder.mountPath),
          }
        const fileSystem = yield* FileSystem
        if (!(yield* fileSystem.exists(`${input.folder.mountPath}/.jj`)))
          return { descriptor: null }
        yield* ownerGitStore(input.folder.mountPath).pipe(
          Effect.mapError((cause) =>
            providerFailure(
              "descriptor_invalid",
              `The folder holds .jj, but Jujutsu cannot open its Git-backed store: ${cause.message}`,
            ),
          ),
        )
        return { descriptor: { folder: {} } }
      }),
    )

  const captureFolder: NonNullable<
    RuntimeFolderKindProviderServiceApi["captureFolder"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const pinned = yield* requireFolder(
          yield* decodeDescriptor(input.context.descriptor),
        )
        const head = (yield* decodeProviderRef(
          input.baseVersionRef.providerRef,
        )).commitId
        const synced = (yield* decodeProviderRef(
          input.folderVersionRef.providerRef,
        )).commitId
        const based = input.beforeMerge
          ? yield* workingCopyForMerge(
              input.folder.mountPath,
              pinned,
              "taken",
            ).pipe(
              Effect.tap((workingCopy) =>
                Effect.sync(() =>
                  capturedWorkingCopies.set(
                    input.folder.mountPath,
                    workingCopy,
                  ),
                ),
              ),
              Effect.map((workingCopy) => workingCopy.based),
            )
          : yield* workingCopyBase(input.folder.mountPath, pinned)
        if (based.kind === "unpinned")
          return yield* lostParent(input.folder.mountPath, based.parents)
        const parent = based.parent
        if (parent === head || parent === synced)
          return { outcome: "unchanged" as const }
        const custody = gitPath(input.custody.mountPath)
        yield* fetchCommit({
          into: custody,
          from: yield* ownerGitStore(input.folder.mountPath),
          commitId: parent,
          ref: ownerFolderRef,
        })
        if (synced !== head && (yield* gitIsAncestor(custody, parent, head)))
          return { outcome: "unchanged" as const }
        const merged =
          synced === head
            ? { commitId: parent, kept: [] }
            : yield* mergeOwnerCommit({
                gitDir: custody,
                custodyRoot: input.custody.mountPath,
                head,
                owners: parent,
                identity: yield* ownersCommit({
                  folder: input.folder.mountPath,
                  store: custody,
                  tip: parent,
                  occurredAt: input.occurredAt,
                  made: input,
                }),
              })
        for (const ref of [
          versionRef(input.nextVersionId),
          folderRegistrationReviewRef(
            input.context.folderId,
            input.nextVersionId,
          ),
        ])
          yield* textCommand({
            executable: "git",
            args: ["--git-dir", custody, "update-ref", ref, merged.commitId],
          })
        return {
          outcome: "captured" as const,
          version: yield* committedVersion(merged.commitId),
          keptFromFolder: merged.kept,
        }
      }),
    )

  const forgetLandings = (input: {
    readonly folderPath: string
    readonly store: string
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem
      const path = yield* Path
      const loose = path.join(input.store, LANDING_REFS)
      const held = yield* fileSystem
        .readDirectory(loose)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
      const packed = yield* fileSystem
        .readFileString(path.join(input.store, "packed-refs"))
        .pipe(Effect.orElseSucceed(() => ""))
      if (
        held.length === 0 &&
        !packed.includes(` ${LANDING_REFS}`) &&
        !(yield* fileSystem.exists(path.join(input.store, "reftable")))
      )
        return
      const refs = yield* textCommand({
        executable: "git",
        args: [
          "--git-dir",
          input.store,
          "for-each-ref",
          "--format=delete %(refname)",
          LANDING_REFS,
        ],
      })
      if (refs === "") return
      yield* textCommand({
        executable: "git",
        args: ["--git-dir", input.store, "update-ref", "--stdin"],
        stdin: Buffer.from(`${refs}\n`),
      })
      yield* textCommand({
        executable: "jj",
        cwd: input.folderPath,
        args: [
          "--ignore-working-copy",
          ...KEEP_UNREACHABLE_COMMITS,
          "git",
          "import",
        ],
      })
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "The ref that made a landed commit known to Jujutsu in the owner's folder stays until the next merge, so Jujutsu holds that commit immutable until then.",
          { folder: input.folderPath, cause },
        ),
      ),
    )

  const publishFolder: NonNullable<
    RuntimeFolderKindProviderServiceApi["publishFolder"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem
        const path = yield* Path
        const pinned = yield* requireFolder(
          yield* decodeDescriptor(input.context.descriptor),
        )
        const folderPath = input.folder.mountPath
        const custody = gitPath(input.custody.mountPath)
        const base = (yield* decodeProviderRef(input.base.providerRef)).commitId
        const target = (yield* decodeProviderRef(input.target.providerRef))
          .commitId
        const store = yield* workspaceGitDir(folderPath)
        const colocated =
          (yield* fileSystem.realPath(store)) ===
          (yield* fileSystem
            .realPath(path.join(folderPath, ".git"))
            .pipe(Effect.orElseSucceed(() => "")))
        const notArrived = providerFailure(
          "custody_unavailable",
          "The merged version has not reached this computer's custody yet; it is written once it arrives.",
        )
        const targetArrived = gitCommitPresent(custody, target).pipe(
          Effect.flatMap((present) =>
            present ? Effect.void : Effect.fail(notArrived),
          ),
        )
        const checkedKey = `${folderPath}\0${target}`
        const checked = checkedWorkingCopies.get(checkedKey)
        checkedWorkingCopies.delete(checkedKey)
        const { based, editing } =
          checked === undefined
            ? yield* workingCopyChange(folderPath, pinned)
            : { based: checked, editing: [] }
        if (based.kind === "unpinned")
          return yield* lostParent(folderPath, based.parents)
        const parent = based.parent
        if (parent === target) {
          yield* forgetLandings({ folderPath, store })
          return { outcome: "published" as const }
        }
        if (parent !== base || editing.length > 0) yield* targetArrived
        if (parent !== base) {
          if (!(yield* gitIsAncestor(custody, parent, target))) {
            const merging = yield* gitPaths(custody, base, target)
            const moved = yield* gitPaths(store, base, parent)
            return {
              outcome: "conflict" as const,
              paths: merging.filter((path) => moved.includes(path)),
              message:
                "The working copy in the folder sits on a change the merged version does not include yet; that change is recorded and merged before the merge is written.",
            }
          }
        }
        if (editing.length > 0) {
          const merged = yield* gitPaths(custody, parent, target)
          const blocked = merged.filter((path) => editing.includes(path))
          if (blocked.length > 0)
            return {
              outcome: "conflict" as const,
              paths: blocked,
              message:
                "The working-copy change in the folder edits files the merge changes; finish or set aside that change, then the change is written.",
            }
        }
        const sealedObjects =
          parent === base ? (sealedSources.get(target)?.objects ?? []) : []
        const copied =
          sealedObjects.length > 0 &&
          (yield* copyObjectsAsFetched({
            from: `${custody}/objects`,
            to: `${store}/objects`,
            objects: sealedObjects,
          }).pipe(
            Effect.tap((all) =>
              all
                ? writeLooseRef(store, landingRef(target), target)
                : Effect.void,
            ),
            Effect.orElseSucceed(() => false),
          ))
        if (!copied)
          yield* fetchCommit({
            into: store,
            from: custody,
            commitId: target,
            ref: landingRef(target),
          }).pipe(
            Effect.catch((failure) =>
              targetArrived.pipe(Effect.andThen(Effect.fail(failure))),
            ),
          )
        if (!colocated)
          yield* textCommand({
            executable: "jj",
            cwd: folderPath,
            args: [
              "--ignore-working-copy",
              ...KEEP_UNREACHABLE_COMMITS,
              "git",
              "import",
            ],
          })
        yield* textCommand({
          executable: "jj",
          cwd: folderPath,
          env: personHome(),
          args: [
            ...KEEP_UNREACHABLE_COMMITS,
            "rebase",
            "-s",
            "@",
            "-d",
            target,
            ...based.others.flatMap((other) => ["-d", other]),
          ],
        })
        if (sealedSources.get(target)?.carries?.rewrites === true)
          yield* textCommand({
            executable: "jj",
            cwd: folderPath,
            args: ["abandon", `(::${parent}) ~ (::${target})`],
          })
        yield* forgetLandings({ folderPath, store })
        const leftBehind = yield* textCommand({
          executable: "jj",
          cwd: folderPath,
          args: [
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `heads(::${parent} & bookmarks())`,
            "-T",
            'local_bookmarks.map(|bookmark| bookmark.name() ++ " " ++ commit_id).join("\\n") ++ "\\n"',
          ],
        }).pipe(
          Effect.map((listed) =>
            listed.split("\n").flatMap((line) => {
              const [name, commit] = line.split(" ")
              return name === undefined || commit === undefined
                ? []
                : [{ name, commit }]
            }),
          ),
          Effect.orElseSucceed(() => []),
        )
        return {
          outcome: "published" as const,
          said: publishedUnderWorkingCopy({
            folderPath,
            target,
            bookmarks: leftBehind,
          }),
        }
      }),
    )

  const readChangeSet: NonNullable<
    RuntimeFolderKindProviderServiceApi["readChangeSet"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        const before = (yield* decodeProviderRef(input.before.providerRef))
          .commitId
        const after = (yield* decodeProviderRef(input.after.providerRef))
          .commitId
        const budget = {
          maxPaths: input.maxPaths,
          maxBytes: input.maxBytes,
          durableArtifacts: true,
          custody: input.custody.mountPath,
        }
        const source = sealedSources.get(after)
        const withHistory = (read: FolderSettlementChangeSet) =>
          input.history === false
            ? Effect.succeed(read)
            : changeSetWithHistory({
                read,
                source,
                custody: input.custody.mountPath,
                maxBytes: input.maxBytes,
              })
        if (input.copy !== undefined && source !== undefined)
          return {
            changeSet: yield* withHistory(
              yield* changeSet(
                {
                  cwd: input.copy.mountPath,
                  sealedIn: gitPath(input.custody.mountPath),
                },
                source.from,
                source.to,
                { ...budget, leaveOut: source.leaveOut },
              ),
            ),
          }
        const custody = gitPath(input.custody.mountPath)
        return yield* Effect.acquireUseRelease(
          fs.makeTempDirectory({
            directory: input.custody.mountPath,
            prefix: "change-set-",
          }),
          (root) =>
            Effect.gen(function* () {
              yield* textCommand({
                executable: "git",
                untimed: true,
                args: ["clone", "--shared", "--no-checkout", custody, root],
              })
              yield* textCommand({
                executable: "git",
                untimed: true,
                cwd: root,
                args: [
                  "fetch",
                  custody,
                  `${before}:refs/heads/change-set-before`,
                  `${after}:refs/heads/change-set-after`,
                ],
              })
              yield* textCommand({
                executable: "jj",
                untimed: true,
                cwd: root,
                args: ["git", "init", "--colocate"],
              })
              return {
                changeSet: yield* withHistory(
                  yield* changeSet({ cwd: root }, before, after, budget),
                ),
              }
            }),
          (root) => fs.remove(root, { recursive: true }).pipe(Effect.orDie),
        )
      }),
    )

  const listChangedPaths: NonNullable<
    RuntimeFolderKindProviderServiceApi["listChangedPaths"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        return yield* changedPathsOnDisk({
          git: gitText,
          gitDir: gitPath(input.custody.mountPath),
          scratch: input.custody.mountPath,
          before: (yield* decodeProviderRef(
            input.beforeBaseVersion ?? input.before.providerRef,
          )).commitId,
          after: (yield* decodeProviderRef(input.after.providerRef)).commitId,
        })
      }),
    )

  const checkMergeOptions: NonNullable<
    RuntimeFolderKindProviderServiceApi["checkMergeOptions"]
  > = (input) =>
    Effect.succeed({
      takes: Option.isSome(jujutsuMergeOptions(input.options)),
      message: JUJUTSU_MERGE_OPTIONS,
    })

  const layOutCopyChanges: NonNullable<
    RuntimeFolderKindProviderServiceApi["layOutCopyChanges"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const custody = gitPath(input.custody.mountPath)
        const base = (yield* decodeProviderRef(input.baseVersion)).commitId
        if (!(yield* gitCommitPresent(custody, base)))
          return {
            outcome: "unsupported" as const,
            message:
              "The commit your working copy was taken from is gone from the folder's custody, so what your working copy changed since cannot be read.",
          }
        const version = (yield* decodeProviderRef(input.base.providerRef))
          .commitId
        const state = yield* copyState(
          input.copy.mountPath,
          yield* personSettings(input.custody.mountPath),
        )
        yield* lineChangesOnDisk({
          git: gitText,
          gitDir: custody,
          scratch: input.custody.mountPath,
          fork: base,
          tip: (yield* decodeProviderRef(input.version.providerRef)).commitId,
          forkTree: input.before.mountPath,
          tipTree: input.after.mountPath,
        })
        return {
          outcome: "laid_out" as const,
          ownCommits:
            state.described ||
            state.parents.some(
              (parent) => parent !== base && parent !== version,
            ),
        }
      }),
    )

  const readFolderEdits: NonNullable<
    RuntimeFolderKindProviderServiceApi["readFolderEdits"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const folderPath = input.folder.mountPath
        const details = input.after.providerAttestation.details
        const ownChange = isCommitId(details["base"])
        const workingCopy =
          capturedWorkingCopies.get(folderPath) ??
          (yield* workingCopyForMerge(
            folderPath,
            yield* requireFolder(
              yield* decodeDescriptor(input.context.descriptor),
            ),
            "kept",
          ))
        if (ownChange) capturedWorkingCopies.set(folderPath, workingCopy)
        else capturedWorkingCopies.delete(folderPath)
        const { based, editing } = workingCopy
        const after = (yield* decodeProviderRef(input.after.providerRef))
          .commitId
        if (!ownChange) {
          checkedWorkingCopies.set(`${folderPath}\0${after}`, based)
          for (const [oldest] of checkedWorkingCopies) {
            if (checkedWorkingCopies.size <= KEPT_CHANGE_SETS) break
            checkedWorkingCopies.delete(oldest)
          }
        }
        if (based.kind === "unpinned" || editing.length === 0)
          return { paths: [] }
        const custody = gitPath(input.custody.mountPath)
        const before = (yield* decodeProviderRef(input.before.providerRef))
          .commitId
        const merged = yield* gitPaths(
          custody,
          ownChange
            ? yield* ownChangeStart({
                custody,
                version: input.after,
                change: after,
                otherwise: before,
              })
            : before,
          after,
        )
        return { paths: merged.filter((path) => editing.includes(path)) }
      }),
    )

  const holdsCommit = (store: string, commitId: string) =>
    textCommand({
      executable: "git",
      args: ["--git-dir", store, "cat-file", "-e", `${commitId}^{commit}`],
    }).pipe(Effect.as(true), Effect.catch(unlessCommandDidNotRun(false)))

  const mergeOnto: NonNullable<
    RuntimeFolderKindProviderServiceApi["mergeOnto"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const options = jujutsuMergeOptions(input.options)
        if (Option.isNone(options))
          return {
            outcome: "unsupported" as const,
            message: JUJUTSU_MERGE_OPTIONS,
          }
        const bookmark = options.value.bookmark
        if (bookmark === undefined) return { outcome: "not_onto" as const }
        const pinned = yield* requireFolder(
          yield* decodeDescriptor(input.context.descriptor),
        )
        const folderPath = input.folder.mountPath
        const existing = yield* commitIds(
          folderPath,
          `bookmarks(exact:"${bookmark}")`,
        )
        if (existing.length > 1)
          return {
            outcome: "unsupported" as const,
            message: `The ${bookmark} bookmark is conflicted in the folder; resolve it or name another bookmark.`,
          }
        if (existing.length === 0 && input.onlyExisting === true)
          return { outcome: "gone" as const, onto: bookmark }
        const based =
          existing[0] === undefined
            ? yield* workingCopyBase(folderPath, pinned)
            : { kind: "base" as const, parent: existing[0], others: [] }
        if (based.kind === "unpinned")
          return {
            outcome: "unsupported" as const,
            message:
              "The working copy in the folder has more than one parent, so no bookmark is made from it until its person chooses one.",
          }
        const base = based.parent
        const store = yield* ownerGitStore(folderPath)
        const custody = gitPath(input.custody.mountPath)
        const ontoRef = "refs/outer/merge-onto"
        yield* fetchCommit({
          into: custody,
          from: store,
          commitId: base,
          ref: ontoRef,
        })
        const original = (yield* decodeProviderRef(input.original.providerRef))
          .commitId
        const proposal = (yield* decodeProviderRef(input.proposal.providerRef))
          .commitId
        const copyStart = yield* ownChangeStart({
          custody,
          version: input.proposal,
          change: proposal,
          otherwise: original,
        })
        const landedBefore =
          input.landedBefore === undefined ||
          existing.length === 0 ||
          !(yield* gitIsAncestor(custody, input.landedBefore.revision, base))
            ? undefined
            : (yield* decodeProviderRef(input.landedBefore.version.providerRef))
                .commitId
        const start =
          landedBefore !== undefined &&
          (yield* holdsCommit(custody, landedBefore))
            ? landedBefore
            : copyStart
        const sealedLine = carriedOnSeal(
          input.proposal.providerAttestation.details,
        )
        const ownLine =
          sealedLine.length === 0 ||
          !(yield* gitIsAncestor(custody, copyStart, base)) ||
          (yield* holdsOwnersEdits({
            gitDir: custody,
            line: sealedLine,
            canonical: base,
          }))
            ? []
            : sealedLine
        const forked =
          ownLine.length === 0
            ? Option.none<string>()
            : yield* commandAnswer(
                gitText({
                  args: ["--git-dir", custody, "merge-base", base, ...ownLine],
                }),
              )
        const merged = yield* commandOutcome(
          textCommand({
            executable: "git",
            args: [
              "--git-dir",
              custody,
              "merge-tree",
              "--write-tree",
              "--no-messages",
              `--merge-base=${start}`,
              base,
              proposal,
            ],
          }),
        )
        if (Exit.isFailure(merged)) {
          const changed = yield* gitPaths(custody, start, proposal)
          const moved = yield* gitPaths(custody, start, base)
          const paths = changed.filter((path) => moved.includes(path))
          if (paths.length === 0) return yield* Effect.failCause(merged.cause)
          return {
            outcome: "content_conflict" as const,
            onto: bookmark,
            paths: paths.slice(0, input.maxPaths),
            message: `The changes clash with the ${bookmark} bookmark, so it was not moved.`,
          }
        }
        const tree = merged.value.split("\n")[0]!.trim()
        const baseTree = yield* textCommand({
          executable: "git",
          args: ["--git-dir", custody, "rev-parse", `${base}^{tree}`],
        })
        if (input.preview === true) {
          const paths = yield* gitPaths(custody, baseTree, tree)
          yield* textCommand({
            executable: "git",
            args: ["--git-dir", custody, "update-ref", "-d", ontoRef],
          })
          return {
            outcome: "merged" as const,
            onto: bookmark,
            revision: base,
            paths: paths.slice(0, input.maxPaths),
          }
        }
        const onBase = Option.contains(forked, base)
        const [line] = ownLine
        const asMade =
          onBase &&
          ownLine.length === 1 &&
          line !== undefined &&
          options.value.description === undefined &&
          (yield* gitText({
            args: ["--git-dir", custody, "rev-parse", `${line}^{tree}`],
          })) === tree
            ? line
            : undefined
        const revision =
          tree === baseTree
            ? base
            : (asMade ??
              (yield* textCommand({
                executable: "git",
                env: yield* ownersCommit({
                  folder: folderPath,
                  store: custody,
                  tip: base,
                  occurredAt: input.occurredAt,
                  made: input,
                }),
                args: [
                  "--git-dir",
                  custody,
                  "commit-tree",
                  tree,
                  ...(onBase ? ownLine : [base, ...ownLine]).flatMap(
                    (parent) => ["-p", parent],
                  ),
                  "-m",
                  options.value.description ??
                    `Changes from Task ${input.taskRef.taskId}`,
                ],
              })))
        const landing = `${LANDING_REFS}onto-${revision}`
        yield* fetchCommit({
          into: store,
          from: custody,
          commitId: revision,
          ref: landing,
        })
        yield* textCommand({
          executable: "jj",
          cwd: folderPath,
          args: ["--ignore-working-copy", "git", "import"],
        })
        const named = `bookmarks(exact:"${bookmark}")`
        const jujutsu = (args: ReadonlyArray<string>) =>
          textCommand({
            executable: "jj",
            cwd: folderPath,
            args: ["--ignore-working-copy", ...args],
          })
        const forgotten = textCommand({
          executable: "git",
          args: ["--git-dir", store, "update-ref", "-d", landing],
        })
        const moved = {
          outcome: "moved" as const,
          onto: bookmark,
          message: `The ${bookmark} bookmark moved while this merge was prepared, so it was left where it is now; merge again.`,
        }
        const setAside = textCommand({
          executable: "git",
          args: ["--git-dir", custody, "update-ref", "-d", ontoRef],
        }).pipe(Effect.as(moved))
        const now = yield* commitIds(folderPath, named)
        if (now.join(" ") !== existing.join(" ")) {
          yield* forgotten
          yield* jujutsu(["git", "import"])
          return yield* setAside
        }
        const [seen] = existing
        const placed =
          seen === revision ||
          Exit.isSuccess(
            yield* commandOutcome(
              jujutsu(
                seen === undefined
                  ? ["bookmark", "create", bookmark, "-r", revision]
                  : [
                      "bookmark",
                      "move",
                      `exact:${bookmark}`,
                      "--from",
                      seen,
                      "--to",
                      revision,
                    ],
              ),
            ),
          )
        yield* forgotten
        yield* jujutsu([...KEEP_UNREACHABLE_COMMITS, "git", "import"])
        const after = yield* commitIds(folderPath, named)
        const holdsRevision =
          placed &&
          after.length === 1 &&
          (yield* commitIds(folderPath, `${revision} & ::${named}`)).length > 0
        if (!holdsRevision) {
          const theirs = after.filter((commitId) => commitId !== revision)
          const [theirTarget] = theirs
          if (after.length > theirs.length && theirs.length === 1)
            yield* jujutsu([
              "bookmark",
              "set",
              "--allow-backwards",
              bookmark,
              "-r",
              theirTarget!,
            ])
          if (revision !== base)
            yield* commandOutcome(jujutsu(["abandon", revision]))
          return yield* setAside
        }
        const paths = yield* gitPaths(custody, base, revision)
        yield* textCommand({
          executable: "git",
          args: ["--git-dir", custody, "update-ref", "-d", ontoRef],
        })
        const under =
          seen !== undefined &&
          (yield* commitIds(folderPath, "@-")).includes(seen)
        return {
          outcome: "merged" as const,
          onto: bookmark,
          revision,
          paths: paths.slice(0, input.maxPaths),
          said: `${seen === undefined ? `The ${bookmark} bookmark was made at it` : `The ${bookmark} bookmark moved from ${seen.slice(0, 12)} to it`}. ${under ? `The person's working copy in ${folderPath} still sits on ${seen.slice(0, 12)}, so it does not hold these changes until they run \`jj new ${bookmark}\` or \`jj rebase -d ${bookmark}\` there.` : `The person's working copy in ${folderPath} was left where it was.`}`,
        }
      }),
    )

  const copyBaseInCustody = (input: {
    readonly custody: string
    readonly copy: string
    readonly base: string
    readonly version: string
  }) =>
    Effect.gen(function* () {
      const gitDir = gitPath(input.custody)
      if (yield* holdsCommit(gitDir, input.base)) return true
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const lens = yield* taskCopyJujutsu(input.copy).pipe(
            Effect.flatMap((copy) =>
              openCopyLens({ copy, custody: input.custody }),
            ),
            Effect.map(Option.some),
            Effect.catchTag("TaskCopyRefused", () =>
              Effect.succeed(Option.none()),
            ),
          )
          if (Option.isNone(lens)) return false
          return yield* transferredIntoCustody({
            lens: lens.value,
            custody: gitDir,
            scratch: input.custody,
            commits: [input.base],
            held: [input.base, input.version],
            git: (asked) => gitText(asked),
          }).pipe(
            Effect.as(true),
            Effect.catchTag("TaskCopyRefused", () => Effect.succeed(false)),
          )
        }),
      )
    })

  const withOwnerBookmark = <
    A,
    E extends JujutsuCommandFailure | TaskCopyRefused,
  >(
    input: {
      readonly options: unknown
      readonly folder: string
      readonly custody: string
    },
    use: (line: {
      readonly bookmark: string
      readonly tip: string
      readonly gitDir: string
    }) => Effect.Effect<
      A | { readonly outcome: "unsupported"; readonly message: string },
      E,
      FileSystem | Path | JujutsuToolchain | Crypto.Crypto
    >,
  ) =>
    Effect.gen(function* () {
      const options = jujutsuPullOptions(input.options)
      if (Option.isNone(options))
        return {
          outcome: "unsupported" as const,
          message: Predicate.hasProperty(input.options, "branch")
            ? JUJUTSU_HAS_NO_BRANCHES
            : JUJUTSU_PULL_OPTIONS,
        }
      const bookmark = options.value.bookmark
      const targets = yield* commitIds(
        input.folder,
        `bookmarks(exact:"${bookmark}")`,
      )
      if (targets.length > 1)
        return {
          outcome: "unsupported" as const,
          message: `The ${bookmark} bookmark is conflicted in the folder; resolve it or name another bookmark.`,
        }
      const tip = targets[0]
      if (tip === undefined)
        return {
          outcome: "unsupported" as const,
          message: `The folder's repository has no bookmark named ${bookmark}.`,
        }
      const gitDir = gitPath(input.custody)
      const lineRef = `refs/outer/pull-line/${yield* (yield* Crypto.Crypto).randomUUIDv4}`
      return yield* Effect.gen(function* () {
        yield* fetchCommit({
          into: gitDir,
          from: yield* ownerGitStore(input.folder),
          commitId: tip,
          ref: lineRef,
        })
        if ((yield* jujutsuCommitIn(gitText, gitDir, tip)).conflicted)
          return {
            outcome: "unsupported" as const,
            message: `The ${bookmark} bookmark points at a commit with unresolved conflicts, so nothing is taken from it until they are resolved.`,
          }
        return yield* use({ bookmark, tip, gitDir })
      }).pipe(
        Effect.ensuring(
          textCommand({
            executable: "git",
            args: ["--git-dir", gitDir, "update-ref", "-d", lineRef],
          }).pipe(Effect.ignore),
        ),
      )
    })

  const pullLineChanges: NonNullable<
    RuntimeFolderKindProviderServiceApi["pullLineChanges"]
  > = (input) =>
    runPlatform(
      withOwnerBookmark(
        {
          options: input.options,
          folder: input.folder.mountPath,
          custody: input.custody.mountPath,
        },
        ({ bookmark, gitDir, tip }) =>
          Effect.gen(function* () {
            const base = (yield* decodeProviderRef(input.baseVersion)).commitId
            const held = yield* copyBaseInCustody({
              custody: input.custody.mountPath,
              copy: input.copy.mountPath,
              base,
              version: (yield* decodeProviderRef(input.base.providerRef))
                .commitId,
            })
            if (!held)
              return {
                outcome: "unsupported" as const,
                message: `The commit your working copy was taken from could not be read from your working copy, so where the ${bookmark} bookmark forked from it cannot be found.`,
              }
            const forkedAt = yield* commandAnswer(
              gitText({
                args: ["--git-dir", gitDir, "merge-base", base, tip],
              }),
            )
            if (Option.isNone(forkedAt))
              return {
                outcome: "unsupported" as const,
                message: `The ${bookmark} bookmark shares no history with the version your working copy was taken from.`,
              }
            yield* lineChangesOnDisk({
              git: (asked) => textCommand({ ...asked, executable: "git" }),
              gitDir,
              scratch: input.custody.mountPath,
              fork: forkedAt.value,
              tip,
              forkTree: input.fork.mountPath,
              tipTree: input.tip.mountPath,
            })
            return {
              outcome: "laid_out" as const,
              revision: tip,
              forkedAt: forkedAt.value,
            }
          }),
      ),
    )

  const fetchIntoCopy: NonNullable<
    RuntimeFolderKindProviderServiceApi["fetchIntoCopy"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const base = (yield* decodeProviderRef(input.baseVersion)).commitId
        const held = yield* copyBaseInCustody({
          custody: input.custody.mountPath,
          copy: input.copy.mountPath,
          base,
          version: (yield* decodeProviderRef(input.base.providerRef)).commitId,
        })
        if (!held)
          return {
            outcome: "unsupported" as const,
            message:
              "The commit your working copy was taken from could not be read from your working copy, so nothing was fetched into it.",
          }
        const fetched = (commit: string) =>
          jujutsuFetchIntoCopy({
            copy: input.copy.mountPath,
            custody: input.custody.mountPath,
            base,
            commit,
            name: input.name,
          })
        if (input.version !== undefined)
          return yield* fetched(
            (yield* decodeProviderRef(input.version.providerRef)).commitId,
          )
        if (input.folder === undefined)
          return {
            outcome: "unsupported" as const,
            message:
              "The folder's repository is not on this computer, so no bookmark of it can be fetched here.",
          }
        return yield* withOwnerBookmark(
          {
            options: input.options,
            folder: input.folder.mountPath,
            custody: input.custody.mountPath,
          },
          ({ tip }) => fetched(tip),
        )
      }),
    )

  const clearRefs = (store: string, prefix: string) =>
    Effect.gen(function* () {
      const refs = (yield* textCommand({
        executable: "git",
        args: [
          "--git-dir",
          store,
          "for-each-ref",
          "--format=%(refname)",
          prefix,
        ],
      }))
        .split("\n")
        .filter((ref) => ref.length > 0)
      yield* Effect.forEach(
        refs,
        (ref) =>
          textCommand({
            executable: "git",
            args: ["--git-dir", store, "update-ref", "-d", ref],
          }),
        { discard: true },
      )
    })

  const askedBookmark = (
    folderPath: string,
    asked: FolderProviderOpaqueValue,
    otherwise: string,
  ) =>
    Effect.gen(function* () {
      const options = jujutsuPullOptions(asked)
      if (Option.isNone(options))
        return {
          refused: {
            outcome: "unsupported" as const,
            message: Predicate.hasProperty(asked, "branch")
              ? JUJUTSU_HAS_NO_BRANCHES
              : otherwise,
          },
        }
      const bookmark = options.value.bookmark
      const [tip, ...others] = yield* commitIds(
        folderPath,
        `bookmarks(exact:"${bookmark}")`,
      )
      if (others.length > 0)
        return {
          refused: {
            outcome: "unsupported" as const,
            message: `The ${bookmark} bookmark is conflicted in the folder; resolve it or name another bookmark.`,
          },
        }
      return tip === undefined
        ? {
            refused: {
              outcome: "missing" as const,
              message: `The folder's repository has no bookmark named ${bookmark}.`,
            },
          }
        : { bookmark, tip }
    })

  const readLineVersion: NonNullable<
    RuntimeFolderKindProviderServiceApi["readLineVersion"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const folderPath = input.folder.mountPath
        const asked = yield* askedBookmark(
          folderPath,
          input.options,
          JUJUTSU_LINE_OPTIONS,
        )
        if (asked.refused !== undefined) return asked.refused
        const { bookmark, tip } = asked
        const custody = gitPath(input.custody.mountPath)
        yield* fetchCommit({
          into: custody,
          from: yield* ownerGitStore(folderPath),
          commitId: tip,
          ref: `${lineRefs(bookmark)}${tip}`,
        })
        if ((yield* jujutsuCommitIn(gitText, custody, tip)).conflicted)
          return {
            outcome: "unsupported" as const,
            message: `The ${bookmark} bookmark points at a commit with unresolved conflicts, so nothing starts from it until they are resolved.`,
          }
        const providerRef = Schema.decodeUnknownSync(JujutsuProviderRefSchema)({
          kind: "jj_commit",
          commitId: tip,
        })
        const providerRefDigest = yield* digest(providerRef)
        return {
          outcome: "read" as const,
          revision: tip,
          ownLine: false,
          version: {
            providerRef,
            providerRefDigest,
            attestation: {
              complete: true,
              conflictFree: true,
              writableContentAccountedFor: true,
              providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
              digest: providerRefDigest,
              details: { commitId: tip },
            },
          },
        }
      }),
    )

  const deleteLine: NonNullable<
    RuntimeFolderKindProviderServiceApi["deleteLine"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const folderPath = input.folder.mountPath
        const jujutsu = (args: ReadonlyArray<string>) =>
          textCommand({
            executable: "jj",
            cwd: folderPath,
            args: ["--ignore-working-copy", ...args],
          })
        yield* jujutsu(["git", "import"])
        const operation = yield* jujutsu([
          "op",
          "log",
          "--limit",
          "1",
          "--no-graph",
          "-T",
          "id",
        ])
        const asked = yield* askedBookmark(
          folderPath,
          input.options,
          JUJUTSU_DROP_OPTIONS,
        )
        if (asked.refused !== undefined) return asked.refused
        const { bookmark, tip } = asked
        const pinned = yield* requireFolder(
          yield* decodeDescriptor(input.context.descriptor),
        )
        if ((yield* commitIds(folderPath, "@ | @-")).includes(tip))
          return {
            outcome: "unsupported" as const,
            message: `The ${bookmark} bookmark is where the person's working copy is in the folder, so it is not deleted.`,
          }
        const trunk = yield* jujutsu([
          "log",
          "-r",
          "trunk() ~ root()",
          "--no-graph",
          "-T",
          'bookmarks.map(|bookmark| bookmark.name()).join(" ")',
        ])
        if (trunk.split(" ").includes(bookmark))
          return {
            outcome: "unsupported" as const,
            message: `The ${bookmark} bookmark is the repository's main line, so it is not deleted.`,
          }
        const based = yield* workingCopyBase(folderPath, pinned)
        if (based.kind === "unpinned")
          return {
            outcome: "unsupported" as const,
            message:
              "The working copy in the folder has more than one parent, so whether the bookmark's work is in the folder's own line cannot be told until its person chooses one.",
          }
        const custody = gitPath(input.custody.mountPath)
        const store = yield* ownerGitStore(folderPath)
        const read = `refs/outer/line-read/${yield* (yield* Crypto.Crypto).randomUUIDv4}`
        const held = yield* Effect.gen(function* () {
          yield* Effect.forEach(
            [tip, based.parent],
            (commitId, index) =>
              fetchCommit({
                into: custody,
                from: store,
                commitId,
                ref: `${read}/${index}`,
              }),
            { discard: true },
          )
          const inCustody = ["--git-dir", custody]
          const merged = (yield* gitIsAncestor(custody, tip, based.parent))
            ? true
            : Option.contains(
                yield* commandAnswer(
                  gitText({
                    args: [
                      ...inCustody,
                      "merge-tree",
                      "--write-tree",
                      "--no-messages",
                      based.parent,
                      tip,
                    ],
                  }),
                ),
                yield* gitText({
                  args: [...inCustody, "rev-parse", `${based.parent}^{tree}`],
                }),
              )
          return {
            merged,
            commits: merged
              ? []
              : (yield* gitText({
                  args: [
                    ...inCustody,
                    "log",
                    "--format=%h %s",
                    `${based.parent}..${tip}`,
                  ],
                })).split("\n"),
          }
        }).pipe(
          Effect.ensuring(clearRefs(custody, `${read}/`).pipe(Effect.ignore)),
        )
        if (input.confirmed !== null && input.confirmed !== tip)
          return {
            outcome: "moved" as const,
            message: `The ${bookmark} bookmark moved since its person was asked about it, so it was not deleted.`,
          }
        if (!held.merged && input.confirmed === null)
          return {
            outcome: "unmerged" as const,
            revision: tip,
            into: "the folder's own line",
            commitCount: held.commits.length,
            commits: held.commits.slice(0, FOLDER_LINE_COMMITS_LISTED),
          }
        yield* jujutsu([
          "--at-operation",
          operation,
          "bookmark",
          "delete",
          `exact:${bookmark}`,
        ])
        yield* commandAnswer(jujutsu(["git", "export"]))
        const [theirs] = yield* commitIds(
          folderPath,
          `bookmarks(exact:"${bookmark}")`,
        )
        if (theirs !== undefined) {
          yield* jujutsu([
            "bookmark",
            "set",
            "--allow-backwards",
            bookmark,
            "-r",
            theirs,
          ])
          return {
            outcome: "moved" as const,
            message: `The ${bookmark} bookmark moved while it was being deleted, so it was left where it is now.`,
          }
        }
        yield* clearRefs(custody, lineRefs(bookmark))
        return { outcome: "deleted" as const, revision: tip }
      }),
    )

  const copyBaseOf = (version: SpaceFolderVersionRef) =>
    Option.getOrUndefined(
      decodeCopyBaseDetails(version.providerAttestation.details),
    )?.base
  const copyBaseBeside = (store: string, version: SpaceFolderVersionRef) =>
    Effect.gen(function* () {
      const commit = copyBaseOf(version)
      return commit !== undefined && (yield* holdsCommit(store, commit))
        ? { commit, ref: versionRef(`${version.versionId}-base`) }
        : undefined
    })

  const exportVersion: NonNullable<
    RuntimeFolderKindProviderServiceApi["exportVersion"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const store = gitPath(input.custody.mountPath)
        const target = (yield* decodeProviderRef(input.version.providerRef))
          .commitId
        const held =
          input.held === null
            ? null
            : (yield* decodeProviderRef(input.held.providerRef)).commitId
        const ref = versionRef(input.version.versionId)
        yield* textCommand({
          executable: "git",
          args: ["--git-dir", store, "update-ref", ref, target],
        })
        const base = yield* copyBaseBeside(store, input.version)
        if (base !== undefined)
          yield* textCommand({
            executable: "git",
            args: ["--git-dir", store, "update-ref", base.ref, base.commit],
          })
        const excluded =
          held !== null && (yield* holdsCommit(store, held)) ? [`^${held}`] : []
        yield* textCommand({
          executable: "git",
          args: [
            "--git-dir",
            store,
            "bundle",
            "create",
            `${input.output.mountPath}/${FOLDER_VERSION_BUNDLE_FILE}`,
            ref,
            ...(base === undefined ? [] : [base.ref]),
            ...excluded,
          ],
        })
        return { outcome: "exported" as const }
      }),
    )

  const importVersion: NonNullable<
    RuntimeFolderKindProviderServiceApi["importVersion"]
  > = (input) =>
    runPlatform(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem
        const repository = repositoryPath(input.custody.mountPath)
        const store = gitPath(input.custody.mountPath)
        const target = (yield* decodeProviderRef(input.version.providerRef))
          .commitId
        const exists = yield* fileSystem.exists(store)
        const ref = versionRef(input.version.versionId)
        const holdRefs = Effect.forEach(
          [
            ref,
            ...(copyBaseOf(input.version) === undefined
              ? [
                  folderRegistrationReviewRef(
                    input.context.folderId,
                    input.version.versionId,
                  ),
                ]
              : []),
          ],
          (held) =>
            textCommand({
              executable: "git",
              args: ["--git-dir", store, "update-ref", held, target],
            }),
          { discard: true },
        ).pipe(Effect.as({ outcome: "held" as const }))
        if (exists && (yield* holdsCommit(store, target)))
          return yield* holdRefs
        if (input.bundle === null) return { outcome: "missing" as const }
        if (!exists) {
          yield* fileSystem.makeDirectory(repository, { recursive: true })
          yield* textCommand({
            executable: "jj",
            untimed: true,
            cwd: repository,
            args: ["git", "init", "--colocate"],
          })
        }
        const incoming = incomingVersionRefs(input.version.versionId)
        yield* clearRefs(store, incoming)
        yield* textCommand({
          executable: "git",
          untimed: true,
          args: [
            "--git-dir",
            store,
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            `${input.bundle.mountPath}/${FOLDER_VERSION_BUNDLE_FILE}`,
            `+${VERSION_REFS}:${incoming}*`,
          ],
        })
        const carried = yield* holdsCommit(store, target)
        const base = copyBaseOf(input.version)
        if (base !== undefined && (yield* holdsCommit(store, base)))
          yield* writeLooseRef(store, `refs/outer/sealed/${base}`, base)
        yield* clearRefs(store, incoming)
        if (!carried)
          return yield* Effect.fail(
            providerFailure(
              "provider_failed",
              "The version bundle did not carry the version's commit.",
            ),
          )
        return yield* holdRefs
      }),
    )

  return strictRuntimeFolderKindProvider(
    RuntimeFolderKindProviderService.of({
      serviceId: "@outer/services/folder-kind/RuntimeFolderKindProviderService",
      readView: (input) => runPlatform(jujutsuReadView(input)),
      editCopy: (input) => runPlatform(jujutsuEditCopy(input)),
      releaseEditCopy: (input) => runPlatform(jujutsuReleaseEditCopy(input)),
      resumeEditCopy: (input) => runPlatform(jujutsuResumeEditCopy(input)),
      rebaseEditCopy: (input) => runPlatform(jujutsuRebaseEditCopy(input)),
      resetEditCopy: (input) => runPlatform(jujutsuResetEditCopy(input)),
      widenEditCopy: (input) => runPlatform(jujutsuWidenEditCopy(input)),
      releaseReadViews: (input) => runPlatform(jujutsuReleaseReadViews(input)),
      readEditCopyNotes: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const person = yield* copySettings({
              custody: input.custody.mountPath,
              copy: input.copy.mountPath,
            })
            const note = yield* untrackedInCopy(
              input.copy.mountPath,
              person,
              "asked",
            )
            return { notes: note === undefined ? [] : [note] }
          }),
        ),
      seal: (input) => runPlatform(jujutsuSeal(input)),
      commitFiles: (input) => runPlatform(jujutsuCommitFiles(input)),
      inspectFolder,
      exportVersion,
      importVersion,
      captureFolder,
      publishFolder,
      readChangeSet,
      listChangedPaths,
      checkMergeOptions,
      layOutCopyChanges,
      readFolderEdits,
      mergeOnto,
      pullLineChanges,
      readLineVersion,
      deleteLine,
      fetchIntoCopy,
      validateDescriptor: (input) =>
        decodeDescriptor(input.descriptor).pipe(
          Effect.map((normalizedDescriptor) => ({
            normalizedDescriptor,
            providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
            boundaryRequirementFloor: null,
          })),
        ),
      prepareRegistration: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem
            const descriptor = yield* decodeDescriptor(input.context.descriptor)
            const target = repositoryPath(input.custody.mountPath)
            if (!(yield* fileSystem.exists(input.custody.mountPath))) {
              yield* fileSystem.makeDirectory(input.custody.mountPath, {
                recursive: true,
              })
            }
            if ("folder" in descriptor) {
              if (!input.folder)
                return yield* Effect.fail(
                  providerFailure(
                    "descriptor_invalid",
                    "A Jujutsu repository in the owner's folder registers only with that folder on this computer.",
                  ),
                )
              const store = yield* ownerGitStore(input.folder.mountPath)
              if (!(yield* fileSystem.exists(target)))
                yield* intoPlace(target, (incoming) =>
                  localColocatedClone(store, incoming),
                )
              const based = yield* workingCopyBase(
                input.folder.mountPath,
                descriptor.folder.parent,
              )
              if (based.kind === "unpinned")
                return yield* Effect.fail(
                  providerFailure(
                    "settlement_conflict",
                    "The working copy in the owner's folder has more than one parent, so it has no single base to register.",
                  ),
                )
              const commitId = based.parent
              const preparationId = `jj-registration:${yield* (yield* Crypto.Crypto).randomUUIDv4}`
              yield* fetchCommit({
                into: gitPath(input.custody.mountPath),
                from: store,
                commitId,
                ref: settlementStagingRef(preparationId),
              })
              const baseline: PreparedFolderVersion =
                yield* committedVersion(commitId)
              return { preparationId, baseline }
            }
            if (transportTrustRefusal) {
              return yield* Effect.fail(transportTrustRefusal)
            }
            if (!(yield* fileSystem.exists(target))) {
              yield* intoPlace(target, (incoming) =>
                textCommand({
                  executable: "jj",
                  untimed: true,
                  credentialBindings: transportCredentialBindings,
                  args: [
                    "git",
                    "clone",
                    "--colocate",
                    options.resolveRegistrationRemote?.(descriptor.remote) ??
                      descriptor.remote,
                    incoming,
                  ],
                }),
              )
            } else {
              yield* textCommand({
                executable: "jj",
                untimed: true,
                cwd: target,
                credentialBindings: transportCredentialBindings,
                args: ["git", "fetch"],
              })
            }
            const commitId = yield* textCommand({
              executable: "jj",
              cwd: target,
              args: [
                "log",
                "-r",
                descriptor.defaultBookmark,
                "--no-graph",
                "-T",
                "commit_id",
              ],
            })
            const providerRef = Schema.decodeUnknownSync(
              JujutsuProviderRefSchema,
            )({ kind: "jj_commit", commitId })
            const providerRefDigest = yield* digest(providerRef)
            const preparationId = `jj-registration:${crypto.randomUUID()}`
            yield* textCommand({
              executable: "git",
              args: [
                "--git-dir",
                gitPath(input.custody.mountPath),
                "update-ref",
                settlementStagingRef(preparationId),
                commitId,
              ],
            })
            return {
              preparationId,
              baseline: {
                providerRef,
                providerRefDigest,
                attestation: {
                  complete: true,
                  conflictFree: true,
                  writableContentAccountedFor: true,
                  providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
                  digest: providerRefDigest,
                  details: {
                    commitId,
                    defaultBookmark: descriptor.defaultBookmark,
                  },
                },
              },
            }
          }),
        ),
      finalizeRegistration: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const bareRepository = gitPath(input.custody.mountPath)
            const reviewRef = folderRegistrationReviewRef(
              input.context.folderId,
              input.versionId,
            )
            const finalized = yield* commandAnswer(
              textCommand({
                executable: "git",
                args: [
                  "--git-dir",
                  bareRepository,
                  "rev-parse",
                  "--verify",
                  reviewRef,
                ],
              }),
            )
            const commitId =
              finalized._tag === "Some"
                ? finalized.value
                : yield* textCommand({
                    executable: "git",
                    args: [
                      "--git-dir",
                      bareRepository,
                      "rev-parse",
                      settlementStagingRef(input.preparationId),
                    ],
                  })
            yield* textCommand({
              executable: "git",
              args: [
                "--git-dir",
                bareRepository,
                "update-ref",
                reviewRef,
                commitId,
              ],
            })
            yield* textCommand({
              executable: "git",
              args: [
                "--git-dir",
                bareRepository,
                "update-ref",
                "-d",
                settlementStagingRef(input.preparationId),
              ],
            })
            return { finalized: true }
          }),
        ),
      populateBase: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const ref = yield* decodeProviderRef(input.providerRef)
            yield* localColocatedClone(
              repositoryPath(input.custody.mountPath),
              input.target.mountPath,
              {
                gitDir: gitPath(input.custody.mountPath),
                commitId: ref.commitId,
                versionId: input.versionId,
              },
            )
            yield* excludeAccountCopy(input.target.mountPath)
            yield* textCommand({
              executable: "jj",
              untimed: true,
              cwd: input.target.mountPath,
              args: ["--ignore-immutable", "new", ref.commitId],
            })
            return { populated: true, contentFingerprint: yield* digest(ref) }
          }),
        ),
      refreshBase: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const ref = yield* decodeProviderRef(input.toProviderRef)
            if (input.sealed)
              return {
                populated: false,
                contentFingerprint: yield* digest(ref),
              }
            yield* excludeAccountCopy(input.target.mountPath)
            yield* textCommand({
              executable: "git",
              untimed: true,
              cwd: input.target.mountPath,
              args: [
                "fetch",
                gitPath(input.custody.mountPath),
                `${ref.commitId}:${baseImportRef(input.toVersionId)}`,
              ],
            })
            yield* textCommand({
              executable: "jj",
              cwd: input.target.mountPath,
              args: ["--ignore-working-copy", "git", "import"],
            })
            yield* textCommand({
              executable: "jj",
              untimed: true,
              cwd: input.target.mountPath,
              args: ["--ignore-immutable", "new", ref.commitId],
            })
            return { populated: true, contentFingerprint: yield* digest(ref) }
          }),
        ),
      prepareIntegration: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const fs = yield* FileSystem
            const options = jujutsuMergeOptions(input.options)
            if (Option.isNone(options))
              return {
                outcome: "unsupported" as const,
                message: JUJUTSU_MERGE_OPTIONS,
              }
            if (options.value.bookmark !== undefined)
              return {
                outcome: "unsupported" as const,
                message: `Putting the changes on the ${options.value.bookmark} bookmark needs the folder's repository on this computer.`,
              }
            const original = yield* decodeProviderRef(
              input.original.providerRef,
            )
            const proposal = yield* decodeProviderRef(
              input.proposal.providerRef,
            )
            const canonical = yield* decodeProviderRef(
              input.canonical.providerRef,
            )
            const source = sealedSources.get(proposal.commitId)
            const title = yield* landedTitle({
              gitDir: gitPath(input.custody.mountPath),
              commit: proposal.commitId,
              operationId: input.operationId,
              proposal: input.proposal,
            })
            if (
              options.value.rebased !== undefined &&
              canonical.commitId !== original.commitId
            )
              return {
                outcome: "unsupported" as const,
                message:
                  "The folder moved since this copy was made and the copy's commits do not sit on its current commit, so the rebase was not landed. Bring that commit into the copy with task_files pull, rebase onto it, and merge again.",
              }
            if (
              canonical.commitId === original.commitId &&
              source?.version === original.commitId
            ) {
              const carried =
                source.carries !== undefined &&
                (!source.carries.rewrites ||
                  options.value.rebased !== undefined)
                  ? source.carries
                  : undefined
              const custody = gitPath(input.custody.mountPath)
              const landing = yield* ownLanding({
                gitDir: custody,
                heads: carried?.parents ?? [],
                original: original.commitId,
                canonical: canonical.commitId,
                details: input.proposal.providerAttestation.details,
                integration: input,
              })
              if (landing.refused !== undefined)
                return {
                  outcome: "unsupported" as const,
                  message: landing.refused,
                }
              const folding = yield* foldingPaths({
                git: (args) =>
                  gitText({ args: ["--git-dir", custody, ...args] }),
                canonical: canonical.commitId,
                tree: source.tree,
                ...(source.added === null ? {} : { added: source.added }),
              })
              if (folding.length > 0)
                return {
                  outcome: "unsupported" as const,
                  message: folderTreeFoldingMessage(folding),
                }
              const described = options.value.description !== undefined
              const [canonicalTree = "", lineTree] = (yield* gitText({
                args: [
                  "--git-dir",
                  custody,
                  "rev-parse",
                  `${canonical.commitId}^{tree}`,
                  ...(carried?.parents.length === 1
                    ? [`${carried.parents[0]}^{tree}`]
                    : []),
                ],
              })).split("\n")
              const onlyParent =
                lineTree === source.tree ? landing.heads[0] : undefined
              const nothing =
                onlyParent === undefined && canonicalTree === source.tree
              const note = notesOf([
                landingNote({
                  landed: nothing
                    ? "nothing"
                    : onlyParent === undefined
                      ? "commit"
                      : "commits_as_made",
                  described,
                }),
                nothing ? undefined : landing.note,
              ])
              const commitId = nothing
                ? canonical.commitId
                : (onlyParent ??
                  (yield* writeCommitObject({
                    objects: `${custody}/objects`,
                    tree: source.tree,
                    parents:
                      carried === undefined
                        ? [canonical.commitId]
                        : landing.heads,
                    identity: commitIdentityOr(JUJUTSU_SEAL_IDENTITY, input),
                    message:
                      options.value.description ??
                      (carried === undefined ? title : landedEditsTitle(input)),
                    at: new Date(input.occurredAt),
                    zone: "+0000",
                  })))
              sealedSources.set(commitId, {
                ...source,
                objects:
                  source.objects.length === 0
                    ? []
                    : [commitId, ...source.objects],
                ...(carried === undefined
                  ? {}
                  : { carries: { ...carried, parents: landing.heads } }),
                history:
                  carried === undefined && source.history?.landsAs !== null
                    ? undefined
                    : yield* landedHistory({
                        gitDir: custody,
                        source,
                        heads: landing.heads,
                        rewritten: landing.rewritten,
                        canonical: canonical.commitId,
                        final: proposal.commitId,
                      }),
                landing:
                  carried === undefined || commitId === onlyParent
                    ? undefined
                    : commitId,
              })
              const preparationId = `jj-integration:${input.operationId}:${input.context.folderId}`
              yield* writeLooseRef(
                custody,
                settlementStagingRef(preparationId),
                commitId,
              )
              const providerRef = Schema.decodeUnknownSync(
                JujutsuProviderRefSchema,
              )({ kind: "jj_commit", commitId })
              const providerRefDigest = yield* digest(providerRef)
              return {
                outcome: "prepared" as const,
                preparationId,
                version: {
                  providerRef,
                  providerRefDigest,
                  attestation: {
                    complete: true,
                    conflictFree: true,
                    writableContentAccountedFor: true,
                    providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
                    digest: providerRefDigest,
                    details: {
                      commitId,
                      revision: commitId,
                      original: original.commitId,
                      proposal: proposal.commitId,
                      canonical: canonical.commitId,
                      ...(note === undefined ? {} : { note }),
                    },
                  },
                },
                changeSet: null,
                proposedReviewRef: folderReviewRef(
                  input.context.folderId,
                  input.taskRef.taskId,
                ),
              }
            }
            const custodyGit = gitPath(input.custody.mountPath)
            const start = yield* ownChangeStart({
              custody: custodyGit,
              version: input.proposal,
              change: proposal.commitId,
              otherwise: original.commitId,
            })
            const besideFolderEdits =
              canonical.commitId === original.commitId &&
              start !== original.commitId &&
              options.value.rebased === undefined
                ? yield* commandOutcome(
                    textCommand({
                      executable: "git",
                      args: [
                        "--git-dir",
                        custodyGit,
                        "merge-tree",
                        "--write-tree",
                        "--no-messages",
                        `--merge-base=${start}`,
                        canonical.commitId,
                        proposal.commitId,
                      ],
                    }),
                  )
                : undefined
            if (
              besideFolderEdits !== undefined &&
              Exit.isSuccess(besideFolderEdits)
            ) {
              const tree = besideFolderEdits.value.split("\n")[0]!.trim()
              const folding = yield* foldingPaths({
                git: (args) =>
                  gitText({ args: ["--git-dir", custodyGit, ...args] }),
                canonical: canonical.commitId,
                tree,
              })
              if (folding.length > 0)
                return {
                  outcome: "unsupported" as const,
                  message: folderTreeFoldingMessage(folding),
                }
              const nothing =
                tree ===
                (yield* gitText({
                  args: [
                    "--git-dir",
                    custodyGit,
                    "rev-parse",
                    `${canonical.commitId}^{tree}`,
                  ],
                }))
              const note = landingNote({
                landed: nothing ? "nothing" : "commit",
                described: options.value.description !== undefined,
              })
              const commitId = nothing
                ? canonical.commitId
                : yield* writeCommitObject({
                    objects: `${custodyGit}/objects`,
                    tree,
                    parents: [canonical.commitId],
                    identity: commitIdentityOr(JUJUTSU_SEAL_IDENTITY, input),
                    message: options.value.description ?? title,
                    at: new Date(input.occurredAt),
                    zone: "+0000",
                  })
              if (source !== undefined && !nothing)
                sealedSources.set(commitId, {
                  from: source.from,
                  to: source.to,
                  leaveOut: source.leaveOut,
                  version: null,
                  tree,
                  added: null,
                  objects: [],
                })
              const preparationId = `jj-integration:${input.operationId}:${input.context.folderId}`
              yield* writeLooseRef(
                custodyGit,
                settlementStagingRef(preparationId),
                commitId,
              )
              const providerRef = Schema.decodeUnknownSync(
                JujutsuProviderRefSchema,
              )({ kind: "jj_commit", commitId })
              const providerRefDigest = yield* digest(providerRef)
              return {
                outcome: "prepared" as const,
                preparationId,
                version: {
                  providerRef,
                  providerRefDigest,
                  attestation: {
                    complete: true,
                    conflictFree: true,
                    writableContentAccountedFor: true,
                    providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
                    digest: providerRefDigest,
                    details: {
                      commitId,
                      revision: commitId,
                      original: original.commitId,
                      proposal: proposal.commitId,
                      canonical: canonical.commitId,
                      ...(note === undefined ? {} : { note }),
                    },
                  },
                },
                changeSet: null,
                proposedReviewRef: folderReviewRef(
                  input.context.folderId,
                  input.taskRef.taskId,
                ),
              }
            }
            const sealedLine =
              source === undefined
                ? carriedOnSeal(input.proposal.providerAttestation.details)
                : source.carries !== undefined &&
                    !source.carries.rewrites &&
                    source.version !== null
                  ? source.carries.parents
                  : []
            const ownMade =
              (input.startedElsewhere === true &&
                !(yield* gitIsAncestor(
                  custodyGit,
                  original.commitId,
                  canonical.commitId,
                ))) ||
              (yield* holdsOwnersEdits({
                gitDir: custodyGit,
                line: sealedLine,
                canonical: canonical.commitId,
              }))
                ? []
                : sealedLine
            const authored = yield* ownLanding({
              gitDir: custodyGit,
              heads: ownMade,
              original: original.commitId,
              canonical: canonical.commitId,
              details: input.proposal.providerAttestation.details,
              integration: input,
            })
            if (authored.refused !== undefined)
              return {
                outcome: "unsupported" as const,
                message: authored.refused,
              }
            const ownLine = authored.heads
            const forked =
              ownLine.length === 0
                ? Option.none<string>()
                : yield* commandAnswer(
                    gitText({
                      args: [
                        "--git-dir",
                        custodyGit,
                        "merge-base",
                        canonical.commitId,
                        ...ownLine,
                      ],
                    }),
                  )
            const mergedFrom =
              Option.isSome(forked) &&
              (yield* gitIsAncestor(custodyGit, start, forked.value))
                ? forked.value
                : start
            return yield* Effect.acquireUseRelease(
              fs.makeTempDirectory({
                directory: input.custody.mountPath,
                prefix: "integration-",
              }),
              (root) =>
                Effect.gen(function* () {
                  yield* textCommand({
                    executable: "git",
                    untimed: true,
                    args: [
                      "clone",
                      "--shared",
                      "--no-checkout",
                      gitPath(input.custody.mountPath),
                      root,
                    ],
                  })
                  yield* textCommand({
                    executable: "git",
                    untimed: true,
                    cwd: root,
                    args: [
                      "fetch",
                      custodyGit,
                      `${mergedFrom}:refs/heads/integration-original`,
                      `${proposal.commitId}:refs/heads/integration-proposal`,
                      `${canonical.commitId}:refs/heads/integration-canonical`,
                    ],
                  })
                  yield* textCommand({
                    executable: "jj",
                    untimed: true,
                    cwd: root,
                    args: ["git", "init", "--colocate"],
                  })
                  yield* textCommand({
                    executable: "jj",
                    cwd: root,
                    args: [
                      "--ignore-working-copy",
                      "new",
                      mergedFrom,
                      "-m",
                      `Integrate ${input.operationId}`,
                    ],
                  })
                  yield* textCommand({
                    executable: "jj",
                    cwd: root,
                    args: [
                      "--ignore-working-copy",
                      "restore",
                      "--from",
                      proposal.commitId,
                    ],
                  })
                  yield* textCommand({
                    executable: "jj",
                    cwd: root,
                    args: [
                      "--ignore-working-copy",
                      "rebase",
                      "--revisions",
                      "@",
                      "--destination",
                      canonical.commitId,
                    ],
                  })
                  const conflictState = textCommand({
                    executable: "jj",
                    cwd: root,
                    args: [
                      "--ignore-working-copy",
                      "log",
                      "-r",
                      "@",
                      "--no-graph",
                      "-T",
                      "conflict",
                    ],
                  }).pipe(
                    Effect.flatMap(
                      Schema.decodeUnknownEffect(JujutsuConflictStateSchema),
                    ),
                  )
                  const conflictedPaths = textCommand({
                    executable: "jj",
                    cwd: root,
                    args: [
                      "--ignore-working-copy",
                      "resolve",
                      "--list",
                      "-r",
                      "@",
                    ],
                  }).pipe(
                    Effect.map((listed) =>
                      listed.split("\n").flatMap((line) => {
                        const path = line.split(/\s{2,}/u)[0]?.trim()
                        return path ? [path] : []
                      }),
                    ),
                  )
                  const resolutions = input.resolutions ?? []
                  let paths: ReadonlyArray<string> = []
                  if ((yield* conflictState) === "true") {
                    paths = yield* conflictedPaths
                    if (
                      resolutions.length > 0 &&
                      paths.every((path) =>
                        resolutions.some(
                          (resolution) => resolution.path === path,
                        ),
                      )
                    )
                      yield* Effect.forEach(
                        resolutions.filter((resolution) =>
                          paths.includes(resolution.path),
                        ),
                        (resolution) =>
                          textCommand({
                            executable: "jj",
                            cwd: root,
                            args: [
                              "--ignore-working-copy",
                              "restore",
                              "--from",
                              resolution.take === "proposal"
                                ? proposal.commitId
                                : canonical.commitId,
                              "--",
                              resolution.path,
                            ],
                          }),
                        { discard: true },
                      )
                  }
                  const conflict = yield* conflictState
                  if (conflict === "true")
                    return {
                      outcome: "content_conflict" as const,
                      paths: (paths.length > 0
                        ? paths
                        : yield* conflictedPaths
                      ).filter(
                        (path) =>
                          !resolutions.some(
                            (resolution) => resolution.path === path,
                          ),
                      ),
                      message:
                        "Jujutsu retained a structural conflict while combining the exact original, proposal, and canonical trees.",
                    }
                  const mergedCommit = yield* textCommand({
                    executable: "jj",
                    cwd: root,
                    args: [
                      "--ignore-working-copy",
                      "log",
                      "-r",
                      "@",
                      "--no-graph",
                      "-T",
                      "commit_id",
                    ],
                  })
                  const tree = yield* textCommand({
                    executable: "git",
                    cwd: root,
                    args: ["rev-parse", `${mergedCommit}^{tree}`],
                  })
                  const folding = yield* foldingPaths({
                    git: (args) =>
                      textCommand({ executable: "git", cwd: root, args }),
                    canonical: canonical.commitId,
                    tree,
                  })
                  if (folding.length > 0)
                    return {
                      outcome: "unsupported" as const,
                      message: folderTreeFoldingMessage(folding),
                    }
                  const onCanonical =
                    ownLine.length > 0 &&
                    Option.contains(forked, canonical.commitId)
                  const parents = onCanonical
                    ? ownLine
                    : [canonical.commitId, ...ownLine]
                  const described = options.value.description !== undefined
                  const [line] = ownLine
                  const [canonicalTree = "", lineTree] = (yield* textCommand({
                    executable: "git",
                    cwd: root,
                    args: [
                      "rev-parse",
                      `${canonical.commitId}^{tree}`,
                      ...(onCanonical && ownLine.length === 1
                        ? [`${line}^{tree}`]
                        : []),
                    ],
                  })).split("\n")
                  const asMade = lineTree === tree ? line : undefined
                  const nothing = asMade === undefined && canonicalTree === tree
                  const editsTitle = landedEditsTitle(input)
                  const looseTree =
                    nothing ||
                    onCanonical ||
                    ownLine.length !== 1 ||
                    line === undefined ||
                    line === proposal.commitId
                      ? undefined
                      : yield* textCommand({
                          executable: "git",
                          cwd: root,
                          args: [
                            "rev-parse",
                            `${line}^{tree}`,
                            `${proposal.commitId}^{tree}`,
                          ],
                        }).pipe(
                          Effect.map((trees) => {
                            const [held = "", proposed = ""] = trees.split("\n")
                            return held === proposed ? undefined : proposed
                          }),
                        )
                  const loose =
                    looseTree === undefined || line === undefined
                      ? undefined
                      : yield* textCommand({
                          executable: "git",
                          cwd: root,
                          env: {
                            ...commitIdentityOr(JUJUTSU_SEAL_IDENTITY, input),
                            GIT_AUTHOR_DATE: input.occurredAt,
                            GIT_COMMITTER_DATE: input.occurredAt,
                          },
                          args: [
                            "commit-tree",
                            looseTree,
                            "-p",
                            line,
                            "-m",
                            editsTitle,
                          ],
                        })
                  const landedParents =
                    loose === undefined ? parents : [canonical.commitId, loose]
                  const note = notesOf([
                    landingNote({
                      landed: nothing
                        ? "nothing"
                        : asMade === undefined
                          ? "commit"
                          : "commits_as_made",
                      described,
                    }),
                    nothing ? undefined : authored.note,
                  ])
                  const commitId = nothing
                    ? canonical.commitId
                    : (asMade ??
                      (yield* textCommand({
                        executable: "git",
                        cwd: root,
                        env: {
                          ...commitIdentityOr(JUJUTSU_SEAL_IDENTITY, input),
                          GIT_AUTHOR_DATE: input.occurredAt,
                          GIT_COMMITTER_DATE: input.occurredAt,
                        },
                        args: [
                          "commit-tree",
                          tree,
                          ...landedParents.flatMap((parent) => ["-p", parent]),
                          "-m",
                          options.value.description ??
                            (onCanonical && ownLine.length === 1
                              ? editsTitle
                              : ownLine.length === 0
                                ? title
                                : `Integrate ${input.operationId}`),
                        ],
                      })))
                  if (source !== undefined && ownLine.length > 0 && !nothing)
                    sealedSources.set(commitId, {
                      from: source.from,
                      to: source.to,
                      leaveOut: source.leaveOut,
                      version: null,
                      tree,
                      added: null,
                      objects: [],
                      carries:
                        source.carries === undefined
                          ? undefined
                          : { ...source.carries, parents: ownLine },
                      history: yield* landedHistory({
                        gitDir: custodyGit,
                        source,
                        heads: ownLine,
                        rewritten: authored.rewritten,
                        canonical: canonical.commitId,
                        final: proposal.commitId,
                      }),
                      landing: commitId === line ? undefined : commitId,
                    })
                  const preparationId = `jj-integration:${input.operationId}:${input.context.folderId}`
                  yield* textCommand({
                    executable: "git",
                    cwd: root,
                    args: [
                      "update-ref",
                      "refs/heads/integration-result",
                      commitId,
                    ],
                  })
                  yield* textCommand({
                    executable: "jj",
                    cwd: root,
                    args: ["--ignore-working-copy", "git", "import"],
                  })
                  yield* textCommand({
                    executable: "git",
                    cwd: root,
                    args: [
                      "push",
                      gitPath(input.custody.mountPath),
                      `${commitId}:${settlementStagingRef(preparationId)}`,
                      ...(loose === undefined
                        ? []
                        : [`+${loose}:${landedLooseRef(proposal.commitId)}`]),
                    ],
                  })
                  const providerRef = Schema.decodeUnknownSync(
                    JujutsuProviderRefSchema,
                  )({ kind: "jj_commit", commitId })
                  const providerRefDigest = yield* digest(providerRef)
                  return {
                    outcome: "prepared" as const,
                    preparationId,
                    version: {
                      providerRef,
                      providerRefDigest,
                      attestation: {
                        complete: true,
                        conflictFree: true,
                        writableContentAccountedFor: true,
                        providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
                        digest: providerRefDigest,
                        details: {
                          commitId,
                          revision: commitId,
                          original: original.commitId,
                          proposal: proposal.commitId,
                          canonical: canonical.commitId,
                          ...(note === undefined ? {} : { note }),
                        },
                      },
                    },
                    changeSet: yield* changeSetWithHistory({
                      read: yield* changeSet(
                        { cwd: root },
                        canonical.commitId,
                        commitId,
                        {
                          maxPaths: input.maxPaths,
                          maxBytes: input.maxBytes,
                          durableArtifacts: true,
                        },
                      ),
                      source:
                        ownLine.length > 0 && !nothing
                          ? sealedSources.get(commitId)
                          : undefined,
                      custody: input.custody.mountPath,
                      maxBytes: input.maxBytes,
                    }),
                    proposedReviewRef: folderReviewRef(
                      input.context.folderId,
                      input.taskRef.taskId,
                    ),
                  }
                }),
              (root) => fs.remove(root, { recursive: true }).pipe(Effect.orDie),
            )
          }),
        ),
      finalizeSettlement: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const ref = yield* decodeProviderRef(input.providerRef)
            const reviewRef = input.reviewRef
            const expectedReviewRef = folderReviewRef(
              input.context.folderId,
              input.taskRef.taskId,
            )
            if (reviewRef !== expectedReviewRef) {
              return yield* Effect.fail(
                providerFailure(
                  "settlement_failed",
                  "Jujutsu settlement finalization requires the exact deterministic Folder and Task review ref.",
                ),
              )
            }
            yield* textCommand({
              executable: "git",
              args: [
                "--git-dir",
                gitPath(input.custody.mountPath),
                "update-ref",
                "--stdin",
              ],
              stdin: Buffer.from(
                [
                  `update refs/outer/versions/${input.versionId.replace(/[^A-Za-z0-9._-]/gu, "-")} ${ref.commitId}`,
                  `update ${reviewRef} ${ref.commitId}`,
                  `delete ${settlementStagingRef(input.preparationId)}`,
                  "",
                ].join("\n"),
              ),
            })
            return { finalized: true, reviewRef }
          }),
        ),
      recoverSettlement: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const bareRepository = gitPath(input.custody.mountPath)
            const preparedRef = settlementStagingRef(input.preparationId)
            const versionRef = `refs/outer/versions/${input.versionId.replace(/[^A-Za-z0-9._-]/gu, "-")}`
            const finalized = yield* commandAnswer(
              textCommand({
                executable: "git",
                args: [
                  "--git-dir",
                  bareRepository,
                  "rev-parse",
                  "--verify",
                  versionRef,
                ],
              }),
            )
            const prepared =
              finalized._tag === "Some"
                ? finalized.value
                : yield* textCommand({
                    executable: "git",
                    args: [
                      "--git-dir",
                      bareRepository,
                      "rev-parse",
                      preparedRef,
                    ],
                  })
            yield* textCommand({
              executable: "git",
              args: [
                "--git-dir",
                bareRepository,
                "update-ref",
                versionRef,
                prepared,
              ],
            })
            const reviewRef = input.reviewRef
            const expectedReviewRef = folderReviewRef(
              input.context.folderId,
              input.taskRef.taskId,
            )
            if (reviewRef !== expectedReviewRef) {
              return yield* Effect.fail(
                providerFailure(
                  "settlement_failed",
                  "Jujutsu settlement recovery requires the exact deterministic Folder and Task review ref.",
                ),
              )
            }
            yield* textCommand({
              executable: "git",
              args: [
                "--git-dir",
                bareRepository,
                "update-ref",
                reviewRef,
                prepared,
              ],
            })
            yield* textCommand({
              executable: "git",
              args: [
                "--git-dir",
                bareRepository,
                "update-ref",
                "-d",
                preparedRef,
              ],
            })
            return { finalized: true, reviewRef }
          }),
        ),
      computeLiveDiff: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const base = yield* decodeProviderRef(input.baseProviderRef)
            const settlementInput = input.settlementInput
            const workspacePath = settlementInput.workspace.mountPath
            const current = yield* currentCopyCommit(
              workspacePath,
              yield* copySettings({
                custody: input.custody.mountPath,
                copy: workspacePath,
              }),
            )
            return {
              changeSet: yield* changeSet(
                { cwd: workspacePath, copyCustody: input.custody.mountPath },
                base.commitId,
                current,
                {
                  maxPaths: input.maxPaths,
                  maxBytes: input.maxBytes,
                  durableArtifacts: false,
                },
              ),
            }
          }),
        ),
      restoreVersion: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const current = yield* decodeProviderRef(
              input.currentVersionRef.providerRef,
            )
            const source = yield* decodeProviderRef(
              input.sourceVersionRef.providerRef,
            )
            const bareRepository = gitPath(input.custody.mountPath)
            const versionRef = `refs/outer/versions/${input.nextVersionId.replace(/[^A-Za-z0-9._-]/gu, "-")}`
            const existing = yield* commandAnswer(
              textCommand({
                executable: "git",
                args: [
                  "--git-dir",
                  bareRepository,
                  "rev-parse",
                  "--verify",
                  versionRef,
                ],
              }),
            )
            const commitId =
              existing._tag === "Some"
                ? existing.value
                : yield* Effect.gen(function* () {
                    const tree = yield* textCommand({
                      executable: "git",
                      args: [
                        "--git-dir",
                        bareRepository,
                        "rev-parse",
                        `${source.commitId}^{tree}`,
                      ],
                    })
                    const restoredCommit = yield* textCommand({
                      executable: "git",
                      args: [
                        "--git-dir",
                        bareRepository,
                        "-c",
                        "user.name=Outer",
                        "-c",
                        "user.email=receipts@outer.local",
                        "commit-tree",
                        tree,
                        "-p",
                        current.commitId,
                        "-F",
                        "-",
                      ],
                      stdin: Buffer.from(
                        `Restore ${input.sourceVersionRef.versionId} as ${input.nextVersionId}\n`,
                      ),
                      env: {
                        GIT_AUTHOR_NAME: "Outer",
                        GIT_AUTHOR_EMAIL: "receipts@outer.local",
                        GIT_AUTHOR_DATE: input.occurredAt,
                        GIT_COMMITTER_NAME: "Outer",
                        GIT_COMMITTER_EMAIL: "receipts@outer.local",
                        GIT_COMMITTER_DATE: input.occurredAt,
                      },
                    })
                    yield* textCommand({
                      executable: "git",
                      args: [
                        "--git-dir",
                        bareRepository,
                        "update-ref",
                        versionRef,
                        restoredCommit,
                      ],
                    })
                    return restoredCommit
                  })
            const providerRef = Schema.decodeUnknownSync(
              JujutsuProviderRefSchema,
            )({ kind: "jj_commit", commitId })
            const providerRefDigest = yield* digest(providerRef)
            const internalRestoreRef = `refs/heads/outer-internal-restore-${input.nextVersionId.replace(/[^A-Za-z0-9._]+/gu, "-")}`
            const restoredChangeSet = yield* Effect.gen(function* () {
              yield* textCommand({
                executable: "git",
                args: [
                  "--git-dir",
                  bareRepository,
                  "update-ref",
                  internalRestoreRef,
                  commitId,
                ],
              })
              yield* textCommand({
                executable: "jj",
                cwd: repositoryPath(input.custody.mountPath),
                args: ["--ignore-working-copy", "git", "import"],
              })
              return yield* changeSet(
                { cwd: repositoryPath(input.custody.mountPath) },
                current.commitId,
                commitId,
                {
                  maxPaths: input.maxPaths,
                  maxBytes: input.maxBytes,
                  durableArtifacts: true,
                },
              )
            }).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  yield* textCommand({
                    executable: "git",
                    args: [
                      "--git-dir",
                      bareRepository,
                      "update-ref",
                      "-d",
                      internalRestoreRef,
                    ],
                  }).pipe(Effect.ignore)
                  yield* textCommand({
                    executable: "jj",
                    cwd: repositoryPath(input.custody.mountPath),
                    args: ["--ignore-working-copy", "git", "import"],
                  }).pipe(Effect.ignore)
                }),
              ),
            )
            return {
              preparedVersion: {
                providerRef,
                providerRefDigest,
                attestation: {
                  complete: true,
                  conflictFree: true,
                  writableContentAccountedFor: true,
                  providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
                  digest: providerRefDigest,
                  details: {
                    commitId,
                    restoredFromVersionId: input.sourceVersionRef.versionId,
                  },
                },
              },
              changeSet: restoredChangeSet,
              restoredFromVersionId: input.sourceVersionRef.versionId,
            }
          }),
        ),

      serveFetch: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const expectedPrefix = `refs/heads/outer/review/${folderRefSegment(input.context.folderId)}/`
            if (
              input.allowedReviewRefs.some(
                (ref) =>
                  !ref.startsWith(expectedPrefix) ||
                  ref.includes("*") ||
                  ref.length === expectedPrefix.length,
              )
            ) {
              return yield* Effect.fail(
                providerFailure(
                  "provider_failed",
                  "Jujutsu fetch authorization did not contain the expected Folder review namespace.",
                ),
              )
            }
            const served = yield* streamedGit({
              args: [
                "-c",
                "transfer.hideRefs=refs/",
                ...input.allowedReviewRefs.flatMap((ref) => [
                  "-c",
                  `transfer.hideRefs=!${ref}`,
                ]),
                "-c",
                "uploadpack.allowTipSHA1InWant=false",
                "-c",
                "uploadpack.allowReachableSHA1InWant=false",
                "-c",
                "uploadpack.allowAnySHA1InWant=false",
                "upload-pack",
                "--stateless-rpc",
                ...(input.operation === "advertise"
                  ? ["--advertise-refs"]
                  : []),
                gitPath(input.custody.mountPath),
              ],
              stdinPath: input.request?.mountPath ?? null,
              stdoutPath: input.response.mountPath,
            })
            return {
              contentType:
                input.operation === "advertise"
                  ? "application/x-git-upload-pack-advertisement"
                  : "application/x-git-upload-pack-result",
              byteLength: served.byteLength,
            }
          }),
        ),
      configureClone: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const clone = yield* inspectJujutsuClone(input.clone.mountPath)
            const before = yield* jujutsuCloneFingerprint(clone.root)
            const remotes = yield* jujutsuCloneRemotes(clone.root)
            const current = remotes.get(input.remoteName)
            if (current !== undefined && current !== input.endpoint) {
              return yield* Effect.fail(
                providerFailure(
                  "remote_name_collision",
                  `Remote ${input.remoteName} is already configured differently. Consent to ${cloneAlternative(input.context.folderId)} to preserve it.`,
                ),
              )
            }
            if (current === undefined) {
              const removeAddedRemote = textCommand({
                executable: "jj",
                cwd: clone.root,
                args: [
                  "--ignore-working-copy",
                  "git",
                  "remote",
                  "remove",
                  input.remoteName,
                ],
              }).pipe(Effect.ignore)
              yield* textCommand({
                executable: "jj",
                cwd: clone.root,
                args: [
                  "--ignore-working-copy",
                  "git",
                  "remote",
                  "add",
                  input.remoteName,
                  input.endpoint,
                ],
              }).pipe(Effect.tapError(() => removeAddedRemote))
            }
            if ((yield* jujutsuCloneFingerprint(clone.root)) !== before) {
              if (current === undefined) {
                yield* textCommand({
                  executable: "jj",
                  cwd: clone.root,
                  args: [
                    "--ignore-working-copy",
                    "git",
                    "remote",
                    "remove",
                    input.remoteName,
                  ],
                }).pipe(Effect.ignore)
              }
              return yield* Effect.fail(
                providerFailure(
                  "local_clone_identity_mismatch",
                  "Configuring the Folder remote changed the Jujutsu working copy.",
                ),
              )
            }
            return {
              adapterId: "outer.vcs.jj.clone-adapter.v1",
              cloneIdentity: clone.identity,
              disposition:
                current === undefined ? "configured" : "already_configured",
            }
          }),
        ),
      fetchClone: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const clone = yield* inspectJujutsuClone(input.clone.mountPath)
            if (clone.identity !== input.cloneIdentity) {
              return yield* Effect.fail(
                providerFailure(
                  "local_clone_identity_mismatch",
                  "The computer-local path handle now resolves to another Jujutsu clone.",
                ),
              )
            }
            const endpoint = (yield* jujutsuCloneRemotes(clone.root)).get(
              input.remoteName,
            )
            if (endpoint !== input.endpoint) {
              return yield* Effect.fail(
                providerFailure(
                  "local_clone_identity_mismatch",
                  "The configured Jujutsu remote no longer matches the consented endpoint.",
                ),
              )
            }
            const before = yield* jujutsuCloneFingerprint(clone.root)
            yield* textCommand({
              executable: "jj",
              untimed: true,
              cwd: clone.root,
              args: [
                "--ignore-working-copy",
                "git",
                "fetch",
                "--remote",
                input.remoteName,
              ],
              credentialBindings: [
                ...transportCredentialBindings,
                input.authorization,
              ],
            })
            if ((yield* jujutsuCloneFingerprint(clone.root)) !== before) {
              return yield* Effect.fail(
                providerFailure(
                  "local_clone_identity_mismatch",
                  "Jujutsu fetch changed the working-copy commit or files.",
                ),
              )
            }
            return { verified: true }
          }),
        ),
      removeClone: (input) =>
        runPlatform(
          Effect.gen(function* () {
            const clone = yield* inspectJujutsuClone(input.clone.mountPath)
            if (clone.identity !== input.cloneIdentity)
              return { removed: false }
            const endpoint = (yield* jujutsuCloneRemotes(clone.root)).get(
              input.remoteName,
            )
            if (endpoint !== input.endpoint) return { removed: false }
            const before = yield* jujutsuCloneFingerprint(clone.root)
            yield* textCommand({
              executable: "jj",
              cwd: clone.root,
              args: [
                "--ignore-working-copy",
                "git",
                "remote",
                "remove",
                input.remoteName,
              ],
            })
            if ((yield* jujutsuCloneFingerprint(clone.root)) !== before) {
              return yield* Effect.fail(
                providerFailure(
                  "local_clone_identity_mismatch",
                  "Removing the Folder remote changed the Jujutsu working copy.",
                ),
              )
            }
            return { removed: true }
          }),
        ),

      releaseStaging: (input) =>
        runPlatform(
          textCommand({
            executable: "git",
            args: [
              "--git-dir",
              gitPath(input.staging.mountPath),
              "update-ref",
              "-d",
              settlementStagingRef(input.preparationId),
            ],
          }).pipe(Effect.as({ released: true })),
        ),
    }),
  )
}

export const JujutsuFolderKindMetadata = Schema.decodeUnknownSync(
  FolderKindMetadataSchema,
)({
  schemaVersion: FOLDER_KIND_METADATA_SCHEMA_VERSION,
  kindId: "outer.vcs.jj",

  family: "materializable_file_tree",
  displayName: "Jujutsu repository",
  description: "A Jujutsu repository with provider-owned colocated custody.",
  icon: "git-compare",
  descriptorSchemaVersion: JUJUTSU_FOLDER_DESCRIPTOR_SCHEMA_VERSION,
  readableDescriptorSchemaVersions: [JUJUTSU_FOLDER_DESCRIPTOR_SCHEMA_VERSION],
  credentialPolicy: "optional",
  defaultAccess: "read_write",
  writerPolicy: "optimistic_cas",
  registrationFields: [
    {
      field: "remote",
      label: "Remote URL",
      description: "HTTPS or SSH Git-compatible remote.",
      control: "url",
      required: true,
      defaultValue: null,
      options: [],
    },
    {
      field: "defaultBookmark",
      label: "Default bookmark",
      description: null,
      control: "text",
      required: true,
      defaultValue: "main",
      options: [],
    },
  ],

  supportsLiveDiff: true,
  supportsFetch: true,

  workspaceObservation: { folderStatePathPrefixes: [".git", ".jj"] },
  requiredRuntimePacks: ["outer.git", "outer.jujutsu"],
  ownerFolder: { precedence: 2 },
  providerId: "jujutsu-folder-kind",
  providerProtocolVersion: FOLDER_KIND_PROVIDER_PROTOCOL_VERSION,
  providerArtifactFingerprint: `sha256:${"2".repeat(64)}`,
  providerRefFormatVersion: JJ_COMMIT_REF_FORMAT_VERSION,
  readableProviderRefFormatVersions: [JJ_COMMIT_REF_FORMAT_VERSION],
  trustRequirement: "product_signed_first_party",
})

export function jujutsuRuntimePack(
  context: Pick<ProtocolProviderRuntimeInputWithoutStorage, "runtimePacks">,
  name: "git" | "jj",
) {
  const packId = name === "git" ? "outer.git" : "outer.jujutsu"
  const executable = context.runtimePacks?.[packId]
  if (
    !executable ||
    executable.packId !== packId ||
    executable.entrypoint !== name ||
    !executable.grantRef.trim()
  ) {
    throw new Error(
      `Jujutsu Folders require the selected-computer ${packId} runtime-pack grant.`,
    )
  }
  return executable
}

export function jujutsuRuntimePackPair(
  context: Pick<ProtocolProviderRuntimeInputWithoutStorage, "runtimePacks">,
) {
  const git = jujutsuRuntimePack(context, "git")
  const jujutsu = jujutsuRuntimePack(context, "jj")
  if (git.resolutionSetFingerprint !== jujutsu.resolutionSetFingerprint) {
    throw new Error(
      "Jujutsu Folders require Git and Jujutsu grants from one selected-computer Runtime Pack resolution set.",
    )
  }
  return { git, jujutsu }
}

export function runtimePackJujutsuCommand(input: {
  readonly context: Pick<
    ProtocolProviderRuntimeInputWithoutStorage,
    "hostControl"
  >
  readonly gitPack: ProtocolProviderRuntimePackEntrypoint
  readonly jjPack: ProtocolProviderRuntimePackEntrypoint
  readonly command: JujutsuCommandInput
}) {
  const runtimePackControl = input.context.hostControl?.runtimePack
  if (!runtimePackControl) {
    return Effect.fail(
      new Error("Jujutsu Folders require runtime-pack host control."),
    )
  }
  const credentialBindings = input.command.credentialBindings ?? []
  const pack = input.command.executable === "jj" ? input.jjPack : input.gitPack
  const args = jujutsuCommandArguments(
    input.command.executable,
    input.command.args,
    "git",
  )
  let executionInput: Parameters<typeof runtimePackControl.execute>[0] = {
    grantRef: pack.grantRef,
    args,
    environment: { ...input.command.env },
  }
  if (credentialBindings.length > 0) {
    executionInput = {
      ...executionInput,
      credentialBindings: [...credentialBindings],
    }
  }
  if (!input.command.untimed) {
    executionInput = { ...executionInput, timeoutMs: 120_000 }
  }
  if (input.command.cwd) {
    executionInput = {
      ...executionInput,
      workingDirectory: input.command.cwd,
    }
  }
  if (input.command.sandbox) {
    executionInput = { ...executionInput, sandbox: input.command.sandbox }
  }
  if (input.command.stdin) {
    executionInput = {
      ...executionInput,
      stdinBase64: Buffer.from(input.command.stdin).toString("base64"),
    }
  }
  return Effect.tryPromise({
    try: () => runtimePackControl.execute(executionInput),
    catch: (refused) =>
      hostRefusalCode(refused) === "confinement_unavailable"
        ? providerFailure(
            "provider_failed",
            `Outer runs Jujutsu on a Task's copy only inside a sandbox, and this computer cannot make one, so the copy was not read, sealed or merged. ${Predicate.isError(refused) ? refused.message.trim() : ""} Install bubblewrap at /usr/bin/bwrap, then try again.`,
          )
        : commandNotRunByHost(refused),
  }).pipe(
    Effect.flatMap((result) =>
      result.status === 0 && !result.timedOut
        ? Effect.succeed(Buffer.from(result.stdoutBase64, "base64"))
        : Effect.fail(
            providerFailure(
              "provider_failed",
              result.stderr.trim() || "Jujutsu runtime-pack command failed.",
              result.status === null || result.timedOut,
            ),
          ),
    ),
  )
}

export const jujutsuFolderProvider = Provider.make({
  id: "jujutsu-folder-kind",
  displayName: "Jujutsu Folders",
  description: "Jujutsu repository Folder provider.",
  enabledByDefault: true,
  scope: "space",
  activationEvents: [],
  capabilities: [
    {
      type: "folder_kind_provider",
      providerId: "jujutsu-folder-kind",
      serviceId: "jujutsu-folder-kind",
      protocol: {
        id: FOLDER_KIND_PROVIDER_PROTOCOL_ID,
        version: FOLDER_KIND_PROVIDER_PROTOCOL_VERSION,
        range: FOLDER_KIND_PROVIDER_PROTOCOL_RANGE,
      },
      lifecycleScope: "space",
      metadata: JujutsuFolderKindMetadata,
    },
  ],
  resolveState() {
    return { available: true }
  },
  ...FolderKindProviderProtocol.provide((context) =>
    Effect.gen(function* () {
      const digestCrypto = yield* Crypto.Crypto
      const settings = Schema.decodeUnknownSync(
        JujutsuFolderProviderSettingsSchema,
      )(context.config ?? context.userSettings ?? {})
      const runtimePackPair = jujutsuRuntimePackPair(context)
      return makeJujutsuFolderProvider({
        digestCrypto,
        jjExecutable: "runtime-pack-grant:outer.jujutsu:jj",
        gitExecutable: "runtime-pack-grant:outer.git:git",
        gitCommand: "git",
        executeCommand: (command) =>
          runtimePackJujutsuCommand({
            context,
            gitPack: runtimePackPair.git,
            jjPack: runtimePackPair.jujutsu,
            command,
          }),
        streamGitCommand: (command) => {
          const sessions = runtimePackSessions(context.hostControl?.runtimePack)
          return sessions === null
            ? Effect.fail(
                new FetchExchangeError({
                  code: "command_not_run",
                  message:
                    "Jujutsu Folders require runtime-pack host sessions.",
                }),
              )
            : streamRuntimePackCommand({
                sessions,
                command: {
                  grantRef: runtimePackPair.git.grantRef,
                  args: [...GATEWAY_GIT_FLAGS, ...command.args],
                  environment: {},
                },
                stdinPath: command.stdinPath,
                stdoutPath: command.stdoutPath,
              })
        },
        tlsCertificateAuthorityFile: settings.tlsCertificateAuthorityFile,
        transportAuthorization: settings.transportAuthorization,
      })
    }).pipe(Effect.provide(NodeCrypto.layer)),
  ),
})
