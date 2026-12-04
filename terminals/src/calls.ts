import { OPENING_META, VERDICT_META } from "#terminals/protocol"
import {
  PLACE_CALL_META,
  PlaceCallMetaSchema,
} from "@outer/gate/contracts/place-server"
import { Schema } from "effect"

const CallSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.JsonObject),
  _meta: Schema.optional(
    Schema.Struct({
      "outer/call": Schema.optional(Schema.NonEmptyString),
      "outer/task": Schema.optional(Schema.NonEmptyString),
      [PLACE_CALL_META]: Schema.optional(PlaceCallMetaSchema),
      [VERDICT_META]: Schema.optional(Schema.Json),
      [OPENING_META]: Schema.optional(Schema.Json),
    }),
  ),
})
export const decodeCall = Schema.decodeUnknownOption(CallSchema)

export const OpenSchema = Schema.Struct({
  command: Schema.optional(Schema.String),
  folder: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
})
export const ReadSchema = Schema.Struct({
  terminal: Schema.String,
  lines: Schema.optional(Schema.Int),
})
export const SendSchema = Schema.Struct({
  terminal: Schema.String,
  text: Schema.optional(Schema.String),
  keys: Schema.optional(Schema.Array(Schema.String)),
})
export const WaitSchema = Schema.Struct({
  terminal: Schema.String,
  for: Schema.Literals(["text", "prompt", "exit", "quiet"]),
  text: Schema.optional(Schema.String),
  seconds: Schema.optional(Schema.Number),
})
export const TerminalSchema = Schema.Struct({ terminal: Schema.String })
