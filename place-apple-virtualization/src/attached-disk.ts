import {
  planReadOnlyDiskImage,
  placeError,
  type PlaceError,
  writeReadOnlyDiskImage,
} from "@outer/services/place"
import type { RuntimeExecutableResolvedTargetArtifact } from "@outer/services/runtime-executable"
import { StreamingHash } from "@outer/services/streaming-hash"
import { Clock, Deferred, Effect, Option, Ref, Result, Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import type { ChildProcessSpawner } from "effect/process"
import { digestFile, digestText } from "#apple-virtualization/digest"
import { runBoundedHostCommand } from "#apple-virtualization/host-command"
import {
  APPLE_MACOS_DESKTOP_COMMAND_PATH,
  appleMacosDesktopCommandScript,
} from "#apple-virtualization/macos-desktop-command"
import * as Crypto from "@outer/utils/crypto"
import * as Hex from "effect/encoding/Hex"

const APPLE_ATTACHED_DISK_FOLDER = "attached-disks"
const APPLE_LINUX_ATTACHED_DISK_SCHEMA_VERSION =
  "outer.apple-virtualization.attached-disk.v1" as const
const APPLE_MACOS_ATTACHED_DISK_SCHEMA_VERSION =
  "outer.apple-virtualization.attached-disk.macos.v1" as const
export const APPLE_MACOS_ATTACHED_DISK_VOLUME_NAME = "OuterAttached"
const HDIUTIL_EXECUTABLE = "/usr/bin/hdiutil"

export type AppleAttachedDiskGuest = "linux" | "macos"

const ATTACHED_DISK_SCHEMA_VERSIONS = {
  linux: APPLE_LINUX_ATTACHED_DISK_SCHEMA_VERSION,
  macos: APPLE_MACOS_ATTACHED_DISK_SCHEMA_VERSION,
} as const

const GUEST_NAMES = { linux: "Linux", macos: "macOS" } as const

const STAGED_SUFFIXES = { linux: "img.staged", macos: "staged.dmg" } as const

const AttachedDiskRecordSchema = Schema.Struct({
  schemaVersion: Schema.Literals([
    APPLE_LINUX_ATTACHED_DISK_SCHEMA_VERSION,
    APPLE_MACOS_ATTACHED_DISK_SCHEMA_VERSION,
  ]),
  treeKey: Schema.String,
  sha256: Schema.String,
  bytes: Schema.Number,
  runtimeDigest: Schema.String,
  execServerDigest: Schema.String,
})

export type AppleAttachedDisk = typeof AttachedDiskRecordSchema.Type & {
  readonly path: string
}

const decodeRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AttachedDiskRecordSchema),
)

export const appleAttachedDiskTreeKey = (
  artifact: RuntimeExecutableResolvedTargetArtifact,
  guest: AppleAttachedDiskGuest,
) =>
  Effect.gen(function* () {
    const desktopCommand =
      guest === "macos"
        ? { desktopCommand: yield* digestText(appleMacosDesktopCommandScript) }
        : {}
    const digest = yield* digestText(
      JSON.stringify({
        schemaVersion: ATTACHED_DISK_SCHEMA_VERSIONS[guest],
        runtime: artifact.manifest.identity.sha256,
        execServer: artifact.execServer.sha256,
        ...desktopCommand,
      }),
    )
    return digest.replace(/^sha256:/u, "")
  })

const fileReader =
  (fs: FileSystem, paths: ReadonlyMap<string, string>) =>
  (input: {
    readonly contentDigest: string
    readonly offset: number
    readonly maxBytes: number
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = paths.get(input.contentDigest)
        if (source === undefined)
          return yield* Effect.fail(
            new Error(`No file holds ${input.contentDigest}.`),
          )
        const file = yield* fs.open(source, { flag: "r" })
        yield* file.seek(BigInt(input.offset), "start")
        const buffer = new Uint8Array(input.maxBytes)
        const read = yield* file.read(buffer)
        return buffer.subarray(0, read)
      }),
    ).pipe(
      Effect.mapError((cause) =>
        cause instanceof Error ? cause : new Error(String(cause)),
      ),
    )

type AttachedDiskImageInput = {
  readonly root: string
  readonly treeKey: string
  readonly artifact: RuntimeExecutableResolvedTargetArtifact
  readonly staged: string
}

const writeLinuxAttachedDisk = (input: AttachedDiskImageInput) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const runtimeDigest = input.artifact.manifest.identity.sha256
    const execServerDigest = input.artifact.execServer.sha256
    const uuid = Hex.decode(input.treeKey.slice(0, 32))
    if (Result.isFailure(uuid))
      return yield* Effect.fail(
        new Error(`${input.treeKey} is not a hex tree key.`),
      )
    const plan = yield* planReadOnlyDiskImage({
      uuid: uuid.success,
      trees: [
        {
          name: input.treeKey,
          entries: [
            { kind: "directory", path: "exec-server", mode: 0o755 },
            {
              kind: "file",
              path: "exec-server/outer-exec-server",
              mode: 0o755,
              byteLength: input.artifact.execServer.byteCount,
              contentDigest: execServerDigest,
            },
            { kind: "directory", path: "runtime", mode: 0o755 },
            {
              kind: "file",
              path: `runtime/${runtimeDigest.replace(/^sha256:/u, "")}`,
              mode: 0o755,
              byteLength: input.artifact.manifest.byteCount,
              contentDigest: runtimeDigest,
            },
          ],
        },
      ],
    })
    return yield* writeReadOnlyDiskImage({
      plan,
      target: input.staged,
      content: fileReader(
        fs,
        new Map([
          [execServerDigest, input.artifact.execServer.executablePath],
          [runtimeDigest, input.artifact.executablePath],
        ]),
      ),
    })
  })

const stageCheckedFile = (input: {
  readonly source: string
  readonly target: string
  readonly digest: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    yield* fs.copyFile(input.source, input.target)
    yield* fs.chmod(input.target, 0o755)
    const staged = yield* digestFile({ path: input.target })
    return staged.digest === input.digest
      ? staged
      : yield* Effect.fail(
          new Error(
            `${input.source} reads ${staged.digest}, not ${input.digest}, so it was not put on the read-only Outer disk.`,
          ),
        )
  })

const writeMacosAttachedDisk = (input: AttachedDiskImageInput) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const tree = path.join(input.root, `.${input.treeKey}.tree`)
    yield* fs.remove(tree, { recursive: true, force: true })
    yield* fs.makeDirectory(path.join(tree, "exec-server"), {
      recursive: true,
      mode: 0o755,
    })
    yield* fs.makeDirectory(path.join(tree, "runtime"), { mode: 0o755 })
    const desktopCommand = path.join(tree, APPLE_MACOS_DESKTOP_COMMAND_PATH)
    yield* fs.makeDirectory(path.dirname(desktopCommand), { mode: 0o755 })
    yield* fs.writeFileString(desktopCommand, appleMacosDesktopCommandScript)
    yield* fs.chmod(desktopCommand, 0o755)
    yield* stageCheckedFile({
      source: input.artifact.execServer.executablePath,
      target: path.join(tree, "exec-server", "outer-exec-server"),
      digest: input.artifact.execServer.sha256,
    })
    yield* stageCheckedFile({
      source: input.artifact.executablePath,
      target: path.join(
        tree,
        "runtime",
        input.artifact.manifest.identity.sha256.replace(/^sha256:/u, ""),
      ),
      digest: input.artifact.manifest.identity.sha256,
    })
    yield* runBoundedHostCommand({
      executable: HDIUTIL_EXECUTABLE,
      arguments_: [
        "makehybrid",
        "-quiet",
        "-hfs",
        "-hfs-volume-name",
        APPLE_MACOS_ATTACHED_DISK_VOLUME_NAME,
        "-o",
        input.staged,
        tree,
      ],
    }).pipe(
      Effect.mapError(
        (cause) =>
          new Error(`hdiutil could not make the disk: ${cause.message}`),
      ),
      Effect.ensuring(
        fs.remove(tree, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    )
    const written = yield* digestFile({ path: input.staged })
    return { sha256: written.digest, bytes: written.bytes }
  })

const makeAttachedDisk = (input: {
  readonly root: string
  readonly treeKey: string
  readonly artifact: RuntimeExecutableResolvedTargetArtifact
  readonly guest: AppleAttachedDiskGuest
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const startedAt = yield* Clock.currentTimeMillis
    yield* fs.makeDirectory(input.root, { recursive: true, mode: 0o700 })
    const staged = path.join(
      input.root,
      `.${input.treeKey}.${STAGED_SUFFIXES[input.guest]}`,
    )
    yield* fs.remove(staged, { force: true })
    const written = yield* (
      input.guest === "linux" ? writeLinuxAttachedDisk : writeMacosAttachedDisk
    )({ ...input, staged })
    const target = path.join(input.root, `${input.treeKey}.img`)
    yield* fs.chmod(staged, 0o444)
    yield* fs.rename(staged, target)
    const record = {
      schemaVersion: ATTACHED_DISK_SCHEMA_VERSIONS[input.guest],
      treeKey: input.treeKey,
      sha256: written.sha256,
      bytes: written.bytes,
      runtimeDigest: input.artifact.manifest.identity.sha256,
      execServerDigest: input.artifact.execServer.sha256,
    }
    yield* fs.writeFileString(
      path.join(input.root, `${input.treeKey}.json`),
      `${JSON.stringify(record)}\n`,
    )
    yield* Effect.logInfo(
      `Made the read-only Outer disk for ${GUEST_NAMES[input.guest]} VMs in ${String((yield* Clock.currentTimeMillis) - startedAt)} ms (${String(written.bytes)} bytes, ${written.sha256}).`,
    )
    return { ...record, path: target }
  })

const heldAttachedDisk = (input: {
  readonly root: string
  readonly treeKey: string
  readonly guest: AppleAttachedDiskGuest
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const target = path.join(input.root, `${input.treeKey}.img`)
    const recordFile = path.join(input.root, `${input.treeKey}.json`)
    if (!(yield* fs.exists(target)) || !(yield* fs.exists(recordFile)))
      return Option.none<AppleAttachedDisk>()
    const record = yield* decodeRecord(yield* fs.readFileString(recordFile))
    const held = yield* digestFile({ path: target })
    if (
      record.schemaVersion !== ATTACHED_DISK_SCHEMA_VERSIONS[input.guest] ||
      held.digest !== record.sha256 ||
      held.bytes !== record.bytes
    ) {
      yield* Effect.logWarning(
        `The read-only Outer disk ${target} no longer matches its digest, so it is made again.`,
      )
      yield* fs.chmod(target, 0o600).pipe(Effect.ignore)
      yield* fs.remove(target, { force: true })
      return Option.none<AppleAttachedDisk>()
    }
    return Option.some({ ...record, path: target })
  }).pipe(Effect.orElseSucceed(() => Option.none<AppleAttachedDisk>()))

export const makeAppleAttachedDisks = Effect.gen(function* () {
  const services = yield* Effect.context<
    | FileSystem
    | Path
    | StreamingHash
    | Crypto.Crypto
    | ChildProcessSpawner.ChildProcessSpawner
  >()
  const held = yield* Ref.make(
    new Map<string, Deferred.Deferred<AppleAttachedDisk, PlaceError>>(),
  )
  const forHost = (input: {
    readonly privateStateRoot: string
    readonly artifact: RuntimeExecutableResolvedTargetArtifact
    readonly guest: AppleAttachedDiskGuest
  }): Effect.Effect<AppleAttachedDisk, PlaceError> =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const path = yield* Path
      const treeKey = yield* appleAttachedDiskTreeKey(
        input.artifact,
        input.guest,
      )
      const root = path.join(input.privateStateRoot, APPLE_ATTACHED_DISK_FOLDER)
      const key = `${root}\0${treeKey}`
      const fresh = yield* Deferred.make<AppleAttachedDisk, PlaceError>()
      const current = yield* Ref.modify(held, (map) => {
        const known = map.get(key)
        return known === undefined
          ? [{ deferred: fresh, owner: true }, new Map(map).set(key, fresh)]
          : [{ deferred: known, owner: false }, map]
      })
      if (current.owner)
        yield* Effect.gen(function* () {
          const found = yield* heldAttachedDisk({
            root,
            treeKey,
            guest: input.guest,
          })
          return Option.isSome(found)
            ? found.value
            : yield* makeAttachedDisk({
                root,
                treeKey,
                artifact: input.artifact,
                guest: input.guest,
              })
        }).pipe(
          Effect.mapError((cause) =>
            placeError({
              code: "provider_unavailable",
              message: `The read-only Outer disk for ${GUEST_NAMES[input.guest]} VMs could not be made: ${cause instanceof Error ? cause.message : String(cause)}`,
              retryable: true,
            }),
          ),
          Effect.tapError(() =>
            Ref.update(held, (map) => {
              const next = new Map(map)
              next.delete(key)
              return next
            }),
          ),
          Effect.exit,
          Effect.flatMap((exit) => Deferred.done(current.deferred, exit)),
        )
      const disk = yield* Deferred.await(current.deferred)
      const present = yield* fs.stat(disk.path).pipe(
        Effect.map((info) => Number(info.size) === disk.bytes),
        Effect.orElseSucceed(() => false),
      )
      if (present) return disk
      yield* Effect.logWarning(
        `The read-only Outer disk ${disk.path} is gone, so it is made again.`,
      )
      yield* Ref.update(held, (map) => {
        if (map.get(key) !== current.deferred) return map
        const next = new Map(map)
        next.delete(key)
        return next
      })
      return yield* forHost(input)
    }).pipe(Effect.provide(services))
  return { forHost }
})

export type AppleAttachedDisksApi = Effect.Success<
  typeof makeAppleAttachedDisks
>
