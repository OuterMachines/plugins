import { Executor } from "@outer/processor/executor"
import type { SessionManager } from "@earendil-works/pi-coding-agent"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import * as Crypto from "@outer/utils/crypto"
import * as Hex from "effect/encoding/Hex"

const PI_TURN_ENTRY = "outer.turn"

const PiTurnEntrySchema = Schema.Struct({
  type: Schema.Literal("custom"),
  customType: Schema.Literal(PI_TURN_ENTRY),
  data: Schema.Struct({ turnId: Schema.String }),
})
const decodePiTurnEntry = Schema.decodeUnknownOption(PiTurnEntrySchema)

const PiFinalReplySchema = Schema.Struct({
  type: Schema.Literal("message"),
  message: Schema.Struct({
    role: Schema.Literal("assistant"),
    stopReason: Schema.Literal("stop"),
    content: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        text: Schema.optional(Schema.String),
      }),
    ),
  }),
})
const decodePiFinalReply = Schema.decodeUnknownOption(PiFinalReplySchema)

function markedAt(native: SessionManager, turnId: string) {
  const entries = native.getEntries()
  return {
    entries,
    marked: entries.findIndex((entry) =>
      Option.exists(
        decodePiTurnEntry(entry),
        (decoded) => decoded.data.turnId === turnId,
      ),
    ),
  }
}

export function markPiTurn(native: SessionManager, turnId: string) {
  return Effect.try(() => native.appendCustomEntry(PI_TURN_ENTRY, { turnId }))
}

export function piSessionHoldsTurn(native: SessionManager, turnId: string) {
  const { entries, marked } = markedAt(native, turnId)
  return (
    marked !== -1 &&
    entries
      .slice(marked + 1)
      .some(
        (entry) => entry.type === "message" && entry.message.role === "user",
      )
  )
}

export function piSessionFinishedTurn(native: SessionManager, turnId: string) {
  const { entries, marked } = markedAt(native, turnId)
  if (marked === -1) return undefined
  const messages = entries
    .slice(marked + 1)
    .filter((entry) => entry.type === "message")
  if (!messages.some((entry) => entry.message.role === "user")) return undefined
  return Option.match(decodePiFinalReply(messages.at(-1)), {
    onNone: () => undefined,
    onSome: (reply) => {
      const text = reply.message.content
        .flatMap((part) =>
          part.type === "text" && part.text !== undefined ? [part.text] : [],
        )
        .join("")
        .trim()
      return text.length > 0 ? text : undefined
    },
  })
}

export function openPiSession(input: {
  readonly processorDir: string
  readonly cwd: string
  readonly lease: string
  readonly open: typeof SessionManager.open
  readonly resume?: boolean
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const crypto = yield* Crypto.Crypto
    const identity = Hex.encode(
      yield* crypto.digest("SHA-256", new TextEncoder().encode(input.lease)),
    )
    const directory = path.join(input.processorDir, "pi", "sessions")
    const file = path.join(directory, `${identity}.jsonl`)
    if (input.resume === true && !(yield* fs.exists(file)))
      return yield* Executor.cannotResume(
        `Pi's session file for ${input.lease} is gone, so it cannot pick up where it left off.`,
      )
    if (input.resume !== true) yield* fs.remove(file, { force: true })
    yield* fs.makeDirectory(directory, { recursive: true })
    return yield* Effect.try(() => input.open(file, directory, input.cwd))
  })
}
