import {
  pluginData,
  PluginSpaceDataSchema,
  type PluginDataCall,
} from "@outer/authoring/plugin-data"
import type { ManagedMcpServerTool } from "@outer/gate/contracts/mcp"
import {
  Clock,
  Effect,
  type FileSystem,
  type Path,
  Schema,
  type Types,
} from "effect"
import {
  MaintenanceApplySchema,
  maintenanceApply,
  maintenanceInput,
} from "#memory/maintenance"
import {
  NoteIdSchema,
  NoteInputSchema,
  activeFacts,
  addFact,
  matchesNote,
  type Note,
} from "#memory/notes"
import { ImportSchema, memorySources } from "#memory/sources"
import { changeMemory, readMemory, recordUse } from "#memory/store"

export const MEMORY_SERVER_ID = "memory"

const RememberSchema = Schema.Struct({
  ...NoteInputSchema.fields,
  spaceId: Schema.optionalKey(Schema.String),
})
const CorrectSchema = Schema.Struct({
  spaceId: Schema.optionalKey(Schema.String),
  id: NoteIdSchema,
  previous: Schema.String,
  replacement: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8_000),
  ),
})
const ForgetSchema = Schema.Struct({
  spaceId: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(NoteIdSchema),
  query: Schema.optionalKey(Schema.String),
}).check(
  Schema.makeFilter((input) =>
    input.id !== undefined || input.query?.trim()
      ? undefined
      : "Name a note or a keyword to forget.",
  ),
)
const SearchSchema = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1)),
})

function remember(
  data: PluginDataCall,
  input: Schema.Schema.Type<typeof RememberSchema>,
) {
  return changeMemory(
    data,
    (state, at) =>
      Effect.sync(() => {
        const note = addFact(
          state.notes.get(input.id),
          input,
          { kind: "person", label: "Remember request", refs: [] },
          at,
        )
        const notes = new Map(state.notes).set(note.id, {
          ...note,
          lastUsedAt: at,
        })
        return {
          notes,
          index: {
            ...state.index,
            notes: [...notes.keys()],
            forgotten: state.index.forgotten.filter((id) => id !== input.id),
          },
          result: { remembered: note.id },
        }
      }),
    input.spaceId,
  )
}

function correct(
  data: PluginDataCall,
  input: Schema.Schema.Type<typeof CorrectSchema>,
) {
  return changeMemory(
    data,
    (state, at) =>
      Effect.gen(function* () {
        const note = state.notes.get(input.id)
        if (
          note === undefined ||
          !note.facts.some(
            (fact) =>
              fact.text === input.previous && fact.supersededAt === null,
          )
        )
          return yield* Effect.fail(
            new Error("The fact to correct is not in this note."),
          )
        const replaced = {
          ...note,
          facts: note.facts.map((fact) =>
            fact.text === input.previous && fact.supersededAt === null
              ? { ...fact, supersededAt: at }
              : fact,
          ),
          corrections: [
            ...note.corrections,
            { at, previous: input.previous, replacement: input.replacement },
          ],
          lastUsedAt: at,
        }
        const next = addFact(
          replaced,
          { id: note.id, kind: note.kind, text: input.replacement },
          { kind: "person", label: "Correction request", refs: [] },
          at,
        )
        return {
          notes: new Map(state.notes).set(note.id, next),
          index: state.index,
          result: { corrected: note.id },
        }
      }),
    input.spaceId,
  )
}

function forget(
  data: PluginDataCall,
  input: Schema.Schema.Type<typeof ForgetSchema>,
) {
  return changeMemory(
    data,
    (state, at) =>
      Effect.sync(() => {
        const forgotten = [...state.notes.values()]
          .filter(
            (note) =>
              note.id === input.id ||
              (input.query !== undefined &&
                matchesNote(note, input.query, Date.parse(at))),
          )
          .map((note) => note.id)
        const notes = new Map(
          [...state.notes].filter(([id]) => !forgotten.includes(id)),
        )
        return {
          notes,
          index: {
            ...state.index,
            notes: [...notes.keys()],
            forgotten: [
              ...new Set([
                ...state.index.forgotten,
                ...forgotten,
                ...(input.id === undefined ? [] : [input.id]),
              ]),
            ],
          },
          result: { forgotten },
        }
      }),
    input.spaceId,
  )
}

function searchMemory(data: PluginDataCall, query: string) {
  return Effect.gen(function* () {
    const scope = yield* pluginData(data, "scope", {}, PluginSpaceDataSchema)
    const now = yield* Clock.currentTimeMillis
    const matching = (notes: ReadonlyMap<string, Note>) =>
      [...notes.values()].filter(
        (note) =>
          activeFacts(note, now).length > 0 && matchesNote(note, query, now),
      )
    const foundIn = (notes: ReadonlyArray<Note>, spaceId: string) =>
      notes.map((note) => ({ ...note, facts: activeFacts(note, now), spaceId }))
    const search = (spaceId: string) =>
      Effect.gen(function* () {
        const found = matching((yield* readMemory(data, spaceId)).notes)
        if (scope.writable) yield* recordUse(data, found, now, spaceId)
        return foundIn(found, spaceId)
      })
    const results = yield* search(scope.spaceId)
    if (!scope.shared && !scope.isMain && scope.mainSpaceId !== null) {
      results.push(
        ...(yield* search(scope.mainSpaceId).pipe(
          Effect.orElseSucceed(() => []),
        )),
      )
    }
    return results
  })
}

function importMemory(
  data: PluginDataCall,
  input: Schema.Schema.Type<typeof ImportSchema>,
) {
  return Effect.gen(function* () {
    const sources = yield* memorySources
    const source = sources.get(input.source)
    if (source === undefined)
      return yield* Effect.fail(new Error("Unknown memory source."))
    const scope = yield* pluginData(data, "scope", {}, PluginSpaceDataSchema)
    if (!scope.writable)
      return yield* Effect.fail(
        new Error("Memory cannot be imported in a read-only Space."),
      )
    if (source.scope === "personal" && scope.shared)
      return yield* Effect.fail(
        new Error(
          "Personal memory imports belong in Main and cannot run in a shared Space.",
        ),
      )
    const spaceId =
      source.scope === "personal" ? scope.mainSpaceId : scope.spaceId
    if (spaceId === null)
      return yield* Effect.fail(
        new Error("Personal memory imports require the person's own Main."),
      )
    yield* readMemory(data, spaceId)
    const imported = yield* source.load(input)
    return yield* changeMemory(
      data,
      (state, at) =>
        Effect.sync(() => {
          const notes = new Map(state.notes)
          for (const item of imported)
            notes.set(
              item.note.id,
              addFact(
                notes.get(item.note.id),
                item.note,
                { kind: "import", label: item.label, refs: [...item.refs] },
                at,
              ),
            )
          return {
            notes,
            index: { ...state.index, notes: [...notes.keys()] },
            result: {
              imported: imported.map((item) => ({
                id: item.note.id,
                spaceId,
                source: item.label,
              })),
            },
          }
        }),
      spaceId,
    )
  })
}

const inputSchema = <A, I>(schema: Schema.Codec<A, I>) => {
  const document = Schema.toJsonSchemaDocument(schema)
  return Schema.decodeUnknownSync(Schema.JsonObject)(
    Object.keys(document.definitions).length > 0
      ? { ...document.schema, $defs: document.definitions }
      : document.schema,
  )
}

type MemoryToolAnnotations = {
  readonly readOnlyHint: boolean
  readonly destructiveHint: boolean
  readonly idempotentHint: boolean
  readonly openWorldHint: boolean
}

const KEPT_IN_MEMORY: MemoryToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
}

const READ_FROM_MEMORY: MemoryToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}

const IMPORTED_FROM_FILES: MemoryToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
}

type MemoryToolRun = (
  data: PluginDataCall,
  args: Schema.Schema.Type<typeof Schema.JsonObject>,
) => Effect.Effect<string, Error, FileSystem.FileSystem | Path.Path>

function memoryTool<A, I, B>(definition: {
  readonly name: string
  readonly description: string
  readonly schema: Schema.Codec<A, I>
  readonly annotations: MemoryToolAnnotations
  readonly internal: boolean
  readonly run: (
    data: PluginDataCall,
    args: A,
  ) => Effect.Effect<B, Error, FileSystem.FileSystem | Path.Path>
}) {
  const decode = Schema.decodeUnknownEffect(definition.schema)
  const run: MemoryToolRun = (data, args) =>
    decode(args).pipe(
      Effect.mapError((issue) => new Error(issue.toString().trim())),
      Effect.flatMap((decoded) => definition.run(data, decoded)),
      Effect.map((answer) => JSON.stringify(answer)),
    )
  const descriptor: Types.Mutable<ManagedMcpServerTool> = {
    name: definition.name,
    description: definition.description,
    inputSchema: inputSchema(definition.schema),
    annotations: definition.annotations,
  }
  if (definition.internal) descriptor.internal = true
  return { descriptor, run }
}

export const memoryTools = [
  memoryTool({
    name: "remember",
    description:
      "Remember a note at once. Set spaceId to Main for personal memory, or omit it for this Space. Memory search and profile entries identify their Space. A standing instruction for how Tasks run, such as their model or place, is a rule of the Space, not a note.",
    schema: RememberSchema,
    annotations: KEPT_IN_MEMORY,
    internal: true,
    run: remember,
  }),
  memoryTool({
    name: "correct",
    description:
      "Correct a remembered fact at once, keeping the dated correction. Use its spaceId from memory search or the profile to correct personal memory in Main from an owned Space; omit it for this Space.",
    schema: CorrectSchema,
    annotations: KEPT_IN_MEMORY,
    internal: true,
    run: correct,
  }),
  memoryTool({
    name: "forget",
    description:
      "Forget a note or every note matching keywords at once. Use its spaceId from memory search or the profile to forget personal memory in Main from an owned Space; omit it for this Space.",
    schema: ForgetSchema,
    annotations: KEPT_IN_MEMORY,
    internal: true,
    run: forget,
  }),
  memoryTool({
    name: "search_memory",
    description:
      "Search this Space's memory by keywords or aliases. tools.tasks.searchHistory finds what was originally said and done.",
    schema: SearchSchema,
    annotations: READ_FROM_MEMORY,
    internal: true,
    run: (data, args) => searchMemory(data, args.query),
  }),
  memoryTool({
    name: "import_memory",
    description:
      "Import named Claude Code or Codex memory files from a directory the person supplies into their Main. Run only when the person asks to import, from Main or an owned Space with Memory on. Personal imports cannot run in a shared Space.",
    schema: ImportSchema,
    annotations: IMPORTED_FROM_FILES,
    internal: false,
    run: importMemory,
  }),
  memoryTool({
    name: "memory_maintenance_input",
    description:
      "Collect what the Memory root Task may learn from in the history since it last maintained, and age its notes. Only the declared Memory Task can call this.",
    schema: Schema.Struct({}),
    annotations: KEPT_IN_MEMORY,
    internal: true,
    run: (data) => maintenanceInput(data),
  }),
  memoryTool({
    name: "memory_maintenance_apply",
    description:
      "Apply the Memory root Task's source-cited notes and save repeated workflow programs without running them. Only the declared Memory Task can call this.",
    schema: MaintenanceApplySchema,
    annotations: KEPT_IN_MEMORY,
    internal: true,
    run: maintenanceApply,
  }),
]
