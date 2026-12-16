import { pluginData, type PluginDataCall } from "@outer/authoring/plugin-data"
import { HANDLE_META, HandleMetaSchema } from "@outer/gate/contracts/handles"
import {
  Data,
  Effect,
  FileSystem,
  Option,
  Path,
  Schedule,
  Schema,
  Semaphore,
} from "effect"
import { GoalKindSchema, GOALS_VIEW_PATH } from "#goals/tools"
import type { GoalsView } from "#goals/view"

export class GoalRefusal extends Data.TaggedError("GoalRefusal")<{
  readonly message: string
}> {}

const PointSchema = Schema.Struct({ value: Schema.Number, at: Schema.String })

const GoalStateSchema = Schema.Literals(["open", "met", "abandoned", "ended"])

const ShelfSchema = Schema.Struct({
  count: Schema.Number,
  months: Schema.Array(Schema.String),
})

const ChangeSchema = Schema.Struct({
  at: Schema.String,
  by: Schema.String,
  field: Schema.Literals(["target", "statement", "method"]),
  from: Schema.NullOr(Schema.Union([Schema.String, Schema.Number])),
  to: Schema.Union([Schema.String, Schema.Number]),
})

export const GoalSchema = Schema.Struct({
  id: Schema.String,
  statement: Schema.String,
  kind: GoalKindSchema,
  metric: Schema.String,
  method: Schema.String,
  unit: Schema.NullOr(Schema.String),
  baseline: PointSchema,
  target: Schema.NullOr(Schema.Number),
  state: GoalStateSchema,
  owner: Schema.String,
  createdAt: Schema.String,
  closedAt: Schema.NullOr(Schema.String),
  closeNote: Schema.NullOr(Schema.String),
  latest: Schema.NullOr(PointSchema),
  readings: ShelfSchema,
  links: ShelfSchema,
  changes: Schema.Array(ChangeSchema),
})
export type Goal = Schema.Schema.Type<typeof GoalSchema>

export const ReadingSchema = Schema.Struct({
  at: Schema.String,
  value: Schema.Number,
  by: Schema.String,
  note: Schema.optional(Schema.String),
  task: Schema.optional(Schema.String),
})
export type Reading = Schema.Schema.Type<typeof ReadingSchema>

export const LinkSchema = Schema.Struct({
  taskId: Schema.String,
  at: Schema.String,
  parentTaskId: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
})
export type Link = Schema.Schema.Type<typeof LinkSchema>

const EntrySchema = Schema.Struct({
  id: Schema.String,
  statement: Schema.String,
  kind: GoalKindSchema,
  state: GoalStateSchema,
  owner: Schema.String,
  createdAt: Schema.String,
  closedAt: Schema.NullOr(Schema.String),
})
export type Entry = Schema.Schema.Type<typeof EntrySchema>

const IndexSchema = Schema.Struct({
  open: Schema.Array(EntrySchema),
  closedMonths: Schema.Array(Schema.String),
})
type Index = Schema.Schema.Type<typeof IndexSchema>

const emptyIndex: Index = { open: [], closedMonths: [] }

const INDEX_PATH = "index.json"
export const VIEW_PATH = GOALS_VIEW_PATH
export const goalPath = (id: string) => `goals/${id}.json`
const readingsPath = (id: string, month: string) =>
  `readings/${id}/${month}.json`
const linksPath = (id: string, month: string) => `links/${id}/${month}.json`
const closedPath = (month: string) => `closed/${month}.json`

const monthOf = (iso: string) => iso.slice(0, 7)

const newestFirst = (months: ReadonlyArray<string>) =>
  [...months].sort().reverse()

const addMonth = (months: ReadonlyArray<string>, month: string) =>
  months.includes(month) ? months : [...months, month].sort()

const AnswerSchema = Schema.Struct({
  text: Schema.String,
  meta: Schema.optionalKey(Schema.Struct({ [HANDLE_META]: HandleMetaSchema })),
})
export type Answer = Schema.Schema.Type<typeof AnswerSchema>

const OperationSchema = Schema.Struct({
  digest: Schema.String,
  answer: AnswerSchema,
})

type StoredFile =
  | Schema.Schema.Type<typeof OperationSchema>
  | Goal
  | Index
  | GoalsView
  | Readonly<
      Record<string, { readonly revision: number; readonly basis: string }>
    >
  | ReadonlyArray<Reading>
  | ReadonlyArray<Link>
  | ReadonlyArray<Entry>

export type Tx = {
  readonly read: <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
  ) => Effect.Effect<A | null, Error>
  readonly write: (path: string, value: StoredFile) => void
  readonly remove: (path: string) => void
}

export function recordGoalOperation(
  tx: Tx,
  key: string,
  digest: string,
  run: Effect.Effect<Answer, Error | GoalRefusal>,
) {
  return Effect.gen(function* () {
    const path = `operations/${key}.json`
    const prior = yield* tx.read(path, OperationSchema)
    if (prior !== null) {
      if (prior.digest !== digest)
        return yield* new GoalRefusal({
          message: "This goal call already recorded a different request.",
        })
      return prior.answer
    }
    const answer = yield* run
    tx.write(path, { digest, answer })
    return answer
  })
}

export const isCollision = (cause: unknown) =>
  cause instanceof Error && cause.message.startsWith("Plugin notes changed")

export function transact<A>(
  data: PluginDataCall,
  body: (tx: Tx) => Effect.Effect<A, Error | GoalRefusal>,
  collided: Effect.Effect<void>,
) {
  return Effect.gen(function* () {
    const read = new Map<string, string | null>()
    const written = new Map<string, string | null>()
    const tx: Tx = {
      read: (path, schema) =>
        Effect.gen(function* () {
          const raw = written.has(path)
            ? (written.get(path) ?? null)
            : read.has(path)
              ? (read.get(path) ?? null)
              : yield* pluginData(
                  data,
                  "read",
                  { path },
                  Schema.NullOr(Schema.String),
                )
          if (!read.has(path) && !written.has(path)) read.set(path, raw)
          if (raw === null) return null
          return yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(schema),
          )(raw).pipe(
            Effect.mapError(
              (cause) => new Error(`${path} is unreadable: ${cause.message}`),
            ),
          )
        }),
      write: (path, value) => {
        written.set(path, JSON.stringify(value))
      },
      remove: (path) => {
        written.set(path, null)
      },
    }
    const result = yield* body(tx)
    const files = [...written]
      .filter(([path, content]) =>
        content === null ? read.get(path) !== null : read.get(path) !== content,
      )
      .map(([path, content]) => ({ path, content }))
    if (files.length > 0)
      yield* pluginData(
        data,
        "write",
        {
          files,
          expected: [...read].map(([path, content]) => ({ path, content })),
        },
        Schema.Json,
      )
    return result
  }).pipe(
    Effect.tapError((cause) => (isCollision(cause) ? collided : Effect.void)),
    Effect.retry({
      times: 3,
      schedule: Schedule.exponential("40 millis").pipe(Schedule.jittered),
      while: (cause) => !(cause instanceof GoalRefusal),
    }),
  )
}

export const readIndex = (tx: Tx) =>
  tx
    .read(INDEX_PATH, IndexSchema)
    .pipe(Effect.map((index) => index ?? emptyIndex))

export const readGoal = (tx: Tx, id: string) =>
  tx.read(goalPath(id), GoalSchema)

export const requireGoal = (tx: Tx, id: string) =>
  readGoal(tx, id).pipe(
    Effect.flatMap((goal) =>
      goal === null
        ? Effect.fail(
            new GoalRefusal({ message: `No goal ${id} in this Space.` }),
          )
        : Effect.succeed(goal),
    ),
  )

const entryOf = (goal: Goal): Entry => ({
  id: goal.id,
  statement: goal.statement,
  kind: goal.kind,
  state: goal.state,
  owner: goal.owner,
  createdAt: goal.createdAt,
  closedAt: goal.closedAt,
})

export const openByCreation = (open: ReadonlyArray<Entry>) =>
  [...open].sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) ||
      left.id.localeCompare(right.id),
  )

export function saveOpenGoal(tx: Tx, goal: Goal) {
  return Effect.gen(function* () {
    const index = yield* readIndex(tx)
    tx.write(goalPath(goal.id), goal)
    tx.write(INDEX_PATH, {
      ...index,
      open: openByCreation([
        ...index.open.filter((entry) => entry.id !== goal.id),
        entryOf(goal),
      ]),
    })
  })
}

export function saveClosedGoal(tx: Tx, goal: Goal) {
  return Effect.gen(function* () {
    const index = yield* readIndex(tx)
    const month = monthOf(goal.closedAt ?? goal.createdAt)
    const closed =
      (yield* tx.read(closedPath(month), Schema.Array(EntrySchema))) ?? []
    tx.write(goalPath(goal.id), goal)
    tx.write(closedPath(month), [
      ...closed.filter((entry) => entry.id !== goal.id),
      entryOf(goal),
    ])
    tx.write(INDEX_PATH, {
      open: index.open.filter((entry) => entry.id !== goal.id),
      closedMonths: addMonth(index.closedMonths, month),
    })
  })
}

export function addReading(tx: Tx, goal: Goal, reading: Reading) {
  return Effect.gen(function* () {
    const month = monthOf(reading.at)
    const shelf =
      (yield* tx.read(
        readingsPath(goal.id, month),
        Schema.Array(ReadingSchema),
      )) ?? []
    tx.write(
      readingsPath(goal.id, month),
      [...shelf, reading].sort((a, b) => a.at.localeCompare(b.at)),
    )
    const latest =
      goal.latest === null || reading.at >= goal.latest.at
        ? { value: reading.value, at: reading.at }
        : goal.latest
    return {
      ...goal,
      latest,
      readings: {
        count: goal.readings.count + 1,
        months: addMonth(goal.readings.months, month),
      },
    }
  })
}

export function addLinks(tx: Tx, goal: Goal, links: ReadonlyArray<Link>) {
  return Effect.gen(function* () {
    let next = goal
    for (const link of links) {
      const month = monthOf(link.at)
      const shelf =
        (yield* tx.read(linksPath(goal.id, month), Schema.Array(LinkSchema))) ??
        []
      if (shelf.some((known) => known.taskId === link.taskId)) continue
      tx.write(linksPath(goal.id, month), [...shelf, link])
      next = {
        ...next,
        links: {
          count: next.links.count + 1,
          months: addMonth(next.links.months, month),
        },
      }
    }
    return next
  })
}

function recentOf<A, I>(
  tx: Tx,
  months: ReadonlyArray<string>,
  pathOf: (month: string) => string,
  schema: Schema.Codec<A, I>,
  limit: number,
) {
  return Effect.gen(function* () {
    const found: Array<A> = []
    for (const month of newestFirst(months)) {
      if (found.length >= limit) break
      const shelf = (yield* tx.read(pathOf(month), Schema.Array(schema))) ?? []
      found.push(...[...shelf].reverse())
    }
    return found.slice(0, limit)
  })
}

export const recentReadings = (tx: Tx, goal: Goal, limit: number) =>
  recentOf(
    tx,
    goal.readings.months,
    (month) => readingsPath(goal.id, month),
    ReadingSchema,
    limit,
  )

export const recentLinks = (tx: Tx, goal: Goal, limit: number) =>
  recentOf(
    tx,
    goal.links.months,
    (month) => linksPath(goal.id, month),
    LinkSchema,
    limit,
  )

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

export function weekChange(tx: Tx, goal: Goal, nowMs: number) {
  return Effect.gen(function* () {
    if (goal.latest === null) return null
    const cutoff = new Date(nowMs - WEEK_MS).toISOString()
    for (const month of newestFirst(goal.readings.months).slice(0, 4)) {
      if (month > monthOf(cutoff)) continue
      const shelf =
        (yield* tx.read(
          readingsPath(goal.id, month),
          Schema.Array(ReadingSchema),
        )) ?? []
      const before = [...shelf]
        .reverse()
        .find((reading) => reading.at <= cutoff)
      if (before !== undefined) return goal.latest.value - before.value
    }
    return goal.latest.value - goal.baseline.value
  })
}

export function closedEntries(tx: Tx, limit: number) {
  return Effect.gen(function* () {
    const index = yield* readIndex(tx)
    const found: Array<Entry> = []
    for (const month of newestFirst(index.closedMonths)) {
      if (found.length >= limit) break
      const shelf =
        (yield* tx.read(closedPath(month), Schema.Array(EntrySchema))) ?? []
      found.push(
        ...[...shelf].sort((a, b) =>
          (b.closedAt ?? "").localeCompare(a.closedAt ?? ""),
        ),
      )
    }
    return found.slice(0, limit)
  })
}

const SummaryGoalSchema = Schema.Struct({
  id: Schema.String,
  statement: Schema.String,
  kind: GoalKindSchema,
  state: GoalStateSchema,
  owner: Schema.String,
  metric: Schema.String,
  unit: Schema.NullOr(Schema.String),
  baseline: Schema.Number,
  target: Schema.NullOr(Schema.Number),
  latest: Schema.NullOr(Schema.Number),
})
export type SummaryGoal = Schema.Schema.Type<typeof SummaryGoalSchema>

const PendingLinkSchema = Schema.Struct({
  goal: Schema.String,
  taskId: Schema.String,
  at: Schema.String,
  parentTaskId: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
})

const PendingCloseSchema = Schema.Struct({
  goal: Schema.String,
  reason: Schema.String,
  at: Schema.String,
})

const HandleStateSchema = Schema.Struct({
  links: Schema.Array(PendingLinkSchema),
  closes: Schema.Array(PendingCloseSchema),
  summary: Schema.NullOr(
    Schema.Struct({
      at: Schema.String,
      open: Schema.Array(SummaryGoalSchema),
    }),
  ),
})
export type HandleState = Schema.Schema.Type<typeof HandleStateSchema>

const emptyHandleState: HandleState = { links: [], closes: [], summary: null }

export function openHandleState(folder: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(folder, "state.json")
    const spare = path.join(folder, "state.json.next")
    const permit = yield* Semaphore.make(1)
    yield* fs.makeDirectory(folder, { recursive: true })
    const load = fs
      .readFileString(file)
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(HandleStateSchema)),
        ),
        Effect.option,
        Effect.map(Option.getOrElse(() => emptyHandleState)),
      )
    const change = <A>(
      next: (state: HandleState) => readonly [HandleState, A],
    ) =>
      permit.withPermit(
        Effect.gen(function* () {
          const [state, result] = next(yield* load)
          yield* fs.writeFileString(spare, JSON.stringify(state))
          yield* fs.rename(spare, file)
          return result
        }),
      )
    return { load, change }
  })
}

export type HandleStateStore = Effect.Success<
  ReturnType<typeof openHandleState>
>
