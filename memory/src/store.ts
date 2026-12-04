import { pluginData, type PluginDataCall } from "@outer/authoring/plugin-data"
import { Clock, Effect, Schedule, Schema } from "effect"
import {
  IndexSchema,
  NoteSchema,
  emptyIndex,
  type MemoryIndex,
  type Note,
  useRecordDue,
} from "#memory/notes"

const decodeIndex = Schema.decodeUnknownEffect(
  Schema.fromJsonString(IndexSchema),
)
const decodeNote = Schema.decodeUnknownEffect(Schema.fromJsonString(NoteSchema))

export function readMemory(data: PluginDataCall, spaceId?: string) {
  return Effect.gen(function* () {
    const raw = yield* pluginData(
      data,
      "read",
      { path: "index.json", ...(spaceId === undefined ? {} : { spaceId }) },
      Schema.NullOr(Schema.String),
    )
    const index = raw === null ? emptyIndex : yield* decodeIndex(raw)
    const notes = new Map<string, Note>()
    for (const id of index.notes) {
      const content = yield* pluginData(
        data,
        "read",
        {
          path: `notes/${id}.json`,
          ...(spaceId === undefined ? {} : { spaceId }),
        },
        Schema.NullOr(Schema.String),
      )
      if (content !== null) notes.set(id, yield* decodeNote(content))
    }
    return { raw, index, notes }
  })
}

type MemoryState = Effect.Success<ReturnType<typeof readMemory>>

export function changeMemory<A>(
  data: PluginDataCall,
  change: (
    state: MemoryState,
    at: string,
  ) => Effect.Effect<
    {
      readonly index: MemoryIndex
      readonly notes: ReadonlyMap<string, Note>
      readonly result: A
    },
    Error
  >,
  spaceId?: string,
) {
  return Effect.gen(function* () {
    const state = yield* readMemory(data, spaceId)
    const at = new Date(yield* Clock.currentTimeMillis).toISOString()
    const next = yield* change(state, at)
    const files = [
      { path: "index.json", content: JSON.stringify(next.index) },
      ...[...next.notes.values()].map((note) => ({
        path: `notes/${note.id}.json`,
        content: JSON.stringify(note),
      })),
      ...[...state.notes.keys()]
        .filter((id) => !next.notes.has(id))
        .map((id) => ({ path: `notes/${id}.json`, content: null })),
    ]
    if (
      (state.raw !== null &&
        files.every((file) =>
          file.path === "index.json"
            ? file.content === state.raw
            : file.content ===
              JSON.stringify(state.notes.get(file.path.slice(6, -5))),
        )) ||
      (state.raw === null &&
        next.notes.size === 0 &&
        JSON.stringify(next.index) === JSON.stringify(emptyIndex))
    )
      return next.result
    yield* pluginData(
      data,
      "write",
      {
        files,
        expected: [
          { path: "index.json", content: state.raw },
          ...[...state.notes.values()].map((note) => ({
            path: `notes/${note.id}.json`,
            content: JSON.stringify(note),
          })),
        ],
        ...(spaceId === undefined ? {} : { spaceId }),
      },
      Schema.Json,
    )
    return next.result
  }).pipe(Effect.retry({ times: 2, schedule: Schedule.spaced("10 millis") }))
}

export function recordUse(
  data: PluginDataCall,
  read: ReadonlyArray<Note>,
  now: number,
  spaceId?: string,
) {
  const due = new Set(
    read.filter((note) => useRecordDue(note, now)).map((note) => note.id),
  )
  if (due.size === 0) return Effect.void
  return changeMemory(
    data,
    (state, at) =>
      Effect.sync(() => {
        const notes = new Map(state.notes)
        for (const id of due) {
          const note = notes.get(id)
          if (note !== undefined && useRecordDue(note, now))
            notes.set(id, { ...note, lastUsedAt: at })
        }
        return { notes, index: state.index, result: undefined }
      }),
    spaceId,
  ).pipe(Effect.ignore)
}
