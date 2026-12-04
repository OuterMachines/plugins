import {
  pluginData,
  PluginJournalDataSchema,
  PluginSpaceDataSchema,
  type PluginDataCall,
  type PluginJournalData,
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

const turnText = Schema.decodeUnknownOption(
  Schema.Struct({
    parts: Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        text: Schema.optional(Schema.String),
      }),
    ),
  }),
)
const resultText = Schema.decodeUnknownOption(
  Schema.Struct({
    terminalOutcome: Schema.Struct({
      kind: Schema.String,
      summary: Schema.String,
    }),
  }),
)
const revisedText = Schema.decodeUnknownOption(
  Schema.Struct({
    revision: Schema.Struct({
      settlement: Schema.Struct({
        terminalOutcome: Schema.Struct({
          kind: Schema.String,
          summary: Schema.String,
        }),
      }),
    }),
  }),
)

function journalSources(
  entries: ReadonlyArray<PluginJournalData>,
  scope: Schema.Schema.Type<typeof PluginSpaceDataSchema>,
) {
  const participating = new Set(
    entries
      .filter(
        (entry) => entry.personId === scope.personId || entry.participates,
      )
      .map((entry) => entry.rootId),
  )
  return entries.flatMap<
    PluginJournalData & {
      readonly text: string
      readonly sourceKind: "person" | "task"
    }
  >((entry) => {
    if (entry.declaredBy === "memory") return []
    if (scope.shared && !entry.visibleToAll) return []
    if (!scope.shared && scope.isMain && !participating.has(entry.rootId))
      return []
    if (
      entry.kind === "conversation.turn" &&
      entry.personId !== null &&
      (scope.shared || entry.personId === scope.personId)
    ) {
      const text = entry.content
        .flatMap((content) => {
          const decoded = turnText(content)
          return decoded._tag === "Some"
            ? decoded.value.parts.flatMap((part) =>
                part.kind === "text" && part.text !== undefined
                  ? [part.text]
                  : [],
              )
            : []
        })
        .join("\n")
      return text.length === 0
        ? []
        : [{ ...entry, text, sourceKind: "person" as const }]
    }
    if (entry.kind === "task.settled" || entry.kind === "task.revised") {
      const text = entry.content
        .flatMap((content) => {
          const decoded =
            entry.kind === "task.revised"
              ? revisedText(content)
              : resultText(content)
          if (decoded._tag === "None") return []
          const outcome =
            "revision" in decoded.value
              ? decoded.value.revision.settlement.terminalOutcome
              : decoded.value.terminalOutcome
          return [`${outcome.kind}: ${outcome.summary}`]
        })
        .join("\n")
      return text.length === 0
        ? []
        : [{ ...entry, text, sourceKind: "task" as const }]
    }
    return []
  })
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
    const all = yield* pluginData(
      data,
      "journal",
      { personal: scope.isMain },
      Schema.Array(PluginJournalDataSchema),
    )
    const sources = journalSources(all, scope)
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
    const consumed = new Set(state.index.consumed)
    const pending = sources.filter((source) => !consumed.has(source.entryId))
    const present = ({
      entryId,
      taskId,
      at,
      text,
      sourceKind,
    }: (typeof sources)[number]) => ({
      entryId,
      taskId,
      at,
      text,
      kind: sourceKind,
    })
    const workflows = []
    const files = yield* pluginData(
      data,
      "list",
      { folder: true, prefix: ".outer/workflows/" },
      Schema.Array(Schema.String),
    )
    for (const file of files) {
      const name = file.slice(".outer/workflows/".length, -3)
      if (!file.endsWith(".js") || !Schema.is(NoteIdSchema)(name)) continue
      const source = yield* pluginData(
        data,
        "read",
        { folder: true, path: file },
        Schema.NullOr(Schema.String),
      )
      if (source !== null) workflows.push({ name, source })
    }
    return {
      sources: pending.map(present),
      priorResults: sources
        .filter(
          (source) =>
            source.sourceKind === "task" && consumed.has(source.entryId),
        )
        .map(present),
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
    const entries = yield* pluginData(
      data,
      "journal",
      { personal: scope.isMain },
      Schema.Array(PluginJournalDataSchema),
    )
    const sources = new Map(
      journalSources(entries, scope).map((source) => [source.entryId, source]),
    )
    for (const ref of [
      ...input.consumed,
      ...input.notes.flatMap((note) => note.sources),
      ...input.workflows.flatMap((workflow) => workflow.sources),
    ]) {
      if (!sources.has(ref))
        return yield* Effect.fail(
          new Error(
            "Memory cites only the person's turns and visible Task results.",
          ),
        )
    }
    for (const workflow of input.workflows) {
      const tasks = new Set(
        workflow.sources.flatMap((ref) => {
          const source = sources.get(ref)
          return source?.sourceKind === "task" ? [source.taskId] : []
        }),
      )
      if (tasks.size < 2)
        return yield* Effect.fail(
          new Error("A saved procedure must repeat in at least two Tasks."),
        )
    }
    if (input.workflows.length > 0)
      yield* pluginData(
        data,
        "write",
        {
          folder: true,
          files: input.workflows.map((workflow) => ({
            path: `.outer/workflows/${workflow.name}.js`,
            content: workflow.source,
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
            {
              kind: first.sourceKind,
              label:
                first.sourceKind === "person"
                  ? "Person's own turn"
                  : "Task result",
              refs: item.sources,
            },
            first.at,
          )
          notes.set(note.id, {
            ...note,
            createdAt: notes.get(note.id)?.createdAt ?? at,
            lastUsedAt: notes.get(note.id)?.lastUsedAt ?? at,
          })
        }
        return {
          notes,
          index: {
            ...state.index,
            notes: [...notes.keys()],
            consumed: [
              ...new Set([...state.index.consumed, ...input.consumed]),
            ],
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
  'Use only the supplied person turns and Task results.',
  'Keep a short profile, notes on people, organizations, places and preferences, and a handbook of past work including failures and better procedures.',
  'Use sources for new notes. Compare new Task results with the labelled priorResults to recognize procedures repeated on different days; cite their entry ids from either list.',
  'Each note has an id, kind, aliases, links and text; date temporary facts with expiresAt. Cite source entry ids for every note. Never recreate a forgotten id.',
  'If a procedure repeated in two different Task results, write its Code Mode workflow program, or merge it into a similar supplied workflow using that existing name.',
  'Saving a program never runs it or adds triggers. Return JSON with notes [{note:{id,kind,aliases,links,text,expiresAt?},sources:[entryId]}], workflows [{name,source,sources:[entryId]}] and consumed [entryId].',
  'Include every examined source in consumed, even if it produced no note.'
].join('\n'), { input: evidence });
const apply = await callable('memory_maintenance_apply');
const applied = await apply(JSON.parse(response));
if (!applied.ok) throw new Error(JSON.stringify(applied.error));
return JSON.parse(applied.data.content[0].text).summary;
`
