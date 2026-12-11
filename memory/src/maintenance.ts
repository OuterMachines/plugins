import {
  pluginData,
  PluginHistoryDataSchema,
  PluginSpaceDataSchema,
  type PluginDataCall,
} from "@outer/authoring/plugin-data"
import { Clock, Effect, Schema } from "effect"
import {
  NoteIdSchema,
  NoteInputSchema,
  FADE_AFTER,
  activeFacts,
  addFact,
  type Note,
} from "#memory/notes"
import { changeMemory, readMemory } from "#memory/store"

const SOURCES_PER_RUN = 150
const PRIOR_RESULTS = 40
const SOURCE_CHARACTERS = 2_000

type Scope = Schema.Schema.Type<typeof PluginSpaceDataSchema>

type Source = {
  readonly ref: string
  readonly taskId: string
  readonly entryId: string
  readonly at: string
  readonly kind: string
  readonly author: string
  readonly text: string
}

const SourceRowSchema = Schema.Tuple([
  Schema.String,
  Schema.Number,
  Schema.String,
  Schema.String,
  Schema.String,
  Schema.String,
  Schema.String,
])

const ResultRowSchema = Schema.Tuple([
  Schema.String,
  Schema.NullOr(Schema.Number),
  Schema.String,
  Schema.String,
])

function literal(value: string) {
  return `'${value.replaceAll("'", "''")}'`
}

function refOf(taskId: string, position: number) {
  return `${taskId}@${position}`
}

function refParts(ref: string) {
  const at = ref.lastIndexOf("@")
  const position = Number(ref.slice(at + 1))
  return at <= 0 || !Number.isSafeInteger(position)
    ? undefined
    : { taskId: ref.slice(0, at), position }
}

function visibleEntries(scope: Scope) {
  return [
    scope.shared
      ? "1"
      : `(e.kind <> 'turn' OR e.author = ${literal(scope.personId)})`,
    !scope.shared && scope.isMain
      ? `t.root_id IN (SELECT root_id FROM tasks WHERE started_by = ${literal(scope.personId)} UNION SELECT t2.root_id FROM entries e2 JOIN tasks t2 ON t2.task_id = e2.task_id WHERE e2.author = ${literal(scope.personId)})`
      : "1",
  ].join(" AND ")
}

function history<A, I>(
  data: PluginDataCall,
  sql: string,
  row: Schema.Codec<A, I>,
) {
  return pluginData(data, "history", { sql }, PluginHistoryDataSchema).pipe(
    Effect.flatMap((answer) =>
      Schema.decodeUnknownEffect(Schema.Array(row))(answer.rows),
    ),
  )
}

const sourceColumns = `e.task_id, e.position, e.entry_id, e.at, e.kind, e.author, substr(coalesce(e.tool, '') || CASE WHEN e.tool IS NULL THEN '' ELSE ': ' END || e.text, 1, ${SOURCE_CHARACTERS})`

function sourceOf(row: Schema.Schema.Type<typeof SourceRowSchema>): Source {
  const [taskId, position, entryId, at, kind, author, text] = row
  return {
    ref: refOf(taskId, position),
    taskId,
    entryId,
    at,
    kind,
    author,
    text,
  }
}

function pendingSources(
  data: PluginDataCall,
  scope: Scope,
  after: { readonly at: string; readonly entryId: string } | undefined,
) {
  const since =
    after === undefined
      ? "1"
      : `(e.at > ${literal(after.at)} OR (e.at = ${literal(after.at)} AND e.entry_id > ${literal(after.entryId)}))`
  return history(
    data,
    `SELECT ${sourceColumns} FROM entries e JOIN tasks t ON t.task_id = e.task_id WHERE ${since} AND ${visibleEntries(scope)} ORDER BY e.at, e.entry_id LIMIT ${SOURCES_PER_RUN}`,
    SourceRowSchema,
  ).pipe(Effect.map((rows) => rows.map(sourceOf)))
}

function citedSources(
  data: PluginDataCall,
  scope: Scope,
  refs: ReadonlyArray<string>,
) {
  return Effect.gen(function* () {
    const parts = refs.flatMap((ref) => {
      const part = refParts(ref)
      return part === undefined ? [] : [part]
    })
    if (parts.length === 0) return new Map<string, Source>()
    const wanted = parts
      .map(
        (part) =>
          `(e.task_id = ${literal(part.taskId)} AND e.position = ${part.position})`,
      )
      .join(" OR ")
    const rows = yield* history(
      data,
      `SELECT ${sourceColumns} FROM entries e JOIN tasks t ON t.task_id = e.task_id WHERE (${wanted}) AND ${visibleEntries(scope)}`,
      SourceRowSchema,
    )
    return new Map(rows.map((row) => [refOf(row[0], row[1]), sourceOf(row)]))
  })
}

function priorResults(data: PluginDataCall, scope: Scope) {
  return history(
    data,
    `SELECT t.task_id, (SELECT max(e.position) FROM entries e WHERE e.task_id = t.task_id), t.updated_at, t.outcome_kind || ': ' || substr(t.outcome_summary, 1, ${SOURCE_CHARACTERS}) FROM tasks t WHERE t.outcome_summary IS NOT NULL AND (${scope.shared ? "1" : `t.started_by = ${literal(scope.personId)} OR t.root_id IN (SELECT root_id FROM tasks WHERE started_by = ${literal(scope.personId)})`}) ORDER BY t.updated_at DESC LIMIT ${PRIOR_RESULTS}`,
    ResultRowSchema,
  ).pipe(
    Effect.map((rows) =>
      rows.flatMap(([taskId, position, at, text]) =>
        position === null
          ? []
          : [
              {
                ref: refOf(taskId, position),
                taskId,
                at,
                kind: "result",
                text,
              },
            ],
      ),
    ),
  )
}

function sourceLabel(source: Source) {
  if (source.kind === "turn" && source.author !== "agent")
    return { kind: "person" as const, label: "Person's own turn" }
  if (source.kind === "tool")
    return { kind: "task" as const, label: "Tool output" }
  return { kind: "task" as const, label: "Agent's work" }
}

function maintenanceScope(data: PluginDataCall) {
  return pluginData(data, "scope", {}, PluginSpaceDataSchema).pipe(
    Effect.flatMap((scope) =>
      scope.maintenance
        ? Effect.succeed(scope)
        : Effect.fail(
            new Error("Only the declared Memory Task maintains memory."),
          ),
    ),
  )
}

export const maintenanceInput = (data: PluginDataCall) =>
  Effect.gen(function* () {
    const scope = yield* maintenanceScope(data)
    const now = yield* Clock.currentTimeMillis
    yield* changeMemory(data, (state, at) =>
      Effect.sync(() => {
        const notes = new Map<string, Note>()
        for (const [id, note] of state.notes) {
          if (now - Date.parse(note.lastUsedAt) >= FADE_AFTER) continue
          const facts = note.facts.map((fact) =>
            fact.supersededAt === null &&
            fact.expiresAt !== null &&
            Date.parse(fact.expiresAt) <= now
              ? { ...fact, supersededAt: at }
              : fact,
          )
          notes.set(id, { ...note, facts })
        }
        return {
          notes,
          index: { ...state.index, notes: [...notes.keys()] },
          result: null,
        }
      }),
    )
    const state = yield* readMemory(data)
    const sources = yield* pendingSources(
      data,
      scope,
      state.index.consumedThrough,
    )
    const MAX_WORKFLOWS_READ = 64
    const MAX_WORKFLOW_SOURCE_CHARS = 32_000
    const workflows = []
    const files = yield* pluginData(
      data,
      "list",
      { folder: true, prefix: ".outer/workflows/" },
      Schema.Array(Schema.String),
    )
    for (const file of files) {
      if (workflows.length >= MAX_WORKFLOWS_READ) break
      const name = file.slice(".outer/workflows/".length, -3)
      if (!file.endsWith(".js") || !Schema.is(NoteIdSchema)(name)) continue
      const source = yield* pluginData(
        data,
        "read",
        { folder: true, path: file },
        Schema.NullOr(Schema.String),
      )
      if (source !== null) {
        workflows.push({
          name,
          source:
            source.length > MAX_WORKFLOW_SOURCE_CHARS
              ? source.slice(0, MAX_WORKFLOW_SOURCE_CHARS)
              : source,
        })
      }
    }
    return {
      sources: sources.map(({ ref, taskId, at, kind, author, text }) => ({
        ref,
        taskId,
        at,
        kind,
        author,
        text,
      })),
      priorResults: yield* priorResults(data, scope),
      notes: [...state.notes.values()].map((note) => ({
        ...note,
        facts: activeFacts(note, now),
      })),
      workflows,
      forgotten: state.index.forgotten,
    }
  })

export const MaintenanceApplySchema = Schema.Struct({
  notes: Schema.Array(
    Schema.Struct({
      note: NoteInputSchema,
      sources: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
    }),
  ),
  workflows: Schema.Array(
    Schema.Struct({
      name: NoteIdSchema,
      source: Schema.String.check(Schema.isMaxLength(32_000)),
      sources: Schema.Array(Schema.String).check(Schema.isMinLength(2)),
    }),
  ),
  consumed: Schema.Array(Schema.String),
})
type MaintenanceApply = Schema.Schema.Type<typeof MaintenanceApplySchema>

export const maintenanceApply = (
  data: PluginDataCall,
  input: MaintenanceApply,
) =>
  Effect.gen(function* () {
    const scope = yield* maintenanceScope(data)
    const refs = [
      ...new Set([
        ...input.consumed,
        ...input.notes.flatMap((note) => note.sources),
        ...input.workflows.flatMap((workflow) => workflow.sources),
      ]),
    ]
    const sources = yield* citedSources(data, scope, refs)
    if (refs.some((ref) => !sources.has(ref)))
      return yield* Effect.fail(
        new Error(
          "Memory cites only entries of the history its Space may learn from, by taskId@position.",
        ),
      )
    for (const workflow of input.workflows) {
      const tasks = new Set(
        workflow.sources.flatMap((ref) => {
          const source = sources.get(ref)
          return source === undefined || source.kind === "turn"
            ? []
            : [source.taskId]
        }),
      )
      if (tasks.size < 2)
        return yield* Effect.fail(
          new Error("A saved procedure must repeat in at least two Tasks."),
        )
    }
    const workflowSnapshots =
      input.workflows.length === 0
        ? []
        : yield* Effect.forEach(input.workflows, (workflow) => {
            const workflowPath = `.outer/workflows/${workflow.name}.js`
            return pluginData(
              data,
              "read",
              { folder: true, path: workflowPath },
              Schema.NullOr(Schema.String),
            ).pipe(
              Effect.map((current) => ({
                path: workflowPath,
                content: workflow.source,
                current,
              })),
            )
          })
    const consumed = input.consumed
      .flatMap((ref) => {
        const source = sources.get(ref)
        return source === undefined
          ? []
          : [{ at: source.at, entryId: source.entryId }]
      })
      .toSorted(
        (left, right) =>
          left.at.localeCompare(right.at) ||
          left.entryId.localeCompare(right.entryId),
      )
      .at(-1)
    if (workflowSnapshots.length > 0)
      yield* pluginData(
        data,
        "write",
        {
          folder: true,
          files: workflowSnapshots.map(({ path, content }) => ({
            path,
            content,
          })),
          expected: workflowSnapshots.map(({ path, current }) => ({
            path,
            content: current,
          })),
        },
        Schema.Json,
      )
    return yield* changeMemory(data, (state, at) =>
      Effect.sync(() => {
        const notes = new Map(state.notes)
        for (const item of input.notes) {
          if (state.index.forgotten.includes(item.note.id)) continue
          const first = sources.get(item.sources[0]!)!
          const note = addFact(
            notes.get(item.note.id),
            item.note,
            { ...sourceLabel(first), refs: item.sources },
            first.at,
          )
          notes.set(note.id, {
            ...note,
            createdAt: notes.get(note.id)?.createdAt ?? at,
            lastUsedAt: notes.get(note.id)?.lastUsedAt ?? at,
          })
        }
        const through = state.index.consumedThrough
        return {
          notes,
          index: {
            ...state.index,
            notes: [...notes.keys()],
            ...(consumed === undefined ||
            (through !== undefined &&
              (through.at > consumed.at ||
                (through.at === consumed.at &&
                  through.entryId >= consumed.entryId)))
              ? {}
              : { consumedThrough: consumed }),
            workflows: [
              ...new Set([
                ...state.index.workflows,
                ...input.workflows.map((workflow) => workflow.name),
              ]),
            ],
            maintainedAt: at,
          },
          result: {
            saved: input.workflows.map((workflow) => workflow.name),
            summary:
              input.workflows.length === 0
                ? "Memory updated."
                : `Saved workflow programs: ${input.workflows.map((workflow) => workflow.name).join(", ")}.`,
          },
        }
      }),
    )
  })

export const memoryMaintenanceProgram = String.raw`
async function callable(name) {
  let cursor;
  do {
    const page = await tools.search({ limit: 100, ...(cursor ? { cursor } : {}) });
    const entry = page.items.find(item => item.name === 'mcp_memory_' + name && item.path.includes('memory'));
    if (entry) return entry.path.split('.').slice(1).reduce((value, key) => value[key], tools);
    cursor = page.nextCursor;
  } while (cursor);
  throw new Error('Memory requires ' + name);
}
const collect = await callable('memory_maintenance_input');
const collected = await collect({});
if (!collected.ok) throw new Error(JSON.stringify(collected.error));
const evidence = JSON.parse(collected.data.content[0].text);
if (evidence.sources.length === 0) return 'No new memory sources.';
const response = await llm([
  'Maintain this Space memory from the labelled data supplied in input.',
  'Use only the supplied sources: the person\'s turns, the agents\' work and tool output, and Task results.',
  'Keep a short profile, notes on people, organizations, places and preferences, and a handbook of past work including failures and better procedures.',
  'Use sources for new notes. Compare new sources with the labelled priorResults to recognize procedures repeated on different days; cite their refs from either list.',
  'Each note has an id, kind, aliases, links and text; date temporary facts with expiresAt. Cite the ref (taskId@position) of a source for every note. Never recreate a forgotten id.',
  'If a procedure repeated in two different Tasks, write its Code Mode workflow program, or merge it into a similar supplied workflow using that existing name.',
  'Saving a program never runs it or adds triggers. Return JSON with notes [{note:{id,kind,aliases,links,text,expiresAt?},sources:[ref]}], workflows [{name,source,sources:[ref]}] and consumed [ref].',
  'Include every examined source in consumed, even if it produced no note.'
].join('\n'), { input: evidence });
const apply = await callable('memory_maintenance_apply');
const applied = await apply(JSON.parse(response));
if (!applied.ok) throw new Error(JSON.stringify(applied.error));
return JSON.parse(applied.data.content[0].text).summary;
`
