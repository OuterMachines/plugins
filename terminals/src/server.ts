import { loadEngine } from "@outermachines/terminals/engine"
import type { HostProtocol } from "@outermachines/terminals/daemon"
import {
  closedSentence,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  makeTerminals,
  stateSentence,
  supervisorBash,
} from "@outermachines/terminals/host"
import type { PipeWriter } from "@outermachines/terminals/pipes"
import {
  decodedOr,
  decodeFrozenClose,
  decodeFrozenEnd,
  decodeMessage,
  decodeVerdict,
  FACTS_METHOD,
  FROZEN_CLOSE_METHOD,
  FROZEN_END_METHOD,
  FROZEN_LIST_METHOD,
  HOST_PROTOCOL,
  type JsonObject,
  type JsonRpcId,
  type Message,
  type Params,
  RELAY_REPLACED,
  ToolRefusal,
} from "@outermachines/terminals/protocol"
import type { Terminal } from "@outermachines/terminals/terminal"
import {
  CLOSE_TOOL,
  LIST_TOOL,
  OPEN_TOOL,
  READ_TOOL,
  SEND_TOOL,
  WAIT_TOOL,
} from "@outermachines/terminals/tools"
import {
  decodeCall,
  decodeFactsAsk,
  decodeOpening,
  decodeOwnShell,
  OPENING_META,
  OpenSchema,
  type OwnShell,
  PLACE_FACTS_METHOD,
  ReadSchema,
  SendSchema,
  TerminalSchema,
  VERDICT_META,
  WaitSchema,
} from "#outer-terminals/calls"
import { outerSpawner } from "#outer-terminals/spawn"
import { terminalTools } from "#outer-terminals/tools"
import { OUTER_WORDING, OWN_SHELL_SENTENCES } from "#outer-terminals/wording"
import { PLUGIN_DATA_MCP_METHOD } from "@outer/gate/contracts/plugin-data"
import {
  McpRuntimePackResultSchema,
  RUNTIME_PACK_MCP_METHOD,
} from "@outer/gate/contracts/mcp"
import {
  PLACE_JOB_MCP_METHOD,
  PLACE_JOB_STOP_MCP_METHOD,
  PlaceJobAnswerSchema,
  PLACE_TASK_ENDED_MCP_METHOD,
} from "@outer/gate/contracts/place-call"
import {
  PLACE_CALL_META,
  PLACE_HANDLE_META,
  PLACE_HOLDS_MCP_METHOD,
  PLACE_SERVER_STATE_ENVIRONMENT,
  PLACE_SERVES_ENVIRONMENT,
  type PlaceCallMeta,
  PLUGIN_COMMAND_MCP_METHOD,
  PLUGIN_RETIRED_MCP_METHOD,
  PLUGIN_STREAM_MCP_METHOD,
  PluginCommandAskSchema,
  type PluginCommandAnswer,
  PluginStreamFrameSchema,
  PLACE_TASK_END_MCP_METHOD,
  PLACE_TASK_STOP_MCP_METHOD,
  PlaceTaskStopSchema,
} from "@outer/gate/contracts/place-server"
import { Deferred, Effect, FileSystem, Option, Path, Schema } from "effect"

const ENGINE_PACK = { packId: "terminals.ghostty-vt", entrypoint: "ghostty-vt" }

const decodeShellPlaces = Schema.decodeUnknownOption(
  Schema.Struct({
    value: Schema.Struct({
      options: Schema.Struct({
        yourShellIn: Schema.optional(Schema.Array(Schema.String)),
      }),
    }),
  }),
)
const decodeCommand = Schema.decodeUnknownOption(PluginCommandAskSchema)
const decodeFrame = Schema.decodeUnknownOption(PluginStreamFrameSchema)
const decodePack = Schema.decodeUnknownOption(McpRuntimePackResultSchema)
const decodeJobStop = Schema.decodeUnknownOption(
  Schema.Struct({ task: Schema.String, job: Schema.String }),
)
const decodeTaskEnded = Schema.decodeUnknownOption(
  Schema.Struct({ task: Schema.String }),
)
const decodeTaskStop = Schema.decodeUnknownOption(PlaceTaskStopSchema)

type Caller = {
  readonly callId: string | undefined
  readonly taskId: string | undefined
  readonly place: PlaceCallMeta | undefined
  readonly connection: string
}

type Connection = {
  readonly id: string
  readonly writer: PipeWriter
  readonly full: boolean
  replaced: boolean
  inFlight: number
  holds: number
}

const SHELL_PLACES_OPTION = "yourShellIn"

function ownerSentence(owner: string | null) {
  return owner === null ? "the person" : `Task ${owner}`
}

function modeOf(terminal: Terminal) {
  if (terminal.supervised !== null) return "supervised"
  const ownShell = Option.getOrNull(decodeOwnShell(terminal.tag))
  if (ownShell === "full_access" || ownShell === null) return "free"
  return "yours"
}

type CallMeta = {
  readonly verdict: Schema.Json | undefined
  readonly opening: Schema.Json | undefined
}

type ListedPlace = {
  known: boolean
}

type JobState = {
  readonly task: string
  readonly command: string
  readonly running: boolean
}

type JobReport = {
  readonly task: string
  command: string
  told: string | null
  sending: string | null
  failing: string | null
  failures: number
  retryAt: number
}

type PendingAsk = {
  readonly connection: string
  readonly reply: Deferred.Deferred<Message>
}

type Deferring = {
  run: Effect.Effect<void>
}

type TaskEnding = {
  run: (taskId: string) => Effect.Effect<void>
}

const JOB_ANSWER_WITHIN_MS = 30_000
const JOB_RETRY_FIRST_MS = 500
const JOB_RETRY_MOST_MS = 30_000
const ENGINE_FOUND_WITHIN_MS = 60_000
const TASK_ENDED_SENTENCE =
  "This Task has ended, so it opens no terminal; a terminal it was opening is closed."

const decodeJobAnswer = Schema.decodeUnknownOption(PlaceJobAnswerSchema)

const refuse = (message: string) => Effect.fail(new ToolRefusal({ message }))

function environmentOf(caller: Caller) {
  const inherited: Record<string, string> = {}
  for (const [name, value] of Object.entries(
    caller.place?.environment ?? process.env,
  ))
    if (
      value !== undefined &&
      name !== PLACE_SERVES_ENVIRONMENT &&
      name !== PLACE_SERVER_STATE_ENVIRONMENT &&
      !name.startsWith("OUTER_EXEC_") &&
      !name.startsWith("TERMINALS_")
    )
      inherited[name] = value
  return inherited
}

export const makeTerminalHost = (folder: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const scope = yield* Effect.scope
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    const serves =
      process.env[PLACE_SERVES_ENVIRONMENT] === "task" ? "task" : "space"
    const connections = new Map<string, Connection>()
    let current: string | null = null
    const pending = new Map<string, PendingAsk>()
    let nextAsk = 0
    const jobs = new Map<string, JobReport>()
    const endedTasks = new Set<string>()
    const jobGeneration = { at: 0 }
    const taskEnding: TaskEnding = { run: () => Effect.void }
    const reporting: Deferring = { run: Effect.void }
    const retiring: Deferring = { run: Effect.void }
    let engine: WebAssembly.Module | null = null

    const core = yield* makeTerminals({
      folder,
      spawn: outerSpawner,
      wording: OUTER_WORDING,
      report: Effect.suspend(() => reporting.run),
      detached: Effect.suspend(() => retiring.run),
      reserved: ["OUTER_"],
      idVariable: "OUTER_TERMINAL",
      foreground: [
        "BUN_BE_BUN=1",
        process.execPath,
        "--config=/dev/null",
        "--no-env-file",
        path.resolve(process.argv[1] ?? ""),
        "--foreground",
      ],
    })

    const sendOn = (connection: string, message: JsonObject) =>
      Effect.suspend(() => {
        const found = connections.get(connection)
        return found === undefined
          ? Effect.void
          : found.writer.write(
              `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
            )
      })

    const ask = (connection: string, method: string, params: JsonObject) =>
      Effect.gen(function* () {
        nextAsk += 1
        const id = `outer-terminals-${String(nextAsk)}`
        const reply = yield* Deferred.make<Message>()
        pending.set(id, { connection, reply })
        if (!connections.has(connection))
          yield* Deferred.succeed(reply, {
            id,
            error: { message: "Outer is not connected to this place now." },
          })
        yield* sendOn(connection, { id, method, params })
        const answered = yield* Deferred.await(reply).pipe(
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        )
        if (answered.error !== undefined)
          return yield* refuse(answered.error.message)
        return answered.result ?? null
      })

    const heldCount = () =>
      core.all().filter((terminal) => terminal.alive).length

    const reported = () => {
      Effect.runFork(reporting.run)
    }

    const report = Effect.gen(function* () {
      for (const terminal of core.all()) yield* core.refresh(terminal)
      const held = heldCount()
      for (const connection of connections.values()) {
        if (!connection.full) continue
        const count = connection.replaced ? 0 : held
        if (connection.holds === count) continue
        connection.holds = count
        yield* sendOn(connection.id, {
          method: PLACE_HOLDS_MCP_METHOD,
          params: { count },
        })
      }
      if (current === null) return
      const asker = current
      const wanted = new Map<string, JobState>()
      for (const terminal of core.all()) {
        if (terminal.owner === null) continue
        wanted.set(terminal.id, {
          task: terminal.owner,
          command: `the terminal ${terminal.id} (${terminal.label}), ${stateSentence(terminal)}`,
          running: terminal.runsSomething(),
        })
      }
      for (const [id, entry] of jobs)
        if (!wanted.has(id))
          wanted.set(id, {
            task: entry.task,
            command: entry.command,
            running: false,
          })
      const now = Date.now()
      for (const [id, want] of wanted) {
        const state = want.running ? want.command : ""
        if (endedTasks.has(want.task)) {
          jobs.delete(id)
          continue
        }
        const entry = jobs.get(id)
        if (entry === undefined && state === "") continue
        const found: JobReport = entry ?? {
          task: want.task,
          command: want.command,
          told: "",
          sending: null,
          failing: null,
          failures: 0,
          retryAt: 0,
        }
        found.command = want.command
        jobs.set(id, found)
        if (found.told === state) {
          if (state === "" && core.lookup(id) === undefined) jobs.delete(id)
          continue
        }
        if (found.failing !== state) {
          found.failing = state
          found.failures = 0
          found.retryAt = 0
        }
        if (found.sending !== null || now < found.retryAt) continue
        found.sending = state
        const generation = jobGeneration.at
        yield* ask(asker, PLACE_JOB_MCP_METHOD, {
          task: want.task,
          job: id,
          command: want.command,
          running: want.running,
        }).pipe(
          Effect.timeout(JOB_ANSWER_WITHIN_MS),
          Effect.map((result) =>
            Option.getOrUndefined(decodeJobAnswer(result)),
          ),
          Effect.orElseSucceed(() => undefined),
          Effect.flatMap((answer) =>
            Effect.gen(function* () {
              if (generation !== jobGeneration.at || jobs.get(id) !== found)
                return
              found.sending = null
              if (answer?.heard === true) {
                found.told = state
                found.failing = null
                found.failures = 0
                found.retryAt = 0
              } else if (answer?.ended === true) {
                endedTasks.add(want.task)
                jobs.delete(id)
                yield* taskEnding.run(want.task)
              } else if (found.failing === state) {
                found.failures += 1
                const wait = Math.min(
                  JOB_RETRY_MOST_MS,
                  JOB_RETRY_FIRST_MS * 2 ** Math.min(found.failures - 1, 16),
                )
                found.retryAt = Date.now() + wait
                yield* Effect.sleep(wait).pipe(
                  Effect.andThen(Effect.sync(reported)),
                  Effect.forkIn(scope),
                )
              }
            }),
          ),
          Effect.forkIn(scope),
        )
      }
    })
    reporting.run = report

    const retireConnections = Effect.gen(function* () {
      const attached = core.attachedKeys()
      for (const connection of connections.values())
        if (
          connection.replaced &&
          connection.inFlight === 0 &&
          !attached.some((stream) => stream.startsWith(`${connection.id}:`))
        )
          yield* sendOn(connection.id, { method: RELAY_REPLACED, params: {} })
    })
    retiring.run = retireConnections

    const engineFor = (caller: Caller) =>
      Effect.gen(function* () {
        if (engine !== null) return engine
        if (caller.callId === undefined)
          return yield* refuse(
            "Ghostty's terminal engine is found only during a call.",
          )
        const located = Option.getOrUndefined(
          decodePack(
            yield* ask(caller.connection, RUNTIME_PACK_MCP_METHOD, {
              callId: caller.callId,
              packId: ENGINE_PACK.packId,
              entrypoint: ENGINE_PACK.entrypoint,
            }).pipe(
              Effect.timeoutOrElse({
                duration: ENGINE_FOUND_WITHIN_MS,
                orElse: () =>
                  refuse(
                    "Outer did not say within a minute where Ghostty's terminal engine is, so no terminal opened. Try again.",
                  ),
              }),
            ),
          ),
        )
        if (located === undefined)
          return yield* refuse(
            "Outer did not say where Ghostty's terminal engine is.",
          )
        const loaded = yield* loadEngine(located.path).pipe(
          Effect.mapError((error) => new ToolRefusal(error)),
        )
        engine = loaded
        return loaded
      })

    const ownerOf = (caller: Caller) =>
      caller.place?.person !== undefined
        ? Effect.succeed<string | null>(null)
        : caller.taskId !== undefined
          ? Effect.succeed<string | null>(caller.taskId)
          : refuse("Terminals open only for a Task or a person.")

    const mine = (terminal: Terminal, taskId: string | undefined) =>
      terminal.owner !== null && terminal.owner === taskId

    const found = (id: string, caller: Caller) =>
      Effect.suspend(() => {
        const terminal = core.lookup(id)
        return terminal !== undefined &&
          (caller.place?.person !== undefined || mine(terminal, caller.taskId))
          ? Effect.succeed(terminal)
          : refuse(
              `There is no terminal ${id} of this Task in this place; terminal_list lists this Task's terminals in every place.`,
            )
      })

    const yoursHere: ListedPlace = { known: false }

    const yourShellHere = (caller: Caller) =>
      Effect.gen(function* () {
        const placeName = caller.place?.name ?? caller.place?.placeId
        if (caller.callId === undefined || placeName === undefined) return false
        const scoped = yield* ask(caller.connection, PLUGIN_DATA_MCP_METHOD, {
          callId: caller.callId,
          operation: "scope",
          input: {},
        }).pipe(
          Effect.timeout("15 seconds"),
          Effect.orElseSucceed(() => null),
        )
        const listed = Option.getOrUndefined(decodeShellPlaces(scoped))
        const yours =
          listed?.value.options[SHELL_PLACES_OPTION]?.some(
            (name) => name.trim() === placeName,
          ) ?? false
        yoursHere.known = yours
        return yours
      })

    const open = (
      input: Params,
      caller: Caller,
      guessed: "full" | "plain" | undefined,
    ) =>
      Effect.gen(function* () {
        const args = yield* decodedOr(
          Schema.decodeUnknownOption(OpenSchema),
          input,
          OPEN_TOOL,
        )
        if (
          caller.place?.person === undefined &&
          caller.taskId !== undefined &&
          endedTasks.has(caller.taskId)
        )
          return yield* refuse(TASK_ENDED_SENTENCE)
        const module = yield* engineFor(caller)
        const base = caller.place?.folder ?? process.cwd()
        const at =
          args.folder === undefined || args.folder.trim() === ""
            ? base
            : path.resolve(base, args.folder)
        const exists = yield* fileSystem
          .exists(at)
          .pipe(Effect.orElseSucceed(() => false))
        if (!exists)
          return yield* refuse(`${at} is not a folder in this place.`)
        const person = caller.place?.person !== undefined
        const listedYours = person ? false : yield* yourShellHere(caller)
        const bash = yield* supervisorBash
        const ownShell: OwnShell | null = person
          ? null
          : caller.place?.choice === "full_access"
            ? "full_access"
            : listedYours
              ? "yours"
              : bash === null
                ? "no_bash"
                : null
        const command =
          args.command === undefined || args.command.trim() === ""
            ? null
            : args.command
        if (
          command !== null &&
          (ownShell === "yours" || ownShell === "no_bash") &&
          guessed !== "full"
        )
          return yield* refuse(
            `In this place ${OWN_SHELL_SENTENCES[ownShell]}; Outer judged this terminal's opening command before it learned that, so nothing was opened. Call terminal_open again: its command then takes a full review.`,
          )
        const owner = yield* ownerOf(caller)
        const terminal = yield* core.open({
          command,
          folder: at,
          label: args.label,
          base,
          environment: environmentOf(caller),
          owner,
          login: person || ownShell !== null,
          tag: ownShell,
          note: ownShell === null ? null : OWN_SHELL_SENTENCES[ownShell],
          module,
        })
        if (owner !== null && endedTasks.has(owner)) {
          if (core.lookup(terminal.id) === terminal) yield* core.close(terminal)
          return yield* refuse(TASK_ENDED_SENTENCE)
        }
        return yield* core.view(terminal)
      })

    const read = (input: Params, caller: Caller) =>
      Effect.gen(function* () {
        const args = yield* decodedOr(
          Schema.decodeUnknownOption(ReadSchema),
          input,
          READ_TOOL,
        )
        const terminal = yield* found(args.terminal, caller)
        return yield* core.read(terminal, args.lines)
      })

    const answerFacts = (params: Params) =>
      Effect.gen(function* () {
        const asked = Option.getOrUndefined(decodeFactsAsk(params))
        if (asked === undefined)
          return yield* refuse(
            "Outer asked about a terminal in a shape this host does not read.",
          )
        const terminal = yield* found(asked.terminal, {
          callId: undefined,
          taskId: asked.task,
          connection: "",
          place: asked.person
            ? { folder: "/", environment: {}, person: "person" }
            : undefined,
        })
        return yield* core.factsOf(terminal)
      })

    const placeFacts = Effect.gen(function* () {
      const bash = (yield* supervisorBash) !== null
      return { bash, yours: yoursHere.known }
    })

    const sendTo = (
      input: Params,
      caller: Caller,
      judged: Schema.Json | undefined,
    ) =>
      Effect.gen(function* () {
        const args = yield* decodedOr(
          Schema.decodeUnknownOption(SendSchema),
          input,
          SEND_TOOL,
        )
        const terminal = yield* found(args.terminal, caller)
        const verdict = Option.getOrUndefined(decodeVerdict(judged))
        if (verdict === undefined)
          return yield* refuse(
            `Outer did not judge this send to ${terminal.id}, so nothing was typed.`,
          )
        return yield* core
          .sendJudged(terminal, verdict, caller.place?.person !== undefined)
          .pipe(core.sendTurnOf(terminal).withPermits(1))
      })

    const wait = (input: Params, caller: Caller) =>
      Effect.gen(function* () {
        const args = yield* decodedOr(
          Schema.decodeUnknownOption(WaitSchema),
          input,
          WAIT_TOOL,
        )
        const terminal = yield* found(args.terminal, caller)
        return yield* core.wait(terminal, {
          for: args.for,
          text: args.text,
          seconds: args.seconds,
        })
      })

    const close = (input: Params, caller: Caller) =>
      Effect.gen(function* () {
        const args = yield* decodedOr(
          Schema.decodeUnknownOption(TerminalSchema),
          input,
          CLOSE_TOOL,
        )
        const terminal = yield* found(args.terminal, caller)
        yield* core.close(terminal)
        return closedSentence(terminal)
      })

    const list = (caller: Caller) =>
      Effect.gen(function* () {
        const own = core
          .all()
          .filter(
            (terminal) =>
              caller.place?.person !== undefined ||
              mine(terminal, caller.taskId),
          )
        if (own.length === 0) return "No terminals of this Task in this place."
        return yield* core.list(own)
      })

    const tools = new Map<
      string,
      (
        input: Params,
        caller: Caller,
        meta: CallMeta,
      ) => Effect.Effect<string, ToolRefusal>
    >([
      [
        OPEN_TOOL,
        (input, caller, meta) =>
          open(
            input,
            caller,
            Option.getOrUndefined(decodeOpening(meta.opening))?.guess,
          ).pipe(Effect.provide(services)),
      ],
      [READ_TOOL, read],
      [SEND_TOOL, (input, caller, meta) => sendTo(input, caller, meta.verdict)],
      [WAIT_TOOL, wait],
      [CLOSE_TOOL, close],
      [LIST_TOOL, (_input, caller) => list(caller)],
    ])

    const command = (connection: string, params: Params) =>
      Effect.gen(function* () {
        const asked = Option.getOrUndefined(decodeCommand(params))
        const unhandled: PluginCommandAnswer = { handled: false }
        if (asked === undefined) return unhandled
        const [verb, ...rest] = asked.argv
        if (verb === "ls") {
          const answer: PluginCommandAnswer = {
            handled: true,
            exitCode: 0,
            output: core
              .all()
              .map(
                (terminal) =>
                  `${core.describe(terminal)}, opened by ${ownerSentence(terminal.owner)}`,
              )
              .join("\n"),
          }
          return answer
        }
        const id = rest.find((word) => !word.startsWith("-"))
        const named =
          id === undefined
            ? []
            : core.all().filter((terminal) => terminal.label === id)
        const terminal =
          id === undefined
            ? undefined
            : (core.lookup(id) ?? (named.length === 1 ? named[0] : undefined))
        if (terminal === undefined) return unhandled
        if (verb === "close") {
          yield* core.close(terminal)
          const answer: PluginCommandAnswer = {
            handled: true,
            exitCode: 0,
            output: closedSentence(terminal),
          }
          return answer
        }
        if (verb !== "attach") return unhandled
        if (!terminal.alive) {
          const answer: PluginCommandAnswer = {
            handled: true,
            exitCode: 1,
            output: `${core.describe(terminal)}.`,
          }
          return answer
        }
        const stream = asked.stream
        if (stream === undefined) {
          const answer: PluginCommandAnswer = {
            handled: true,
            exitCode: 2,
            output: "outer terminal attach needs a terminal to attach from.",
          }
          return answer
        }
        const attached = yield* core
          .attach(terminal, connection, `${connection}:${stream}`, {
            cols: asked.cols ?? DEFAULT_COLS,
            rows: asked.rows ?? DEFAULT_ROWS,
            takeover: rest.includes("--takeover"),
            send: (data) =>
              sendOn(connection, {
                method: PLUGIN_STREAM_MCP_METHOD,
                params: { stream, data: Buffer.from(data).toString("base64") },
              }),
            end: (message) => {
              Effect.runFork(
                sendOn(connection, {
                  method: PLUGIN_STREAM_MCP_METHOD,
                  params: { stream, end: true, exitCode: 0, message },
                }),
              )
            },
          })
          .pipe(
            Effect.as<PluginCommandAnswer>({ handled: true, streaming: true }),
            Effect.catchTag("ToolRefusal", (refusal) =>
              Effect.succeed<PluginCommandAnswer>({
                handled: true,
                exitCode: 1,
                output: refusal.message,
              }),
            ),
          )
        return attached
      })

    const frameIn = (connection: string, params: Params) =>
      Effect.suspend(() => {
        const frame = Option.getOrUndefined(decodeFrame(params))
        if (frame === undefined) return Effect.void
        return core.frame(`${connection}:${frame.stream}`, {
          cols: frame.cols,
          rows: frame.rows,
          data:
            frame.data === undefined
              ? undefined
              : Buffer.from(frame.data, "base64"),
          end: frame.end,
        })
      })

    const answerCall = (connection: string, id: JsonRpcId, params: Params) =>
      Effect.gen(function* () {
        const call = Option.getOrUndefined(decodeCall(params))
        if (call === undefined)
          return yield* sendOn(connection, {
            id,
            error: { code: -32602, message: "Invalid tool call." },
          })
        const caller: Caller = {
          callId: call._meta?.["outer/call"],
          taskId: call._meta?.["outer/task"],
          place: call._meta?.[PLACE_CALL_META],
          connection,
        }
        const tool = tools.get(call.name)
        const closing =
          call.name === CLOSE_TOOL &&
          typeof call.arguments?.terminal === "string"
            ? core.lookup(call.arguments.terminal)?.id
            : undefined
        const text = yield* (
          tool === undefined
            ? refuse(`This server has no tool named ${call.name}.`)
            : tool(call.arguments ?? {}, caller, {
                verdict: call._meta?.[VERDICT_META],
                opening: call._meta?.[OPENING_META],
              })
        ).pipe(Effect.result)
        const handleId =
          call.name === OPEN_TOOL && text._tag === "Success"
            ? /^t-[a-z0-9]+/u.exec(text.success)?.[0]
            : undefined
        const opened =
          handleId === undefined ? undefined : core.lookup(handleId)
        const handle: Schema.JsonObject | undefined =
          closing !== undefined
            ? { id: closing, action: "close" }
            : handleId === undefined
              ? undefined
              : {
                  id: handleId,
                  mode: opened === undefined ? "supervised" : modeOf(opened),
                }
        return yield* sendOn(connection, {
          id,
          result:
            text._tag === "Success"
              ? {
                  content: [{ type: "text", text: text.success }],
                  ...(handle === undefined
                    ? {}
                    : { _meta: { [PLACE_HANDLE_META]: handle } }),
                }
              : {
                  content: [{ type: "text", text: text.failure.message }],
                  isError: true,
                },
        })
      })

    const closeTaskTerminals = (
      taskId: string,
      named: ReadonlySet<string> | undefined,
    ) =>
      Effect.gen(function* () {
        let ended = 0
        for (const terminal of core.all()) {
          if (
            !mine(terminal, taskId) ||
            (named !== undefined && !named.has(terminal.id))
          )
            continue
          yield* core.close(terminal)
          ended += 1
        }
        yield* report
        return ended
      })

    const endTask = (taskId: string) =>
      Effect.gen(function* () {
        endedTasks.add(taskId)
        return yield* closeTaskTerminals(taskId, undefined)
      })

    taskEnding.run = endTask

    const frozenAnswer = (method: string, params: Params) =>
      Effect.gen(function* () {
        switch (method) {
          case FROZEN_LIST_METHOD: {
            const listed: Array<JsonObject> = []
            for (const terminal of core.all()) {
              yield* core.refresh(terminal)
              listed.push({
                id: terminal.id,
                label: terminal.label,
                task: terminal.owner,
                running: terminal.runsSomething(),
              })
            }
            const answer: JsonObject = { terminals: listed }
            return answer
          }
          case FROZEN_CLOSE_METHOD: {
            const asked = Option.getOrUndefined(decodeFrozenClose(params))
            const terminal =
              asked === undefined ? undefined : core.lookup(asked.terminal)
            if (terminal !== undefined) yield* core.close(terminal)
            const answer: JsonObject = { closed: terminal !== undefined }
            return answer
          }
          case FROZEN_END_METHOD: {
            const asked = Option.getOrUndefined(decodeFrozenEnd(params))
            if (asked === undefined) {
              const answer: JsonObject = { ended: 0 }
              return answer
            }
            if (asked.final) endedTasks.add(asked.task)
            const answer: JsonObject = {
              ended: yield* closeTaskTerminals(
                asked.task,
                asked.terminals === undefined
                  ? undefined
                  : new Set(asked.terminals),
              ),
            }
            return answer
          }
          default:
            return null
        }
      })

    const retire = Effect.gen(function* () {
      const all = core.all()
      for (const terminal of all) yield* core.close(terminal)
      return all.length
    })

    const tracked = (connection: string, effect: Effect.Effect<void>) =>
      Effect.gen(function* () {
        const found = connections.get(connection)
        if (found !== undefined) found.inFlight += 1
        yield* effect.pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              if (found !== undefined) found.inFlight -= 1
              yield* retireConnections
            }),
          ),
        )
      })

    const handle = (connection: string, line: string) =>
      Effect.gen(function* () {
        const decoded = decodeMessage(line)
        if (Option.isNone(decoded)) return yield* Effect.void
        const message = decoded.value
        if (message.method === undefined) {
          if (message.id === undefined) return yield* Effect.void
          const waiting = pending.get(String(message.id))
          if (waiting !== undefined)
            yield* Deferred.succeed(waiting.reply, message)
          return yield* Effect.void
        }
        const frozen = yield* frozenAnswer(message.method, message.params)
        if (frozen !== null)
          return message.id === undefined
            ? yield* Effect.void
            : yield* sendOn(connection, { id: message.id, result: frozen })
        if (connections.get(connection)?.full !== true)
          return message.id === undefined
            ? yield* Effect.void
            : yield* sendOn(connection, {
                id: message.id,
                error: {
                  code: -32601,
                  message: `This terminals host speaks protocol ${String(HOST_PROTOCOL)}, so it answers only listing, closing and ending its terminals here.`,
                },
              })
        switch (message.method) {
          case PLUGIN_STREAM_MCP_METHOD:
            return yield* frameIn(connection, message.params)
          case PLACE_JOB_STOP_MCP_METHOD: {
            const stop = Option.getOrUndefined(decodeJobStop(message.params))
            const terminal =
              stop === undefined ? undefined : core.lookup(stop.job)
            if (
              stop !== undefined &&
              terminal !== undefined &&
              mine(terminal, stop.task)
            )
              yield* core.close(terminal)
            return yield* Effect.void
          }
          case PLACE_TASK_ENDED_MCP_METHOD: {
            const ended = Option.getOrUndefined(decodeTaskEnded(message.params))
            if (ended !== undefined)
              yield* closeTaskTerminals(ended.task, undefined)
            return yield* Effect.void
          }
        }
        if (
          message.method === PLACE_TASK_STOP_MCP_METHOD &&
          message.id !== undefined
        ) {
          const stopped = Option.getOrUndefined(decodeTaskStop(message.params))
          return yield* sendOn(
            connection,
            stopped === undefined
              ? {
                  id: message.id,
                  error: {
                    code: -32602,
                    message: "A stop names its task and what it held.",
                  },
                }
              : {
                  id: message.id,
                  result: {
                    ended: yield* closeTaskTerminals(
                      stopped.task,
                      new Set(stopped.held),
                    ),
                  },
                },
          )
        }
        if (
          message.method === PLACE_TASK_END_MCP_METHOD &&
          message.id !== undefined
        ) {
          const ended = Option.getOrUndefined(decodeTaskEnded(message.params))
          return yield* sendOn(
            connection,
            ended === undefined
              ? {
                  id: message.id,
                  error: {
                    code: -32602,
                    message: "A Task's ending names its task.",
                  },
                }
              : {
                  id: message.id,
                  result: { ended: yield* endTask(ended.task) },
                },
          )
        }
        if (message.id === undefined) return yield* Effect.void
        const id = message.id
        switch (message.method) {
          case "tools/call":
            return yield* tracked(
              connection,
              answerCall(connection, id, message.params),
            ).pipe(Effect.forkIn(scope), Effect.asVoid)
          case FACTS_METHOD:
            return yield* tracked(
              connection,
              Effect.gen(function* () {
                const facts = yield* answerFacts(message.params).pipe(
                  Effect.result,
                )
                yield* sendOn(
                  connection,
                  facts._tag === "Success"
                    ? {
                        id,
                        result: Schema.decodeUnknownSync(Schema.Json)(
                          facts.success,
                        ),
                      }
                    : {
                        id,
                        error: { code: -32001, message: facts.failure.message },
                      },
                )
              }),
            ).pipe(Effect.forkIn(scope), Effect.asVoid)
          case PLACE_FACTS_METHOD:
            return yield* sendOn(connection, {
              id,
              result: yield* placeFacts,
            })
          case PLUGIN_COMMAND_MCP_METHOD:
            return yield* tracked(
              connection,
              Effect.gen(function* () {
                const result = yield* command(connection, message.params)
                yield* sendOn(connection, { id, result })
              }),
            ).pipe(Effect.forkIn(scope), Effect.asVoid)
          case PLUGIN_RETIRED_MCP_METHOD:
            return yield* tracked(
              connection,
              Effect.gen(function* () {
                const ended = yield* retire
                yield* sendOn(connection, { id, result: { ended } })
              }),
            ).pipe(Effect.forkIn(scope), Effect.asVoid)
          case "tools/list":
            return yield* sendOn(connection, {
              id,
              result: Schema.decodeUnknownSync(Schema.Json)({
                tools: terminalTools,
              }),
            })
          default:
            return yield* sendOn(connection, {
              id,
              error: { code: -32601, message: "Method not found" },
            })
        }
      }).pipe(Effect.provide(services), Effect.ignore)

    const connect = (id: string, writer: PipeWriter, full: boolean) =>
      Effect.gen(function* () {
        if (full)
          for (const connection of connections.values())
            if (connection.full) connection.replaced = true
        connections.set(id, {
          id,
          writer,
          full,
          replaced: false,
          inFlight: 0,
          holds: -1,
        })
        if (!full) return
        current = id
        jobGeneration.at += 1
        for (const entry of jobs.values()) {
          entry.told = null
          entry.sending = null
          entry.failures = 0
        }
        yield* report
        yield* retireConnections
      }).pipe(Effect.provide(services))

    const disconnect = (id: string) =>
      Effect.gen(function* () {
        connections.delete(id)
        if (current === id) current = null
        for (const key of core.attachedKeys())
          if (key.startsWith(`${id}:`)) yield* core.detach(key)
        for (const [asked, waiting] of Array.from(pending.entries()))
          if (waiting.connection === id)
            yield* Deferred.succeed(waiting.reply, {
              id: asked,
              error: { message: "Outer went away before it answered." },
            })
      }).pipe(Effect.provide(services))

    const host: HostProtocol = {
      connect,
      disconnect,
      handle,
      busy: () => core.count() + connections.size > 0,
      finished: () =>
        serves === "task" &&
        endedTasks.size > 0 &&
        core.count() === 0 &&
        core.attachedCount() === 0,
    }
    return host
  })
