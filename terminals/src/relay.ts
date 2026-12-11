import {
  decodeCall,
  decodePlaceFacts,
  OPENING_META,
  OpenSchema,
  PLACE_FACTS_METHOD,
  SendSchema,
  VERDICT_META,
} from "#outer-terminals/calls"
import { channel, proofOf, proves } from "@outermachines/terminals/channel"
import {
  ACCEPT_WITHIN_MS,
  alive,
  exit,
  hexOf,
  type HostFolder,
  hostFolderAt,
  hostPid,
  LIVENESS_EVERY_MS,
  reply,
  sealing,
} from "@outermachines/terminals/hosts"
import { type FactsSource, makeJudge } from "#outer-terminals/judge"
import {
  makeFifo,
  openPipe,
  pipeLines,
  pipeWriter,
  stdoutWriter,
} from "@outermachines/terminals/pipes"
import {
  decodeFacts,
  decodeFrozenEnded,
  decodeFrozenList,
  decodeMessage,
  decodeRelayAccepted,
  FACTS_METHOD,
  FROZEN_CLOSE_METHOD,
  FROZEN_END_METHOD,
  FROZEN_LIST_METHOD,
  type FrozenTerminal,
  HOST_PROTOCOL,
  HostError,
  hostFolderName,
  type JsonObject,
  type Message,
  protocolOfHostFolder,
  RELAY_ACCEPTED,
  RELAY_HELLO,
  RELAY_REFUSED,
  RELAY_REPLACED,
  ToolRefusal,
} from "@outermachines/terminals/protocol"
import { keepOwnDescriptorsPrivate } from "@outermachines/terminals/processes"
import {
  CLOSE_TOOL,
  LIST_TOOL,
  OPEN_TOOL,
  SEND_TOOL,
} from "@outermachines/terminals/tools"
import { terminalTools } from "#outer-terminals/tools"
import { NO_TERMINAL_HERE, otherBuildSentence } from "#outer-terminals/wording"
import { outerSpawner } from "#outer-terminals/spawn"
import * as Crypto from "@outer/utils/crypto"
import {
  PLACE_JOB_MCP_METHOD,
  PLACE_JOB_STOP_MCP_METHOD,
  PlaceJobAnswerSchema,
  PLACE_TASK_ENDED_MCP_METHOD,
} from "@outer/gate/contracts/place-call"
import {
  DESCRIBE_CALL_MCP_METHOD,
  DescribeCallAskSchema,
  type DescribedCall,
  PLACE_CALL_META,
  PLACE_HOLDS_MCP_METHOD,
  PLACE_SERVER_HOLDER_PROVEN_MCP_METHOD,
  PLACE_SERVER_REPLACED_ENVIRONMENT,
  PLACE_SERVER_REPLACED_MCP_METHOD,
  PLACE_SERVER_UNKEPT_ENVIRONMENT,
  PLACE_SERVER_STOP_HOLDER_MCP_METHOD,
  PLACE_SERVER_TAKEN_OVER_MCP_METHOD,
  PLACE_SERVES_ENVIRONMENT,
  PLACE_TASK_END_MCP_METHOD,
  PLACE_TASK_STOP_MCP_METHOD,
  PlaceHoldsSchema,
  PlaceServerStopHolderAnswerSchema,
  PlaceTaskStopSchema,
  PLUGIN_COMMAND_MCP_METHOD,
  PLUGIN_RETIRED_MCP_METHOD,
  PluginCommandAskSchema,
  SERVER_SECRET_MCP_METHOD,
  ServerSecretAnswerSchema,
} from "@outer/gate/contracts/place-server"
import {
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Queue,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"

const START_TRIES = 50
const START_EVERY_MS = 100
const STOP_WITHIN_MS = 15_000
const HOST_ANSWERS_WITHIN_MS = 15_000
const GATEWAY_ANSWERS_WITHIN_MS = 30_000
const GATEWAY_LINES_QUEUED = 256
const REPLACED_SENTENCE =
  "the terminals host in this place no longer let Outer in, so Outer stopped it and started a fresh one"
const REPLACED_UNSTOPPED_SENTENCE =
  "the terminals host in this place no longer let Outer in and could not be stopped, so Outer started a fresh one beside it"
const SERVER_VERSION = "0.10.0"
const NO_TERMINALS_LISTED = "No terminals of this Task in this place."

const decodeSecret = Schema.decodeUnknownOption(ServerSecretAnswerSchema)
const decodeStopped = Schema.decodeUnknownOption(
  PlaceServerStopHolderAnswerSchema,
)
const decodeDescribe = Schema.decodeUnknownOption(DescribeCallAskSchema)
const decodeHolds = Schema.decodeUnknownOption(PlaceHoldsSchema)
const decodeCommand = Schema.decodeUnknownOption(PluginCommandAskSchema)
const decodeJobAnswer = Schema.decodeUnknownOption(PlaceJobAnswerSchema)
const decodeTaskEnded = Schema.decodeUnknownOption(
  Schema.Struct({ task: Schema.String }),
)
const decodeTaskStop = Schema.decodeUnknownOption(PlaceTaskStopSchema)
const decodeJobStop = Schema.decodeUnknownOption(
  Schema.Struct({ task: Schema.String, job: Schema.String }),
)
const decodeTextResult = Schema.decodeUnknownOption(
  Schema.Struct({
    content: Schema.Array(Schema.Struct({ text: Schema.String })),
  }),
)
const decodeCommandOutput = Schema.decodeUnknownOption(
  Schema.Struct({
    handled: Schema.Boolean,
    output: Schema.optional(Schema.String),
  }),
)
const decodeMetaObject = (params: JsonObject) =>
  Schema.decodeUnknownOption(Schema.Struct({ _meta: Schema.JsonObject }))(
    params,
  ).pipe(Option.map((found) => found._meta))
const decodeEnded = Schema.decodeUnknownOption(
  Schema.Struct({ ended: Schema.Int }),
)

type Link = {
  readonly released: { done: boolean }
  readonly forward: (line: string) => Effect.Effect<void>
  readonly ask: (
    method: string,
    params: JsonObject,
  ) => Effect.Effect<Message, HostError>
}

type Answered =
  | { readonly kind: "accepted"; readonly hostNonce: string }
  | { readonly kind: "refused" }
  | { readonly kind: "silent" }

type Opener = {
  open: ((line: string) => Effect.Effect<string, HostError>) | null
}

type Frozen = {
  readonly protocol: number
  readonly seen: string
  readonly link: Link
  readonly scope: Scope.Closeable
  terminals: ReadonlyArray<FrozenTerminal>
}

type FrozenFound = {
  readonly host: Frozen
  readonly terminal: FrozenTerminal
}

type JobTold = {
  readonly task: string
  readonly running: boolean
}

type Rewrite = (message: Message) => Effect.Effect<Message>

type CurrentLink = {
  link: Link | null
  scope: Scope.Closeable | null
}

type HeldSecret = {
  secret: Uint8Array | null
}

type HeldCounts = {
  current: number | null
  emitted: number | null
}

function frozenLine(found: FrozenFound) {
  return `${found.terminal.id} (${found.terminal.label}): ${otherBuildSentence(found.host.protocol)}${found.terminal.running ? ", and it still runs a program" : ""}`
}

function frozenRefusal(found: FrozenFound) {
  return `${found.terminal.id} (${found.terminal.label}): ${otherBuildSentence(found.host.protocol)}. Outer does not drive it; terminal_close closes it.`
}

function textAnswer(text: string, error: boolean): JsonObject {
  return {
    content: [{ type: "text", text }],
    ...(error ? { isError: true } : {}),
  }
}

const decodeNamed = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    arguments: Schema.optional(
      Schema.Struct({ terminal: Schema.optional(Schema.String) }),
    ),
  }),
)

const decodeProtocolVersion = Schema.decodeUnknownOption(
  Schema.Struct({ protocolVersion: Schema.String }),
)

const decodeOpen = Schema.decodeUnknownOption(OpenSchema)

const unkeptNote = (reason: string) =>
  `Terminals in this place end when Outer restarts or updates: ${reason.replace(/\.$/u, "")}.`

export function runRelay(entry: string, stateFolder: string) {
  return Effect.gen(function* () {
    const unkept = process.env[PLACE_SERVER_UNKEPT_ENVIRONMENT] ?? ""
    const keeperReplaced = {
      reason: process.env[PLACE_SERVER_REPLACED_ENVIRONMENT] ?? "",
    }
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const crypto = yield* Crypto.Crypto
    if (stateFolder === "")
      return yield* new HostError({
        message: "Outer gave the terminals server no folder of its own.",
      })
    yield* keepOwnDescriptorsPrivate().pipe(Effect.ignore)
    yield* fileSystem.makeDirectory(stateFolder, {
      recursive: true,
      mode: 0o700,
    })
    const host = yield* hostFolderAt(
      path.join(stateFolder, hostFolderName(HOST_PROTOCOL)),
    )
    const relayScope = yield* Effect.scope
    const services = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | Crypto.Crypto
    >()
    const stdout = yield* stdoutWriter()
    yield* stdout.failed.pipe(
      Effect.ignore,
      Effect.andThen(exit(0)),
      Effect.forkScoped,
    )
    const serves =
      process.env[PLACE_SERVES_ENVIRONMENT] === "task" ? "task" : "space"
    const judge = makeJudge(serves)
    const replacing = { done: false }
    const current: CurrentLink = { link: null, scope: null }
    const secretHeld: HeldSecret = { secret: null }
    const frozen = new Map<string, Frozen>()
    const passedBy = new Set<string>()
    const told = new Map<string, JobTold>()
    const holds: HeldCounts = { current: null, emitted: null }
    const rewrites = new Map<string, Rewrite>()
    const started = { initialized: false, scanned: false }
    const scanning = Semaphore.makeUnsafe(1)
    const reporting = Semaphore.makeUnsafe(1)
    const asked = new Map<string, Deferred.Deferred<Message>>()
    const counter = { next: 0 }

    const askGateway = (method: string, params: JsonObject) =>
      Effect.gen(function* () {
        counter.next += 1
        const id = `outer-relay-${String(counter.next)}`
        const answer = yield* Deferred.make<Message>()
        asked.set(id, answer)
        yield* reply(stdout, { id, method, params })
        return yield* Deferred.await(answer).pipe(
          Effect.ensuring(Effect.sync(() => asked.delete(id))),
        )
      })

    const secretOf = Effect.gen(function* () {
      if (secretHeld.secret !== null) return secretHeld.secret
      const answer = yield* askGateway(SERVER_SECRET_MCP_METHOD, {}).pipe(
        Effect.timeout(STOP_WITHIN_MS),
        Effect.option,
      )
      const decoded = Option.getOrUndefined(
        decodeSecret(Option.getOrUndefined(answer)?.result),
      )
      if (decoded === undefined)
        return yield* new HostError({
          message: "Outer did not give the terminals server its secret.",
        })
      const secret = Buffer.from(decoded.secret, "base64url")
      secretHeld.secret = secret
      return secret
    })

    const frozenCount = () =>
      [...frozen.values()].reduce(
        (total, found) => total + found.terminals.length,
        0,
      )

    const emitHolds = Effect.gen(function* () {
      const count = (holds.current ?? 0) + frozenCount()
      if (holds.emitted === count) return
      if (holds.emitted === null && holds.current === null && count === 0)
        return
      holds.emitted = count
      yield* reply(stdout, {
        method: PLACE_HOLDS_MCP_METHOD,
        params: { count },
      })
    })

    const replyMessage = (message: Message) =>
      stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)

    const fromHost = (text: string) =>
      Effect.gen(function* () {
        const message = Option.getOrUndefined(decodeMessage(text))
        if (message?.method === RELAY_REPLACED) return yield* exit(0)
        if (message?.method === PLACE_HOLDS_MCP_METHOD) {
          const count = Option.getOrUndefined(decodeHolds(message.params))
          if (count === undefined) return yield* Effect.void
          holds.current = count.count
          return yield* emitHolds
        }
        const rewrite =
          message !== undefined &&
          message.method === undefined &&
          message.id !== undefined
            ? rewrites.get(String(message.id))
            : undefined
        if (rewrite !== undefined) rewrites.delete(String(message?.id))
        if (
          rewrite === undefined ||
          message === undefined ||
          message.error !== undefined
        )
          return yield* stdout.write(`${text}\n`)
        return yield* replyMessage(yield* rewrite(message))
      })

    const tryLink = (input: {
      readonly daemon: number
      readonly secret: Uint8Array
      readonly at: HostFolder
      readonly full: boolean
    }) =>
      Effect.gen(function* () {
        const { secret, at } = input
        const connection = `c-${hexOf(yield* crypto.randomBytes(6).pipe(Effect.orDie))}`
        const nonce = Buffer.from(
          yield* crypto.randomBytes(16).pipe(Effect.orDie),
        ).toString("base64url")
        const inPipe = path.join(at.folder, `${connection}.in`)
        const outPipe = path.join(at.folder, `${connection}.out`)
        yield* Effect.addFinalizer(() =>
          Effect.forEach(
            [inPipe, outPipe],
            (end) =>
              fileSystem.remove(end, { force: true }).pipe(Effect.ignore),
            { discard: true },
          ),
        )
        yield* makeFifo(inPipe, outerSpawner)
        yield* makeFifo(outPipe, outerSpawner)
        yield* openPipe(inPipe)
        yield* openPipe(outPipe)
        const door = yield* pipeWriter(at.door)
        const accepted = yield* Deferred.make<Answered>()
        const opened: Opener = { open: null }
        const hostAsks = new Map<string, Deferred.Deferred<Message>>()
        const gone = yield* Deferred.make<void>()
        const released = { done: false }
        const lost = Effect.suspend(() =>
          input.full && !released.done
            ? exit(0)
            : Deferred.succeed(gone, undefined).pipe(Effect.asVoid),
        )
        yield* pipeLines(outPipe).pipe(
          Stream.runForEach((line) =>
            Effect.gen(function* () {
              const open = opened.open
              if (open === null) {
                const message = Option.getOrUndefined(decodeMessage(line))
                if (message?.method === RELAY_REFUSED) {
                  yield* Deferred.succeed(accepted, { kind: "refused" })
                  return
                }
                const answer =
                  message?.method === RELAY_ACCEPTED
                    ? Option.getOrUndefined(decodeRelayAccepted(message.params))
                    : undefined
                const outcome: Answered =
                  answer !== undefined &&
                  (answer.protocol === HOST_PROTOCOL) === input.full &&
                  proves(
                    secret,
                    answer.proof,
                    "accept",
                    connection,
                    nonce,
                    answer.nonce,
                  )
                    ? { kind: "accepted", hostNonce: answer.nonce }
                    : { kind: "refused" }
                yield* Deferred.succeed(accepted, outcome)
                return
              }
              const text = yield* open(line)
              const message = Option.getOrUndefined(decodeMessage(text))
              const waiting =
                message !== undefined &&
                message.method === undefined &&
                message.id !== undefined
                  ? hostAsks.get(String(message.id))
                  : undefined
              if (waiting !== undefined && message !== undefined) {
                yield* Deferred.succeed(waiting, message)
                return
              }
              if (input.full && !released.done) yield* fromHost(text)
            }),
          ),
          Effect.ignore,
          Effect.andThen(lost),
          Effect.forkScoped,
        )
        yield* door.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: RELAY_HELLO,
            params: {
              connection,
              pid: process.pid,
              nonce,
              proof: proofOf(
                secret,
                "hello",
                connection,
                String(process.pid),
                nonce,
              ),
              protocol: HOST_PROTOCOL,
            },
          })}\n`,
        )
        const answered = yield* Deferred.await(accepted).pipe(
          Effect.timeout(ACCEPT_WITHIN_MS),
          Effect.orElseSucceed((): Answered => ({ kind: "silent" })),
        )
        if (answered.kind !== "accepted") return answered.kind
        const sealed = channel({
          secret,
          connection,
          relayNonce: nonce,
          hostNonce: answered.hostNonce,
          sends: "r",
        })
        opened.open = sealed.open
        const sending = yield* pipeWriter(inPipe, sealing(sealed.seal))
        yield* sending.failed.pipe(
          Effect.ignore,
          Effect.andThen(lost),
          Effect.forkScoped,
        )
        yield* Effect.gen(function* () {
          yield* Effect.sleep(LIVENESS_EVERY_MS)
          if (!alive(input.daemon)) yield* lost
        }).pipe(
          Effect.repeat({ until: () => Deferred.isDoneUnsafe(gone) }),
          Effect.forkScoped,
        )
        const asks = { next: 0 }
        const link: Link = {
          released,
          forward: (line) => sending.write(`${line}\n`),
          ask: (method, params) =>
            Effect.gen(function* () {
              if (Deferred.isDoneUnsafe(gone))
                return yield* new HostError({
                  message: "The terminals host here went away.",
                })
              asks.next += 1
              const id = `outer-relay-host-${String(asks.next)}`
              const answer = yield* Deferred.make<Message>()
              hostAsks.set(id, answer)
              yield* sending.write(
                `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
              )
              return yield* Deferred.await(answer).pipe(
                Effect.raceFirst(
                  Deferred.await(gone).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new HostError({
                          message: "The terminals host here went away.",
                        }),
                      ),
                    ),
                  ),
                ),
                Effect.timeoutOrElse({
                  duration: HOST_ANSWERS_WITHIN_MS,
                  orElse: () =>
                    Effect.fail(
                      new HostError({
                        message:
                          "The terminals host here did not answer within 15 s.",
                      }),
                    ),
                }),
                Effect.ensuring(Effect.sync(() => hostAsks.delete(id))),
              )
            }),
        }
        return link
      })

    const startHost = Effect.gen(function* () {
      if ((yield* hostPid(host)) !== null) return
      const secret = yield* secretOf
      const environment: Record<string, string> = {}
      for (const [name, value] of Object.entries(process.env))
        if (value !== undefined) environment[name] = value
      const child = yield* Effect.try({
        try: () =>
          outerSpawner({
            purpose: "the terminals' host",
            cmd: [process.execPath, entry, "--daemon", stateFolder],
            cwd: stateFolder,
            detached: true,
            stdin: new TextEncoder().encode(
              `${Buffer.from(secret).toString("base64url")}\n`,
            ),
            env: environment,
          }),
        catch: (cause) =>
          new HostError({
            message: `The terminals host could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      })
      child.unref()
      const ready = Effect.gen(function* () {
        return (
          (yield* hostPid(host)) !== null &&
          (yield* fileSystem
            .exists(host.door)
            .pipe(Effect.orElseSucceed(() => false)))
        )
      })
      yield* Effect.sleep(START_EVERY_MS).pipe(
        Effect.andThen(ready),
        Effect.repeat({ until: (done) => done, times: START_TRIES }),
      )
    })

    const connect = Effect.gen(function* () {
      if (current.link !== null) return "linked" as const
      const daemon = yield* hostPid(host)
      if (daemon === null) return "absent" as const
      const secret = yield* secretOf
      const attempt = yield* Scope.fork(relayScope)
      const outcome = yield* tryLink({
        daemon,
        secret,
        at: host,
        full: true,
      }).pipe(
        Scope.provide(attempt),
        Effect.onError(() => Scope.close(attempt, Exit.void)),
      )
      if (typeof outcome === "string") {
        yield* Scope.close(attempt, Exit.void)
        return outcome
      }
      current.link = outcome
      current.scope = attempt
      yield* reply(stdout, {
        method: PLACE_SERVER_HOLDER_PROVEN_MCP_METHOD,
        params: {},
      })
      if (keeperReplaced.reason !== "") {
        const reason = keeperReplaced.reason
        keeperReplaced.reason = ""
        yield* reply(stdout, {
          method: PLACE_SERVER_REPLACED_MCP_METHOD,
          params: { reason },
        })
      }
      return "linked" as const
    })

    const replaceHost = Effect.gen(function* () {
      replacing.done = true
      const answer = yield* askGateway(
        PLACE_SERVER_STOP_HOLDER_MCP_METHOD,
        {},
      ).pipe(Effect.timeout(STOP_WITHIN_MS), Effect.option)
      const stopped =
        Option.getOrUndefined(
          decodeStopped(Option.getOrUndefined(answer)?.result),
        )?.stopped === true
      if (!stopped)
        yield* Effect.logWarning(
          "The terminals host here refused this relay and Outer could not stop it; a fresh host starts beside it.",
        )
      for (const end of [host.pid, host.door])
        yield* fileSystem.remove(end, { force: true }).pipe(Effect.ignore)
      yield* startHost
      const again = yield* connect
      if (again === "linked")
        yield* reply(stdout, {
          method: PLACE_SERVER_REPLACED_MCP_METHOD,
          params: {
            reason: stopped ? REPLACED_SENTENCE : REPLACED_UNSTOPPED_SENTENCE,
          },
        })
      return again
    })

    const linked = Effect.gen(function* () {
      const outcome = yield* connect
      if (outcome !== "refused" || replacing.done) return outcome
      return yield* replaceHost
    })

    const hostAnswer = (message: Message) =>
      message.error !== undefined
        ? Effect.fail(new ToolRefusal({ message: message.error.message }))
        : Effect.succeed(message.result ?? null)

    const asToolRefusal = (error: HostError) =>
      new ToolRefusal({ message: error.message })

    const source: FactsSource = {
      facts: (input) =>
        Effect.gen(function* () {
          const link = current.link
          if (link === null)
            return yield* new ToolRefusal({ message: NO_TERMINAL_HERE })
          const answer = yield* link
            .ask(FACTS_METHOD, {
              terminal: input.terminal,
              person: input.person,
              ...(input.task === undefined ? {} : { task: input.task }),
            })
            .pipe(Effect.mapError(asToolRefusal), Effect.flatMap(hostAnswer))
          const facts = Option.getOrUndefined(decodeFacts(answer))
          if (facts === undefined)
            return yield* new ToolRefusal({
              message: `The terminals host here described ${input.terminal} in a shape this Outer does not read.`,
            })
          return facts
        }),
      place: Effect.gen(function* () {
        const link = current.link
        if (link === null)
          return yield* new ToolRefusal({
            message:
              "The terminals host in this place could not be started, so no terminal opened.",
          })
        const answer = yield* link
          .ask(PLACE_FACTS_METHOD, {})
          .pipe(Effect.mapError(asToolRefusal), Effect.flatMap(hostAnswer))
        const place = Option.getOrUndefined(decodePlaceFacts(answer))
        if (place === undefined)
          return yield* new ToolRefusal({
            message:
              "The terminals host here described this place in a shape this Outer does not read.",
          })
        return place
      }),
    }

    const frozenAsk = (found: Frozen, method: string, params: JsonObject) =>
      found.link.ask(method, params).pipe(
        Effect.map((message) => message.result ?? null),
        Effect.option,
      )

    const dropFrozen = (name: string, found: Frozen) =>
      Effect.gen(function* () {
        frozen.delete(name)
        yield* Scope.close(found.scope, Exit.void)
      })

    const tellJob = (input: {
      readonly id: string
      readonly task: string
      readonly line: string
      readonly running: boolean
    }) =>
      askGateway(PLACE_JOB_MCP_METHOD, {
        task: input.task,
        job: input.id,
        command: `the terminal ${input.line}`,
        running: input.running,
      }).pipe(
        Effect.timeout(GATEWAY_ANSWERS_WITHIN_MS),
        Effect.map((message) =>
          Option.getOrUndefined(decodeJobAnswer(message.result)),
        ),
        Effect.orElseSucceed(() => undefined),
      )

    const reportFrozen = Effect.gen(function* () {
      const listed = new Set<string>()
      for (const found of Array.from(frozen.values()))
        for (const terminal of found.terminals) {
          const task = terminal.task
          if (task === null) continue
          listed.add(terminal.id)
          if (told.get(terminal.id)?.running === terminal.running) continue
          const answer = yield* tellJob({
            id: terminal.id,
            task,
            line: frozenLine({ host: found, terminal }),
            running: terminal.running,
          })
          if (answer?.heard === true)
            told.set(terminal.id, { task, running: terminal.running })
          else if (answer?.ended === true)
            yield* endFrozen({ task, terminals: undefined, final: true })
        }
      for (const [id, was] of Array.from(told.entries())) {
        if (listed.has(id)) continue
        const answer = yield* tellJob({
          id,
          task: was.task,
          line: id,
          running: false,
        })
        if (answer?.heard === true || answer?.ended === true) told.delete(id)
      }
      yield* emitHolds
    })

    const listFrozen = (name: string, found: Frozen) =>
      Effect.gen(function* () {
        const listed = Option.getOrUndefined(
          decodeFrozenList(
            Option.getOrUndefined(
              yield* frozenAsk(found, FROZEN_LIST_METHOD, {}),
            ),
          ),
        )
        if (listed === undefined) passedBy.delete(found.seen)
        if (listed === undefined || listed.terminals.length === 0)
          yield* dropFrozen(name, found)
        else found.terminals = listed.terminals
      })

    const scanFrozen = Effect.gen(function* () {
      if (!started.initialized) return
      const names = yield* fileSystem
        .readDirectory(stateFolder)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
      for (const name of names) {
        const protocol = protocolOfHostFolder(name)
        if (protocol === null || protocol === HOST_PROTOCOL) continue
        const at = yield* hostFolderAt(path.join(stateFolder, name))
        const daemon = yield* hostPid(at)
        const known = frozen.get(name)
        if (known !== undefined) {
          if (daemon === null) yield* dropFrozen(name, known)
          continue
        }
        if (daemon === null) continue
        const seen = `${name}:${String(daemon)}`
        if (passedBy.has(seen)) continue
        passedBy.add(seen)
        const secret = yield* secretOf.pipe(Effect.option)
        if (Option.isNone(secret)) continue
        const scope = yield* Scope.fork(relayScope)
        const outcome = yield* tryLink({
          daemon,
          secret: secret.value,
          at,
          full: false,
        }).pipe(Scope.provide(scope), Effect.option)
        const link = Option.getOrUndefined(outcome)
        if (link === undefined || typeof link === "string") {
          yield* Scope.close(scope, Exit.void)
          yield* Effect.logWarning(
            `A terminals host of protocol ${String(protocol)} here did not let this relay in, so its terminals are not listed.`,
          )
          continue
        }
        frozen.set(name, { protocol, seen, link, scope, terminals: [] })
      }
      for (const [name, found] of Array.from(frozen.entries()))
        yield* listFrozen(name, found)
      started.scanned = true
      yield* reportFrozen.pipe(
        reporting.withPermits(1),
        Effect.forkIn(relayScope),
      )
    }).pipe(scanning.withPermits(1), Effect.ignore)

    const takenOver = Effect.gen(function* () {
      holds.emitted = null
      told.clear()
      secretHeld.secret = null
      const linkScope = current.scope
      if (linkScope !== null) {
        if (current.link !== null) current.link.released.done = true
        current.link = null
        current.scope = null
        yield* Scope.close(linkScope, Exit.void).pipe(Effect.forkIn(relayScope))
        yield* linked.pipe(Effect.ignore)
      }
      yield* reportFrozen.pipe(
        reporting.withPermits(1),
        Effect.forkIn(relayScope),
      )
    })

    const findFrozen = (
      id: string,
      caller: {
        readonly task: string | undefined
        readonly person: boolean
      },
    ) => {
      for (const found of frozen.values()) {
        const terminal = found.terminals.find(
          (candidate) =>
            candidate.id === id &&
            (caller.person || candidate.task === caller.task),
        )
        if (terminal !== undefined) {
          const hit: FrozenFound = { host: found, terminal }
          return hit
        }
      }
      return undefined
    }

    const frozenOf = (task: string | undefined, person: boolean) =>
      [...frozen.values()].flatMap((found) =>
        found.terminals
          .filter((terminal) => person || terminal.task === task)
          .map((terminal) => ({ host: found, terminal })),
      )

    const closeFrozen = (hit: FrozenFound) =>
      Effect.gen(function* () {
        yield* frozenAsk(hit.host, FROZEN_CLOSE_METHOD, {
          terminal: hit.terminal.id,
        })
        hit.host.terminals = hit.host.terminals.filter(
          (terminal) => terminal.id !== hit.terminal.id,
        )
        yield* scanFrozenLater
      })

    const endFrozen = (input: {
      readonly task: string
      readonly terminals: ReadonlyArray<string> | undefined
      readonly final: boolean
    }) =>
      Effect.gen(function* () {
        let ended = 0
        for (const found of Array.from(frozen.values())) {
          const result = yield* frozenAsk(found, FROZEN_END_METHOD, {
            task: input.task,
            final: input.final,
            ...(input.terminals === undefined
              ? {}
              : { terminals: [...input.terminals] }),
          })
          ended +=
            Option.getOrUndefined(
              decodeFrozenEnded(Option.getOrUndefined(result)),
            )?.ended ?? 0
        }
        return ended
      })

    const scanFrozenNow = Effect.suspend(() => scanFrozen)

    const scanFrozenLater = Effect.suspend(() =>
      scanFrozen.pipe(Effect.forkIn(relayScope), Effect.asVoid),
    )

    const withFrozenEnded =
      (extra: number): Rewrite =>
      (message) =>
        Effect.sync(() => {
          const ended = Option.getOrUndefined(decodeEnded(message.result))
          return ended === undefined || extra === 0
            ? message
            : { ...message, result: { ended: ended.ended + extra } }
        })

    const describeFrozen = (name: string, hit: FrozenFound): DescribedCall => {
      if (name === CLOSE_TOOL)
        return hit.terminal.running
          ? {
              kind: "acts",
              say: `Close the terminal ${frozenLine(hit)}, and end what runs in it.`,
              approval: {
                scope: hit.terminal.id,
                label: `Approve for this Task, in ${hit.terminal.id} only`,
              },
            }
          : { kind: "looks" }
      if (name === SEND_TOOL)
        return { kind: "refused", message: frozenRefusal(hit) }
      return { kind: "looks" }
    }

    const listRewrite =
      (task: string | undefined, person: boolean): Rewrite =>
      (message) =>
        Effect.sync(() => {
          const lines = frozenOf(task, person).map(frozenLine)
          const result = Option.getOrUndefined(decodeTextResult(message.result))
          const text = result?.content[0]?.text
          const notes = unkept === "" ? [] : [unkeptNote(unkept)]
          if ((lines.length === 0 && notes.length === 0) || text === undefined)
            return message
          const merged = [
            ...(text === NO_TERMINALS_LISTED && lines.length > 0 ? [] : [text]),
            ...lines,
            ...notes,
          ].join("\n")
          return { ...message, result: textAnswer(merged, false) }
        })

    const commandRewrite: Rewrite = (message) =>
      Effect.sync(() => {
        const lines = frozenOf(undefined, true).map(
          (hit) =>
            `${frozenLine(hit)}, opened by ${hit.terminal.task === null ? "the person" : `Task ${hit.terminal.task}`}`,
        )
        const answer = Option.getOrUndefined(
          decodeCommandOutput(message.result),
        )
        if (lines.length === 0 || answer === undefined || !answer.handled)
          return message
        const output = answer.output ?? ""
        return {
          ...message,
          result: {
            handled: true,
            exitCode: 0,
            output:
              output === ""
                ? lines.join("\n")
                : `${output}\n${lines.join("\n")}`,
          },
        }
      })

    const forwardRewritten = (
      message: Message,
      line: string,
      rewrite: Rewrite,
    ) =>
      Effect.gen(function* () {
        const link = current.link
        if (link === null || message.id === undefined) return yield* Effect.void
        rewrites.set(String(message.id), rewrite)
        return yield* link.forward(line)
      })

    const callWithMeta = (message: Message, meta: JsonObject) => {
      const params = message.params ?? {}
      const kept = Option.getOrElse(
        decodeMetaObject(params),
        (): JsonObject => ({}),
      )
      return JSON.stringify({
        jsonrpc: "2.0",
        ...message,
        params: { ...params, _meta: { ...kept, ...meta } },
      })
    }

    const judgedSend = (message: Message) =>
      Effect.gen(function* () {
        const id = message.id
        if (id === undefined) return yield* Effect.void
        const call = Option.getOrUndefined(decodeCall(message.params))
        const args =
          call === undefined
            ? undefined
            : Option.getOrUndefined(
                Schema.decodeUnknownOption(SendSchema)(call.arguments ?? {}),
              )
        if (call === undefined || args === undefined)
          return yield* reply(stdout, {
            id,
            result: textAnswer(
              `${SEND_TOOL} takes the arguments its definition lists.`,
              true,
            ),
          })
        const verdict = yield* judge
          .send(
            {
              terminal: args.terminal,
              text: args.text,
              keys: args.keys ?? [],
              task: call._meta?.["outer/task"],
              person: call._meta?.[PLACE_CALL_META]?.person !== undefined,
            },
            source,
          )
          .pipe(Effect.provide(services), Effect.result)
        if (verdict._tag === "Failure")
          return yield* reply(stdout, {
            id,
            result: textAnswer(verdict.failure.message, true),
          })
        const link = current.link
        if (link === null)
          return yield* reply(stdout, {
            id,
            result: textAnswer(NO_TERMINAL_HERE, true),
          })
        return yield* link.forward(
          callWithMeta(message, {
            [VERDICT_META]: Schema.decodeUnknownSync(Schema.Json)(
              verdict.success,
            ),
          }),
        )
      })

    const described = (message: Message) =>
      Effect.gen(function* () {
        const id = message.id
        if (id === undefined) return yield* Effect.void
        const asked = Option.getOrUndefined(decodeDescribe(message.params))
        const answer: DescribedCall =
          asked === undefined
            ? {
                kind: "refused",
                message:
                  "Outer asked about a call in a shape this server does not read.",
              }
            : yield* judge
                .describe(asked, source)
                .pipe(Effect.provide(services))
        return yield* reply(stdout, {
          id,
          result: Schema.decodeUnknownSync(Schema.Json)(answer),
        })
      })

    const openCall = (message: Message, line: string) => {
      const call = Option.getOrUndefined(decodeCall(message.params))
      const args = Option.getOrUndefined(decodeOpen(call?.arguments ?? {}))
      const guess = args === undefined ? undefined : judge.opening(args)
      return guess === undefined
        ? line
        : callWithMeta(message, { [OPENING_META]: { guess } })
    }

    const frozenCall = (message: Message, hit: FrozenFound, name: string) =>
      Effect.gen(function* () {
        const id = message.id
        if (id === undefined) return yield* Effect.void
        if (name !== CLOSE_TOOL)
          return yield* reply(stdout, {
            id,
            result: textAnswer(frozenRefusal(hit), true),
          })
        yield* closeFrozen(hit)
        return yield* reply(stdout, {
          id,
          result: textAnswer(
            `Closed ${hit.terminal.id} (${hit.terminal.label}) and ended everything it ran.`,
            false,
          ),
        })
      })

    const frozenCommand = (message: Message) =>
      Effect.gen(function* () {
        const asked = Option.getOrUndefined(decodeCommand(message.params))
        if (asked === undefined || message.id === undefined) return false
        const [verb, ...rest] = asked.argv
        const named = rest.find((word) => !word.startsWith("-"))
        if (named === undefined || (verb !== "close" && verb !== "attach"))
          return false
        const hits = frozenOf(undefined, true).filter(
          (hit) => hit.terminal.id === named || hit.terminal.label === named,
        )
        const hit =
          hits.find((found) => found.terminal.id === named) ??
          (hits.length === 1 ? hits[0] : undefined)
        if (hit === undefined) return false
        if (verb === "close") {
          yield* closeFrozen(hit)
          yield* reply(stdout, {
            id: message.id,
            result: {
              handled: true,
              exitCode: 0,
              output: `Closed ${hit.terminal.id} (${hit.terminal.label}) and ended everything it ran.`,
            },
          })
          return true
        }
        yield* reply(stdout, {
          id: message.id,
          result: { handled: true, exitCode: 1, output: `${frozenLine(hit)}.` },
        })
        return true
      })

    const localAnswer = (message: Message, name: string) => {
      const argv =
        Option.getOrUndefined(decodeCommand(message.params))?.argv ?? []
      switch (message.method) {
        case "tools/call":
          return name === LIST_TOOL
            ? textAnswer(NO_TERMINALS_LISTED, false)
            : textAnswer(NO_TERMINAL_HERE, true)
        case PLUGIN_COMMAND_MCP_METHOD:
          return argv[0] === "ls"
            ? { handled: true, exitCode: 0, output: "" }
            : { handled: false }
        case PLUGIN_RETIRED_MCP_METHOD:
          return { ended: 0 }
        default:
          return null
      }
    }

    const answerLocally = (message: Message, name: string) =>
      Effect.gen(function* () {
        const id = message.id
        if (id === undefined || message.method === undefined)
          return yield* Effect.void
        const extra = frozenEnded.get(String(id)) ?? 0
        frozenEnded.delete(String(id))
        if (
          message.method === PLACE_TASK_END_MCP_METHOD ||
          message.method === PLACE_TASK_STOP_MCP_METHOD
        )
          return yield* reply(
            stdout,
            (yield* hostPid(host)) === null
              ? { id, result: { ended: extra } }
              : {
                  id,
                  error: {
                    code: -32001,
                    message:
                      "The terminals host here did not let this relay in, so the Task's terminals could not be ended yet.",
                  },
                },
          )
        const answer = localAnswer(message, name)
        if (answer === null)
          return yield* reply(stdout, {
            id,
            error: { code: -32601, message: "Method not found" },
          })
        const base: Message = {
          id,
          result: Schema.decodeUnknownSync(Schema.Json)(answer),
        }
        if (message.method === "tools/call")
          return yield* replyMessage(
            yield* listRewrite(
              callerTask(message),
              callerIsPerson(message),
            )(base),
          )
        if (message.method === PLUGIN_COMMAND_MCP_METHOD)
          return yield* replyMessage(yield* commandRewrite(base))
        return yield* replyMessage(yield* withFrozenEnded(extra)(base))
      })

    const callerTask = (message: Message) =>
      Option.getOrUndefined(decodeCall(message.params))?._meta?.["outer/task"]

    const callerIsPerson = (message: Message) =>
      Option.getOrUndefined(decodeCall(message.params))?._meta?.[
        PLACE_CALL_META
      ]?.person !== undefined

    const fromGateway = (message: Message, line: string) =>
      Effect.gen(function* () {
        if (message.id !== undefined)
          switch (message.method) {
            case "initialize":
              started.initialized = true
              yield* scanFrozenNow.pipe(Effect.forkIn(relayScope))
              return yield* reply(stdout, {
                id: message.id,
                result: {
                  protocolVersion: Option.match(
                    decodeProtocolVersion(message.params),
                    {
                      onNone: () => "2025-06-18",
                      onSome: (found) => found.protocolVersion,
                    },
                  ),
                  capabilities: { tools: {} },
                  serverInfo: {
                    name: "outer-terminals",
                    version: SERVER_VERSION,
                  },
                },
              })
            case "ping":
              return yield* reply(stdout, { id: message.id, result: {} })
            case "tools/list":
              return yield* reply(stdout, {
                id: message.id,
                result: Schema.decodeUnknownSync(Schema.Json)({
                  tools: terminalTools,
                }),
              })
          }
        if (message.method === "notifications/initialized")
          return yield* Effect.void
        if (message.method === PLACE_SERVER_TAKEN_OVER_MCP_METHOD)
          return yield* takenOver
        if (!started.scanned) yield* scanFrozenNow
        const calls =
          message.method === "tools/call" ||
          message.method === DESCRIBE_CALL_MCP_METHOD
        const call = calls
          ? Option.getOrUndefined(decodeNamed(message.params))
          : undefined
        const name = call?.name ?? ""
        const named = call?.arguments?.terminal
        const caller =
          message.method === DESCRIBE_CALL_MCP_METHOD
            ? (() => {
                const asked = Option.getOrUndefined(
                  decodeDescribe(message.params),
                )
                return {
                  task: asked?.task,
                  person: asked?.person !== undefined,
                }
              })()
            : (() => {
                const toolCall = Option.getOrUndefined(
                  decodeCall(message.params),
                )
                return {
                  task: toolCall?._meta?.["outer/task"],
                  person:
                    toolCall?._meta?.[PLACE_CALL_META]?.person !== undefined,
                }
              })()
        const hit = named === undefined ? undefined : findFrozen(named, caller)
        if (hit !== undefined && message.method === DESCRIBE_CALL_MCP_METHOD)
          return message.id === undefined
            ? yield* Effect.void
            : yield* reply(stdout, {
                id: message.id,
                result: Schema.decodeUnknownSync(Schema.Json)(
                  describeFrozen(name, hit),
                ),
              })
        if (hit !== undefined) return yield* frozenCall(message, hit, name)
        if (
          message.method === PLUGIN_COMMAND_MCP_METHOD &&
          (yield* frozenCommand(message))
        )
          return yield* Effect.void
        const opens = calls && name === OPEN_TOOL
        if (current.link === null && opens)
          yield* startHost.pipe(Effect.andThen(linked), Effect.ignore)
        else if (current.link === null) yield* linked.pipe(Effect.ignore)
        if (message.method === DESCRIBE_CALL_MCP_METHOD)
          return yield* described(message).pipe(Effect.forkIn(relayScope))
        if (message.method === "tools/call" && name === SEND_TOOL)
          return yield* judgedSend(message).pipe(Effect.forkIn(relayScope))
        yield* endingsOf(message)
        const link = current.link
        if (link === null) return yield* answerLocally(message, name)
        if (message.method === "tools/call" && name === OPEN_TOOL)
          return yield* link.forward(openCall(message, line))
        if (message.method === "tools/call" && name === LIST_TOOL)
          return yield* forwardRewritten(
            message,
            line,
            listRewrite(callerTask(message), callerIsPerson(message)),
          )
        if (
          message.method === PLUGIN_COMMAND_MCP_METHOD &&
          Option.getOrUndefined(decodeCommand(message.params))?.argv[0] === "ls"
        )
          return yield* forwardRewritten(message, line, commandRewrite)
        const extra = frozenEnded.get(String(message.id ?? ""))
        if (extra !== undefined) {
          frozenEnded.delete(String(message.id ?? ""))
          return yield* forwardRewritten(message, line, withFrozenEnded(extra))
        }
        return yield* link.forward(line)
      })

    const frozenEnded = new Map<string, number>()

    const endingsOf = (message: Message) =>
      Effect.gen(function* () {
        if (frozen.size === 0) return
        const key = String(message.id ?? "")
        switch (message.method) {
          case PLACE_TASK_END_MCP_METHOD: {
            const ended = Option.getOrUndefined(decodeTaskEnded(message.params))
            if (ended === undefined) return
            frozenEnded.set(
              key,
              yield* endFrozen({
                task: ended.task,
                terminals: undefined,
                final: true,
              }),
            )
            break
          }
          case PLACE_TASK_STOP_MCP_METHOD: {
            const stopped = Option.getOrUndefined(
              decodeTaskStop(message.params),
            )
            if (stopped === undefined) return
            frozenEnded.set(
              key,
              yield* endFrozen({
                task: stopped.task,
                terminals: stopped.held,
                final: false,
              }),
            )
            break
          }
          case PLACE_TASK_ENDED_MCP_METHOD: {
            const ended = Option.getOrUndefined(decodeTaskEnded(message.params))
            if (ended !== undefined)
              yield* endFrozen({
                task: ended.task,
                terminals: undefined,
                final: false,
              })
            break
          }
          case PLACE_JOB_STOP_MCP_METHOD: {
            const stop = Option.getOrUndefined(decodeJobStop(message.params))
            const hit =
              stop === undefined
                ? undefined
                : findFrozen(stop.job, { task: stop.task, person: false })
            if (hit !== undefined && hit.terminal.task === stop?.task)
              yield* closeFrozen(hit)
            break
          }
          case PLUGIN_RETIRED_MCP_METHOD: {
            let ended = 0
            for (const hit of frozenOf(undefined, true)) {
              yield* closeFrozen(hit)
              ended += 1
            }
            frozenEnded.set(key, ended)
            break
          }
          default:
            return
        }
        yield* scanFrozenLater
      })

    yield* Effect.sleep(LIVENESS_EVERY_MS).pipe(
      Effect.andThen(scanFrozenNow),
      Effect.forever,
      Effect.forkScoped,
    )
    const inbox =
      yield* Queue.bounded<readonly [Message, string]>(GATEWAY_LINES_QUEUED)
    yield* Queue.take(inbox).pipe(
      Effect.flatMap(([message, line]) => fromGateway(message, line)),
      Effect.forever,
      Effect.forkScoped,
    )
    yield* Stream.fromReadableStream({
      evaluate: () => Bun.stdin.stream(),
      onError: () => new HostError({ message: "The Gateway went away." }),
    }).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter((line) => line.trim().length > 0),
      Stream.runForEach((line) =>
        Effect.gen(function* () {
          const message = Option.getOrUndefined(decodeMessage(line))
          if (message === undefined) return
          const waiting =
            message.method === undefined && message.id !== undefined
              ? asked.get(String(message.id))
              : undefined
          if (waiting !== undefined) {
            yield* Deferred.succeed(waiting, message)
            return
          }
          yield* Queue.offer(inbox, [message, line])
        }),
      ),
      Effect.ignore,
    )
    return yield* exit(0)
  })
}
