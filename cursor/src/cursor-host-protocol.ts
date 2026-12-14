import { OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER } from "@outer/processor/model-transport"
import { Schema } from "effect"
import { RunnerHarnessCheckpointSchema } from "@outer/processor/executor"

const CursorMcpServerSchema = Schema.Struct({
  type: Schema.Literal("http"),
  url: Schema.NonEmptyString,
  headers: Schema.Record(Schema.String, Schema.String),
})

export const CursorModelSelectionSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  params: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.String })),
  ),
})

export const CursorHostCommandSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("open"),
    cwd: Schema.NonEmptyString,
    workspace: Schema.NonEmptyString,
    agentId: Schema.NonEmptyString,
    storeDirectory: Schema.NonEmptyString,
    checkpoint: Schema.optional(RunnerHarnessCheckpointSchema),
    model: CursorModelSelectionSchema,
    mcpServers: Schema.Record(Schema.String, CursorMcpServerSchema),
    systemPrompt: Schema.String,
    title: Schema.optional(Schema.NonEmptyString),
    resume: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("send"),
    turnId: Schema.NonEmptyString,
    text: Schema.String,
    images: Schema.optional(
      Schema.Array(
        Schema.Struct({
          data: Schema.NonEmptyString,
          mimeType: Schema.NonEmptyString,
        }),
      ),
    ),
    apiKey: Schema.Literal(OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER),
    compress: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("steer"),
    steerId: Schema.NonEmptyString,
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("holds"),
    turnId: Schema.NonEmptyString,
  }),
  Schema.Struct({ type: Schema.Literal("cancel") }),
  Schema.Struct({ type: Schema.Literal("close") }),
])
export type CursorHostCommand = Schema.Schema.Type<
  typeof CursorHostCommandSchema
>

const CursorHostFailureReasonSchema = Schema.Literals([
  "authentication",
  "agent_busy",
  "agent_missing",
  "context_length_exceeded",
  "transient",
  "sdk",
])

export const CursorHostEventSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({ type: Schema.Literal("update"), update: Schema.Json }),
  Schema.Struct({
    type: Schema.Literal("checkpoint"),
    summary: Schema.String,
    checkpoint: RunnerHarnessCheckpointSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("steered"),
    steerId: Schema.NonEmptyString,
    outcome: Schema.Literals(["taken", "refused"]),
  }),
  Schema.Struct({
    type: Schema.Literal("run-ended"),
    status: Schema.Literals(["finished", "error", "cancelled"]),
    result: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
    contextLengthExceeded: Schema.optional(Schema.Boolean),
    providerTransient: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    reason: CursorHostFailureReasonSchema,
    message: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("holds"),
    turnId: Schema.NonEmptyString,
    held: Schema.Boolean,
    reply: Schema.optional(Schema.String),
    unknown: Schema.optional(Schema.String),
  }),
])
export type CursorHostEvent = Schema.Schema.Type<typeof CursorHostEventSchema>

export const decodeCursorHostCommand = Schema.decodeUnknownOption(
  Schema.fromJsonString(CursorHostCommandSchema),
)
export const decodeCursorHostEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(CursorHostEventSchema),
)
export const encodeCursorHostCommand = Schema.encodeSync(
  Schema.fromJsonString(CursorHostCommandSchema),
)
export const encodeCursorHostEvent = Schema.encodeSync(
  Schema.fromJsonString(CursorHostEventSchema),
)
