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
const MAINTENANCE_ENVELOPE_BYTE_LIMIT = 56 * 1024
const MAINTENANCE_FORGOTTEN_BYTE_BUDGET = 4 * 1024
const MAINTENANCE_NOTES_BYTE_BUDGET = 12 * 1024
const MAINTENANCE_PRIOR_RESULTS_BYTE_BUDGET = 6 * 1024
const MAINTENANCE_WORKFLOWS_BYTE_BUDGET = 10 * 1024
const utf8Encoder = new TextEncoder()

type MaintenanceSource = {
  readonly ref: string
  readonly taskId: string
  readonly at: string
  readonly kind: string
  readonly author: string
  readonly text: string
}

type MaintenancePriorResult = {
  readonly ref: string
  readonly taskId: string
  readonly at: string
  readonly kind: string
  readonly text: string
}

type MaintenanceWorkflow = {
  readonly name: string
  readonly source: string
}

type MaintenanceContext = {
  readonly priorResults: ReadonlyArray<MaintenancePriorResult>
  readonly notes: ReadonlyArray<Note>
  readonly workflows: ReadonlyArray<MaintenanceWorkflow>
  readonly forgotten: ReadonlyArray<string>
}

type MaintenanceInputPayload = MaintenanceContext & {
  readonly sources: ReadonlyArray<MaintenanceSource>
  readonly hasMore: boolean
}

function maintenanceEnvelopeBytes(payload: MaintenanceInputPayload): number {
  return utf8Encoder.encode(
    JSON.stringify(
      {
        serverId: "memory",
        toolName: "memory_maintenance_input",
        content: [{ type: "text", text: JSON.stringify(payload) }],
        isError: false,
      },
      null,
      2,
    ),
  ).byteLength
}

type MaintenanceItem =
  | MaintenanceSource
  | MaintenancePriorResult
  | Note
  | MaintenanceWorkflow
  | string

function encodedItemBytes(item: MaintenanceItem): number {
  return utf8Encoder.encode(JSON.stringify(JSON.stringify(item))).byteLength
}

function takeWithinBudget<A extends MaintenanceItem>(
  items: ReadonlyArray<A>,
  byteBudget: number,
): Array<A> {
  const kept: Array<A> = []
  let used = 0
  for (const item of items) {
    const cost = encodedItemBytes(item)
    if (used + cost > byteBudget) continue
    kept.push(item)
    used += cost
  }
  return kept
}

function fitSingleSource(
  source: MaintenanceSource,
  context: MaintenanceContext & { readonly hasMore: boolean },
): MaintenanceSource {
  if (
    maintenanceEnvelopeBytes({ ...context, sources: [source] }) <=
    MAINTENANCE_ENVELOPE_BYTE_LIMIT
  )
    return source
  let low = 0
  let high = source.text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const candidate = { ...source, text: source.text.slice(0, mid) }
    if (
      maintenanceEnvelopeBytes({ ...context, sources: [candidate] }) <=
      MAINTENANCE_ENVELOPE_BYTE_LIMIT
    ) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return { ...source, text: source.text.slice(0, low) }
}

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
      Schema.decodeUnknownEffect(Schema.Array(row))(answer.rows).pipe(
        Effect.map((rows) => ({ rows, truncated: answer.truncated })),
      ),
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
    `SELECT ${sourceColumns} FROM entries e JOIN tasks t ON t.task_id = e.task_id WHERE ${since} AND ${visibleEntries(scope)} ORDER BY e.at, e.entry_id LIMIT ${SOURCES_PER_RUN + 1}`,
    SourceRowSchema,
  ).pipe(
    Effect.map(({ rows, truncated }) => ({
      sources: rows.slice(0, SOURCES_PER_RUN).map(sourceOf),
      hasMore: truncated || rows.length > SOURCES_PER_RUN,
    })),
  )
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
    const { rows } = yield* history(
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
    Effect.map(({ rows }) =>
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
    const pending = yield* pendingSources(
      data,
      scope,
      state.index.consumedThrough,
    )
    if (pending.sources.length === 0) {
      return {
        sources: [],
        priorResults: [],
        notes: [],
        workflows: [],
        forgotten: [],
        hasMore: false,
      }
    }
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
    const activeNotes = [...state.notes.values()]
      .toSorted((left, right) =>
        right.lastUsedAt.localeCompare(left.lastUsedAt),
      )
      .map((note) => ({
        ...note,
        facts: activeFacts(note, now),
      }))
    const context = {
      priorResults: takeWithinBudget(
        yield* priorResults(data, scope),
        MAINTENANCE_PRIOR_RESULTS_BYTE_BUDGET,
      ),
      notes: takeWithinBudget(activeNotes, MAINTENANCE_NOTES_BYTE_BUDGET),
      workflows: takeWithinBudget(workflows, MAINTENANCE_WORKFLOWS_BYTE_BUDGET),
      forgotten: takeWithinBudget(
        state.index.forgotten,
        MAINTENANCE_FORGOTTEN_BYTE_BUDGET,
      ),
    }
    const emptyBytes = maintenanceEnvelopeBytes({
      ...context,
      sources: [],
      hasMore: true,
    })
    const sourceBudget = Math.max(
      0,
      MAINTENANCE_ENVELOPE_BYTE_LIMIT - emptyBytes,
    )
    const keptSources: Array<MaintenanceSource> = []
    let sourceBytes = 0
    for (const rawSource of pending.sources) {
      const item: MaintenanceSource = {
        ref: rawSource.ref,
        taskId: rawSource.taskId,
        at: rawSource.at,
        kind: rawSource.kind,
        author: rawSource.author,
        text: rawSource.text,
      }
      const cost = encodedItemBytes(item)
      if (keptSources.length > 0 && sourceBytes + cost > sourceBudget) break
      if (keptSources.length === 0 && cost > sourceBudget) {
        keptSources.push(
          fitSingleSource(item, {
            ...context,
            hasMore: pending.hasMore || pending.sources.length > 1,
          }),
        )
        break
      }
      keptSources.push(item)
      sourceBytes += cost
    }
    while (
      keptSources.length > 1 &&
      maintenanceEnvelopeBytes({
        ...context,
        sources: keptSources,
        hasMore: pending.hasMore || keptSources.length < pending.sources.length,
      }) > MAINTENANCE_ENVELOPE_BYTE_LIMIT
    ) {
      keptSources.pop()
    }
    const hasMore =
      pending.hasMore || keptSources.length < pending.sources.length
    return {
      sources: keptSources,
      ...context,
      hasMore,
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
  const wanted = [name, 'mcp_memory_' + name];
  for (const request of [{ limit: 100 }, { query: name }]) {
    let cursor;
    do {
      const page = await tools.search({ ...request, ...(cursor ? { cursor } : {}) });
      const entry = (page.items || []).find(item => {
        const path = typeof item.path === 'string' ? item.path.split('.') : [];
        return path.includes('memory') && wanted.includes(path[path.length - 1]);
      });
      if (entry) return entry.path.split('.').slice(1).reduce((value, key) => value[key], tools);
      cursor = page.nextCursor;
    } while (cursor);
  }
  throw new Error('Memory requires ' + name);
}
function parsed(what, text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(what + ' is not JSON (' + (error && error.message) + '): ' + text.slice(0, 2000));
  }
}
async function call(name, input) {
  const method = await callable(name);
  let value = await method(input);
  if (value && typeof value === 'object' && typeof value.ok === 'boolean') {
    if (!value.ok) throw new Error('Memory ' + name + ' failed: ' + (value.error && value.error.message || JSON.stringify(value.error)));
    value = value.data;
  }
  if (!value || typeof value !== 'object' || !Array.isArray(value.content)) return value;
  const text = value.content.map(item => item && typeof item.text === 'string' ? item.text : '').join('');
  if (value.isError === true || (value.details && value.details.isError === true))
    throw new Error('Memory ' + name + ' failed: ' + text.slice(0, 2000));
  return parsed('Memory ' + name + ' answer', text);
}
function plan(response) {
  if (typeof response !== 'string') return response;
  const start = response.indexOf('{');
  const end = response.lastIndexOf('}');
  return parsed('The memory plan from the model', start >= 0 && end > start ? response.slice(start, end + 1) : response);
}
const MAX_BATCHES = 10;
const saved = [];
let lastFirstRef;
let batches = 0;
for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
  const evidence = await call('memory_maintenance_input', {});
  if (!Array.isArray(evidence.sources) || evidence.sources.length === 0) break;
  const firstRef = evidence.sources[0].ref;
  if (firstRef === lastFirstRef) break;
  lastFirstRef = firstRef;
  batches += 1;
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
  const applied = await call('memory_maintenance_apply', plan(response));
  if (Array.isArray(applied.saved)) {
    for (const name of applied.saved) {
      if (!saved.includes(name)) saved.push(name);
    }
  }
  if (!evidence.hasMore) break;
}
if (batches === 0) return 'No new memory sources.';
return saved.length === 0 ? 'Memory updated.' : 'Saved workflow programs: ' + saved.join(', ') + '.';
`
