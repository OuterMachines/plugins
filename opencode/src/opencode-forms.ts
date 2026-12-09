import {
  elicitationContentOfValues,
  questionFromElicitation,
} from "@outer/gate/contracts/question"
import {
  openCodeRequest,
  type OpenCodeEvent,
  type OpenCodeServer,
} from "#opencode/opencode-server"
import type { ModelJsonObject } from "@outer/gate/contracts/model"
import type { ExecutorPorts } from "@outer/processor/executor"
import { Effect, Option, Schema } from "effect"

const FieldSchema = Schema.Struct({
  key: Schema.String,
  type: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({
        value: Schema.String,
        label: Schema.String,
        description: Schema.optional(Schema.String),
      }),
    ),
  ),
})
const FormCreatedSchema = Schema.Struct({
  form: Schema.Struct({
    id: Schema.String,
    sessionID: Schema.String,
    title: Schema.String,
    fields: Schema.Array(FieldSchema),
  }),
})
const decodeFormCreated = Schema.decodeUnknownOption(FormCreatedSchema)
const AnswerContentSchema = Schema.Record(
  Schema.String,
  Schema.Union([
    Schema.String,
    Schema.Number,
    Schema.Boolean,
    Schema.Array(Schema.String),
  ]),
)

type Field = Schema.Schema.Type<typeof FieldSchema>

function fieldSchema(field: Field): ModelJsonObject {
  const description = [
    field.description,
    ...(field.options ?? []).map((option) =>
      option.description
        ? `${option.label}: ${option.description}`
        : option.label,
    ),
  ]
    .filter((line) => line !== undefined && line.trim().length > 0)
    .join("\n")
  const base = { title: field.title ?? field.key, description }
  const listed = field.options ?? []
  const choices = listed.every((option) => option.value.trim() !== "")
    ? listed.map((option) => ({ const: option.value, title: option.label }))
    : []
  if (choices.length > 0)
    return field.type === "multiselect"
      ? { ...base, type: "array", items: { type: "string", oneOf: choices } }
      : { ...base, type: "string", oneOf: choices }
  switch (field.type) {
    case "multiselect":
      return { ...base, type: "array", items: { type: "string" } }
    case "number":
      return { ...base, type: "number" }
    case "integer":
      return { ...base, type: "integer" }
    case "boolean":
      return { ...base, type: "boolean" }
    default:
      return { ...base, type: "string" }
  }
}

function openCodeFormQuestion(fields: ReadonlyArray<Field>) {
  return questionFromElicitation({
    type: "object",
    properties: Object.fromEntries(
      fields.map((field) => [field.key, fieldSchema(field)]),
    ),
    required: fields.map((field) => field.key),
  })
}

export function answerOpenCodeForm(input: {
  readonly ports: Pick<ExecutorPorts, "requestInput">
  readonly server: OpenCodeServer
  readonly sessionId: string
  readonly event: OpenCodeEvent
}): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (input.event.type !== "form.created") return yield* Effect.void
    const created = decodeFormCreated(input.event.data)
    if (Option.isNone(created)) return yield* Effect.void
    const form = created.value.form
    if (form.sessionID !== input.sessionId) return yield* Effect.void
    const fields = form.fields.filter((field) => field.type !== "external")
    const path = `/api/session/${encodeURIComponent(form.sessionID)}/form/${encodeURIComponent(form.id)}`
    const cancel = openCodeRequest(input.server, "DELETE", path).pipe(
      Effect.ignore,
    )
    const asked = openCodeFormQuestion(fields)
    if (asked === undefined) return yield* cancel
    const answered = yield* Effect.gen(function* () {
      const reply = yield* Effect.tryPromise(() =>
        input.ports.requestInput({
          requestId: `opencode:${form.id}`,
          message:
            fields
              .map((field) => field.description ?? field.title ?? field.key)
              .join("\n\n") || form.title,
          fields: asked.fields,
        }),
      )
      if (reply.decision !== "submit") return false
      const answer = yield* Schema.decodeUnknownEffect(AnswerContentSchema)(
        elicitationContentOfValues({
          types: asked.types,
          values: reply.values ?? {},
        }),
      )
      yield* openCodeRequest(input.server, "POST", `${path}/reply`, { answer })
      return true
    }).pipe(Effect.orElseSucceed(() => false))
    if (!answered) yield* cancel
    return yield* Effect.void
  })
}
