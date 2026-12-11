import { Effect, Option, Schema } from "effect"

export const HEX_DEFAULT_MODEL = "parakeet_unified_en"

export const HEX_MODELS = [
  {
    modelId: HEX_DEFAULT_MODEL,
    displayName: "Parakeet English",
    settingKey: "parakeetEnglish",
    size: "730 MB",
  },
  {
    modelId: "parakeet_v3",
    displayName: "Parakeet v3 (25 languages)",
    settingKey: "parakeetV3",
    size: "740 MB",
  },
  {
    modelId: "whisper_large_v3_turbo",
    displayName: "Whisper Large v3 Turbo",
    settingKey: "whisperTurbo",
    size: "890 MB",
  },
] as const

export type HexModelId = (typeof HEX_MODELS)[number]["modelId"]

const HexModelIdSchema = Schema.Literals(
  HEX_MODELS.map((model) => model.modelId),
)

const KEPT_BY_DEFAULT = {
  parakeetEnglish: true,
  parakeetV3: false,
  whisperTurbo: false,
} as const

const keepByDefault = (keep: boolean) =>
  Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(keep)))

export const HexSettingsSchema = Schema.Struct({
  parakeetEnglish: keepByDefault(KEPT_BY_DEFAULT.parakeetEnglish),
  parakeetV3: keepByDefault(KEPT_BY_DEFAULT.parakeetV3),
  whisperTurbo: keepByDefault(KEPT_BY_DEFAULT.whisperTurbo),
  activeModel: HexModelIdSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed(HEX_DEFAULT_MODEL)),
  ),
})

export type HexSettings = Schema.Schema.Type<typeof HexSettingsSchema>

export const hexSettingsForm = {
  fields: [
    ...HEX_MODELS.map((model) => ({
      type: "switch" as const,
      key: model.settingKey,
      label: `${model.displayName} (${model.size})`,
      description: `Keep Hex's ${model.displayName} model on each computer set up for Hex. It downloads on each one.`,
      defaultValue: KEPT_BY_DEFAULT[model.settingKey],
    })),
    {
      type: "select" as const,
      key: "activeModel",
      label: "Active model",
      description:
        "The model dictation uses, unless a Space picks another installed one.",
      options: HEX_MODELS.map((model) => ({
        label: model.displayName,
        value: model.modelId,
      })),
      defaultValue: HEX_DEFAULT_MODEL,
    },
  ],
}

export function hexSettings(value: unknown): HexSettings {
  return Option.getOrElse(
    Schema.decodeUnknownOption(HexSettingsSchema)(value ?? {}),
    () => Schema.decodeUnknownSync(HexSettingsSchema)({}),
  )
}

export function hexModelName(modelId: string) {
  return (
    HEX_MODELS.find((model) => model.modelId === modelId)?.displayName ??
    modelId
  )
}

export function wantedHexModels(
  settings: HexSettings,
): ReadonlyArray<HexModelId> {
  const models = HEX_MODELS.filter((model) => settings[model.settingKey]).map(
    (model) => model.modelId,
  )
  return models.includes(settings.activeModel)
    ? models
    : [settings.activeModel, ...models]
}

export function isHexModel(modelId: string | undefined): modelId is HexModelId {
  return HEX_MODELS.some((model) => model.modelId === modelId)
}
