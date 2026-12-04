import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"
import { spawn } from "@outer/process-environment/native"
import { EXEC_WORKSPACE_MAX_BATCH_CHUNKS } from "@outer/exec-server"
import { createHash } from "node:crypto"
import * as Net from "node:net"
import {
  type Cause,
  Duration,
  Effect,
  Exit,
  type FileSystem,
  type Path,
  Queue,
  Ref,
  Schedule,
  Schema,
  type Scope,
  Semaphore,
  Stream,
} from "effect"
import type { ChildProcessSpawner } from "effect/process"
import {
  type AppleNetworkCard,
  appleNetworkCardFor,
} from "#apple-virtualization/network-card"
import {
  APPLE_VIRTUALIZATION_BROKER_HARD_MAXIMUM_FRAME_BYTES,
  APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
  appleVirtualizationBrokerFrameProtocolVersion,
  type AppleVirtualizationBrokerOutputFrame,
  type AppleVirtualizationBrokerRequest,
  type AppleVirtualizationBrokerResponse,
  type AppleVirtualizationBrokerStartupConfiguration,
  AppleVirtualizationBrokerRequestSchema,
  AppleVirtualizationBrokerStartupConfigurationSchema,
  decodeAppleVirtualizationBrokerOutputFrame,
  validateAppleVirtualizationBrokerResponseForRequest,
} from "#apple-virtualization/helper-protocol"

const APPLE_DISK_GUARD_PREFIX = "outer-disk-guard:"

export const APPLE_VIRTUALIZATION_BROKER_EXCHANGE_DEADLINE: Duration.Input =
  "30 seconds"
export const APPLE_VIRTUALIZATION_MACOS_BROKER_EXCHANGE_DEADLINE: Duration.Input =
  "5 minutes"

export const drainAppleBrokerExchange = <A, E, R>(
  exchange: Effect.Effect<A, E, R>,
  onFailure: Effect.Effect<void>,
  deadline: Duration.Input = APPLE_VIRTUALIZATION_BROKER_EXCHANGE_DEADLINE,
) =>
  exchange.pipe(
    Effect.timeoutOrElse({
      duration: deadline,
      orElse: () =>
        Effect.fail(
          clientError(
            "transport_failed",
            "Apple Virtualization broker exchange exceeded its response deadline.",
          ),
        ),
    }),
    Effect.onExit((exit) => (Exit.isFailure(exit) ? onFailure : Effect.void)),
    Effect.uninterruptible,
  )

export const APPLE_VIRTUALIZATION_BROKER_EXIT_GRACE_MS = 5_000

export class AppleVirtualizationBrokerClientError extends Schema.TaggedError<AppleVirtualizationBrokerClientError>()(
  "AppleVirtualizationBrokerClientError",
  {
    code: Schema.Literals([
      "helper_spawn_failed",
      "startup_refused",
      "transport_failed",
      "frame_invalid",
      "foreign_observation",
      "host_refused",
      "protocol_version_mismatch",
    ]),
    message: Schema.String,
    failureCode: Schema.NullOr(Schema.String),
    retryable: Schema.optional(Schema.Boolean),
  },
) {}

export interface AppleVirtualizationBrokerSessionApi {
  readonly submitBatch: <E>(
    bind: Effect.Effect<ReadonlyArray<AppleVirtualizationBrokerRequest>, E>,
  ) => Effect.Effect<
    ReadonlyArray<AppleVirtualizationBrokerResponse>,
    AppleVirtualizationBrokerClientError | E
  >
  readonly helperPath: string
  readonly helperProcessId: number | undefined
  readonly startupDigest: string
  readonly networkCard?: AppleNetworkCard
  readonly exited: Effect.Effect<boolean>
  readonly submit: <E>(
    bind: Effect.Effect<AppleVirtualizationBrokerRequest, E>,
  ) => Effect.Effect<
    AppleVirtualizationBrokerResponse,
    AppleVirtualizationBrokerClientError | E
  >
}

type OutputChunk = Uint8Array | { readonly _tag: "eof" }

const encodeStartup = Schema.encodeEffect(
  AppleVirtualizationBrokerStartupConfigurationSchema,
)
const encodeRequest = Schema.encodeEffect(
  AppleVirtualizationBrokerRequestSchema,
)

function clientError(
  code: AppleVirtualizationBrokerClientError["code"],
  message: string,
  failureCode: string | null = null,
) {
  return new AppleVirtualizationBrokerClientError({
    code,
    message,
    failureCode,
  })
}

const matchingRelease =
  "build the Apple Virtualization release from this gateway's source and install it with the plugin's install:local-release script."

function protocolVersionMismatch(helperProtocolVersion: string | null) {
  return clientError(
    "protocol_version_mismatch",
    helperProtocolVersion === null
      ? `Apple Virtualization broker helper does not speak ${APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION}; ${matchingRelease}`
      : `Apple Virtualization broker helper speaks ${helperProtocolVersion} but this gateway speaks ${APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION}; ${matchingRelease}`,
    helperProtocolVersion,
  )
}

function frameHeader(length: number) {
  return Uint8Array.of(
    (length >>> 24) & 0xff,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
  )
}

function concat(left: Uint8Array, right: Uint8Array) {
  const joined = new Uint8Array(left.byteLength + right.byteLength)
  joined.set(left, 0)
  joined.set(right, left.byteLength)
  return joined
}

export function encodeAppleVirtualizationBrokerFrame(
  payload: Uint8Array,
  maximumFrameBytes: number,
): Effect.Effect<Uint8Array, AppleVirtualizationBrokerClientError> {
  if (payload.byteLength === 0 || payload.byteLength > maximumFrameBytes) {
    return Effect.fail(
      clientError(
        "frame_invalid",
        "Apple Virtualization broker frame exceeds the negotiated bound.",
      ),
    )
  }
  return Effect.succeed(concat(frameHeader(payload.byteLength), payload))
}

const connectHelperControl = (controlSocketPath: string, times: number) =>
  Effect.callback<Net.Socket, Error>((resume) => {
    const socket = Net.connect(controlSocketPath)
    socket.once("connect", () => resume(Effect.succeed(socket)))
    socket.once("error", (cause) => {
      socket.destroy()
      resume(Effect.fail(cause))
    })
  }).pipe(
    Effect.retry({ schedule: Schedule.spaced("50 millis"), times }),
    Effect.mapError(() =>
      clientError(
        "helper_spawn_failed",
        "Apple Virtualization broker helper did not open its control socket.",
      ),
    ),
  )

const spawnDetachedHelper = (input: {
  readonly helperPath: string
  readonly controlSocketPath: string
  readonly environment: Parameters<typeof spawn>[2]["env"]
}) =>
  Effect.gen(function* () {
    yield* Effect.try({
      try: () => {
        spawn(input.helperPath, ["--control", input.controlSocketPath], {
          cwd: "/",
          detached: true,
          stdio: "ignore",
          env: input.environment,
        }).unref()
      },
      catch: () =>
        clientError(
          "helper_spawn_failed",
          "Apple Virtualization broker helper could not be spawned.",
        ),
    })
    yield* Effect.logInfo(
      "The VM's helper runs on its own, so the VM keeps running for 15 minutes while no Outer is connected.",
      { control: input.controlSocketPath },
    )
  })

const serveDetachedHelper = (input: {
  readonly helperPath: string
  readonly controlSocketPath: string
  readonly environment: Parameters<typeof spawn>[2]["env"]
  readonly inputQueue: Queue.Queue<Uint8Array, Cause.Done>
  readonly outputQueue: Queue.Queue<OutputChunk>
  readonly exited: Ref.Ref<boolean>
  readonly reattaches: boolean
}) =>
  Effect.gen(function* () {
    if (!input.reattaches) yield* spawnDetachedHelper(input)
    const socket = yield* connectHelperControl(
      input.controlSocketPath,
      input.reattaches ? 5 : 200,
    )
    socket.on("data", (chunk: Buffer) => {
      Queue.offerUnsafe(input.outputQueue, new Uint8Array(chunk))
    })
    socket.on("error", () => socket.destroy())
    socket.on("close", () => {
      Effect.runSync(Ref.set(input.exited, true))
      Queue.offerUnsafe(input.outputQueue, { _tag: "eof" })
    })
    yield* Effect.forkScoped(
      Stream.fromQueue(input.inputQueue).pipe(
        Stream.runForEach((frame) => Effect.sync(() => socket.write(frame))),
        Effect.andThen(Effect.sync(() => socket.end())),
      ),
    )
    yield* Effect.addFinalizer(() =>
      Queue.end(input.inputQueue).pipe(
        Effect.andThen(Effect.sync(() => socket.end())),
      ),
    )
  })

export function openAppleVirtualizationBrokerSession(input: {
  readonly helperPath: string
  readonly startupConfiguration: AppleVirtualizationBrokerStartupConfiguration
  readonly exchangeDeadline?: Duration.Input
  readonly controlSocketPath?: string | undefined
  readonly reattachDigest?: string | undefined
}): Effect.Effect<
  AppleVirtualizationBrokerSessionApi,
  AppleVirtualizationBrokerClientError,
  | Scope.Scope
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
> {
  return Effect.gen(function* () {
    const networkCard = yield* appleNetworkCardFor({
      helperPath: input.helperPath,
      privateStateRoot: input.startupConfiguration.privateStateRoot,
      placeId: input.startupConfiguration.gatewayCommitment.placeId,
    })
    const startupConfiguration =
      networkCard === undefined
        ? input.startupConfiguration
        : { ...input.startupConfiguration, networkCard }
    const maximumFrameBytes = Math.min(
      startupConfiguration.capacity.maximumFrameBytes,
      APPLE_VIRTUALIZATION_BROKER_HARD_MAXIMUM_FRAME_BYTES,
    )
    const inputQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
    const outputQueue = yield* Queue.unbounded<OutputChunk>()
    const environmentProjection =
      yield* makeRuntimeExecutableEnvironmentProjection({
        projectionClass: "confinement_provider_host",
        launchDeclaration: {},
      }).pipe(
        Effect.mapError(() =>
          clientError(
            "helper_spawn_failed",
            "Apple Virtualization broker helper projection was refused.",
          ),
        ),
      )
    const exited = yield* Ref.make(false)
    if (input.controlSocketPath === undefined)
      yield* Effect.gen(function* () {
        const handle = yield* spawnProjectedCommand(
          makeProjectedCommand(input.helperPath, [], {
            detached: false,
            stdin: Stream.fromQueue(inputQueue),
            stdout: "pipe",
            stderr: "pipe",
            environmentProjection,
          }),
        ).pipe(
          Effect.mapError(() =>
            clientError(
              "helper_spawn_failed",
              "Apple Virtualization broker helper could not be spawned.",
            ),
          ),
        )
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Queue.end(inputQueue)
            const exited = yield* handle.exitCode.pipe(
              Effect.timeoutOption(
                Duration.millis(APPLE_VIRTUALIZATION_BROKER_EXIT_GRACE_MS),
              ),
              Effect.catch(() => Effect.succeedNone),
            )
            if (exited._tag === "None") {
              yield* handle.kill().pipe(Effect.catch(() => Effect.void))
            }
          }),
        )
        yield* Effect.forkScoped(
          Stream.decodeText(handle.stderr).pipe(
            Stream.splitLines,
            Stream.runForEach((line) =>
              line.startsWith(APPLE_DISK_GUARD_PREFIX)
                ? Effect.logWarning(line.slice(APPLE_DISK_GUARD_PREFIX.length))
                : Effect.void,
            ),
            Effect.catch(() => Effect.void),
          ),
        )
        yield* Effect.forkScoped(
          handle.stdout.pipe(
            Stream.runForEach((chunk) => Queue.offer(outputQueue, chunk)),
            Effect.catch(() => Effect.void),
            Effect.andThen(Ref.set(exited, true)),
            Effect.andThen(Queue.offer(outputQueue, { _tag: "eof" })),
          ),
        )
      })
    else
      yield* serveDetachedHelper({
        helperPath: input.helperPath,
        controlSocketPath: input.controlSocketPath,
        environment: environmentProjection,
        inputQueue,
        outputQueue,
        exited,
        reattaches: input.reattachDigest !== undefined,
      })

    let buffered = new Uint8Array(0)
    let endOfOutput = false

    const fill = (needed: number) =>
      Effect.gen(function* () {
        while (buffered.byteLength < needed) {
          if (endOfOutput) {
            yield* Effect.fail(
              clientError(
                "transport_failed",
                "Apple Virtualization broker helper closed its output.",
              ),
            )
          }
          const chunk = yield* Queue.take(outputQueue).pipe(
            Effect.mapError(() =>
              clientError(
                "transport_failed",
                "Apple Virtualization broker helper output is unavailable.",
              ),
            ),
          )
          if (chunk instanceof Uint8Array) {
            buffered = concat(buffered, chunk)
          } else {
            endOfOutput = true
          }
        }
      })

    const readPayload = Effect.gen(function* () {
      yield* fill(4)
      const length =
        ((buffered[0] ?? 0) << 24) |
        ((buffered[1] ?? 0) << 16) |
        ((buffered[2] ?? 0) << 8) |
        (buffered[3] ?? 0)
      if (length <= 0 || length > maximumFrameBytes) {
        return yield* Effect.fail(
          clientError(
            "frame_invalid",
            "Apple Virtualization broker helper emitted an out-of-bounds frame.",
          ),
        )
      }
      yield* fill(4 + length)
      const payload = buffered.slice(4, 4 + length)
      buffered = buffered.slice(4 + length)
      return payload
    })

    const readFrame = Effect.gen(function* () {
      const payload = yield* readPayload
      const parsed = yield* Effect.try({
        try: () =>
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)),
        catch: () =>
          clientError(
            "frame_invalid",
            "Apple Virtualization broker helper emitted a malformed frame.",
          ),
      })
      const helperProtocolVersion =
        appleVirtualizationBrokerFrameProtocolVersion(parsed)
      if (
        helperProtocolVersion !== null &&
        helperProtocolVersion !== APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION
      )
        return yield* Effect.fail(
          protocolVersionMismatch(helperProtocolVersion),
        )
      return yield* decodeAppleVirtualizationBrokerOutputFrame(parsed).pipe(
        Effect.mapError(() =>
          clientError(
            "frame_invalid",
            "Apple Virtualization broker helper output frame failed strict decoding.",
          ),
        ),
      )
    })

    const writePayload = (text: string) =>
      encodeAppleVirtualizationBrokerFrame(
        new TextEncoder().encode(text),
        maximumFrameBytes,
      ).pipe(
        Effect.flatMap((frame) => Queue.offer(inputQueue, frame)),
        Effect.flatMap((accepted) =>
          accepted
            ? Effect.void
            : Effect.fail(
                clientError(
                  "transport_failed",
                  "Apple Virtualization broker helper input is closed.",
                ),
              ),
        ),
      )

    const transportFailure = (frame: AppleVirtualizationBrokerOutputFrame) =>
      frame._tag === "transport_failed"
        ? clientError(
            "transport_failed",
            "Apple Virtualization broker helper reported a transport failure.",
            frame.failureCode,
          )
        : clientError(
            "frame_invalid",
            "Apple Virtualization broker helper emitted an unexpected frame.",
          )

    const startupPayload = yield* encodeStartup(startupConfiguration).pipe(
      Effect.orDie,
    )
    const startupText = JSON.stringify(startupPayload)
    const startupDigest = createHash("sha256")
      .update(new TextEncoder().encode(startupText))
      .digest("hex")
    yield* writePayload(input.reattachDigest ?? startupText)
    const startupFrame = yield* readFrame
    if (startupFrame._tag !== "startup_accepted") {
      return yield* Effect.fail(
        startupFrame._tag === "transport_failed" &&
          startupFrame.failureCode === "protocol_version_mismatch"
          ? protocolVersionMismatch(null)
          : startupFrame._tag === "transport_failed"
            ? clientError(
                "startup_refused",
                `Apple Virtualization broker helper refused the startup configuration: ${startupFrame.failureCode}.`,
                startupFrame.failureCode,
              )
            : transportFailure(startupFrame),
      )
    }

    const serialize = yield* Semaphore.make(1)
    const unusable = yield* Ref.make(false)
    const submitBatch = <E>(
      bind: Effect.Effect<ReadonlyArray<AppleVirtualizationBrokerRequest>, E>,
    ) =>
      serialize.withPermit(
        Effect.gen(function* () {
          if (yield* Ref.get(exited))
            return yield* Effect.fail(
              clientError(
                "transport_failed",
                "Apple Virtualization broker helper exited.",
              ),
            )
          if (yield* Ref.get(unusable))
            return yield* Effect.fail(
              clientError(
                "transport_failed",
                "Apple Virtualization broker session has an unresolved exchange.",
              ),
            )
          const requests = yield* bind
          if (
            requests.length === 0 ||
            requests.length > EXEC_WORKSPACE_MAX_BATCH_CHUNKS
          )
            return yield* Effect.fail(
              clientError(
                "frame_invalid",
                "Apple Virtualization broker batch exceeds its request bound.",
              ),
            )
          const frames = yield* Effect.forEach(requests, (request) =>
            encodeRequest(request).pipe(
              Effect.mapError(() =>
                clientError(
                  "frame_invalid",
                  "Apple Virtualization broker request failed strict encoding.",
                ),
              ),
              Effect.flatMap((payload) =>
                encodeAppleVirtualizationBrokerFrame(
                  new TextEncoder().encode(JSON.stringify(payload)),
                  maximumFrameBytes,
                ),
              ),
            ),
          )
          return yield* Effect.gen(function* () {
            for (const frame of frames) {
              if (!(yield* Queue.offer(inputQueue, frame)))
                return yield* Effect.fail(
                  clientError(
                    "transport_failed",
                    "Apple Virtualization broker helper input is closed.",
                  ),
                )
            }
            return yield* Effect.forEach(requests, (request) =>
              Effect.gen(function* () {
                const frame = yield* readFrame
                if (frame._tag !== "broker_response")
                  return yield* Effect.fail(transportFailure(frame))
                return yield* validateAppleVirtualizationBrokerResponseForRequest(
                  frame.response,
                  request,
                ).pipe(
                  Effect.mapError((error) =>
                    clientError("foreign_observation", error.message),
                  ),
                )
              }),
            )
          }).pipe((exchange) =>
            drainAppleBrokerExchange(
              exchange,
              Ref.set(unusable, true),
              input.exchangeDeadline,
            ),
          )
        }),
      )
    const submit: AppleVirtualizationBrokerSessionApi["submit"] = (bind) =>
      submitBatch(Effect.map(bind, (request) => [request])).pipe(
        Effect.map((responses) => responses[0]!),
      )

    return {
      helperPath: input.helperPath,
      helperProcessId: startupFrame.processId,
      startupDigest: input.reattachDigest ?? startupDigest,
      ...(networkCard === undefined ? {} : { networkCard }),
      exited: Ref.get(exited),
      submit,
      submitBatch,
    }
  })
}
