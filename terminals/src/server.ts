import { loadEngine } from "#terminals/engine"
import {
  descriptorChunks,
  descriptorLines,
  descriptorWriter,
  type PipeWriter,
} from "#terminals/pipes"
import {
  foregroundOf,
  groupMembers,
  identityOf,
  programOf,
  type ProgramIdentity,
  sessionMembers,
  stateOf,
} from "#terminals/processes"
import {
  decodedOr,
  decodeFactsAsk,
  decodeFrozenClose,
  decodeFrozenEnd,
  decodeMessage,
  decodeOpening,
  decodeVerdict,
  type Facts,
  FACTS_METHOD,
  FROZEN_CLOSE_METHOD,
  FROZEN_END_METHOD,
  FROZEN_LIST_METHOD,
  HOST_PROTOCOL,
  type JsonObject,
  type JsonRpcId,
  type Message,
  type Params,
  OPENING_META,
  PLACE_FACTS_METHOD,
  RELAY_REPLACED,
  ToolRefusal,
  type Verdict,
  VERDICT_META,
} from "#terminals/protocol"
import {
  decodeCall,
  OpenSchema,
  ReadSchema,
  SendSchema,
  TerminalSchema,
  WaitSchema,
} from "#terminals/calls"
import { OWN_SHELL_SENTENCES, screenText } from "#terminals/wording"
import {
  cleanShellEnvironment,
  personShell,
  shellLaunch,
  supervisorBash as findSupervisorBash,
} from "#terminals/shell"
import {
  backRequest,
  carries,
  drawRequest,
  foregroundRequest,
  type InFrontEvent,
  jobCommand,
  type JobCommand,
  jobEnvironment,
  killLine,
  LOGIN_NAMES,
  pickJob,
  restoreScript,
  runRequest,
  SUPERVISOR_SCRIPT,
  supervisorEvent,
} from "#terminals/supervisor"
import {
  type Attached,
  coalescedSender,
  type InFront,
  type Job,
  type OwnShell,
  type Owner,
  type Supervised,
  Terminal,
} from "#terminals/terminal"
import {
  CLOSE_TOOL,
  LIST_TOOL,
  OPEN_TOOL,
  READ_TOOL,
  SEND_TOOL,
  terminalTools,
  WAIT_TOOL,
} from "#terminals/tools"
import * as Crypto from "@outer/utils/crypto"
import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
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
import {
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"

const ENGINE_PACK = { packId: "terminals.ghostty-vt", entrypoint: "ghostty-vt" }
const DEFAULT_COLS = 120
const DEFAULT_ROWS = 32
const READ_SETTLE_MS = 400
const OPEN_PROMPT_MS = 8000
const STALL_MS = 20_000
const SWEEP_EVERY_MS = 15_000
const EXITED_KEPT_MS = 10 * 60_000
const POLL_MS = 50
const CAPTURE_WAIT_MS = 1500
const ID_LETTERS = "abcdefghijkmnpqrstuvwxyz23456789"
const SENDS_KEPT = 20
const SENDS_REVIEWED = 10
const SCROLLBACK_REVIEWED = 40
const WATCH_MS = 40
const TYPED_KEPT = 4096
const GO = new TextEncoder().encode("g")
const ESCAPE = "\u001b"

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

function backgrounded(line: string) {
  return line.trimEnd().endsWith("&") ? "" : " &"
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

function graphemes(text: string) {
  return Array.from(segmenter.segment(text), (part) => part.segment)
}

function newestFirst(
  a: { readonly started: string },
  b: { readonly started: string },
) {
  const first = BigInt(a.started || "0")
  const second = BigInt(b.started || "0")
  return first === second ? 0 : first > second ? -1 : 1
}

function processKey(member: {
  readonly pid: number
  readonly started: string
}) {
  return `${String(member.pid)}:${member.started}`
}

function jobsSentence(jobs: ReadonlyArray<Job>) {
  return jobs
    .map(
      (job) =>
        `[${String(job.n)}] ${job.state} ${JSON.stringify(job.line.slice(0, 60))}`,
    )
    .join(", ")
}

const refuse = (message: string) => Effect.fail(new ToolRefusal({ message }))

function supervisedSentence(terminal: Terminal, supervised: Supervised) {
  if (supervised.pid === null) return "starting"
  const jobs =
    supervised.jobs.length === 0
      ? ""
      : `, with job${supervised.jobs.length === 1 ? "" : "s"} ${jobsSentence(supervised.jobs)}`
  if (supervised.waitingFor !== null)
    return `waiting for its job${supervised.waitingFor.length === 1 ? "" : "s"} to end (C-c stops waiting)${jobs}`
  const front = supervised.inFront
  if (front === null)
    return supervised.lastStatus === null
      ? `at its prompt${jobs}`
      : `at its prompt, the last command exited with ${String(supervised.lastStatus)}${jobs}`
  const program =
    terminal.foreground !== null && terminal.foreground.group !== terminal.pid
      ? terminal.foreground.name
      : "a program"
  return `running ${program}, started by ${JSON.stringify(front.line.slice(0, 80))}${jobs}`
}

function stateSentence(terminal: Terminal) {
  if (!terminal.alive)
    return terminal.others > 0
      ? `its shell exited with ${String(terminal.exitCode)}, and ${String(terminal.others)} process${terminal.others === 1 ? "" : "es"} it started still run${terminal.others === 1 ? "s" : ""}${terminal.newest === null ? "" : ` (${terminal.newest})`}; terminal_close ends them`
      : `exited with ${String(terminal.exitCode)}`
  if (terminal.supervised !== null)
    return supervisedSentence(terminal, terminal.supervised)
  const others =
    terminal.others > 0
      ? `, with ${String(terminal.others)} process${terminal.others === 1 ? "" : "es"} it started still running`
      : ""
  if (terminal.atPrompt() && terminal.prompted)
    return terminal.lastStatus === null
      ? `at its prompt${others}`
      : `at its prompt, the last command exited with ${String(terminal.lastStatus)}${others}`
  if (terminal.marks === "starting" && !terminal.prompted) return "starting"
  const program =
    terminal.foreground !== null && terminal.foreground.group !== terminal.pid
      ? terminal.foreground.name
      : terminal.newest
  const started =
    terminal.running === null
      ? ""
      : `, started by ${JSON.stringify(terminal.running.slice(0, 80))}`
  return program === null
    ? `running a program${started}`
    : `running ${program}${started}`
}

function ownerSentence(owner: Owner) {
  if (owner.kind === "task") return `Task ${owner.taskId}`
  return "the person"
}

function modeOf(terminal: Terminal) {
  if (terminal.supervised !== null) return "supervised"
  if (terminal.ownShell === "full_access" || terminal.ownShell === null)
    return "free"
  return "yours"
}

type CallMeta = {
  readonly verdict: Schema.Json | undefined
  readonly opening: Schema.Json | undefined
}

type ListedPlace = {
  known: boolean
}

type TerminalHost = {
  readonly connect: (
    id: string,
    writer: PipeWriter,
    full: boolean,
  ) => Effect.Effect<void>
  readonly disconnect: (id: string) => Effect.Effect<void>
  readonly handle: (id: string, line: string) => Effect.Effect<void>
  readonly busy: () => boolean
  readonly finished: () => boolean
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

export const makeTerminalHost = (folder: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const crypto = yield* Crypto.Crypto
    const scope = yield* Effect.scope
    const services = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | Crypto.Crypto
    >()
    const serves =
      process.env[PLACE_SERVES_ENVIRONMENT] === "task" ? "task" : "space"
    const connections = new Map<string, Connection>()
    let current: string | null = null
    const pending = new Map<string, PendingAsk>()
    let nextAsk = 0
    const terminals = new Map<string, Terminal>()
    const terminalScopes = new Map<string, Scope.Closeable>()
    const jobs = new Map<string, JobReport>()
    const endedTasks = new Set<string>()
    const jobGeneration = { at: 0 }
    const taskEnding: TaskEnding = { run: () => Effect.void }
    const streams = new Map<string, Terminal>()
    const attachments = new Map<
      string,
      {
        readonly attachedAt: string
        typedAt: string | null
        heldAt: string | null
        heldUntil: string | null
        cols: number
        rows: number
        toldOfWriter: string | null
      }
    >()
    let engine: WebAssembly.Module | null = null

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
      [...terminals.values()].filter((terminal) => terminal.alive).length

    const report = Effect.gen(function* () {
      for (const terminal of Array.from(terminals.values()))
        yield* refreshActivity(terminal)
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
      for (const terminal of terminals.values()) {
        if (terminal.owner.kind !== "task") continue
        const running = terminal.runsSomething()
        wanted.set(terminal.id, {
          task: terminal.owner.taskId,
          command: `the terminal ${terminal.id} (${terminal.label}), ${stateSentence(terminal)}`,
          running,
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
          if (state === "" && !terminals.has(id)) jobs.delete(id)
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

    const reported = () => {
      Effect.runFork(report)
    }

    const retireConnections = Effect.gen(function* () {
      for (const connection of connections.values())
        if (
          connection.replaced &&
          connection.inFlight === 0 &&
          ![...streams.keys()].some((stream) =>
            stream.startsWith(`${connection.id}:`),
          )
        )
          yield* sendOn(connection.id, { method: RELAY_REPLACED, params: {} })
    })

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
        ? Effect.succeed<Owner>({
            kind: "person",
            personId: caller.place.person,
          })
        : caller.taskId !== undefined
          ? Effect.succeed<Owner>({ kind: "task", taskId: caller.taskId })
          : refuse("Terminals open only for a Task or a person.")

    const mine = (terminal: Terminal, taskId: string | undefined) =>
      terminal.owner.kind === "task" && terminal.owner.taskId === taskId

    const found = (id: string, caller: Caller) =>
      Effect.suspend(() => {
        const terminal = terminals.get(id)
        return terminal !== undefined &&
          (caller.place?.person !== undefined || mine(terminal, caller.taskId))
          ? Effect.succeed(terminal)
          : refuse(
              `There is no terminal ${id} of this Task in this place; terminal_list lists this Task's terminals in every place.`,
            )
      })

    const describeTerminal = (terminal: Terminal) =>
      `${terminal.id} (${terminal.label}) in ${terminal.supervised?.state.folder ?? terminal.folder}: ${stateSentence(terminal)}${terminal.ownShell === null ? "" : `; ${OWN_SHELL_SENTENCES[terminal.ownShell]}`}`

    const notesOf = (terminal: Terminal) => {
      const notes = terminal.notes.splice(0)
      return notes.length === 0 ? "" : `\n${notes.join("\n")}`
    }

    const forget = (terminal: Terminal) =>
      Effect.gen(function* () {
        terminals.delete(terminal.id)
        const owned = terminalScopes.get(terminal.id)
        terminalScopes.delete(terminal.id)
        if (owned !== undefined) yield* Scope.close(owned, Exit.void)
        terminal.release()
        yield* report
      })

    const shown = (terminal: Terminal) =>
      terminal.alive
        ? Effect.void
        : refreshActivity(terminal).pipe(
            Effect.andThen(
              terminal.runsSomething() ? Effect.void : forget(terminal),
            ),
          )

    const view = (terminal: Terminal, lines?: number) =>
      Effect.gen(function* () {
        const scrollback =
          lines === undefined || lines <= 0
            ? ""
            : `${screenText(terminal.scrollback(lines))}\n`
        const text = `${describeTerminal(terminal)}${notesOf(terminal)}\n---\n${scrollback}${screenText(terminal.lines())}`
        yield* shown(terminal)
        return text
      })

    const until = (done: () => boolean, withinMs: number) =>
      Effect.gen(function* () {
        const started = Date.now()
        while (!done() && Date.now() - started < withinMs)
          yield* Effect.sleep(POLL_MS)
      })

    const settled = (terminal: Terminal, withinMs: number) =>
      Effect.gen(function* () {
        const started = Date.now()
        while (true) {
          const now = Date.now()
          const quiet =
            now - terminal.lastOutputAt >= READ_SETTLE_MS &&
            now - started >= READ_SETTLE_MS
          if (!terminal.alive || quiet || now - started >= withinMs) return
          yield* Effect.sleep(POLL_MS)
        }
      })

    const shellEnvironment = (caller: Caller, id: string) => {
      const inherited: Record<string, string> = {}
      for (const [name, value] of Object.entries(
        caller.place?.environment ?? process.env,
      ))
        if (
          value !== undefined &&
          name !== "ZDOTDIR" &&
          name !== PLACE_SERVES_ENVIRONMENT &&
          name !== PLACE_SERVER_STATE_ENVIRONMENT &&
          !name.startsWith("OUTER_EXEC_") &&
          !name.startsWith("OUTER_TERMINAL_")
        )
          inherited[name] = value
      inherited.OUTER_TERMINAL = id
      return inherited
    }

    const typedInto = new WeakMap<
      Terminal,
      { readonly group: number; text: string }
    >()
    const helpersOf = new WeakMap<Terminal, ReadonlySet<string>>()
    const loginOf = new WeakMap<Terminal, Readonly<Record<string, string>>>()

    const typedFor = (terminal: Terminal, group: number) => {
      const found = typedInto.get(terminal)
      if (found !== undefined && found.group === group) return found
      const made = { group, text: "" }
      typedInto.set(terminal, made)
      return made
    }

    const remember = (terminal: Terminal, group: number, bytes: string) => {
      const typed = typedFor(terminal, group)
      typed.text = `${typed.text}${bytes}`.slice(-TYPED_KEPT)
    }

    const sendTurns = new WeakMap<Terminal, Semaphore.Semaphore>()

    const sendTurnOf = (terminal: Terminal) => {
      const found = sendTurns.get(terminal)
      if (found !== undefined) return found
      const made = Semaphore.makeUnsafe(1)
      sendTurns.set(terminal, made)
      return made
    }

    const frontFacts = (terminal: Terminal, group: number) =>
      Effect.gen(function* () {
        const members = yield* groupMembers(group).pipe(
          Effect.orElseSucceed(() => []),
        )
        const identities: Array<ProgramIdentity> = []
        for (const member of members)
          identities.push(yield* programOf(member.pid, member.name))
        return {
          group,
          members: identities,
          typed: typedFor(terminal, group).text,
          path: loginOf.get(terminal)?.PATH ?? process.env.PATH ?? "",
        }
      }).pipe(Effect.provide(services))

    const refreshActivity = (terminal: Terminal) =>
      Effect.gen(function* () {
        if (terminal.leaderStarted === null && terminal.alive)
          terminal.leaderStarted = yield* identityOf(terminal.pid).pipe(
            Effect.map((found) => found?.started ?? null),
            Effect.orElseSucceed(() => null),
          )
        const members = yield* sessionMembers(
          terminal.pid,
          terminal.leaderStarted,
        ).pipe(Effect.orElseSucceed(() => []))
        if (!terminal.alive) {
          const left = members.filter(
            (member) =>
              member.pid !== terminal.pid &&
              !(helpersOf.get(terminal)?.has(processKey(member)) ?? false),
          )
          terminal.others = left.length
          terminal.newest = left.toSorted(newestFirst)[0]?.name ?? null
          return
        }
        const everyOther = members.filter(
          (member) => member.pid !== terminal.pid,
        )
        if (
          terminal.supervised === null &&
          terminal.prompted &&
          !helpersOf.has(terminal)
        )
          helpersOf.set(
            terminal,
            new Set(everyOther.map((member) => processKey(member))),
          )
        const helpers = helpersOf.get(terminal)
        const byPid = new Map(members.map((member) => [member.pid, member]))
        const helper = (member: (typeof members)[number]) => {
          if (helpers === undefined) return false
          let at: (typeof members)[number] | undefined = member
          for (
            let step = 0;
            at !== undefined && step < members.length;
            step += 1
          ) {
            if (at.pid === terminal.pid) return false
            if (helpers.has(processKey(at))) return true
            at = byPid.get(at.parent)
          }
          return false
        }
        const others = everyOther.filter((member) => !helper(member))
        terminal.others = others.length
        terminal.newest = others.toSorted(newestFirst)[0]?.name ?? null
        const front = yield* foregroundOf(terminal.pid).pipe(
          Effect.orElseSucceed(() => null),
        )
        const newestInFront =
          front === null || front.group === terminal.pid
            ? undefined
            : members
                .filter((member) => member.group === front.group)
                .toSorted(newestFirst)[0]
        terminal.foreground =
          front === null || newestInFront === undefined
            ? front
            : {
                group: front.group,
                name: newestInFront.name,
                pid: newestInFront.pid,
              }
      }).pipe(Effect.provide(services))

    const channels = new Map<
      string,
      { readonly write: PipeWriter; readonly go: PipeWriter }
    >()

    const tell = (terminal: Terminal, bytes: Uint8Array) =>
      Effect.suspend(
        () => channels.get(terminal.id)?.write.write(bytes) ?? Effect.void,
      )

    const draw = (terminal: Terminal, text: string) =>
      tell(terminal, drawRequest(text))

    const promptText = (terminal: Terminal, supervised: Supervised) => {
      const at = supervised.state.folder
      const inside = path.relative(terminal.taskFolder, at)
      const shownAt =
        inside === ""
          ? "~"
          : inside.startsWith("..") || path.isAbsolute(inside)
            ? at
            : inside
      return `${shownAt} $ `
    }

    const editorTail = (supervised: Supervised) => {
      const after = graphemes(supervised.editor).length - supervised.cursor
      return `${supervised.editor}${after > 0 ? `${ESCAPE}[${String(after)}D` : ""}`
    }

    const drawPrompt = (terminal: Terminal) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        if (supervised === null) return
        const done = supervised.done.splice(0)
        yield* draw(
          terminal,
          `${done.map((note) => `${note}\r\n`).join("")}${ESCAPE}]133;A;redraw=0\u0007${promptText(terminal, supervised)}${ESCAPE}]133;B\u0007${editorTail(supervised)}`,
        )
      })

    const redrawLine = (terminal: Terminal, supervised: Supervised) =>
      draw(
        terminal,
        `\r${ESCAPE}[K${promptText(terminal, supervised)}${editorTail(supervised)}`,
      )

    const nextJob = (supervised: Supervised) =>
      Math.max(0, ...supervised.jobs.map((job) => job.n)) + 1

    const keepJob = (supervised: Supervised, job: Job) => {
      supervised.jobs.push(job)
      supervised.jobs.sort((a, b) => a.n - b.n)
    }

    const sweepJobs = (terminal: Terminal) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        if (supervised === null) return
        for (const job of supervised.jobs.slice()) {
          const members = yield* groupMembers(job.group).pipe(
            Effect.orElseSucceed(() => []),
          )
          if (members.length > 0) {
            job.state = members.every((member) => member.state === "stopped")
              ? "stopped"
              : "running"
            continue
          }
          supervised.jobs.splice(supervised.jobs.indexOf(job), 1)
          supervised.done.push(
            `[${String(job.n)}]   Done                    ${job.line}`,
          )
        }
      }).pipe(Effect.provide(services))

    const settleFront = (
      terminal: Terminal,
      supervised: Supervised,
      front: InFront,
      event: InFrontEvent,
    ) =>
      Effect.gen(function* () {
        supervised.inFront = null
        if (front.nonce !== null) {
          const frames = supervised.frames
          const arrived = Date.now()
          while (
            event.kind === "ended" &&
            !frames.arrived(front.seq) &&
            Date.now() - arrived < CAPTURE_WAIT_MS
          ) {
            yield* Effect.sleep(POLL_MS)
          }
          const captured =
            event.kind === "ended" ? (frames.take(front.seq) ?? null) : null
          frames.forget(front.seq)
          if (event.kind === "ended") {
            if (captured === null) {
              supervised.lostState = true
              terminal.notes.push(
                `The line ${JSON.stringify(front.line.slice(0, 80))} did not hand back its folder and variables (it replaced Outer's exit trap, or exec'd another program), so the next line starts with them as they were before it.`,
              )
            } else {
              supervised.lostState = false
              supervised.state = {
                folder: captured.folder ?? supervised.state.folder,
                exported: captured.exported,
                plain: captured.plain,
              }
            }
          }
        }
        if (event.kind === "ended" && front.kind === "run")
          supervised.lastStatus = event.status
        if (
          event.kind === "ended" &&
          event.status !== null &&
          event.status > 128
        )
          yield* draw(terminal, "\r\n")
        const group = front.group
        const left =
          group === null
            ? []
            : yield* groupMembers(group).pipe(Effect.orElseSucceed(() => []))
        if (event.kind === "stopped" && group !== null) {
          const n = front.job ?? nextJob(supervised)
          keepJob(supervised, {
            n,
            group,
            line: front.line,
            child: front.child,
            state: "stopped",
          })
          yield* draw(
            terminal,
            `\r\n[${String(n)}]+  Stopped                 ${front.line}\r\n`,
          )
        } else if (left.length > 0 && group !== null)
          keepJob(supervised, {
            n: front.job ?? nextJob(supervised),
            group,
            line: front.line,
            child: null,
            state: "running",
          })
        yield* sweepJobs(terminal)
        yield* drawPrompt(terminal)
        yield* report
      }).pipe(Effect.provide(services))

    const watch = (terminal: Terminal, front: InFront) =>
      Effect.gen(function* () {
        while (terminal.alive && terminal.supervised?.inFront === front) {
          const child = front.child
          const group = front.group
          let how: "ended" | "stopped" | null = null
          if (child !== null) {
            const state = yield* stateOf(child).pipe(
              Effect.orElseSucceed(() => "gone" as const),
            )
            how =
              state === "gone"
                ? "ended"
                : state === "stopped"
                  ? "stopped"
                  : null
          } else if (group !== null) {
            const members = yield* groupMembers(group).pipe(
              Effect.orElseSucceed(() => []),
            )
            how =
              members.length === 0
                ? "ended"
                : members.every((member) => member.state === "stopped")
                  ? "stopped"
                  : null
          } else how = "ended"
          if (how !== null) {
            front.writable = false
            return yield* tell(
              terminal,
              backRequest(front.seq, how, how === "ended" ? child : null),
            )
          }
          yield* Effect.sleep(WATCH_MS)
        }
        return yield* Effect.void
      }).pipe(Effect.provide(services))

    const onSupervisor = (terminal: Terminal, line: string) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        const event = supervisorEvent(line)
        if (supervised === null || event === null) return yield* Effect.void
        if (event.kind === "ready") {
          supervised.pid = event.pid
          terminal.prompted = true
          yield* drawPrompt(terminal)
          return yield* report
        }
        const front = supervised.inFront
        if (front === null || front.seq !== event.seq) return yield* Effect.void
        if (event.kind === "started") {
          if (front.kind === "run") {
            front.group = event.pid
            front.child = event.pid
            yield* channels.get(terminal.id)?.go.write(GO) ?? Effect.void
          }
          front.writable = true
          yield* watch(terminal, front).pipe(Effect.forkIn(scope))
          return yield* report
        }
        return yield* settleFront(terminal, supervised, front, event)
      })

    const supervise = (terminal: Terminal, owned: Scope.Closeable) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        if (supervised === null) return
        const write = yield* descriptorWriter(supervised.channel).pipe(
          Scope.provide(owned),
        )
        const go = yield* descriptorWriter(supervised.go).pipe(
          Scope.provide(owned),
        )
        channels.set(terminal.id, { write, go })
        yield* descriptorLines(supervised.channel).pipe(
          Stream.runForEach((line) => onSupervisor(terminal, line)),
          Effect.ignore,
          Effect.forkIn(owned),
        )
        yield* descriptorChunks(supervised.capture).pipe(
          Stream.decodeText,
          Stream.runForEach((text) =>
            Effect.sync(() => supervised.frames.feed(text)),
          ),
          Effect.ignore,
          Effect.forkIn(owned),
        )
      })

    const fixedEnvironment = (environment: Readonly<Record<string, string>>) =>
      Object.fromEntries([
        ["BASH_SILENCE_DEPRECATION_WARNING", "1"],
        ...Object.entries(environment).filter(
          ([name]) =>
            name === "LANG" ||
            name === "LANGUAGE" ||
            name.startsWith("LC_") ||
            name.startsWith("OUTER_"),
        ),
      ])

    const runLine = (terminal: Terminal, line: string, shown: string | null) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        if (supervised === null || !terminal.atPrompt())
          return yield* refuse(
            `${terminal.id} is ${stateSentence(terminal)}, so it takes no line now; read it and send again.`,
          )
        supervised.seq += 1
        const seq = supervised.seq
        const nonce = Buffer.from(
          yield* crypto.randomBytes(16).pipe(Effect.orDie),
        ).toString("hex")
        supervised.frames.expect(seq, nonce)
        const there = yield* fileSystem
          .exists(supervised.state.folder)
          .pipe(Effect.orElseSucceed(() => false))
        if (!there)
          terminal.notes.push(
            `${supervised.state.folder} is gone, so the line ran in ${terminal.folder}.`,
          )
        const front: InFront = {
          seq,
          line,
          job: null,
          kind: "run",
          group: null,
          child: null,
          writable: false,
          nonce,
        }
        supervised.inFront = front
        terminal.lastUseAt = Date.now()
        if (shown !== null)
          yield* draw(terminal, `${shown.replaceAll("\n", "\r\n")}\r\n`)
        yield* tell(
          terminal,
          runRequest({
            seq,
            folder: there ? supervised.state.folder : terminal.folder,
            environment: jobEnvironment(supervised.state, supervised.fixed),
            line,
            restore: restoreScript(supervised.state, seq, nonce),
          }),
        )
        return yield* until(
          () => supervised.inFront !== front || front.writable,
          OPEN_PROMPT_MS,
        )
      })

    const jobsText = (supervised: Supervised) =>
      supervised.jobs
        .map(
          (job, index) =>
            `[${String(job.n)}]${index === supervised.jobs.length - 1 ? "+" : index === supervised.jobs.length - 2 ? "-" : " "}  ${(job.state === "running" ? "Running" : "Stopped").padEnd(24)}${job.line}${job.state === "running" ? backgrounded(job.line) : ""}`,
        )
        .join("\r\n")

    const jobLine = (
      terminal: Terminal,
      command: JobCommand,
      shown: string | null,
    ) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        if (supervised === null || !terminal.atPrompt())
          return yield* refuse(
            `${terminal.id} is ${stateSentence(terminal)}, so it takes no line now.`,
          )
        yield* sweepJobs(terminal)
        if (shown !== null)
          yield* draw(terminal, `${shown.replaceAll("\n", "\r\n")}\r\n`)
        if (command.kind === "jobs") {
          const listed = jobsText(supervised)
          if (listed !== "") yield* draw(terminal, `${listed}\r\n`)
          return yield* drawPrompt(terminal)
        }
        if (command.kind === "kill") return yield* drawPrompt(terminal)
        const job = pickJob(supervised.jobs, command.job, command.kind === "bg")
        if (command.kind === "wait") {
          const groups =
            command.job === null
              ? supervised.jobs.map((found) => found.group)
              : job === undefined
                ? []
                : [job.group]
          if (groups.length === 0) return yield* drawPrompt(terminal)
          supervised.waitingFor = groups
          yield* Effect.gen(function* () {
            while (supervised.waitingFor === groups && terminal.alive) {
              const left = yield* Effect.forEach(groups, (group) =>
                groupMembers(group).pipe(Effect.orElseSucceed(() => [])),
              )
              if (left.every((members) => members.length === 0)) break
              yield* Effect.sleep(WATCH_MS * 5)
            }
            if (supervised.waitingFor !== groups) return yield* Effect.void
            supervised.waitingFor = null
            yield* sweepJobs(terminal)
            yield* drawPrompt(terminal)
            return yield* report
          }).pipe(Effect.provide(services), Effect.forkIn(scope))
          return yield* report
        }
        if (job === undefined) {
          yield* draw(
            terminal,
            `${command.kind}: ${command.job === null ? "no current job" : `%${String(command.job)}: no such job`}\r\n`,
          )
          return yield* drawPrompt(terminal)
        }
        if (command.kind === "bg") {
          yield* Effect.try({
            try: () => process.kill(-job.group, "SIGCONT"),
            catch: () =>
              new ToolRefusal({ message: `Job ${String(job.n)} is gone.` }),
          }).pipe(Effect.ignore)
          job.state = "running"
          yield* draw(
            terminal,
            `[${String(job.n)}]+ ${job.line}${backgrounded(job.line)}\r\n`,
          )
          yield* drawPrompt(terminal)
          return yield* report
        }
        supervised.jobs.splice(supervised.jobs.indexOf(job), 1)
        supervised.seq += 1
        const front: InFront = {
          seq: supervised.seq,
          line: job.line,
          job: job.n,
          kind: "fg",
          group: job.group,
          child: job.child,
          writable: false,
          nonce: null,
        }
        supervised.inFront = front
        yield* draw(terminal, `${job.line}\r\n`)
        yield* tell(terminal, foregroundRequest(front.seq, job.group))
        return yield* until(
          () => supervised.inFront !== front || front.writable,
          OPEN_PROMPT_MS,
        )
      })

    const personLine = (terminal: Terminal, line: string) =>
      Effect.gen(function* () {
        if (line.trim() === "") return yield* drawPrompt(terminal)
        const supervised = terminal.supervised
        if (supervised === null) return yield* Effect.void
        const job = jobCommand(line)
        if (job?.kind === "kill") {
          const resolved = killLine(supervised.jobs, job.words)
          if (resolved === null) {
            yield* draw(terminal, "kill: no such job\r\n")
            return yield* drawPrompt(terminal)
          }
          return yield* runLine(terminal, resolved, null)
        }
        if (job !== null) return yield* jobLine(terminal, job, null)
        return yield* runLine(terminal, line, null)
      }).pipe(Effect.ignore)

    const editKeys = (
      terminal: Terminal,
      supervised: Supervised,
      text: string,
    ) =>
      Effect.gen(function* () {
        let chars = graphemes(supervised.editor)
        let cursor = Math.min(supervised.cursor, chars.length)
        let index = 0
        const input = graphemes(text)
        const set = () => {
          supervised.editor = chars.join("")
          supervised.cursor = cursor
        }
        while (index < input.length) {
          const char = input[index] ?? ""
          index += 1
          if (char === ESCAPE) {
            const rest = input.slice(index, index + 8).join("")
            const sequence = /^(?:\[[0-9;]*[A-Za-z~]|O[A-Za-z])/u.exec(rest)
            const code = sequence?.[0] ?? ""
            index += graphemes(code).length
            if (code === "[D" || code === "OD") cursor = Math.max(0, cursor - 1)
            else if (code === "[C" || code === "OC")
              cursor = Math.min(chars.length, cursor + 1)
            else if (code === "[H" || code === "OH") cursor = 0
            else if (code === "[F" || code === "OF") cursor = chars.length
            else if (code === "[3~") chars.splice(cursor, 1)
            else if (
              code === "[A" ||
              code === "OA" ||
              code === "[B" ||
              code === "OB"
            ) {
              const history = supervised.history
              const up = code.endsWith("A")
              const at = supervised.recalled ?? history.length
              const next = up
                ? Math.max(0, at - 1)
                : Math.min(history.length, at + 1)
              supervised.recalled = next
              chars = graphemes(history[next] ?? "")
              cursor = chars.length
            }
            continue
          }
          const code = char.codePointAt(0) ?? 0
          if (char === "\r" || char === "\n") {
            const line = chars.join("")
            chars = []
            cursor = 0
            set()
            supervised.recalled = null
            if (line.trim() !== "") supervised.history.push(line)
            yield* draw(terminal, "\r\n")
            yield* personLine(terminal, line)
            if (!terminal.atPrompt()) return
            continue
          }
          if (code === 0x03) {
            chars = []
            cursor = 0
            set()
            yield* draw(terminal, "^C\r\n")
            yield* drawPrompt(terminal)
            continue
          }
          if (code === 0x0c) {
            set()
            yield* draw(terminal, `${ESCAPE}[H${ESCAPE}[2J`)
            yield* drawPrompt(terminal)
            continue
          }
          if (code === 0x7f || code === 0x08) {
            if (cursor > 0) {
              chars.splice(cursor - 1, 1)
              cursor -= 1
            }
          } else if (code === 0x01) cursor = 0
          else if (code === 0x05) cursor = chars.length
          else if (code === 0x15) {
            chars.splice(0, cursor)
            cursor = 0
          } else if (code === 0x0b) chars.splice(cursor)
          else if (code === 0x17) {
            let from = cursor
            while (from > 0 && chars[from - 1] === " ") from -= 1
            while (from > 0 && chars[from - 1] !== " ") from -= 1
            chars.splice(from, cursor - from)
            cursor = from
          } else if (code >= 0x20 && code !== 0x7f) {
            chars.splice(cursor, 0, char)
            cursor += 1
          }
        }
        set()
        yield* redrawLine(terminal, supervised)
      })

    const yoursHere: ListedPlace = { known: false }

    const yourShellHere = (caller: Caller) =>
      Effect.gen(function* () {
        const placeName = caller.place?.name ?? caller.place?.placeId
        if (caller.callId === undefined || placeName === undefined) return false
        const scope = yield* ask(caller.connection, PLUGIN_DATA_MCP_METHOD, {
          callId: caller.callId,
          operation: "scope",
          input: {},
        }).pipe(Effect.orElseSucceed(() => null))
        const listed = Option.getOrUndefined(decodeShellPlaces(scope))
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
        const id = `t-${[...(yield* crypto.randomBytes(6).pipe(Effect.orDie))].map((byte) => ID_LETTERS[byte % ID_LETTERS.length]).join("")}`
        const person = caller.place?.person !== undefined
        const listedYours = person ? false : yield* yourShellHere(caller)
        const supervisorBash = yield* findSupervisorBash
        const ownShell: OwnShell | null = person
          ? null
          : caller.place?.choice === "full_access"
            ? "full_access"
            : listedYours
              ? "yours"
              : supervisorBash === null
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
        const own = person || ownShell !== null
        const given = shellEnvironment(caller, id)
        const inherited = own ? given : cleanShellEnvironment(given)
        const stateFolder = path.join(folder, "shells", id)
        yield* fileSystem
          .makeDirectory(stateFolder, { recursive: true, mode: 0o700 })
          .pipe(
            Effect.mapError(
              () =>
                new ToolRefusal({
                  message: `${stateFolder} could not be made.`,
                }),
            ),
          )
        const shell =
          own || supervisorBash === null
            ? yield* personShell(inherited)
            : supervisorBash
        const supervisedShell = !own
        const terminalEnvironment = Object.fromEntries([
          ...Object.entries(inherited),
          ["TERM", "xterm-256color"],
          ["COLORTERM", "truecolor"],
        ])
        const launch = supervisedShell
          ? {
              argv: [
                shell,
                "--norc",
                "--noprofile",
                "-c",
                SUPERVISOR_SCRIPT,
                "outer-supervisor",
                shell,
                process.execPath,
                "--config=/dev/null",
                "--no-env-file",
                path.resolve(process.argv[1] ?? ""),
                "--foreground",
              ],
              environment: {},
            }
          : yield* shellLaunch({
              stateFolder,
              shell,
              opening: command,
              person: own,
            }).pipe(
              Effect.mapError(
                () =>
                  new ToolRefusal({
                    message: "The shell could not be set up.",
                  }),
              ),
            )
        const owned = yield* Scope.fork(scope)
        const fixed = fixedEnvironment(terminalEnvironment)
        const exported: Record<string, string> = {}
        for (const [name, value] of Object.entries(terminalEnvironment))
          if (carries(name)) exported[name] = value
        const supervisorEnvironment = Object.fromEntries([
          ["PATH", "/usr/bin:/bin"],
          ["TERM", "xterm-256color"],
          ...Object.entries(fixed),
          ...["HOME", "TMPDIR", "USER", "LOGNAME"].flatMap((name) => {
            const value = terminalEnvironment[name]
            return value === undefined ? [] : [[name, value] as const]
          }),
        ])
        const environment = yield* makeExplicitProcessEnvironment({
          purpose: `terminal ${id}`,
          environment: supervisedShell
            ? supervisorEnvironment
            : { ...terminalEnvironment, ...launch.environment },
        })
        const terminal = yield* Terminal.open({
          id,
          label:
            args.label?.trim() ||
            (command === null ? path.basename(shell) : command.slice(0, 40)),
          folder: at,
          taskFolder: base,
          command,
          owner: yield* ownerOf(caller),
          shellName: path.basename(shell),
          outerShell: supervisedShell,
          ownShell,
          supervision: supervisedShell
            ? {
                state: { folder: at, exported, plain: {} },
                fixed,
              }
            : null,
          argv: launch.argv,
          environment,
          module,
          cols: DEFAULT_COLS,
          rows: DEFAULT_ROWS,
          changed: reported,
        }).pipe(Effect.mapError((error) => new ToolRefusal(error)))
        loginOf.set(
          terminal,
          Object.fromEntries(
            LOGIN_NAMES.flatMap((name) => {
              const value = terminalEnvironment[name]
              return value === undefined ? [] : [[name, value] as const]
            }),
          ),
        )
        terminal.running = supervisedShell ? null : command
        terminals.set(id, terminal)
        terminalScopes.set(id, owned)
        yield* supervise(terminal, owned)
        yield* Effect.promise(() => terminal.exited).pipe(
          Effect.flatMap((code) =>
            Effect.gen(function* () {
              terminal.exitedWith(code)
              yield* report
            }),
          ),
          Effect.forkIn(scope),
        )
        yield* report
        yield* until(
          () =>
            !terminal.alive ||
            terminal.prompted ||
            (!supervisedShell &&
              command !== null &&
              terminal.marks === "running"),
          supervisedShell || own ? OPEN_PROMPT_MS : 0,
        )
        if (supervisedShell && command !== null && terminal.atPrompt())
          yield* runLine(terminal, command, command)
        yield* settled(terminal, command === null ? 2000 : 3000)
        if (
          terminal.owner.kind === "task" &&
          endedTasks.has(terminal.owner.taskId)
        ) {
          if (terminals.get(id) === terminal) yield* closeOne(terminal)
          return yield* refuse(TASK_ENDED_SENTENCE)
        }
        yield* report
        return yield* view(terminal)
      })

    const read = (input: Params, caller: Caller) =>
      Effect.gen(function* () {
        const args = yield* decodedOr(
          Schema.decodeUnknownOption(ReadSchema),
          input,
          READ_TOOL,
        )
        const terminal = yield* found(args.terminal, caller)
        terminal.dropSendMark()
        return yield* view(terminal, args.lines)
      })

    const typingRefusal = (terminal: Terminal) =>
      terminal.writer === null
        ? null
        : `The person is typing in this terminal (${terminal.id}), so nothing was typed. You will be told here once they detach; read it then.`

    const frontGroupOf = (terminal: Terminal) =>
      terminal.foreground !== null && terminal.foreground.group !== terminal.pid
        ? terminal.foreground.group
        : null

    const factsOf = (terminal: Terminal) =>
      Effect.gen(function* () {
        yield* refreshActivity(terminal)
        const group = frontGroupOf(terminal)
        const supervised = terminal.supervised
        const facts: Facts = {
          id: terminal.id,
          label: terminal.label,
          alive: terminal.alive,
          described: describeTerminal(terminal),
          state: stateSentence(terminal),
          typing: terminal.writer !== null,
          hiddenInput: terminal.hiddenInput(),
          applicationCursor: terminal.alive && terminal.applicationCursor(),
          atPrompt: terminal.atPrompt(),
          others: terminal.others,
          front: group === null ? null : yield* frontFacts(terminal, group),
          program:
            group !== null && terminal.foreground !== null
              ? terminal.foreground.name
              : (terminal.newest ?? terminal.shellName),
          startedBy: supervised?.inFront?.line ?? terminal.running,
          ownShell: terminal.ownShell,
          supervised:
            supervised === null
              ? null
              : {
                  waiting: supervised.waitingFor !== null,
                  writable: supervised.inFront?.writable === true,
                  state: supervised.state,
                  jobs: supervised.jobs.map((job) => ({
                    n: job.n,
                    group: job.group,
                    state: job.state,
                  })),
                },
          screen: [...terminal.lines()],
          scrollback: [...terminal.scrollback(SCROLLBACK_REVIEWED)],
          sent: terminal.sent.slice(-SENDS_REVIEWED),
        }
        return facts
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
        return yield* factsOf(terminal)
      })

    const placeFacts = Effect.gen(function* () {
      const bash = (yield* findSupervisorBash) !== null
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
        return yield* sendJudged(terminal, verdict, caller).pipe(
          sendTurnOf(terminal).withPermits(1),
        )
      })

    const sendJudged = (terminal: Terminal, verdict: Verdict, caller: Caller) =>
      Effect.gen(function* () {
        const person = caller.place?.person !== undefined
        if (!terminal.alive)
          return yield* refuse(
            `${describeTerminal(terminal)}, so nothing was typed.`,
          )
        const typing = person ? null : typingRefusal(terminal)
        if (typing !== null) return yield* refuse(typing)
        yield* refreshActivity(terminal)
        const group = frontGroupOf(terminal)
        if (
          group !== verdict.front.group ||
          (group === null ? null : typedFor(terminal, group).text) !==
            verdict.front.typed ||
          terminal.atPrompt() !== verdict.front.atPrompt
        )
          return yield* refuse(
            `${terminal.id} changed between Outer judging this call and typing it (it is now ${stateSentence(terminal)}), so nothing was typed; read it and send again.`,
          )
        const supervised = terminal.supervised
        const act = verdict.act
        if (act.kind === "runs" || act.kind === "job") {
          if (supervised === null)
            return yield* refuse(`${terminal.id} takes no shell lines.`)
          terminal.sent.push({
            at: new Date().toISOString(),
            to: "the terminal's prompt",
            keys: verdict.keys,
          })
          if (terminal.sent.length > SENDS_KEPT) terminal.sent.shift()
          terminal.markSend()
          if (act.kind === "runs") yield* runLine(terminal, act.line, act.shown)
          else yield* jobLine(terminal, act.command, act.shown)
        } else if (act.kind === "looks") {
          terminal.markSend()
          if (supervised !== null && supervised.inFront === null) {
            if (supervised.waitingFor !== null) {
              supervised.waitingFor = null
              yield* draw(terminal, "^C\r\n")
              yield* drawPrompt(terminal)
            } else if (act.names.includes("C-l")) {
              yield* draw(terminal, `${ESCAPE}[H${ESCAPE}[2J`)
              yield* drawPrompt(terminal)
            } else if (act.names.includes("C-c")) {
              yield* draw(terminal, "^C\r\n")
              yield* drawPrompt(terminal)
            }
          }
        } else {
          if (terminal.hiddenInput() && !act.controlOnly)
            return yield* refuse(
              `${terminal.id} began reading input it does not show, as a password prompt does, just before this was typed, so nothing was typed. Never type a secret: the person types it with outer terminal attach ${terminal.id}.`,
            )
          if (supervised !== null && supervised.inFront?.writable !== true)
            return yield* refuse(
              `The program in ${terminal.id} ended just before this was typed, so nothing was typed; read it and send again.`,
            )
          terminal.markSend()
          terminal.write(act.bytes)
          remember(terminal, terminal.foreground?.group ?? -1, act.bytes)
          terminal.sent.push({
            at: new Date().toISOString(),
            to: act.to,
            keys: verdict.keys,
          })
          if (terminal.sent.length > SENDS_KEPT) terminal.sent.shift()
        }
        yield* settled(terminal, 3000)
        yield* report
        return yield* view(terminal)
      })

    const wait = (input: Params, caller: Caller) =>
      Effect.gen(function* () {
        const args = yield* decodedOr(
          Schema.decodeUnknownOption(WaitSchema),
          input,
          WAIT_TOOL,
        )
        const terminal = yield* found(args.terminal, caller)
        if (
          args.for === "text" &&
          (args.text === undefined || args.text === "")
        )
          return yield* refuse("terminal_wait for text needs the text.")
        const seconds = Math.min(300, Math.max(1, args.seconds ?? 30))
        const watch = terminal.watchOutput()
        const started = Date.now()
        const wanted = args.text ?? ""
        const met = () => {
          if (args.for === "exit") return !terminal.alive
          if (args.for === "prompt")
            return terminal.atPrompt() || !terminal.alive
          if (args.for === "quiet")
            return Date.now() - terminal.lastOutputAt >= 2000
          return terminal.shows(watch, wanted)
        }
        const stallAfter = Math.min(STALL_MS, seconds * 1000 - 1)
        const outcome = yield* Effect.gen(function* () {
          while (true) {
            if (met())
              return args.for === "exit" || !terminal.alive ? "exited" : "met"
            if (!terminal.alive) return "exited"
            const now = Date.now()
            if (now - started >= seconds * 1000) return "timed_out"
            if (
              args.for !== "quiet" &&
              now - terminal.lastOutputAt >= stallAfter &&
              now - started >= stallAfter
            )
              return "stalled"
            yield* Effect.sleep(POLL_MS * 4)
          }
        }).pipe(Effect.ensuring(Effect.sync(() => terminal.endWatch(watch))))
        const what =
          args.for === "text"
            ? `shows ${JSON.stringify(args.text)}`
            : args.for === "prompt"
              ? "is at its prompt"
              : "went quiet"
        const said =
          outcome === "met"
            ? `The terminal ${what}.`
            : outcome === "exited"
              ? "The terminal's program exited."
              : outcome === "stalled"
                ? `stalled: nothing was written to the terminal for ${String(Math.round((Date.now() - terminal.lastOutputAt) / 1000))} s before it ${args.for === "text" ? "showed the text" : args.for === "prompt" ? "was back at its prompt" : "exited"}; it may be waiting for input.`
                : `timed_out: ${String(seconds)} s passed while the terminal was still writing.`
        return `${said}\n${yield* view(terminal)}`
      })

    const closeOne = (terminal: Terminal) =>
      Effect.gen(function* () {
        yield* terminal.close().pipe(Effect.provide(services))
        yield* forget(terminal)
      })

    const close = (input: Params, caller: Caller) =>
      Effect.gen(function* () {
        const args = yield* decodedOr(
          Schema.decodeUnknownOption(TerminalSchema),
          input,
          CLOSE_TOOL,
        )
        const terminal = yield* found(args.terminal, caller)
        yield* closeOne(terminal)
        return `Closed ${terminal.id} (${terminal.label}) and ended everything it ran.`
      })

    const list = (caller: Caller) =>
      Effect.gen(function* () {
        const own = [...terminals.values()].filter(
          (terminal) =>
            caller.place?.person !== undefined || mine(terminal, caller.taskId),
        )
        if (own.length === 0) return "No terminals of this Task in this place."
        const lines = own.map(
          (terminal) => `${describeTerminal(terminal)}${notesOf(terminal)}`,
        )
        for (const terminal of own) yield* shown(terminal)
        return lines.join("\n")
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
          ).pipe(
            Effect.provide(services),
            Effect.catchTag("RuntimeExecutableEnvironmentError", (error) =>
              refuse(error.message),
            ),
          ),
      ],
      [READ_TOOL, read],
      [SEND_TOOL, (input, caller, meta) => sendTo(input, caller, meta.verdict)],
      [WAIT_TOOL, wait],
      [CLOSE_TOOL, close],
      [LIST_TOOL, (_input, caller) => list(caller)],
    ])

    const claimKeyboard = (terminal: Terminal, client: Attached) => {
      const previous = terminal.writer
      const now = new Date().toISOString()
      if (previous !== null && previous.id !== client.id) {
        const lost = attachments.get(previous.id)
        if (lost !== undefined) lost.heldUntil = now
        terminal.watchers.set(previous.id, previous)
        previous.send(
          new TextEncoder().encode(
            `\r\n[Another attach took the keyboard of ${terminal.id}; this one watches now.]\r\n`,
          ),
        )
      }
      terminal.watchers.delete(client.id)
      terminal.writer = client
      const size = attachments.get(client.id)
      if (size !== undefined) {
        size.heldAt ??= now
        size.heldUntil = null
      }
      terminal.resize(size?.cols ?? client.cols, size?.rows ?? client.rows)
    }

    const attach = (
      terminal: Terminal,
      connection: string,
      asked: {
        readonly stream: string
        readonly cols: number
        readonly rows: number
        readonly takeover: boolean
      },
    ) =>
      Effect.gen(function* () {
        const key = `${connection}:${asked.stream}`
        const frame = coalescedSender({
          send: (data) =>
            sendOn(connection, {
              method: PLUGIN_STREAM_MCP_METHOD,
              params: {
                stream: asked.stream,
                data: Buffer.from(data).toString("base64"),
              },
            }),
          redraw: () => new TextEncoder().encode(terminal.redraw()),
        })
        const client: Attached = {
          id: key,
          connection,
          send: frame,
          end: (message) => {
            streams.delete(key)
            attachments.delete(key)
            Effect.runFork(
              sendOn(connection, {
                method: PLUGIN_STREAM_MCP_METHOD,
                params: {
                  stream: asked.stream,
                  end: true,
                  exitCode: 0,
                  message,
                },
              }),
            )
          },
          cols: asked.cols,
          rows: asked.rows,
        }
        attachments.set(key, {
          attachedAt: new Date().toISOString(),
          typedAt: null,
          heldAt: null,
          heldUntil: null,
          cols: asked.cols,
          rows: asked.rows,
          toldOfWriter: null,
        })
        if (asked.takeover) claimKeyboard(terminal, client)
        else terminal.watchers.set(key, client)
        streams.set(key, terminal)
        frame(new TextEncoder().encode(terminal.redraw()))
        yield* report
      })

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
            output: [...terminals.values()]
              .map(
                (terminal) =>
                  `${describeTerminal(terminal)}, opened by ${ownerSentence(terminal.owner)}`,
              )
              .join("\n"),
          }
          return answer
        }
        const id = rest.find((word) => !word.startsWith("-"))
        const named =
          id === undefined
            ? []
            : [...terminals.values()].filter(
                (terminal) => terminal.label === id,
              )
        const terminal =
          id === undefined
            ? undefined
            : (terminals.get(id) ?? (named.length === 1 ? named[0] : undefined))
        if (terminal === undefined) return unhandled
        if (verb === "close") {
          yield* closeOne(terminal)
          const answer: PluginCommandAnswer = {
            handled: true,
            exitCode: 0,
            output: `Closed ${terminal.id} (${terminal.label}) and ended everything it ran.`,
          }
          return answer
        }
        if (verb !== "attach") return unhandled
        if (!terminal.alive) {
          const answer: PluginCommandAnswer = {
            handled: true,
            exitCode: 1,
            output: `${describeTerminal(terminal)}.`,
          }
          return answer
        }
        if (asked.stream === undefined) {
          const answer: PluginCommandAnswer = {
            handled: true,
            exitCode: 2,
            output: "outer terminal attach needs a terminal to attach from.",
          }
          return answer
        }
        yield* attach(terminal, connection, {
          stream: asked.stream,
          cols: asked.cols ?? DEFAULT_COLS,
          rows: asked.rows ?? DEFAULT_ROWS,
          takeover: rest.includes("--takeover"),
        })
        const answer: PluginCommandAnswer = { handled: true, streaming: true }
        return answer
      })

    const detach = (key: string) =>
      Effect.gen(function* () {
        const terminal = streams.get(key)
        if (terminal === undefined) return
        streams.delete(key)
        terminal.watchers.delete(key)
        const attached = attachments.get(key)
        attachments.delete(key)
        if (terminal.writer?.id === key) {
          terminal.writer = null
          const supervised = terminal.supervised
          if (supervised !== null && supervised.editor !== "") {
            supervised.editor = ""
            supervised.cursor = 0
            if (terminal.atPrompt()) yield* redrawLine(terminal, supervised)
          }
        }
        if (attached !== undefined && attached.heldAt !== null) {
          const now = new Date().toISOString()
          const typed =
            attached.typedAt === null
              ? " without typing in it"
              : `, typed in it from ${attached.typedAt}`
          terminal.notes.push(
            `The person attached to ${terminal.id} at ${attached.attachedAt}, held its keyboard from ${attached.heldAt} to ${attached.heldUntil ?? now}${typed} and detached at ${now}; read its screen before acting on it.`,
          )
        }
        yield* retireConnections
      })

    const onlyFocusReports = (bytes: Uint8Array) =>
      bytes.length > 0 &&
      Buffer.from(bytes)
        .toString("latin1")
        .replaceAll("\u001b[I", "")
        .replaceAll("\u001b[O", "") === ""

    const keyFromWatcher = (terminal: Terminal, key: string) => {
      const client = terminal.watchers.get(key)
      const attached = attachments.get(key)
      if (client === undefined || attached === undefined) return false
      const writer = terminal.writer
      if (writer === null) {
        claimKeyboard(terminal, client)
        return true
      }
      if (attached.toldOfWriter !== writer.id) {
        attached.toldOfWriter = writer.id
        const since = attachments.get(writer.id)?.typedAt
        client.send(
          new TextEncoder().encode(
            `\r\n[Your other attach to ${terminal.id} is typing in it${since === null || since === undefined ? "" : ` (since ${since})`}, so this key was not sent; outer terminal attach ${terminal.id} --takeover claims the keyboard.]\r\n`,
          ),
        )
      }
      return false
    }

    const frameIn = (connection: string, params: Params) =>
      Effect.gen(function* () {
        const frame = Option.getOrUndefined(decodeFrame(params))
        if (frame === undefined) return yield* Effect.void
        const key = `${connection}:${frame.stream}`
        if (frame.end === true) return yield* detach(key)
        const terminal = streams.get(key)
        const attached = attachments.get(key)
        if (terminal === undefined || attached === undefined)
          return yield* Effect.void
        if (
          frame.cols !== undefined &&
          frame.rows !== undefined &&
          frame.cols > 0 &&
          frame.rows > 0
        ) {
          attached.cols = frame.cols
          attached.rows = frame.rows
          if (terminal.writer?.id === key)
            terminal.resize(frame.cols, frame.rows)
        }
        if (frame.data !== undefined) {
          const bytes = Buffer.from(frame.data, "base64")
          if (bytes.length === 0) return yield* Effect.void
          const supervised = terminal.supervised
          if (onlyFocusReports(bytes)) {
            if (terminal.writer?.id !== key) return yield* Effect.void
            if (supervised === null || supervised.inFront?.writable === true)
              terminal.write(bytes)
            return yield* Effect.void
          }
          if (terminal.writer?.id !== key && !keyFromWatcher(terminal, key))
            return yield* Effect.void
          attached.typedAt ??= new Date().toISOString()
          const typed = () =>
            foregroundOf(terminal.pid).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map((front) =>
                remember(terminal, front?.group ?? -1, bytes.toString("utf8")),
              ),
              Effect.provide(services),
            )
          if (supervised === null) {
            yield* typed()
            terminal.write(bytes)
          } else if (terminal.atPrompt())
            yield* editKeys(terminal, supervised, bytes.toString("utf8"))
          else if (supervised.waitingFor !== null) {
            if (bytes.includes(0x03)) {
              supervised.waitingFor = null
              yield* draw(terminal, "^C\r\n")
              yield* drawPrompt(terminal)
            }
          } else if (supervised.inFront?.writable === true) {
            yield* typed()
            terminal.write(bytes)
          }
        }
        return yield* Effect.void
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
          handleId === undefined ? undefined : terminals.get(handleId)
        const handle =
          handleId === undefined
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
        for (const terminal of Array.from(terminals.values())) {
          if (
            !mine(terminal, taskId) ||
            (named !== undefined && !named.has(terminal.id))
          )
            continue
          yield* closeOne(terminal)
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
            for (const terminal of Array.from(terminals.values())) {
              yield* refreshActivity(terminal)
              listed.push({
                id: terminal.id,
                label: terminal.label,
                task:
                  terminal.owner.kind === "task" ? terminal.owner.taskId : null,
                running: terminal.runsSomething(),
              })
            }
            const answer: JsonObject = { terminals: listed }
            return answer
          }
          case FROZEN_CLOSE_METHOD: {
            const asked = Option.getOrUndefined(decodeFrozenClose(params))
            const terminal =
              asked === undefined ? undefined : terminals.get(asked.terminal)
            if (terminal !== undefined) yield* closeOne(terminal)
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
      const all = Array.from(terminals.values())
      for (const terminal of all) yield* closeOne(terminal)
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
              stop === undefined ? undefined : terminals.get(stop.job)
            if (
              stop !== undefined &&
              terminal !== undefined &&
              mine(terminal, stop.task)
            )
              yield* closeOne(terminal)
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
        for (const key of Array.from(streams.keys()))
          if (key.startsWith(`${id}:`)) yield* detach(key)
        for (const [ask, waiting] of Array.from(pending.entries()))
          if (waiting.connection === id)
            yield* Deferred.succeed(waiting.reply, {
              id: ask,
              error: { message: "Outer went away before it answered." },
            })
      }).pipe(Effect.provide(services))

    yield* Effect.gen(function* () {
      const now = Date.now()
      for (const terminal of Array.from(terminals.values())) {
        terminal.compressIfIdle(now)
        if (
          terminal.exitedAt !== null &&
          now - terminal.exitedAt >= EXITED_KEPT_MS &&
          !terminal.runsSomething()
        )
          yield* forget(terminal)
      }
      yield* report
    }).pipe(
      Effect.andThen(Effect.sleep(SWEEP_EVERY_MS)),
      Effect.forever,
      Effect.forkIn(scope),
    )
    yield* Effect.addFinalizer(() =>
      Effect.forEach(Array.from(terminals.values()), closeOne, {
        discard: true,
      }),
    )

    const host: TerminalHost = {
      connect,
      disconnect,
      handle,
      busy: () => terminals.size + connections.size > 0,
      finished: () =>
        serves === "task" &&
        endedTasks.size > 0 &&
        terminals.size === 0 &&
        streams.size === 0,
    }
    return host
  })
