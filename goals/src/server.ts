import type { PluginDataCall } from "@outer/authoring/plugin-data"
import {
  HANDLE_ATTACHED_MCP_METHOD,
  HANDLE_CLOSED_MCP_METHOD,
  HANDLE_CONTEXT_MCP_METHOD,
  HANDLE_DETACHED_MCP_METHOD,
  HANDLE_META,
  HandleAttachedAskSchema,
  HandleClosedAskSchema,
  HandleContextAskSchema,
} from "@outer/gate/contracts/handles"
import {
  PLUGIN_DATA_MCP_METHOD,
  PluginDataResultSchema,
} from "@outer/gate/contracts/plugin-data"
import { PLUGIN_COMMAND_MCP_METHOD } from "@outer/gate/contracts/place-server"
import { canonicalJson } from "@outer/utils/canonical-json"
import * as Crypto from "@outer/utils/crypto"
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Queue,
  Schema,
  Stdio,
  Stream,
} from "effect"
import {
  addLinks,
  addReading,
  type Answer,
  closedEntries,
  type Entry,
  type Goal,
  goalPath,
  GoalRefusal,
  isCollision,
  type HandleState,
  type HandleStateStore,
  openByCreation,
  openHandleState,
  readGoal,
  readIndex,
  recentLinks,
  recentReadings,
  recordGoalOperation,
  requireGoal,
  saveClosedGoal,
  saveOpenGoal,
  type SummaryGoal,
  transact,
  type Tx,
  VIEW_PATH,
  weekChange,
} from "#goals/store"
import {
  GOAL_CLOSE_TOOL,
  GOAL_HANDLE_KIND,
  GOAL_LIST_TOOL,
  GOAL_MEASURE_TOOL,
  GOAL_READ_TOOL,
  GOAL_TOOLS,
  GOAL_TRACK_TOOL,
  GOAL_UPDATE_TOOL,
  GoalCloseInputSchema,
  GoalListInputSchema,
  GoalMeasureInputSchema,
  GoalReadInputSchema,
  GoalTrackInputSchema,
  GoalUpdateInputSchema,
  GOALS_SERVER_ID,
} from "#goals/tools"
import {
  buildGoalPage,
  buildGoalsView,
  type GoalCard,
  goalPagePath,
  hasGoalPage,
  PAGE_POINTS,
  VIEW_LINKS,
} from "#goals/view"

const SERVER_VERSION = "0.10.0"

const JsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number])
type JsonRpcId = Schema.Schema.Type<typeof JsonRpcIdSchema>

const MessageSchema = Schema.Struct({
  id: Schema.optional(JsonRpcIdSchema),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.JsonObject),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
})
type Message = Schema.Schema.Type<typeof MessageSchema>

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(MessageSchema),
)

const CallToolParamsSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.JsonObject),
  _meta: Schema.optional(Schema.JsonObject),
})

const CommandAskSchema = Schema.Struct({
  argv: Schema.Array(Schema.String),
  call: Schema.optional(Schema.String),
})

const ViewStampSchema = Schema.Struct({
  revision: Schema.Number,
  projectionBasisRefs: Schema.Array(Schema.String),
})

const PAGE_STAMPS_PATH = "view-pages.json"

const PageStampsSchema = Schema.Record(
  Schema.String,
  Schema.Struct({ revision: Schema.Number, basis: Schema.String }),
)

const decodeResult = Schema.decodeUnknownEffect(PluginDataResultSchema)

type JsonObject = Schema.Schema.Type<typeof Schema.JsonObject>

const listedTools = Schema.decodeUnknownSync(Schema.Json)(GOAL_TOOLS)

const READ_ROWS = 20
const SUMMARY_CLOSED = 20

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

const metaString = (meta: JsonObject | undefined, key: string) => {
  const value = meta?.[key]
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined
}

const refuse = (message: string) => Effect.fail(new GoalRefusal({ message }))

const hexOf = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")

const ownedOpen = (goal: Goal, taskId: string, verb: string) =>
  goal.state !== "open"
    ? refuse(`Goal ${goal.id} has ended (${goal.state}).`)
    : goal.owner !== taskId
      ? refuse(
          `Only goal ${goal.id}'s owning Task ${goal.owner} may ${verb}; send it what you found instead.`,
        )
      : Effect.void

const summaryOf = (goal: Goal): SummaryGoal => ({
  id: goal.id,
  statement: goal.statement,
  kind: goal.kind,
  state: goal.state,
  owner: goal.owner,
  metric: goal.metric,
  unit: goal.unit,
  baseline: goal.baseline.value,
  target: goal.target,
  latest: goal.latest?.value ?? null,
})

const publicGoal = (goal: Goal) => ({
  id: goal.id,
  statement: goal.statement,
  kind: goal.kind,
  state: goal.state,
  owner: goal.owner,
  metric: goal.metric,
  method: goal.method,
  unit: goal.unit,
  baseline: goal.baseline,
  target: goal.target,
  latest: goal.latest,
  readings: goal.readings.count,
  linkedTasks: goal.links.count,
  createdAt: goal.createdAt,
  closedAt: goal.closedAt,
  closeNote: goal.closeNote,
  changes: goal.changes,
})

const amount = (value: number | null, unit: string | null) =>
  value === null ? "none" : unit === null ? String(value) : `${value} ${unit}`

function contextText(goal: SummaryGoal, taskId: string) {
  const own = goal.owner === taskId
  return [
    `Goal ${goal.id} (${goal.state}): ${goal.statement}`,
    `Owner: Task ${goal.owner}${own ? " (you)" : ""}. Metric: ${goal.metric}; baseline ${amount(goal.baseline, goal.unit)}, latest ${amount(goal.latest, goal.unit)}, target ${amount(goal.target, goal.unit)}.`,
    own
      ? "Record readings with goal_measure."
      : "Read it with goal_read; only its owner records readings.",
  ].join("\n")
}

type Listed = {
  readonly open: ReadonlyArray<SummaryGoal>
  readonly closed: ReadonlyArray<Entry>
}

function listedGoals(tx: Tx, all: boolean) {
  return Effect.gen(function* () {
    const index = yield* readIndex(tx)
    const open: Array<SummaryGoal> = []
    for (const entry of openByCreation(index.open)) {
      const goal = yield* readGoal(tx, entry.id)
      if (goal !== null && goal.state === "open") open.push(summaryOf(goal))
    }
    return {
      open,
      closed: all ? yield* closedEntries(tx, SUMMARY_CLOSED) : [],
    } satisfies Listed
  })
}

function lsOutput(listed: Listed) {
  const line = (goal: SummaryGoal) =>
    `${goal.id}  ${goal.statement}  [${goal.state}, ${goal.kind}, ${amount(goal.latest ?? goal.baseline, goal.unit)} of target ${amount(goal.target, goal.unit)}, owner ${goal.owner}]`
  const closedLine = (entry: Entry) =>
    `${entry.id}  ${entry.statement}  [${entry.state}, ${entry.kind}, owner ${entry.owner}, ended ${entry.closedAt ?? ""}]`
  const lines = [...listed.open.map(line), ...listed.closed.map(closedLine)]
  return { handled: true, exitCode: 0, output: lines.join("\n") }
}

const recordingOf = (tool: string) => {
  if (tool === GOAL_TRACK_TOOL) return "The new goal"
  if (tool === GOAL_MEASURE_TOOL) return "The reading"
  if (tool === GOAL_UPDATE_TOOL) return "The goal's change"
  if (tool === GOAL_CLOSE_TOOL) return "Closing the goal"
  return undefined
}

const unconfirmed = (tool: string, cause: Error) => {
  const why = isCollision(cause)
    ? "the Space's goal notes kept changing on another computer while it was being saved"
    : cause.message.replace(/\.$/u, "")
  const recording = recordingOf(tool)
  return recording === undefined
    ? `The goals could not be read: ${why}. Try the call again.`
    : `${recording} could not be confirmed: ${why}. Check the goal history before trying again.`
}

export function runGoalsServer() {
  return Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const crypto = yield* Crypto.Crypto
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    const stateFolder = process.env.OUTER_HANDLE_STATE ?? "/tmp/outer-goals"
    const handleState: HandleStateStore = yield* openHandleState(stateFolder)
    const sha = (text: string) =>
      crypto
        .digest("SHA-256", new TextEncoder().encode(text))
        .pipe(Effect.map((bytes) => `sha256:${hexOf(bytes)}`))
    const viewSchema = yield* sha("outer.goals.view.v3")
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const goalsLog = path.join(stateFolder, "goals.log")
    const logLine = (line: string) =>
      Effect.gen(function* () {
        const at = new Date(yield* Clock.currentTimeMillis).toISOString()
        yield* fs.writeFileString(goalsLog, `${at} ${line}\n`, { flag: "a" })
      }).pipe(Effect.ignore)
    const collidedUnder = (operation: string) =>
      logLine(`plugin notes changed elsewhere during ${operation}; retrying`)
    const turns = yield* Queue.unbounded<Effect.Effect<void>>()
    yield* Queue.take(turns).pipe(
      Effect.flatten,
      Effect.forever,
      Effect.forkScoped,
    )
    const inTurn = <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const go = yield* Deferred.make<void>()
        const fiber = yield* Deferred.await(go).pipe(
          Effect.andThen(work),
          Effect.forkScoped,
        )
        yield* Queue.offer(
          turns,
          Deferred.succeed(go, undefined).pipe(
            Effect.andThen(Fiber.await(fiber)),
            Effect.asVoid,
          ),
        )
        return fiber
      })

    const output = yield* Queue.unbounded<string>()
    yield* Stream.fromQueue(output).pipe(
      Stream.map((line) => `${line}\n`),
      Stream.run(stdio.stdout()),
      Effect.forkScoped,
    )
    const send = (message: JsonObject) =>
      Queue.offerUnsafe(output, JSON.stringify({ jsonrpc: "2.0", ...message }))
    const pending = new Map<string, Deferred.Deferred<Message>>()
    const running = new Map<string, Fiber.Fiber<unknown, unknown>>()
    let nextHostRequest = 0

    const dataFor =
      (callId: string, signal: AbortSignal): PluginDataCall =>
      (operation, input) =>
        Effect.runPromise(
          Effect.gen(function* () {
            nextHostRequest += 1
            const id = `outer-goals-host-${String(nextHostRequest)}`
            const reply = yield* Deferred.make<Message>()
            pending.set(id, reply)
            send({
              id,
              method: PLUGIN_DATA_MCP_METHOD,
              params: { callId, operation, input },
            })
            const answered = yield* Deferred.await(reply).pipe(
              Effect.timeoutOrElse({
                duration: "60 seconds",
                orElse: () =>
                  Effect.fail(
                    new Error("Timed out waiting for Gateway plugin data."),
                  ),
              }),
              Effect.ensuring(Effect.sync(() => pending.delete(id))),
            )
            if (answered.error !== undefined)
              return yield* Effect.fail(new Error(answered.error.message))
            return (yield* decodeResult(answered.result)).value
          }),
          { signal },
        )

    const applyPending = (
      tx: Tx,
      state: Pick<HandleState, "links" | "closes">,
    ) =>
      Effect.gen(function* () {
        const goals = new Set(state.links.map((link) => link.goal))
        for (const id of goals) {
          const goal = yield* readGoal(tx, id)
          if (goal === null) continue
          const next = yield* addLinks(
            tx,
            goal,
            state.links
              .filter((link) => link.goal === id)
              .map(({ goal: _goal, ...link }) => link),
          )
          if (next === goal) continue
          if (next.state === "open") yield* saveOpenGoal(tx, next)
          else tx.write(goalPath(next.id), next)
        }
        for (const close of state.closes) {
          const goal = yield* readGoal(tx, close.goal)
          if (goal === null || goal.state !== "open") continue
          yield* saveClosedGoal(tx, {
            ...goal,
            state: "ended",
            closedAt: close.at,
            closeNote: `Its owning Task's handle closed (${close.reason}).`,
          })
        }
      })

    const refreshView = (tx: Tx, nowMs: number) =>
      Effect.gen(function* () {
        const index = yield* readIndex(tx)
        const cards: Array<GoalCard> = []
        const stamps =
          (yield* tx.read(PAGE_STAMPS_PATH, PageStampsSchema)) ?? {}
        const nextStamps: Record<
          string,
          { readonly revision: number; readonly basis: string }
        > = {}
        for (const entry of openByCreation(index.open)) {
          const goal = yield* readGoal(tx, entry.id)
          if (goal === null || goal.state !== "open") continue
          const card = { goal, weekChange: yield* weekChange(tx, goal, nowMs) }
          cards.push(card)
          if (!hasGoalPage(goal)) continue
          const pageBasis = yield* sha(JSON.stringify([viewSchema, card]))
          const known = stamps[goal.id]
          if (known !== undefined && known.basis === pageBasis) {
            nextStamps[goal.id] = known
            continue
          }
          const page = {
            ...card,
            readings: yield* recentReadings(tx, goal, PAGE_POINTS),
            links: yield* recentLinks(tx, goal, VIEW_LINKS),
          }
          const revision = known === undefined ? 0 : known.revision + 1
          tx.write(
            goalPagePath(goal.id),
            yield* buildGoalPage(page, {
              revision,
              basis: pageBasis,
              schema: viewSchema,
            }),
          )
          nextStamps[goal.id] = { revision, basis: pageBasis }
        }
        for (const id of Object.keys(stamps))
          if (nextStamps[id] === undefined) tx.remove(goalPagePath(id))
        if (JSON.stringify(stamps) !== JSON.stringify(nextStamps))
          tx.write(PAGE_STAMPS_PATH, nextStamps)
        const basis = yield* sha(JSON.stringify(cards))
        const before = yield* tx.read(VIEW_PATH, ViewStampSchema)
        if (
          (before === null && cards.length > 0) ||
          (before !== null && before.projectionBasisRefs[0] !== basis)
        )
          tx.write(
            VIEW_PATH,
            yield* buildGoalsView(cards, {
              revision: before === null ? 0 : before.revision + 1,
              basis,
              schema: viewSchema,
            }),
          )
        return {
          at: new Date(nowMs).toISOString(),
          open: cards.map((card) => summaryOf(card.goal)),
        }
      })

    const runTool = (
      tx: Tx,
      name: string,
      args: JsonObject,
      taskId: string,
      nowMs: number,
    ): Effect.Effect<Answer, Error | GoalRefusal> =>
      Effect.gen(function* () {
        const now = new Date(nowMs).toISOString()
        const decode = <A, I>(schema: Schema.Codec<A, I>) =>
          Schema.decodeUnknownEffect(schema)(args).pipe(
            Effect.mapError(
              (cause) =>
                new GoalRefusal({
                  message: `${name} input is invalid: ${cause.message}`,
                }),
            ),
          )

        if (name === GOAL_TRACK_TOOL) {
          const input = yield* decode(GoalTrackInputSchema)
          const index = yield* readIndex(tx)
          const held = index.open.find((entry) => entry.owner === taskId)
          if (held !== undefined)
            return yield* refuse(
              `This Task already owns open goal ${held.id}. One open goal per Task: close it first, or create a new standing Task for this goal.`,
            )
          const uuid = yield* crypto.randomUUIDv4
          const goal: Goal = {
            id: `goal-${uuid.replace(/-/gu, "").slice(0, 12)}`,
            statement: input.statement.trim(),
            kind: input.kind,
            metric: input.metric.trim(),
            method: input.method.trim(),
            unit: input.unit?.trim() ?? null,
            baseline: { value: input.baseline, at: now },
            target: null,
            state: "open",
            owner: taskId,
            createdAt: now,
            closedAt: null,
            closeNote: null,
            latest: null,
            readings: { count: 0, months: [] },
            links: { count: 0, months: [] },
            changes: [],
          }
          yield* saveOpenGoal(tx, goal)
          return {
            text: JSON.stringify({
              goal: goal.id,
              state: goal.state,
              owner: taskId,
              inherit: "children",
            }),
            meta: {
              [HANDLE_META]: {
                id: goal.id,
                kind: GOAL_HANDLE_KIND,
                action: "create",
                label: goal.statement.slice(0, 80),
                inherit: "children",
              },
            },
          }
        }

        if (name === GOAL_MEASURE_TOOL) {
          const input = yield* decode(GoalMeasureInputSchema)
          const goal = yield* requireGoal(tx, input.goal)
          yield* ownedOpen(goal, taskId, "record readings")
          const at =
            input.at === undefined ? nowMs : new Date(input.at).getTime()
          if (!Number.isFinite(at))
            return yield* refuse(`${input.at ?? ""} is not an ISO time.`)
          const next = yield* addReading(tx, goal, {
            at: new Date(at).toISOString(),
            value: input.value,
            by: taskId,
            note: input.note,
            task: input.task,
          })
          yield* saveOpenGoal(tx, next)
          return {
            text: JSON.stringify({
              goal: next.id,
              readings: next.readings.count,
              latest: next.latest,
              target: next.target,
            }),
          }
        }

        if (name === GOAL_UPDATE_TOOL) {
          const input = yield* decode(GoalUpdateInputSchema)
          const goal = yield* requireGoal(tx, input.goal)
          yield* ownedOpen(goal, taskId, "change it")
          const changes = [
            ...(input.target === undefined
              ? []
              : [
                  {
                    at: now,
                    by: taskId,
                    field: "target" as const,
                    from: goal.target,
                    to: input.target,
                  },
                ]),
            ...(input.statement === undefined
              ? []
              : [
                  {
                    at: now,
                    by: taskId,
                    field: "statement" as const,
                    from: goal.statement,
                    to: input.statement.trim(),
                  },
                ]),
            ...(input.method === undefined
              ? []
              : [
                  {
                    at: now,
                    by: taskId,
                    field: "method" as const,
                    from: goal.method,
                    to: input.method.trim(),
                  },
                ]),
          ]
          if (changes.length === 0)
            return yield* refuse(
              "goal_update needs a target, a statement or a method.",
            )
          const next: Goal = {
            ...goal,
            target: input.target ?? goal.target,
            statement: input.statement?.trim() ?? goal.statement,
            method: input.method?.trim() ?? goal.method,
            changes: [...goal.changes, ...changes],
          }
          yield* saveOpenGoal(tx, next)
          return {
            text: JSON.stringify({
              goal: next.id,
              statement: next.statement,
              target: next.target,
              method: next.method,
            }),
          }
        }

        if (name === GOAL_CLOSE_TOOL) {
          const input = yield* decode(GoalCloseInputSchema)
          const goal = yield* requireGoal(tx, input.goal)
          yield* ownedOpen(goal, taskId, "end it")
          const next: Goal = {
            ...goal,
            state: input.outcome,
            closedAt: now,
            closeNote: input.note ?? null,
          }
          yield* saveClosedGoal(tx, next)
          return {
            text: JSON.stringify({
              goal: next.id,
              state: next.state,
              closedAt: now,
            }),
            meta: {
              [HANDLE_META]: {
                id: goal.id,
                kind: GOAL_HANDLE_KIND,
                action: "close",
              },
            },
          }
        }

        if (name === GOAL_READ_TOOL) {
          const input = yield* decode(GoalReadInputSchema)
          const goal = yield* requireGoal(tx, input.goal)
          return {
            text: JSON.stringify({
              goal: publicGoal(goal),
              weekChange: yield* weekChange(tx, goal, nowMs),
              readings: yield* recentReadings(
                tx,
                goal,
                input.limit ?? READ_ROWS,
              ),
              linkedTasks: yield* recentLinks(tx, goal, READ_ROWS),
            }),
          }
        }

        if (name === GOAL_LIST_TOOL) {
          const input = yield* decode(GoalListInputSchema)
          const index = yield* readIndex(tx)
          return {
            text: JSON.stringify({
              open: openByCreation(index.open),
              ...(input.all === true
                ? { ended: yield* closedEntries(tx, 100) }
                : {}),
            }),
          }
        }

        return yield* refuse(`This server has no tool named ${name}.`)
      })

    const answerToolCall = (id: JsonRpcId, params: unknown) =>
      Effect.gen(function* () {
        const call = Schema.decodeUnknownOption(CallToolParamsSchema)(params)
        if (Option.isNone(call))
          return send({
            id,
            error: { code: -32602, message: "Invalid tool call." },
          })
        const meta = call.value._meta
        const taskId = metaString(meta, "outer/task")
        const callId = metaString(meta, "outer/call")
        if (taskId === undefined || callId === undefined)
          return send({
            id,
            result: {
              content: [
                { type: "text", text: "Goal tools need a calling Task." },
              ],
              isError: true,
            },
          })
        const { name } = call.value
        const args = call.value.arguments ?? {}
        const operation =
          recordingOf(name) === undefined
            ? undefined
            : {
                key: (yield* sha(canonicalJson([taskId, callId]))).slice(
                  "sha256:".length,
                ),
                digest: yield* sha(canonicalJson({ name, args })),
              }
        const abort = new AbortController()
        const nowMs = yield* Clock.currentTimeMillis
        const snapshot = yield* handleState.load
        const done = yield* transact(
          dataFor(callId, abort.signal),
          (tx) =>
            Effect.gen(function* () {
              yield* applyPending(tx, snapshot)
              const run = runTool(tx, name, args, taskId, nowMs)
              const answer = yield* operation === undefined
                ? run
                : recordGoalOperation(tx, operation.key, operation.digest, run)
              return { answer, summary: yield* refreshView(tx, nowMs) }
            }),
          collidedUnder(name),
        ).pipe(
          Effect.onInterrupt(() => Effect.sync(() => abort.abort())),
          Effect.result,
        )
        if (done._tag === "Failure")
          return send({
            id,
            result: {
              content: [
                {
                  type: "text",
                  text:
                    done.failure instanceof GoalRefusal
                      ? done.failure.message
                      : unconfirmed(name, done.failure),
                },
              ],
              isError: true,
            },
          })
        yield* handleState
          .change((state) => [
            {
              links: state.links.filter(
                (link) =>
                  !snapshot.links.some(
                    (seen) =>
                      seen.goal === link.goal && seen.taskId === link.taskId,
                  ),
              ),
              closes: state.closes.filter(
                (close) =>
                  !snapshot.closes.some(
                    (seen) => seen.goal === close.goal && seen.at === close.at,
                  ),
              ),
              summary: done.success.summary,
            },
            undefined,
          ])
          .pipe(Effect.provide(services), Effect.ignore)
        return send({
          id,
          result: Schema.decodeUnknownSync(Schema.JsonObject)({
            content: [{ type: "text", text: done.success.answer.text }],
            ...(done.success.answer.meta === undefined
              ? {}
              : { _meta: done.success.answer.meta }),
          }),
        })
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.sync(() =>
                send({
                  id,
                  result: {
                    content: [
                      { type: "text", text: messageOf(Cause.squash(cause)) },
                    ],
                    isError: true,
                  },
                }),
              ),
        ),
      )

    const answerCommand = (id: JsonRpcId, params: unknown) =>
      Effect.gen(function* () {
        const ask = Schema.decodeUnknownOption(CommandAskSchema)(params)
        if (Option.isNone(ask))
          return send({
            id,
            result: {
              handled: false,
              exitCode: 2,
              output: "Invalid goal command.",
            },
          })
        const verb = ask.value.argv[0]?.trim() ?? "ls"
        if (verb !== "ls" && verb !== "list")
          return send({
            id,
            result: {
              handled: true,
              exitCode: 2,
              output: `Unknown goal subcommand "${verb}". Use: outer goal ls [--all]`,
            },
          })
        const call = ask.value.call
        if (call === undefined)
          return send({
            id,
            result: {
              handled: true,
              exitCode: 1,
              output:
                "This Gateway gives goal commands no plugin data; update Outer to list goals.",
            },
          })
        const abort = new AbortController()
        const listed = yield* transact(
          dataFor(call, abort.signal),
          (tx) => listedGoals(tx, ask.value.argv.includes("--all")),
          collidedUnder("outer goal ls"),
        ).pipe(
          Effect.onInterrupt(() => Effect.sync(() => abort.abort())),
          Effect.result,
        )
        return send({
          id,
          result:
            listed._tag === "Failure"
              ? {
                  handled: true,
                  exitCode: 1,
                  output: `The Space's goals could not be read: ${listed.failure.message}`,
                }
              : lsOutput(listed.success),
        })
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.sync(() =>
                send({
                  id,
                  result: {
                    handled: true,
                    exitCode: 1,
                    output: messageOf(Cause.squash(cause)),
                  },
                }),
              ),
        ),
      )

    const answerHandleAsk = (
      id: JsonRpcId,
      call: string | undefined,
      change: Pick<HandleState, "links" | "closes">,
    ) =>
      Effect.gen(function* () {
        const queue = remember((state) => ({
          ...state,
          links: [
            ...state.links.filter(
              (known) =>
                !change.links.some(
                  (link) =>
                    link.goal === known.goal && link.taskId === known.taskId,
                ),
            ),
            ...change.links,
          ],
          closes: [...state.closes, ...change.closes],
        }))
        if (call === undefined) {
          yield* queue
          return send({ id, result: { ok: true } })
        }
        const abort = new AbortController()
        const nowMs = yield* Clock.currentTimeMillis
        const done = yield* transact(
          dataFor(call, abort.signal),
          (tx) =>
            applyPending(tx, change).pipe(
              Effect.andThen(refreshView(tx, nowMs)),
            ),
          collidedUnder("a handle change"),
        ).pipe(
          Effect.onInterrupt(() => Effect.sync(() => abort.abort())),
          Effect.result,
        )
        if (done._tag === "Failure")
          yield* logLine(
            `a handle change was kept for the next call: ${done.failure.message}`,
          ).pipe(Effect.andThen(queue))
        else
          yield* handleState
            .change((state) => [{ ...state, summary: done.success }, undefined])
            .pipe(Effect.provide(services), Effect.ignore)
        return send({ id, result: { ok: true } })
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.sync(() => send({ id, result: { ok: true } })),
        ),
        Effect.forkScoped,
        Effect.asVoid,
      )

    const remember = (
      next: (state: HandleState) => HandleState,
    ): Effect.Effect<void> =>
      handleState
        .change((state) => [next(state), undefined])
        .pipe(Effect.provide(services), Effect.ignore)

    const handleLine = (line: string) =>
      Effect.gen(function* () {
        const decoded = decodeMessage(line)
        if (Option.isNone(decoded)) return
        const message = decoded.value
        if (message.method === undefined) {
          if (message.id === undefined) return
          const waiting = pending.get(String(message.id))
          if (waiting !== undefined) yield* Deferred.succeed(waiting, message)
          return
        }
        if (message.method === "notifications/cancelled") {
          const requestId = Schema.decodeUnknownOption(JsonRpcIdSchema)(
            message.params?.requestId,
          )
          if (Option.isNone(requestId)) return
          const key = String(requestId.value)
          const fiber = running.get(key)
          if (fiber === undefined) return
          running.delete(key)
          yield* Fiber.interrupt(fiber)
          return
        }
        if (message.id === undefined) return
        const id = message.id
        const at = new Date(yield* Clock.currentTimeMillis).toISOString()
        if (message.method === "initialize") {
          send({
            id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: GOALS_SERVER_ID, version: SERVER_VERSION },
            },
          })
          return
        }
        if (message.method === "ping") {
          send({ id, result: {} })
          return
        }
        if (message.method === "tools/list") {
          send({ id, result: { tools: listedTools } })
          return
        }
        if (message.method === HANDLE_ATTACHED_MCP_METHOD) {
          const ask = Schema.decodeUnknownOption(HandleAttachedAskSchema)(
            message.params,
          )
          if (Option.isNone(ask) || ask.value.role === "owner") {
            send({ id, result: { ok: Option.isSome(ask) } })
            return
          }
          const link = ask.value
          yield* inTurn(
            answerHandleAsk(id, link.call, {
              links: [
                {
                  goal: link.handleId,
                  taskId: link.taskId,
                  at,
                  parentTaskId: link.parentTaskId,
                  title: link.title,
                },
              ],
              closes: [],
            }),
          )
          return
        }
        if (message.method === HANDLE_CLOSED_MCP_METHOD) {
          const ask = Schema.decodeUnknownOption(HandleClosedAskSchema)(
            message.params,
          )
          if (Option.isNone(ask)) {
            send({ id, result: { ok: true } })
            return
          }
          const closed = ask.value
          yield* inTurn(
            answerHandleAsk(id, closed.call, {
              links: [],
              closes: [{ goal: closed.handleId, reason: closed.reason, at }],
            }),
          )
          return
        }
        if (message.method === HANDLE_DETACHED_MCP_METHOD) {
          send({ id, result: { ok: true } })
          return
        }
        if (message.method === HANDLE_CONTEXT_MCP_METHOD) {
          const ask = Schema.decodeUnknownOption(HandleContextAskSchema)(
            message.params,
          )
          const state = yield* handleState.load.pipe(Effect.provide(services))
          const goal = Option.isNone(ask)
            ? undefined
            : state.summary?.open.find(
                (known) => known.id === ask.value.handleId,
              )
          send({
            id,
            result:
              goal === undefined || Option.isNone(ask)
                ? {}
                : { content: contextText(goal, ask.value.taskId) },
          })
          return
        }
        if (message.method === PLUGIN_COMMAND_MCP_METHOD) {
          const key = String(id)
          const fiber = yield* inTurn(
            answerCommand(id, message.params).pipe(
              Effect.ensuring(Effect.sync(() => running.delete(key))),
            ),
          )
          running.set(key, fiber)
          return
        }
        if (message.method === "tools/call") {
          const key = String(id)
          const fiber = yield* inTurn(
            answerToolCall(id, message.params).pipe(
              Effect.ensuring(Effect.sync(() => running.delete(key))),
            ),
          )
          running.set(key, fiber)
          return
        }
        send({
          id,
          error: {
            code: -32601,
            message: `Method not found: ${message.method}`,
          },
        })
        return
      })

    yield* stdio.stdin.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter((line) => line.trim().length > 0),
      Stream.runForEach(handleLine),
      Effect.ignore,
    )
  })
}
