import type { RuntimeExecutableResolvedTargetArtifact } from "@outer/services/runtime-executable"
import { PlaceError, placeError } from "@outer/services/place"
import { Effect, FileSystem, Option, Path, Schema, Semaphore } from "effect"
import {
  FirecrackerPrivatePathSchema,
  type FirecrackerAgentFilesRequest,
} from "@outermachines/visor/firecracker/protocol"

const FIRECRACKER_OUTER_FILES_DIRECTORY = "firecracker-outer-files"
const FIRECRACKER_OUTER_FILES_KEEP = 8

const unavailable = (message: string) =>
  placeError({ code: "provider_unavailable", message, retryable: true })

export const makeFirecrackerOuterFiles = (dataRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const configured = path.join(dataRoot, FIRECRACKER_OUTER_FILES_DIRECTORY)
    const gate = yield* Semaphore.make(1)

    const place = (
      source: string,
      sha256: string,
      bytes: number,
      root: string,
    ) =>
      Effect.gen(function* () {
        const target = path.join(root, sha256.replace(/^sha256:/u, ""))
        const held = yield* fs.stat(target).pipe(Effect.option)
        if (
          Option.isSome(held) &&
          held.value.type === "File" &&
          Number(held.value.size) === bytes
        )
          return { path: target, bytes }
        const staged = `${target}.staged`
        yield* fs.remove(staged, { force: true })
        yield* fs.copyFile(source, staged)
        yield* fs.chmod(staged, 0o555)
        yield* fs.rename(staged, target)
        return { path: target, bytes }
      })

    const prune = (keep: ReadonlyArray<string>, root: string) =>
      Effect.gen(function* () {
        const names = (yield* fs.readDirectory(root)).filter(
          (name) => /^[a-f0-9]{64}$/u.test(name) && !keep.includes(name),
        )
        const dated = yield* Effect.forEach(names, (name) =>
          fs.stat(path.join(root, name)).pipe(
            Effect.map((info) => ({
              name,
              at: Option.getOrElse(info.mtime, () => new Date(0)).getTime(),
            })),
            Effect.orElseSucceed(() => ({ name, at: 0 })),
          ),
        )
        for (const entry of dated
          .sort((left, right) => right.at - left.at)
          .slice(FIRECRACKER_OUTER_FILES_KEEP - keep.length))
          yield* fs.remove(path.join(root, entry.name), { force: true })
      })

    const stage = (
      artifact: RuntimeExecutableResolvedTargetArtifact,
    ): Effect.Effect<FirecrackerAgentFilesRequest, PlaceError> =>
      gate
        .withPermits(1)(
          Effect.gen(function* () {
            yield* fs.makeDirectory(configured, {
              recursive: true,
              mode: 0o700,
            })
            const root = yield* fs.realPath(configured)
            if (
              !Schema.is(FirecrackerPrivatePathSchema)(
                path.join(root, "0".repeat(64)),
              )
            )
              return yield* Effect.fail(
                unavailable(
                  `The folder ${root} has a name the Firecracker broker does not take, so this Gateway's runtime and exec server cannot reach its VMs.`,
                ),
              )
            const runtime = yield* place(
              artifact.executablePath,
              artifact.manifest.identity.sha256,
              artifact.manifest.byteCount,
              root,
            )
            const execServer = yield* place(
              artifact.execServer.executablePath,
              artifact.execServer.sha256,
              artifact.execServer.byteCount,
              root,
            )
            yield* prune(
              [
                artifact.manifest.identity.sha256.replace(/^sha256:/u, ""),
                artifact.execServer.sha256.replace(/^sha256:/u, ""),
              ],
              root,
            ).pipe(Effect.ignore)
            return { runtime, execServer }
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause instanceof PlaceError
              ? cause
              : unavailable(
                  `This Gateway's runtime and exec server could not be placed for its Firecracker VMs: ${String(cause)}`,
                ),
          ),
        )
    return { stage }
  })
