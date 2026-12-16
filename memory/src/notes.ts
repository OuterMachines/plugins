import { Schema } from "effect"

const DAY = 24 * 60 * 60 * 1_000
export const FADE_AFTER = 30 * DAY
const USE_RECORDED_EVERY = DAY
export const NoteIdSchema = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/u),
)
const TimestampSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    Number.isFinite(Date.parse(value))
      ? undefined
      : "Expected a dated fact in ISO format.",
  ),
)

const NoteKindSchema = Schema.Literals([
  "profile",
  "person",
  "organization",
  "place",
  "preference",
  "handbook",
])
export const NoteInputSchema = Schema.Struct({
  id: NoteIdSchema,
  kind: NoteKindSchema,
  aliases: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(
      Schema.isMaxLength(64),
    ),
  ),
  links: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(
      Schema.isMaxLength(64),
    ),
  ),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8_000)),
  expiresAt: Schema.optionalKey(Schema.NullOr(TimestampSchema)),
})
export type NoteInput = Schema.Schema.Type<typeof NoteInputSchema>

const SourceSchema = Schema.Struct({
  kind: Schema.Literals(["person", "task", "import"]),
  label: Schema.String,
  refs: Schema.Array(Schema.String),
})
type MemorySourceRef = Schema.Schema.Type<typeof SourceSchema>

const FactSchema = Schema.Struct({
  text: Schema.String,
  at: TimestampSchema,
  expiresAt: Schema.NullOr(TimestampSchema),
  supersededAt: Schema.NullOr(TimestampSchema),
  source: SourceSchema,
})

export const NoteSchema = Schema.Struct({
  id: NoteIdSchema,
  kind: NoteKindSchema,
  aliases: Schema.Array(Schema.String),
  links: Schema.Array(Schema.String),
  facts: Schema.Array(FactSchema),
  corrections: Schema.Array(
    Schema.Struct({
      at: TimestampSchema,
      previous: Schema.String,
      replacement: Schema.String,
    }),
  ),
  createdAt: TimestampSchema,
  lastUsedAt: TimestampSchema,
})
export type Note = Schema.Schema.Type<typeof NoteSchema>

export const IndexSchema = Schema.Struct({
  notes: Schema.Array(NoteIdSchema),
  consumedThrough: Schema.optionalKey(
    Schema.Struct({ at: Schema.String, entryId: Schema.String }),
  ),
  forgotten: Schema.Array(NoteIdSchema),
  workflows: Schema.Array(NoteIdSchema),
  maintainedAt: Schema.NullOr(TimestampSchema),
})
export type MemoryIndex = Schema.Schema.Type<typeof IndexSchema>
export const emptyIndex: MemoryIndex = {
  notes: [],
  forgotten: [],
  workflows: [],
  maintainedAt: null,
}

export function useRecordDue(note: Note, now: number) {
  return now - Date.parse(note.lastUsedAt) >= USE_RECORDED_EVERY
}

export function activeFacts(note: Note, now: number) {
  return note.facts.filter(
    (fact) =>
      fact.supersededAt === null &&
      (fact.expiresAt === null || Date.parse(fact.expiresAt) > now),
  )
}

export function addFact(
  previous: Note | undefined,
  input: NoteInput,
  source: MemorySourceRef,
  at: string,
): Note {
  const fact = {
    text: input.text,
    at,
    expiresAt: input.expiresAt ?? null,
    supersededAt: null,
    source,
  }
  const held = previous?.facts ?? []
  const duplicate =
    previous !== undefined &&
    activeFacts(previous, Date.parse(at)).some(
      (existing) =>
        existing.text === fact.text && existing.expiresAt === fact.expiresAt,
    )
  return {
    id: input.id,
    kind: input.kind,
    aliases: [
      ...new Set([...(previous?.aliases ?? []), ...(input.aliases ?? [])]),
    ],
    links: [...new Set([...(previous?.links ?? []), ...(input.links ?? [])])],
    facts: duplicate
      ? held
      : [
          ...held.map((existing) =>
            existing.text === fact.text && existing.supersededAt === null
              ? { ...existing, supersededAt: at }
              : existing,
          ),
          fact,
        ],
    corrections: previous?.corrections ?? [],
    createdAt: previous?.createdAt ?? at,
    lastUsedAt: previous?.lastUsedAt ?? at,
  }
}

export function matchesNote(note: Note, query: string, now: number) {
  const words = query.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean)
  const text = [
    note.id,
    ...note.aliases,
    ...note.links,
    ...activeFacts(note, now).map((fact) => fact.text),
  ]
    .join(" ")
    .toLocaleLowerCase()
  return words.length > 0 && words.every((word) => text.includes(word))
}
