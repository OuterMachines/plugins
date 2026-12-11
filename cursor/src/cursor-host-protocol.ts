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

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const CursorTreeSchema = Schema.Literals(["default", "places"])
export type CursorTree = Schema.Schema.Type<typeof CursorTreeSchema>

export const CursorFileAskSchema = Schema.Union([
  Schema.Struct({
    method: Schema.Literals(["stat", "read", "delete"]),
    path: Schema.String,
  }),
  Schema.Struct({
    method: Schema.Literal("write"),
    path: Schema.String,
    content: Schema.String,
    text: Schema.Boolean,
  }),
  Schema.Struct({
    method: Schema.Literal("list"),
    prefix: Schema.String,
    maxDepth: Schema.NullOr(Count),
    limit: Schema.NullOr(Count),
    excludes: Schema.NullOr(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    method: Schema.Literal("glob"),
    pattern: Schema.String,
    dir: Schema.String,
    limit: Schema.NullOr(Count),
  }),
  Schema.Struct({
    method: Schema.Literal("grep"),
    pattern: Schema.String,
    path: Schema.String,
    glob: Schema.NullOr(Schema.String),
    excludes: Schema.NullOr(Schema.Array(Schema.String)),
    caseInsensitive: Schema.Boolean,
    maxResults: Schema.NullOr(Count),
  }),
])
export type CursorFileAsk = Schema.Schema.Type<typeof CursorFileAskSchema>

export const CursorAskSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file"),
    tree: CursorTreeSchema,
    file: CursorFileAskSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("tool"),
    tool: Schema.Literals(["shell", "search"]),
    toolCallId: Schema.NullOr(Schema.NonEmptyString),
    arguments: Schema.Record(Schema.String, Schema.Json),
  }),
])
export type CursorAsk = Schema.Schema.Type<typeof CursorAskSchema>

const CursorFileFailureSchema = Schema.Literals([
  "not_found",
  "write_failed",
  "invalid_pattern",
])

const CursorDirEntrySchema = Schema.Struct({
  path: Schema.String,
  size: Schema.NullOr(Count),
  kind: Schema.Literals(["file", "directory"]),
})

export const CursorAnswerSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("failed"),
    failure: CursorFileFailureSchema,
    message: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("stat"),
    info: Schema.Literals(["file", "directory", "missing"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("read"),
    content: Schema.String,
    text: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("done") }),
  Schema.Struct({
    kind: Schema.Literal("entries"),
    entries: Schema.Array(CursorDirEntrySchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("matches"),
    matches: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        lineNumber: Schema.Int,
        line: Schema.String,
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("tool"),
    text: Schema.String,
    isError: Schema.Boolean,
  }),
])
export type CursorAnswer = Schema.Schema.Type<typeof CursorAnswerSchema>

export const CursorHostCommandSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("open"),
    cwd: Schema.NonEmptyString,
    workspace: Schema.NonEmptyString,
    agentId: Schema.NonEmptyString,
    storeDirectory: Schema.NonEmptyString,
    checkpoint: Schema.optional(RunnerHarnessCheckpointSchema),
    model: CursorModelSelectionSchema,
    tools: Schema.Array(Schema.String),
    placeTools: Schema.Array(Schema.String),
    placeDescription: Schema.String,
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
    workspace: Schema.optional(Schema.NonEmptyString),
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
  Schema.Struct({
    type: Schema.Literal("answer"),
    askId: Schema.NonEmptyString,
    answer: CursorAnswerSchema,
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
  Schema.Struct({
    type: Schema.Literal("ask"),
    askId: Schema.NonEmptyString,
    ask: CursorAskSchema,
  }),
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
