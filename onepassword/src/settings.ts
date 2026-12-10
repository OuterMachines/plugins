import { Effect, Option, Schema } from "effect"

const defaultString = (fallback: string) =>
  Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(fallback)))

const defaultBoolean = (fallback: boolean) =>
  Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(fallback)))

export const OnePasswordSettingsSchema = Schema.Struct({
  vaults: defaultString(""),
  tags: defaultString(""),
  account: defaultString(""),
  defaultWriteVault: defaultString(""),
  allowWrite: defaultBoolean(true),
  requireApproval: defaultBoolean(false),
  opPath: defaultString("op"),
})

export type OnePasswordSettings = Schema.Schema.Type<
  typeof OnePasswordSettingsSchema
>

export const onePasswordSettingsForm = {
  fields: [
    {
      type: "text" as const,
      key: "vaults",
      label: "Vaults",
      description:
        "Comma-separated 1Password vault names or IDs this Space can reach (for example, Outer). Leave empty to expose no items.",
      placeholder: "Outer",
      defaultValue: "",
    },
    {
      type: "text" as const,
      key: "tags",
      label: "Tag filter (optional)",
      description:
        "When set, only items carrying at least one of these comma-separated tags are exposed to this Space.",
      placeholder: "outer-agent",
      defaultValue: "",
    },
    {
      type: "text" as const,
      key: "account",
      label: "Account (optional)",
      description:
        "1Password account shorthand, sign-in address or ID passed to op --account.",
      placeholder: "my.1password.com",
      defaultValue: "",
    },
    {
      type: "text" as const,
      key: "defaultWriteVault",
      label: "Write vault (optional)",
      description:
        "1Password vault where new passwords saved from this Space are written. Defaults to the first vault listed above.",
      placeholder: "Outer",
      defaultValue: "",
    },
    {
      type: "switch" as const,
      key: "allowWrite",
      label: "Allow saving new passwords",
      description:
        "Let save_password and password requests write back into the configured 1Password vault.",
      defaultValue: true,
    },
    {
      type: "switch" as const,
      key: "requireApproval",
      label: "Ask before each use",
      description:
        "Require your approval card (and Touch ID on Mac Desktop) every time an agent uses or fills an item from this 1Password source.",
      defaultValue: false,
    },
    {
      type: "text" as const,
      key: "opPath",
      label: "1Password CLI path",
      description:
        "Path to the 1Password CLI executable. Leave as op to use PATH.",
      placeholder: "op",
      defaultValue: "op",
    },
  ],
}

export function onePasswordSettings(value: unknown): OnePasswordSettings {
  return Option.getOrElse(
    Schema.decodeUnknownOption(OnePasswordSettingsSchema)(value ?? {}),
    () => Schema.decodeUnknownSync(OnePasswordSettingsSchema)({}),
  )
}

export function splitCsv(value: string): ReadonlyArray<string> {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

export function configuredVaults(
  settings: OnePasswordSettings,
): ReadonlyArray<string> {
  return splitCsv(settings.vaults)
}

export function configuredWriteVault(
  settings: OnePasswordSettings,
): string | undefined {
  const explicit = settings.defaultWriteVault.trim()
  if (explicit.length > 0) return explicit
  return configuredVaults(settings)[0]
}
