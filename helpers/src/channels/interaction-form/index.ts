export type { QuestionLocationValue } from "@outer/gate/contracts/question"
import {
  QuestionLocationValueSchema,
  type QuestionLocationValue,
} from "@outer/gate/contracts/question"
import { Option, Predicate, Schema } from "effect"

const InteractionSchemaRecordSchema = Schema.Record(
  Schema.String,
  Schema.Unknown,
)
type InteractionSchemaRecord = Schema.Schema.Type<
  typeof InteractionSchemaRecordSchema
>
type InteractionSchemaValue = Schema.Schema.Type<typeof Schema.Unknown>

type InteractionFieldOption = {
  label: string
  value: string
}

const interactionPermissionOptionSchema = Schema.Struct({
  id: Schema.Trim.check(Schema.isMinLength(1)),
  label: Schema.Trim.check(Schema.isMinLength(1)),
  description: Schema.optional(Schema.String),
  style: Schema.optional(Schema.Literals(["primary", "secondary", "danger"])),
})
const interactionPermissionOptionsSchema = Schema.Array(
  interactionPermissionOptionSchema,
)
const decodeInteractionPermissionOptions = Schema.decodeUnknownSync(
  interactionPermissionOptionsSchema,
)

export type InteractionPermissionOption = Schema.Schema.Type<
  typeof interactionPermissionOptionSchema
>

export type ParsedPermissionOptionReply =
  | {
      ok: true
      option: InteractionPermissionOption
    }
  | {
      ok: false
      error: string
    }

export type InteractionFormField =
  | {
      key: string
      title: string
      description?: string
      required: boolean
      kind: "text" | "textarea" | "location"
      defaultValue: string
    }
  | {
      key: string
      title: string
      description?: string
      required: boolean
      kind: "number"
      defaultValue: string
      integer?: boolean
    }
  | {
      key: string
      title: string
      description?: string
      required: boolean
      kind: "enum"
      options: InteractionFieldOption[]
      defaultValue: string
    }
  | {
      key: string
      title: string
      description?: string
      required: boolean
      kind: "multi_enum"
      options: InteractionFieldOption[]
      defaultValue: string[]
    }
  | {
      key: string
      title: string
      description?: string
      required: boolean
      kind: "boolean"
      defaultValue: boolean
    }

export type InteractionFormSchemaResolution =
  | {
      supported: true
      fields: InteractionFormField[]
    }
  | {
      supported: false
      reason: string
    }

type ParsedFieldReply =
  | {
      ok: true
      value: string | string[] | boolean | number | QuestionLocationValue
    }
  | {
      ok: false
      error: string
    }

export function buildPermissionOptionInstructions(input: {
  token: string
  options: ReadonlyArray<InteractionPermissionOption>
}) {
  const options = decodeInteractionPermissionOptions(input.options)
  if (options.length === 0) return ""
  return [
    `Reply "${input.token} <number>" to choose:`,
    ...options.map((option, index) => `${index + 1}. ${option.label}`),
  ].join("\n")
}

export function parseInteractionPermissionOptionReply(
  optionsInput: ReadonlyArray<InteractionPermissionOption>,
  rawValue: string,
): ParsedPermissionOptionReply {
  const options = decodeInteractionPermissionOptions(optionsInput)
  const index = Number.parseInt(rawValue.trim(), 10)
  if (!Number.isFinite(index) || index < 1 || index > options.length) {
    return {
      ok: false,
      error: "That permission option is not available.",
    }
  }
  return {
    ok: true,
    option: options[index - 1]!,
  }
}

function optionalString(value: unknown): string | undefined {
  if (!Predicate.isString(value)) {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const questionFieldSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  kind: Schema.String,
  description: Schema.optional(Schema.String),
  optional: Schema.optional(Schema.Boolean),
  multiple: Schema.optional(Schema.Boolean),
  options: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
  ),
})
const questionSchema = Schema.Struct({
  fields: Schema.Array(questionFieldSchema),
})
const decodeQuestion = Schema.decodeUnknownOption(questionSchema)

export function resolveInteractionFormFields(
  question: InteractionSchemaValue,
): InteractionFormSchemaResolution {
  if (question === undefined || question === null) {
    return { supported: true, fields: [] }
  }
  const decoded = decodeQuestion(question)
  if (Option.isNone(decoded)) {
    return {
      supported: false,
      reason: "This question's fields could not be read.",
    }
  }

  const fields: InteractionFormField[] = []

  for (const field of decoded.value.fields) {
    const common = {
      key: field.id,
      title: optionalString(field.label) || field.id,
      description: optionalString(field.description),
      required: field.optional !== true,
    }

    if (field.kind === "choice") {
      const options = (field.options ?? []).map((option) => ({
        value: option.id,
        label: option.label,
      }))
      if (field.multiple === true) {
        fields.push({
          ...common,
          kind: "multi_enum",
          options,
          defaultValue: [],
        })
        continue
      }
      fields.push({ ...common, kind: "enum", options, defaultValue: "" })
      continue
    }

    if (field.kind === "location") {
      fields.push({ ...common, kind: "location", defaultValue: "" })
      continue
    }

    if (field.kind === "text") {
      fields.push({ ...common, kind: "text", defaultValue: "" })
      continue
    }

    return {
      supported: false,
      reason: `"${common.title}" is a ${field.kind.replaceAll("_", " ")} field, which is answered in the Outer app.`,
    }
  }

  return {
    supported: true,
    fields,
  }
}

export function buildInteractionFormPrompt(input: {
  token: string
  message: string
  field: InteractionFormField
  index: number
  total: number
}) {
  const base = [
    `Outer needs more information [${input.token}]`,
    input.message.trim(),
    "",
    `Field ${input.index + 1} of ${input.total}: ${input.field.title}`,
    input.field.description ? input.field.description : undefined,
    input.field.required ? "Required." : "Optional. Reply SKIP to leave blank.",
  ].filter(Boolean)

  if (input.field.kind === "location") {
    base.push(
      "Share a one-time location as latitude, longitude (for example 37.7749, -122.4194). You can copy coordinates from your maps app. No live tracking is requested.",
    )
  } else if (input.field.kind === "boolean") {
    base.push("Reply with yes or no.")
  } else if (input.field.kind === "enum") {
    base.push(
      `Options: ${input.field.options
        .map((option, index) => `${index + 1}. ${option.label}`)
        .join(", ")}`,
    )
  } else if (input.field.kind === "multi_enum") {
    base.push(
      `Options: ${input.field.options
        .map((option, index) => `${index + 1}. ${option.label}`)
        .join(", ")}`,
    )
    base.push("Reply with comma-separated option numbers or labels.")
  } else if (input.field.kind === "number" && input.field.integer) {
    base.push("Reply with an integer.")
  } else if (input.field.kind === "number") {
    base.push("Reply with a number.")
  } else {
    base.push("Reply with the value as text.")
  }

  base.push(`Reply format: ${input.token} <value>`)
  base.push(`Decline with: decline ${input.token}`)
  base.push(`Cancel with: cancel ${input.token}`)

  return base.join("\n")
}

function summaryValueText(value: InteractionSchemaValue): string {
  if (Predicate.isNullish(value)) return ""
  if (Predicate.isString(value) || Predicate.isNumber(value))
    return String(value)
  return JSON.stringify(value)
}

export function buildInteractionSummary(input: {
  token: string
  message: string
  fields: InteractionFormField[]
  values: InteractionSchemaRecord
}) {
  const lines = [
    `Outer request [${input.token}] is ready to submit.`,
    input.message.trim(),
    "",
    "Summary:",
    ...input.fields.map((field) => {
      const value = input.values[field.key]
      if (
        field.kind === "location" &&
        Schema.is(QuestionLocationValueSchema)(value)
      )
        return `- ${field.title}: ${value.latitude}, ${value.longitude}`
      if (Array.isArray(value)) {
        return `- ${field.title}: ${value.join(", ")}`
      }
      if (Predicate.isBoolean(value)) {
        return `- ${field.title}: ${value ? "Yes" : "No"}`
      }
      return `- ${field.title}: ${summaryValueText(value)}`
    }),
    "",
    `Submit with: submit ${input.token}`,
    `Decline with: decline ${input.token}`,
    `Cancel with: cancel ${input.token}`,
  ]

  return lines.join("\n")
}

function parseEnumValue(
  value: string,
  options: InteractionFieldOption[],
): string | undefined {
  const trimmed = value.trim()
  if (!trimmed) {
    return undefined
  }

  const index = Number.parseInt(trimmed, 10)
  if (Number.isFinite(index) && index >= 1 && index <= options.length) {
    return options[index - 1]!.value
  }

  const normalized = trimmed.toLowerCase()
  return options.find((option) => {
    return (
      option.value.toLowerCase() === normalized ||
      option.label.toLowerCase() === normalized
    )
  })?.value
}

export function parseInteractionFormReply(
  field: InteractionFormField,
  rawValue: string,
): ParsedFieldReply {
  const trimmed = rawValue.trim()

  if (!trimmed && field.required) {
    return {
      ok: false,
      error: `${field.title} is required.`,
    }
  }

  if (!trimmed) {
    if (field.kind === "multi_enum") {
      return { ok: true, value: [] }
    }
    if (field.kind === "boolean") {
      return { ok: true, value: false }
    }
    return { ok: true, value: "" }
  }

  if (!field.required && trimmed.toLowerCase() === "skip") {
    if (field.kind === "multi_enum") {
      return { ok: true, value: [] }
    }
    if (field.kind === "boolean") {
      return { ok: true, value: false }
    }
    return { ok: true, value: "" }
  }

  if (field.kind === "location") {
    const parts = trimmed.split(",").map((value) => value.trim())
    const location =
      parts.length === 2 &&
      parts.every((part) => /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(part))
        ? Schema.decodeUnknownOption(QuestionLocationValueSchema)({
            latitude: Number(parts[0]),
            longitude: Number(parts[1]),
          })
        : Option.none()
    return Option.isSome(location)
      ? { ok: true, value: location.value }
      : {
          ok: false,
          error:
            "Reply with latitude, longitude. Latitude must be -90 to 90; longitude must be -180 to 180.",
        }
  }

  if (field.kind === "boolean") {
    const normalized = trimmed.toLowerCase()
    if (normalized === "y" || normalized === "yes" || normalized === "true") {
      return { ok: true, value: true }
    }
    if (normalized === "n" || normalized === "no" || normalized === "false") {
      return { ok: true, value: false }
    }
    return {
      ok: false,
      error: `${field.title} must be yes or no.`,
    }
  }

  if (field.kind === "number") {
    const parsed = field.integer
      ? Number.parseInt(trimmed, 10)
      : Number.parseFloat(trimmed)
    if (!Number.isFinite(parsed)) {
      return {
        ok: false,
        error: `${field.title} must be a valid number.`,
      }
    }
    if (field.integer && !Number.isInteger(parsed)) {
      return {
        ok: false,
        error: `${field.title} must be an integer.`,
      }
    }
    return {
      ok: true,
      value: parsed,
    }
  }

  if (field.kind === "enum") {
    const parsed = parseEnumValue(trimmed, field.options)
    if (!parsed) {
      return {
        ok: false,
        error: `${field.title} must be one of the listed options.`,
      }
    }
    return {
      ok: true,
      value: parsed,
    }
  }

  if (field.kind === "multi_enum") {
    const segments = trimmed
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)

    if (segments.length === 0) {
      return {
        ok: true,
        value: [],
      }
    }

    const values: string[] = []
    for (const segment of segments) {
      const parsed = parseEnumValue(segment, field.options)
      if (!parsed) {
        return {
          ok: false,
          error: `${field.title} includes an unknown option: ${segment}`,
        }
      }
      if (!values.includes(parsed)) {
        values.push(parsed)
      }
    }

    return {
      ok: true,
      value: values,
    }
  }

  return {
    ok: true,
    value: trimmed,
  }
}
