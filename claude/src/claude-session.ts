import { canonicalJsonBytes } from "@outer/utils/canonical-json"
import { Effect, Option, Schema, Stream } from "effect"
import * as Crypto from "@outer/utils/crypto"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import * as Hex from "effect/encoding/Hex"

const CLAUDE_SESSION_IDENTITY_SCHEMA_VERSION =
  "outer.claude-code-session.v1" as const

export type ClaudeUuid = `${string}-${string}-${string}-${string}-${string}`

function uuidFromDigest(digest: Uint8Array): ClaudeUuid {
  const bytes = Uint8Array.from(digest.subarray(0, 16))
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Hex.encode(bytes)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function derivedUuid(identity: Readonly<Record<string, string>>) {
  return Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto
    const digest = yield* crypto.digest("SHA-256", canonicalJsonBytes(identity))
    return uuidFromDigest(digest)
  })
}

export function claudeSessionIdFor(sessionId: string) {
  return derivedUuid({
    schemaVersion: CLAUDE_SESSION_IDENTITY_SCHEMA_VERSION,
    purpose: "session",
    sessionId,
  })
}

export function claudeTurnMessageUuidBase(input: {
  readonly claudeSessionId: string
  readonly turnId: string
}) {
  return derivedUuid({
    schemaVersion: CLAUDE_SESSION_IDENTITY_SCHEMA_VERSION,
    purpose: "turn-messages",
    claudeSessionId: input.claudeSessionId,
    turnId: input.turnId,
  })
}

const TURN_MESSAGE_SEQUENCE_DIGITS = 8

export function claudeTurnMessageUuid(
  base: ClaudeUuid,
  sequence: number,
): ClaudeUuid {
  const [timeLow, timeMid, version, variant, node] = base.split("-")
  const suffix = sequence
    .toString(16)
    .padStart(TURN_MESSAGE_SEQUENCE_DIGITS, "0")
    .slice(-TURN_MESSAGE_SEQUENCE_DIGITS)
  return `${timeLow}-${timeMid}-${version}-${variant}-${(node ?? "").slice(0, 4)}${suffix}`
}

const decodeTranscriptLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
)

const saysSomething = (line: string) =>
  Option.exists(
    decodeTranscriptLine(line),
    ({ type }) => type === "user" || type === "assistant",
  )

const ClaudeUserLineSchema = Schema.fromJsonString(
  Schema.Struct({ type: Schema.Literal("user"), uuid: Schema.String }),
)
const decodeClaudeUserLine = Schema.decodeUnknownOption(ClaudeUserLineSchema)

function savedTranscripts(input: {
  readonly configDir: string
  readonly claudeSessionId: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const projects = path.join(input.configDir, "projects")
    if (!(yield* fileSystem.exists(projects))) return undefined
    return yield* Effect.filter(
      (yield* fileSystem.readDirectory(projects)).map((entry) =>
        path.join(projects, entry, `${input.claudeSessionId}.jsonl`),
      ),
      (transcript) => fileSystem.exists(transcript),
    )
  })
}

export function claudeSessionHoldsMessage(input: {
  readonly configDir: string
  readonly claudeSessionId: string
  readonly uuid: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const transcripts = yield* savedTranscripts(input)
    if (transcripts === undefined) return false
    const held = yield* Effect.forEach(transcripts, (transcript) =>
      fileSystem.stream(transcript).pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.filter((line) =>
          Option.exists(
            decodeClaudeUserLine(line),
            (said) => said.uuid === input.uuid,
          ),
        ),
        Stream.runHead,
        Effect.map(Option.isSome),
      ),
    )
    return held.includes(true)
  })
}

export function claudeSessionTurnMessagesHeld(input: {
  readonly configDir: string
  readonly claudeSessionId: string
  readonly uuidBase: ClaudeUuid
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const transcripts = yield* savedTranscripts(input)
    if (transcripts === undefined) return 0
    const prefix = claudeTurnMessageUuid(input.uuidBase, 0).slice(
      0,
      -TURN_MESSAGE_SEQUENCE_DIGITS,
    )
    const held = yield* Effect.forEach(transcripts, (transcript) =>
      fileSystem.stream(transcript).pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runFold(
          () => 0,
          (most, line) =>
            Option.match(decodeClaudeUserLine(line), {
              onNone: () => most,
              onSome: ({ uuid }) =>
                uuid.startsWith(prefix)
                  ? Math.max(
                      most,
                      Number.parseInt(uuid.slice(prefix.length), 16) || 0,
                    )
                  : most,
            }),
        ),
      ),
    )
    return Math.max(0, ...held)
  })
}

const ClaudeSaidLineSchema = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literals(["user", "assistant"]),
    uuid: Schema.String,
    isSidechain: Schema.optional(Schema.Boolean),
    isMeta: Schema.optional(Schema.Boolean),
    message: Schema.optional(
      Schema.Struct({
        id: Schema.optional(Schema.String),
        stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
        content: Schema.optional(
          Schema.Union([
            Schema.String,
            Schema.Array(
              Schema.Struct({
                type: Schema.String,
                text: Schema.optional(Schema.String),
              }),
            ),
          ]),
        ),
      }),
    ),
  }),
)
const decodeClaudeSaidLine = Schema.decodeUnknownOption(ClaudeSaidLineSchema)
type ClaudeSaidLine = typeof ClaudeSaidLineSchema.Type

type ClaudeTurnTail = {
  readonly marked: boolean
  readonly reply: ReadonlyArray<ClaudeSaidLine>
  readonly askedForVisibleReply: boolean
}

type ClaudeFinishedReply =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "empty" }

const unmarkedTurn: ClaudeTurnTail = {
  marked: false,
  reply: [],
  askedForVisibleReply: false,
}

function replyText(reply: ReadonlyArray<ClaudeSaidLine>) {
  return reply
    .flatMap((said) => {
      const content = said.message?.content
      if (typeof content === "string") return [content]
      return (content ?? []).flatMap((part) =>
        part.type === "text" && part.text !== undefined ? [part.text] : [],
      )
    })
    .join("")
    .trim()
}

const endedTurn = (reply: ReadonlyArray<ClaudeSaidLine>) =>
  reply.at(-1)?.message?.stop_reason === "end_turn"

function followClaudeTurn(uuid: string) {
  return (tail: ClaudeTurnTail, line: string): ClaudeTurnTail =>
    Option.match(decodeClaudeSaidLine(line), {
      onNone: () => tail,
      onSome: (said) => {
        if (said.isSidechain === true) return tail
        if (said.uuid === uuid)
          return { marked: true, reply: [], askedForVisibleReply: false }
        if (!tail.marked) return tail
        if (said.type === "user")
          return {
            marked: true,
            reply: [],
            askedForVisibleReply:
              said.isMeta === true &&
              endedTurn(tail.reply) &&
              replyText(tail.reply).length === 0,
          }
        const last = tail.reply.at(-1)
        return {
          ...tail,
          reply:
            last !== undefined && last.message?.id === said.message?.id
              ? [...tail.reply, said]
              : [said],
        }
      },
    })
}

function finalReplyOf(tail: ClaudeTurnTail): ClaudeFinishedReply | undefined {
  if (!tail.marked || !endedTurn(tail.reply)) return undefined
  const text = replyText(tail.reply)
  if (text.length > 0) return { kind: "text", text }
  return tail.askedForVisibleReply ? { kind: "empty" } : undefined
}

export function claudeSessionFinishedReply(input: {
  readonly configDir: string
  readonly claudeSessionId: string
  readonly uuid: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const transcripts = yield* savedTranscripts(input)
    if (transcripts === undefined) return undefined
    const replies = yield* Effect.forEach(transcripts, (transcript) =>
      fileSystem.stream(transcript).pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runFold(() => unmarkedTurn, followClaudeTurn(input.uuid)),
        Effect.map(finalReplyOf),
      ),
    )
    return replies.find((reply) => reply !== undefined)
  })
}

export function claudeSavedSession(input: {
  readonly configDir: string
  readonly claudeSessionId: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const transcripts = yield* savedTranscripts(input)
    if (transcripts === undefined) return { found: false, resumes: false }
    const said = yield* Effect.forEach(transcripts, (transcript) =>
      fileSystem
        .stream(transcript)
        .pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.filter(saysSomething),
          Stream.runHead,
          Effect.map(Option.isSome),
        ),
    )
    const resumes = said.includes(true)
    if (!resumes)
      yield* Effect.forEach(
        transcripts,
        (transcript) => fileSystem.remove(transcript),
        { discard: true },
      )
    return { found: transcripts.length > 0, resumes }
  })
}
