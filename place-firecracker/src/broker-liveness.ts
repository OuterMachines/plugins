import { Socket } from "node:net"
import { Effect, FileSystem, Path, Stream } from "effect"

export const FIRECRACKER_BROKER_SOCKET_PATH =
  "/run/outer-firecracker/broker.sock"

const FIRECRACKER_BROKER_NOT_RUNNING =
  "The Firecracker broker on this computer is not running: start outer-firecracker-broker as root, with systemctl start outer-firecracker-broker."

const ANSWER_DEADLINE = "1 second"
const CHANGES_SETTLE = "250 millis"
const STOPPED_CODES = new Set(["ENOENT", "ECONNREFUSED", "ENOTSOCK"])
const REFUSED_CODES = new Set(["EACCES", "EPERM"])

type FirecrackerBrokerAnswer =
  | { readonly answers: true }
  | { readonly answers: false; readonly reason: string }

const connectionRefusal = (socketPath: string) =>
  Effect.callback<string | null>((resume) => {
    const socket = new Socket()
    socket.once("connect", () => {
      socket.destroy()
      resume(Effect.succeed(null))
    })
    socket.once("error", (error: Error & { readonly code?: string }) => {
      socket.destroy()
      resume(Effect.succeed(error.code ?? "unknown"))
    })
    socket.connect({ path: socketPath })
    return Effect.sync(() => {
      socket.destroy()
    })
  }).pipe(
    Effect.timeoutOrElse({
      duration: ANSWER_DEADLINE,
      orElse: () => Effect.succeed(null),
    }),
  )

export const firecrackerBrokerAnswer = (socketPath: string) =>
  connectionRefusal(socketPath).pipe(
    Effect.map((code): FirecrackerBrokerAnswer => {
      if (code !== null && STOPPED_CODES.has(code))
        return { answers: false, reason: FIRECRACKER_BROKER_NOT_RUNNING }
      if (code !== null && REFUSED_CODES.has(code))
        return {
          answers: false,
          reason: `The Firecracker broker on this computer refuses this Gateway (${code} on ${socketPath}): it was installed for another user.`,
        }
      return { answers: true }
    }),
  )

const changesOf = (
  target: string,
): Stream.Stream<void, never, FileSystem.FileSystem | Path.Path> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const parent = path.dirname(target)
      const name = path.basename(target)
      if (parent === target) return Stream.empty
      if (yield* fs.exists(parent).pipe(Effect.orElseSucceed(() => false)))
        return fs.watch(parent).pipe(
          Stream.filter((event) => path.basename(event.path) === name),
          Stream.map(() => undefined),
        )
      return changesOf(parent).pipe(
        Stream.take(1),
        Stream.concat(Stream.suspend(() => changesOf(target))),
      )
    }),
  ).pipe(
    Stream.catchCause((cause) =>
      Stream.fromEffect(
        Effect.logWarning(
          `Outer stopped watching ${target} for the Firecracker broker; it reads the broker again when its place's settings are read.`,
          cause,
        ),
      ).pipe(Stream.drain),
    ),
  )

export const firecrackerReadinessChanges = (input: {
  readonly locatorPath: string
  readonly computerPath: string
  readonly socketPath: string
  readonly bridgePath: string
}) =>
  Stream.mergeAll(
    [
      changesOf(input.locatorPath),
      changesOf(input.computerPath),
      changesOf(input.socketPath),
      changesOf(input.bridgePath),
    ],
    { concurrency: "unbounded" },
  ).pipe(Stream.debounce(CHANGES_SETTLE))
