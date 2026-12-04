import {
  planReadOnlyDiskImage,
  writeReadOnlyDiskImage,
} from "@outer/services/place"
import { nodeStreamingHashLayer } from "@outer/services/streaming-hash"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { CryptoHasher } from "bun"
import {
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Semaphore,
  Stream,
} from "effect"
import { ChildProcessSpawner } from "effect/process"
import { firecrackerHostProcessEnvironment } from "#firecracker/host-process-environment"
import { FirecrackerPrivilegedBrokerError } from "#firecracker/privileged-broker-protocol"
import * as Hex from "effect/encoding/Hex"
export { firecrackerOuterDriveRoot } from "#firecracker/outer-drive-layout"
import {
  fileIdentityAcrossLinksOf,
  readVerifiedDigests,
  writeVerifiedDigests,
} from "#firecracker/verified-digests"
import { hashManagedGuestFile } from "#firecracker/managed-guest-image"

const FIRECRACKER_OUTER_DRIVE_KEEP = 4

const VERIFIED_FILE = "verified.json"
const MAXIMUM_FILE_BYTES = 1_073_741_824
const READ_AS_GATEWAY_USER = "/usr/bin/setpriv"
const READ_FILE = "/usr/bin/cat"
const READER_GROUP = 65_534
const READ_DEADLINE = "2 minutes"

export type FirecrackerOuterFile = {
  readonly path: string
  readonly sha256: string
  readonly bytes: number
}

export type FirecrackerOuterFiles = {
  readonly runtime: FirecrackerOuterFile
  readonly execServer: FirecrackerOuterFile
}

export const namedFirecrackerOuterFiles = (named: {
  readonly runtimeSha256: string
  readonly execServerSha256: string
  readonly outerFiles: {
    readonly runtime: { readonly path: string; readonly bytes: number }
    readonly execServer: { readonly path: string; readonly bytes: number }
  }
}): FirecrackerOuterFiles => ({
  runtime: {
    path: named.outerFiles.runtime.path,
    sha256: named.runtimeSha256,
    bytes: named.outerFiles.runtime.bytes,
  },
  execServer: {
    path: named.outerFiles.execServer.path,
    sha256: named.execServerSha256,
    bytes: named.outerFiles.execServer.bytes,
  },
})

const refused = (code: string, message: string) =>
  new FirecrackerPrivilegedBrokerError({ code, message })

const keyOf = (files: FirecrackerOuterFiles) =>
  new CryptoHasher("sha256")
    .update(
      JSON.stringify({
        schemaVersion: "outer.firecracker-outer-drive.v1",
        runtime: files.runtime.sha256,
        execServer: files.execServer.sha256,
      }),
    )
    .digest("hex")

export const makeFirecrackerOuterDriveStore = (input: {
  readonly root: string
  readonly gatewayUid: number
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const gate = yield* Semaphore.make(1)
    yield* fs.makeDirectory(input.root, { recursive: true, mode: 0o700 })
    yield* fs.chmod(input.root, 0o700)
    for (const name of yield* fs.readDirectory(input.root))
      if (name.startsWith(".staging-"))
        yield* fs.remove(path.join(input.root, name), {
          recursive: true,
          force: true,
        })
    const recordPath = path.join(input.root, VERIFIED_FILE)
    const storedPath = (key: string) => path.join(input.root, `${key}.ext4`)

    const discard = (target: string) =>
      fs.remove(target, { force: true }).pipe(Effect.as(Option.none<string>()))

    const held = (key: string) =>
      Effect.gen(function* () {
        const target = storedPath(key)
        const info = yield* fs.stat(target).pipe(Effect.option)
        const record = (yield* readVerifiedDigests(recordPath))[`${key}.ext4`]
        if (
          Option.isNone(info) ||
          info.value.type !== "File" ||
          Option.getOrUndefined(info.value.uid) !== process.getuid?.() ||
          record === undefined
        )
          return yield* discard(target)
        const identity = yield* fileIdentityAcrossLinksOf(target)
        if (Option.isSome(identity) && identity.value === record.identity)
          return Option.some(target)
        const content = yield* hashManagedGuestFile(
          target,
          Number(info.value.size),
        ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.option)
        const now = yield* fileIdentityAcrossLinksOf(target)
        if (
          Option.isNone(content) ||
          content.value.sha256 !== record.sha256 ||
          Option.isNone(now)
        )
          return yield* discard(target)
        yield* writeVerifiedDigests(recordPath, {
          ...(yield* readVerifiedDigests(recordPath)),
          [`${key}.ext4`]: { identity: now.value, sha256: record.sha256 },
        })
        return Option.some(target)
      })

    const copyIn = (file: FirecrackerOuterFile, target: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (
            !path.isAbsolute(file.path) ||
            (yield* fs.realPath(file.path)) !== file.path
          )
            return yield* Effect.fail(
              refused(
                "outer_file_path",
                `${file.path} is not a canonical path, so the broker did not read it.`,
              ),
            )
          if (file.bytes > MAXIMUM_FILE_BYTES)
            return yield* Effect.fail(
              refused("outer_file_size", `${file.path} is too large.`),
            )
          const info = yield* fs.stat(file.path)
          if (
            info.type !== "File" ||
            Option.getOrUndefined(info.uid) !== input.gatewayUid ||
            Number(info.size) !== file.bytes
          )
            return yield* Effect.fail(
              refused(
                "outer_file_owner",
                `${file.path} is not a regular file of the Gateway's user with the size the Gateway named, so the broker did not read it.`,
              ),
            )
          const output = yield* fs.open(target, { flag: "wx", mode: 0o600 })
          const reader = yield* spawnProjectedCommand(
            makeProjectedCommand(
              READ_AS_GATEWAY_USER,
              [
                `--reuid=${String(input.gatewayUid)}`,
                `--regid=${String(READER_GROUP)}`,
                "--clear-groups",
                "--no-new-privs",
                "--",
                READ_FILE,
                "--",
                file.path,
              ],
              {
                stdin: "ignore",
                stdout: "pipe",
                stderr: "ignore",
                environmentProjection: yield* firecrackerHostProcessEnvironment,
              },
            ),
          ).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              spawner,
            ),
            Effect.mapError(() =>
              refused(
                "outer_file_read",
                `The broker could not start ${READ_AS_GATEWAY_USER} to read ${file.path} as the Gateway's user.`,
              ),
            ),
          )
          const hasher = new CryptoHasher("sha256")
          let copied = 0
          yield* Stream.runForEach(reader.stdout, (chunk) =>
            Effect.gen(function* () {
              copied += chunk.byteLength
              if (copied > file.bytes)
                return yield* Effect.fail(
                  refused("outer_file_size", `${file.path} grew while read.`),
                )
              hasher.update(chunk)
              return yield* output.writeAll(chunk)
            }),
          )
          const exitCode = Number(yield* reader.exitCode)
          if (exitCode !== 0)
            return yield* Effect.fail(
              refused(
                "outer_file_read",
                `${file.path} could not be read as the Gateway's user: ${READ_AS_GATEWAY_USER} and ${READ_FILE} exited ${String(exitCode)}.`,
              ),
            )
          yield* output.sync
          if (
            copied !== file.bytes ||
            `sha256:${hasher.digest("hex")}` !== file.sha256
          )
            return yield* Effect.fail(
              refused(
                "outer_file_digest",
                `${file.path}, read as the Gateway's user, does not match the digest the Gateway named.`,
              ),
            )
          return target
        }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: READ_DEADLINE,
          orElse: () =>
            Effect.fail(
              refused(
                "outer_file_read",
                `${file.path} was not read within ${READ_DEADLINE}.`,
              ),
            ),
        }),
      )

    const contentOf =
      (staged: ReadonlyMap<string, string>) =>
      (request: {
        readonly contentDigest: string
        readonly offset: number
        readonly maxBytes: number
      }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const source = staged.get(request.contentDigest)
            if (source === undefined)
              return yield* Effect.fail(
                new Error(`No staged file holds ${request.contentDigest}.`),
              )
            const file = yield* fs.open(source, { flag: "r" })
            yield* file.seek(BigInt(request.offset), "start")
            const buffer = new Uint8Array(request.maxBytes)
            const read = yield* file.read(buffer)
            return buffer.subarray(0, read)
          }),
        ).pipe(
          Effect.mapError((cause) =>
            cause instanceof Error ? cause : new Error(String(cause)),
          ),
        )

    const make = (key: string, files: FirecrackerOuterFiles) =>
      Effect.scoped(
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis
          const staging = yield* fs.makeTempDirectoryScoped({
            directory: input.root,
            prefix: ".staging-",
          })
          const runtimeCopy = path.join(staging, "runtime")
          const execServerCopy = path.join(staging, "exec-server")
          yield* copyIn(files.runtime, runtimeCopy)
          yield* copyIn(files.execServer, execServerCopy)
          const uuid = Hex.decode(key.slice(0, 32))
          if (Result.isFailure(uuid))
            return yield* Effect.fail(
              refused("outer_drive_key", "The drive key is not hex."),
            )
          const plan = yield* planReadOnlyDiskImage({
            uuid: uuid.success,
            trees: [
              {
                name: key,
                entries: [
                  { kind: "directory", path: "exec-server", mode: 0o755 },
                  {
                    kind: "file",
                    path: "exec-server/outer-exec-server",
                    mode: 0o755,
                    byteLength: files.execServer.bytes,
                    contentDigest: files.execServer.sha256,
                  },
                  { kind: "directory", path: "runtime", mode: 0o755 },
                  {
                    kind: "file",
                    path: `runtime/${files.runtime.sha256.replace(/^sha256:/u, "")}`,
                    mode: 0o755,
                    byteLength: files.runtime.bytes,
                    contentDigest: files.runtime.sha256,
                  },
                ],
              },
            ],
          })
          const drive = path.join(staging, "drive.ext4")
          const written = yield* writeReadOnlyDiskImage({
            plan,
            target: drive,
            content: contentOf(
              new Map([
                [files.execServer.sha256, execServerCopy],
                [files.runtime.sha256, runtimeCopy],
              ]),
            ),
          }).pipe(Effect.provide(nodeStreamingHashLayer))
          yield* fs.chmod(drive, 0o444)
          const target = storedPath(key)
          yield* fs.rename(drive, target)
          const identity = yield* fileIdentityAcrossLinksOf(target)
          if (Option.isSome(identity))
            yield* writeVerifiedDigests(recordPath, {
              ...(yield* readVerifiedDigests(recordPath)),
              [`${key}.ext4`]: {
                identity: identity.value,
                sha256: written.sha256,
              },
            })
          yield* Effect.logInfo(
            `The Firecracker broker made the read-only Outer drive in ${String((yield* Clock.currentTimeMillis) - startedAt)} ms (runtime ${files.runtime.sha256}, exec server ${files.execServer.sha256}).`,
          )
          return target
        }),
      )

    const prune = (keep: string) =>
      Effect.gen(function* () {
        const drives = (yield* fs.readDirectory(input.root)).filter(
          (name) => name.endsWith(".ext4") && name !== `${keep}.ext4`,
        )
        const dated = yield* Effect.forEach(drives, (name) =>
          fs.stat(path.join(input.root, name)).pipe(
            Effect.map((info) => ({
              name,
              at: Option.getOrElse(info.mtime, () => new Date(0)).getTime(),
            })),
            Effect.orElseSucceed(() => ({ name, at: 0 })),
          ),
        )
        const stale = dated
          .sort((left, right) => right.at - left.at)
          .slice(FIRECRACKER_OUTER_DRIVE_KEEP - 1)
        for (const entry of stale)
          yield* fs.remove(path.join(input.root, entry.name), { force: true })
        if (stale.length > 0) {
          const record = { ...(yield* readVerifiedDigests(recordPath)) }
          for (const entry of stale) delete record[entry.name]
          yield* writeVerifiedDigests(recordPath, record)
        }
      })

    const ensure = (files: FirecrackerOuterFiles) =>
      gate.withPermits(1)(
        Effect.gen(function* () {
          const key = keyOf(files)
          const found = yield* held(key)
          const target = Option.isSome(found)
            ? found.value
            : yield* make(key, files)
          yield* prune(key).pipe(Effect.ignore)
          return target
        }),
      )

    return {
      ensure: (files: FirecrackerOuterFiles) =>
        ensure(files).pipe(
          Effect.mapError((cause) =>
            cause instanceof FirecrackerPrivilegedBrokerError
              ? cause
              : refused(
                  "outer_drive_failed",
                  `The read-only Outer drive could not be made: ${cause instanceof Error ? cause.message : String(cause)}`,
                ),
          ),
        ),
    }
  })
