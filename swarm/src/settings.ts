import { Option, Schema } from "effect"

export const SwarmModeSchema = Schema.Literals([
  "for_you",
  "pull_only",
  "broadcast",
])
export type SwarmMode = Schema.Schema.Type<typeof SwarmModeSchema>

export const SwarmFilteringSchema = Schema.Literals(["auto", "quiet", "chatty"])
export type SwarmFiltering = Schema.Schema.Type<typeof SwarmFilteringSchema>

export const SwarmSettingsSchema = Schema.Struct({
  classifierService: Schema.optional(Schema.String),
  classifierModel: Schema.optional(Schema.String),
  mode: Schema.optional(SwarmModeSchema),
  filtering: Schema.optional(SwarmFilteringSchema),
  urgentInterrupts: Schema.optional(Schema.Boolean),
})
type SwarmSettings = Schema.Schema.Type<typeof SwarmSettingsSchema>

export type ResolvedSwarmSettings = {
  readonly classifierService: string | undefined
  readonly classifierModel: string | undefined
  readonly mode: SwarmMode
  readonly filtering: SwarmFiltering
  readonly urgentInterrupts: boolean
}

const decodeSettingsFromJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(SwarmSettingsSchema),
)

const trimmedOrUndefined = (value: string | undefined) => {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

function resolveSwarmSettings(
  parsed: SwarmSettings | undefined,
): ResolvedSwarmSettings {
  return {
    classifierService: trimmedOrUndefined(parsed?.classifierService),
    classifierModel: trimmedOrUndefined(parsed?.classifierModel),
    mode: parsed?.mode ?? "for_you",
    filtering: parsed?.filtering ?? "auto",
    urgentInterrupts: parsed?.urgentInterrupts ?? true,
  }
}

export function parseSwarmSettingsFromEnv(
  envValue: string | undefined,
): ResolvedSwarmSettings {
  if (envValue === undefined || envValue.trim().length === 0)
    return resolveSwarmSettings(undefined)
  return resolveSwarmSettings(
    Option.getOrUndefined(decodeSettingsFromJson(envValue)),
  )
}
