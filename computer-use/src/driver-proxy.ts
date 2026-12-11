import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { BunSocket } from "@effect/platform-bun"
import {
  Data,
  type Duration,
  Deferred,
  Effect,
  Exit,
  FiberMap,
  FileSystem,
  Option,
  Queue,
  Ref,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stdio,
  Stream,
} from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  COMPUTER_USE_PLUGIN_ID,
  CUA_CAPTURE_CONSENT_CODE,
  CUA_CHECK_PERMISSIONS_TOOL,
  CUA_SCREENSHOT_LIMIT,
  CUA_SET_CONFIG_TOOL,
  CUA_DRIVER_PERMISSIONS,
  CUA_REQUEST_PERMISSIONS_TOOL,
  type CuaDriverPermission,
} from "#computer-use/driver-socket"
import type { DriverOwners } from "#computer-use/driver-owners"
import type * as Crypto from "@outer/utils/crypto"
import { runSocketString } from "@outer/utils/socket"

export class DriverProxyError extends Data.TaggedError("DriverProxyError")<{
  readonly message: string
}> {}

export type DriverBackendCommand = {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
}

export type DriverPermissionServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Crypto.Crypto

export type DriverLaunch = {
  readonly socket: string
  readonly version: string
  readonly embedded?: boolean
  readonly startDaemon: Effect.Effect<
    void,
    DriverProxyError,
    ChildProcessSpawner.ChildProcessSpawner
  >
  readonly backend: DriverBackendCommand
  readonly requestPermissions: Effect.Effect<
    void,
    DriverProxyError,
    DriverPermissionServices
  >
  readonly permissionsMissing?: (listed: string) => string
  readonly owners?: DriverOwners
  readonly exchange?: (
    request: Schema.Json,
  ) => Effect.Effect<
    Option.Option<string>,
    never,
    ChildProcessSpawner.ChildProcessSpawner
  >
}

const DRIVER_STOPPED_MESSAGE =
  "The computer-use driver was stopped while this call ran, so it may have partly run. Look at the screen again before repeating it."

const DRIVER_STOPPED_CODE = "driver_stopped"

const DRIVER_UNAVAILABLE_CODE = "driver_unavailable"

const PERMISSION_MISSING_CODE = "permission_missing"

function permissionsMissingMessage(
  missing: ReadonlyArray<CuaDriverPermission>,
  askFailure: Option.Option<string>,
  launch: Pick<DriverLaunch, "permissionsMissing">,
) {
  const names = missing.map((permission) => permission.name)
  const listed = names.join(" and ")
  const one = names.length === 1
  if (launch.permissionsMissing !== undefined)
    return launch.permissionsMissing(
      `${listed} ${one ? "permission" : "permissions"}`,
    )
  const failure = Option.match(askFailure, {
    onNone: () => "",
    onSome: (reason) => ` macOS could not be asked: ${reason}`,
  })
  return `Computer use needs macOS's ${listed} ${one ? "permission" : "permissions"} for Cua Driver, which this Mac has not granted.${failure} Ask the person to grant ${one ? "it" : "them"} with a card: draft_config with subject app, action grant and target ${COMPUTER_USE_PLUGIN_ID}. Try again once they have granted ${one ? "it" : "them"}.`
}

const CAPTURE_CONSENT_REFUSAL = new RegExp(
  `${CUA_CAPTURE_CONSENT_CODE}: [^"\\\\]*`,
  "gu",
)

const CAPTURE_CONSENT_MESSAGE = `${CUA_CAPTURE_CONSENT_CODE}: no screenshot was taken. macOS asks whether Cua Driver may capture the screen directly apart from its Screen Recording permission, and that has not been allowed on this Mac. Ask the person to allow it with a card: draft_config with subject app, action grant and target ${COMPUTER_USE_PLUGIN_ID}. Try again once they have allowed it. Running cua-driver permissions grant in a terminal does not ask.`

function withCaptureConsentCard(line: string) {
  return line.replaceAll(CAPTURE_CONSENT_REFUSAL, CAPTURE_CONSENT_MESSAGE)
}

type DriverRefusal = { readonly code: string; readonly message: string }

const JsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number])
type JsonRpcId = Schema.Schema.Type<typeof JsonRpcIdSchema>

const JsonRpcMessageSchema = Schema.Struct({
  id: Schema.optional(JsonRpcIdSchema),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
})
type JsonRpcMessage = Schema.Schema.Type<typeof JsonRpcMessageSchema>

const decodeJsonRpcMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(JsonRpcMessageSchema),
)

const DaemonMetadataSchema = Schema.Struct({
  ok: Schema.Literal(true),
  result: Schema.Struct({
    driver_version: Schema.String,
    pid: Schema.Int,
    embedded: Schema.optional(Schema.Boolean),
  }),
})
const decodeDaemonMetadata = Schema.decodeUnknownOption(
  Schema.fromJsonString(DaemonMetadataSchema),
)

const CheckPermissionsReplySchema = Schema.Struct({
  result: Schema.Struct({
    structuredContent: Schema.Record(Schema.String, Schema.Json),
  }),
})
const decodeCheckPermissionsReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(CheckPermissionsReplySchema),
)

type InFlight = { readonly id: JsonRpcId; readonly method: string }

type Backend = {
  readonly scope: Scope.Closeable
  readonly input: Queue.Queue<string>
  readonly awaiting: Map<string, Deferred.Deferred<string>>
}

type Handshake = {
  readonly initialize: JsonRpcMessage | null
  readonly initialized: string | null
}

function idKey(id: JsonRpcId) {
  return JSON.stringify(id)
}

function pollUntil<A, E, R>(input: {
  readonly check: Effect.Effect<Option.Option<A>, E, R>
  readonly every: Duration.Input
  readonly deadline: Duration.Input
}): Effect.Effect<Option.Option<A>, E, R> {
  const attempt: Effect.Effect<A, E, R> = input.check.pipe(
    Effect.flatMap((found) =>
      Option.isSome(found)
        ? Effect.succeed(found.value)
        : Effect.sleep(input.every).pipe(Effect.andThen(() => attempt)),
    ),
  )
  return attempt.pipe(Effect.timeoutOption(input.deadline))
}

function daemonExchange(
  launch: Pick<DriverLaunch, "socket" | "exchange">,
  request: Schema.Json,
) {
  return launch.exchange === undefined
    ? socketExchange(launch.socket, request)
    : launch.exchange(request)
}

function socketExchange(socket: string, request: Schema.Json) {
  return Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* BunSocket.makeNet({
        path: socket,
        openTimeout: "1 second",
      })
      const { write } = yield* connection.writer
      const reply = yield* Deferred.make<string>()
      let received = ""
      yield* runSocketString(
        connection,
        (chunk) => {
          received += chunk
          const end = received.indexOf("\n")
          return end < 0
            ? Effect.void
            : Deferred.succeed(reply, received.slice(0, end))
        },
        {
          onOpen: write(`${JSON.stringify(request)}\n`).pipe(Effect.ignore),
          endSucceeds: true,
        },
      ).pipe(
        Effect.ensuring(Deferred.succeed(reply, received)),
        Effect.forkScoped,
      )
      return yield* Deferred.await(reply)
    }),
  ).pipe(Effect.timeoutOption("3 seconds"))
}

function daemonPid(
  input: Pick<DriverLaunch, "socket" | "version" | "exchange" | "embedded">,
) {
  return daemonExchange(input, { method: "metadata" }).pipe(
    Effect.map((reply) =>
      Option.flatMap(reply, decodeDaemonMetadata).pipe(
        Option.map((metadata) => ({
          pid: metadata.result.pid,
          current:
            metadata.result.driver_version === input.version &&
            (input.embedded === undefined ||
              (metadata.result.embedded ?? false) === input.embedded),
        })),
      ),
    ),
  )
}

function processAlive(pid: number) {
  return Effect.try(() => process.kill(pid, 0)).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )
}

function stopDaemon(input: {
  readonly launch: Pick<DriverLaunch, "socket" | "exchange">
  readonly pid: number
}) {
  return Effect.gen(function* () {
    yield* daemonExchange(input.launch, { method: "shutdown" })
    const exited = yield* pollUntil({
      check: processAlive(input.pid).pipe(
        Effect.map((alive) => (alive ? Option.none() : Option.some(true))),
      ),
      every: "50 millis",
      deadline: "2 seconds",
    })
    if (Option.isNone(exited))
      yield* Effect.try(() => process.kill(input.pid, "SIGKILL")).pipe(
        Effect.ignore,
      )
  })
}

function ensureDaemon(launch: DriverLaunch) {
  return Effect.gen(function* () {
    const running = yield* daemonPid(launch)
    if (Option.isSome(running) && running.value.current)
      return running.value.pid
    if (Option.isSome(running))
      yield* stopDaemon({ launch, pid: running.value.pid })
    yield* (yield* FileSystem.FileSystem)
      .remove(launch.socket)
      .pipe(Effect.ignore)
    yield* launch.startDaemon
    const pid = yield* pollUntil({
      check: daemonPid(launch).pipe(
        Effect.map(Option.filter((found) => found.current)),
      ),
      every: "100 millis",
      deadline: "10 seconds",
    })
    if (Option.isNone(pid))
      return yield* new DriverProxyError({
        message: `The computer-use driver ${launch.version} did not start listening.`,
      })
    return pid.value.pid
  })
}

export function runDriverProxy(launch: DriverLaunch) {
  return Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const permissionServices = yield* Effect.context<DriverPermissionServices>()
    const output = yield* Queue.unbounded<string>()
    yield* Stream.fromQueue(output).pipe(
      Stream.map((line) => `${line}\n`),
      Stream.run(stdio.stdout()),
      Effect.forkScoped,
    )
    const backend = yield* Ref.make(Option.none<Backend>())
    const daemon = yield* Ref.make(Option.none<number>())
    const handshake = yield* Ref.make<Handshake>({
      initialize: null,
      initialized: null,
    })
    const inFlight = new Map<string, InFlight>()
    const lock = yield* Semaphore.make(1)
    const permissionLock = yield* Semaphore.make(1)
    const gated = yield* FiberMap.make<string>()
    let asked = false
    let askFailure = Option.none<string>()
    let granted = false
    let privateCount = 0

    const answer = (pending: InFlight, refusal: DriverRefusal) =>
      Queue.offer(
        output,
        JSON.stringify(
          pending.method === "tools/call"
            ? {
                jsonrpc: "2.0",
                id: pending.id,
                result: {
                  content: [{ type: "text", text: refusal.message }],
                  isError: true,
                  structuredContent: { status: "refused", refusal },
                },
              }
            : {
                jsonrpc: "2.0",
                id: pending.id,
                error: { code: -32000, message: refusal.message },
              },
        ),
      )

    const stopped: DriverRefusal = {
      code: DRIVER_STOPPED_CODE,
      message: DRIVER_STOPPED_MESSAGE,
    }

    const answerAll = (refusal: DriverRefusal, except: Option.Option<string>) =>
      Effect.gen(function* () {
        const pending = [...inFlight.entries()]
        inFlight.clear()
        yield* Effect.forEach(
          pending,
          ([key, call]) =>
            Option.isSome(except) && except.value === key
              ? Effect.void
              : answer(call, refusal),
          { discard: true },
        )
      })

    const backendLine = (current: Backend, line: string) =>
      Effect.gen(function* () {
        const message = decodeJsonRpcMessage(line)
        if (Option.isSome(message) && message.value.id !== undefined) {
          const key = idKey(message.value.id)
          const awaited = current.awaiting.get(key)
          if (awaited !== undefined && message.value.method === undefined) {
            current.awaiting.delete(key)
            yield* Deferred.succeed(awaited, line)
            return
          }
          if (message.value.method === undefined) inFlight.delete(key)
        }
        yield* Queue.offer(
          output,
          launch.permissionsMissing === undefined
            ? withCaptureConsentCard(line)
            : line,
        )
      })

    const backendExited = (current: Backend) =>
      lock.withPermit(
        Effect.gen(function* () {
          const active = yield* Ref.get(backend)
          if (Option.isNone(active) || active.value !== current) return
          yield* Ref.set(backend, Option.none())
          yield* answerAll(stopped, Option.none())
        }),
      )

    const privateRequest = (
      current: Backend,
      method: string,
      params: Schema.Json | undefined,
    ) =>
      Effect.gen(function* () {
        privateCount += 1
        const id = `outer-computer-use-${privateCount}`
        const answered = yield* Deferred.make<string>()
        current.awaiting.set(idKey(id), answered)
        yield* Queue.offer(
          current.input,
          JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        )
        return yield* Deferred.await(answered).pipe(
          Effect.timeoutOption("10 seconds"),
          Effect.ensuring(
            Effect.sync(() => {
              current.awaiting.delete(idKey(id))
            }),
          ),
        )
      })

    const owners = launch.owners
    let claimed = false
    const startBackend = (replay: boolean) =>
      Effect.gen(function* () {
        if (owners !== undefined) {
          if (!claimed) {
            claimed = true
            yield* owners.claim
          }
          yield* owners.sweep(Option.none())
        }
        const pid = yield* ensureDaemon(launch).pipe(
          Effect.provideContext(permissionServices),
        )
        yield* Ref.set(daemon, Option.some(pid))
        if (owners !== undefined) yield* owners.sweep(Option.some(pid))
        const scope = yield* Scope.make()
        return yield* Effect.gen(function* () {
          const handle = yield* makeExplicitProcessEnvironment({
            purpose: "the computer-use driver",
            environment: launch.backend.env,
          }).pipe(
            Effect.flatMap((environmentProjection) =>
              spawnProjectedCommand(
                makeProjectedCommand(
                  launch.backend.command,
                  [...launch.backend.args],
                  { environmentProjection },
                ),
              ),
            ),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              spawner,
            ),
            Scope.provide(scope),
            Effect.mapError(
              (cause) =>
                new DriverProxyError({
                  message: `The computer-use driver could not start: ${cause.message}`,
                }),
            ),
          )
          const current: Backend = {
            scope,
            input: yield* Queue.unbounded<string>(),
            awaiting: new Map(),
          }
          yield* Stream.fromQueue(current.input).pipe(
            Stream.map((line) => new TextEncoder().encode(`${line}\n`)),
            Stream.run(handle.stdin),
            Effect.ignore,
            Effect.forkIn(scope),
          )
          yield* handle.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach((line) => backendLine(current, line)),
            Effect.ignore,
            Effect.andThen(backendExited(current)),
            Effect.forkIn(scope),
          )
          const remembered = yield* Ref.get(handshake)
          if (replay && remembered.initialize !== null) {
            const answered = yield* privateRequest(
              current,
              "initialize",
              remembered.initialize.params,
            )
            if (Option.isNone(answered))
              return yield* new DriverProxyError({
                message:
                  "The computer-use driver did not answer its handshake.",
              })
            if (remembered.initialized !== null)
              yield* Queue.offer(current.input, remembered.initialized)
          }
          yield* Ref.set(backend, Option.some(current))
          return current
        }).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit),
          ),
        )
      })

    const activeBackend = (replay: boolean) =>
      Effect.gen(function* () {
        const active = yield* Ref.get(backend)
        return Option.isSome(active)
          ? active.value
          : yield* startBackend(replay)
      })

    const deliver = (line: string, request: InFlight | null, replay: boolean) =>
      Effect.gen(function* () {
        if (request !== null) inFlight.set(idKey(request.id), request)
        const delivered = yield* lock
          .withPermit(
            Effect.gen(function* () {
              const current = yield* activeBackend(replay)
              yield* Queue.offer(current.input, line)
            }),
          )
          .pipe(Effect.result)
        if (Result.isFailure(delivered) && request !== null) {
          inFlight.delete(idKey(request.id))
          yield* answer(request, {
            code: DRIVER_UNAVAILABLE_CODE,
            message: delivered.failure.message,
          })
        }
      })

    const missingPermissions = Effect.gen(function* () {
      const current = yield* lock.withPermit(activeBackend(true))
      const reply = yield* privateRequest(current, "tools/call", {
        name: CUA_CHECK_PERMISSIONS_TOOL,
        arguments: { prompt: false },
      })
      return Option.flatMap(reply, decodeCheckPermissionsReply).pipe(
        Option.map((checked) =>
          CUA_DRIVER_PERMISSIONS.filter(
            (permission) =>
              checked.result.structuredContent[permission.id] === false,
          ),
        ),
      )
    }).pipe(Effect.orElseSucceed(() => Option.none()))

    const screenshotLimits = new WeakMap<Backend, Deferred.Deferred<void>>()
    const limitScreenshots = Effect.gen(function* () {
      const current = yield* lock.withPermit(activeBackend(true))
      const existing = screenshotLimits.get(current)
      if (existing !== undefined) {
        yield* Deferred.await(existing)
        return
      }
      const limited = yield* Deferred.make<void>()
      screenshotLimits.set(current, limited)
      yield* privateRequest(current, "tools/call", {
        name: CUA_SET_CONFIG_TOOL,
        arguments: CUA_SCREENSHOT_LIMIT,
      }).pipe(Effect.ensuring(Deferred.succeed(limited, undefined)))
    }).pipe(Effect.ignore)

    const requestPermissions = launch.requestPermissions.pipe(
      Effect.provideContext(permissionServices),
      Effect.result,
      Effect.map((asking) =>
        Result.isFailure(asking)
          ? Option.some(asking.failure.message)
          : Option.none<string>(),
      ),
    )

    const missingAfterAsking = permissionLock.withPermit(
      Effect.gen(function* () {
        if (granted) return []
        const checked = yield* missingPermissions
        if (Option.isNone(checked)) return []
        if (checked.value.length === 0) {
          granted = true
          return []
        }
        if (asked) return checked.value
        asked = true
        askFailure = yield* requestPermissions
        const after = yield* missingPermissions
        if (Option.isNone(after)) return []
        granted = after.value.length === 0
        return after.value
      }),
    )

    const stopDriver = (cancelled: Option.Option<string>) =>
      lock.withPermit(
        Effect.gen(function* () {
          const pid = yield* Ref.getAndSet(daemon, Option.none())
          if (Option.isSome(pid)) yield* stopDaemon({ launch, pid: pid.value })
          const active = yield* Ref.getAndSet(backend, Option.none())
          if (Option.isSome(active))
            yield* Scope.close(active.value.scope, Exit.void)
          yield* answerAll(stopped, cancelled)
        }),
      )

    const leave = Effect.gen(function* () {
      const pid = yield* Ref.getAndSet(daemon, Option.none())
      if (
        Option.isSome(pid) &&
        (owners === undefined || (yield* owners.ownsDaemon))
      )
        yield* Effect.try(() => process.kill(pid.value, "SIGTERM")).pipe(
          Effect.ignore,
        )
      yield* stopDriver(Option.none())
    })

    const clientLine = (line: string) =>
      Effect.gen(function* () {
        const decoded = decodeJsonRpcMessage(line)
        const message = Option.getOrNull(decoded)
        if (message?.method === "notifications/cancelled") {
          const requestId = Schema.decodeUnknownOption(JsonRpcIdSchema)(
            message.params?.requestId,
          )
          const key = Option.map(requestId, idKey)
          if (Option.isNone(key)) return
          if (yield* FiberMap.has(gated, key.value))
            yield* FiberMap.remove(gated, key.value)
          else if (inFlight.has(key.value)) yield* stopDriver(key)
          return
        }
        if (message?.method === "initialize")
          yield* Ref.update(handshake, (state) => ({
            ...state,
            initialize: message,
          }))
        if (message?.method === "notifications/initialized")
          yield* Ref.update(handshake, (state) => ({
            ...state,
            initialized: line,
          }))
        const request =
          message?.id !== undefined && message.method !== undefined
            ? { id: message.id, method: message.method }
            : null
        if (
          request !== null &&
          request.method === "tools/call" &&
          message?.params?.name === CUA_REQUEST_PERMISSIONS_TOOL
        ) {
          yield* requestPermissions.pipe(
            Effect.flatMap((failure) =>
              Queue.offer(
                output,
                JSON.stringify(
                  Option.match(failure, {
                    onNone: () => ({
                      jsonrpc: "2.0",
                      id: request.id,
                      result: {
                        content: [
                          {
                            type: "text",
                            text: "macOS asks the person for the computer-use driver's permissions.",
                          },
                        ],
                        structuredContent: { status: "requested" },
                      },
                    }),
                    onSome: (reason) => ({
                      jsonrpc: "2.0",
                      id: request.id,
                      result: {
                        content: [
                          {
                            type: "text",
                            text: `macOS could not be asked for the computer-use driver's permissions: ${reason}`,
                          },
                        ],
                        isError: true,
                        structuredContent: { status: "failed", reason },
                      },
                    }),
                  }),
                ),
              ),
            ),
            Effect.forkDetach,
          )
          return
        }
        if (
          request !== null &&
          request.method === "tools/call" &&
          message?.params?.name !== CUA_CHECK_PERMISSIONS_TOOL
        ) {
          yield* FiberMap.run(
            gated,
            idKey(request.id),
            missingAfterAsking.pipe(
              Effect.flatMap((missing) =>
                missing.length > 0
                  ? answer(request, {
                      code: PERMISSION_MISSING_CODE,
                      message: permissionsMissingMessage(
                        missing,
                        askFailure,
                        launch,
                      ),
                    })
                  : limitScreenshots.pipe(
                      Effect.andThen(deliver(line, request, true)),
                    ),
              ),
            ),
          )
          return
        }
        yield* deliver(line, request, message?.method !== "initialize")
      })

    yield* stdio.stdin.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter((line) => line.trim().length > 0),
      Stream.runForEach(clientLine),
      Effect.ignore,
      Effect.ensuring(FiberMap.clear(gated).pipe(Effect.andThen(leave))),
    )
  })
}
