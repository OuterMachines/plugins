import { Provider } from "@outer/authoring/runtime"
import type { PluginAccountsDeclaration } from "@outer/gate/contracts/account-settings"
import type { PluginHostDeclarations } from "@outer/gate/contracts/plugin-host-declarations"
import { CredentialProviderRegistryProtocol } from "@outer/services/protocols"
import {
  type CredentialProviderCheckInput,
  CredentialProviderCheckRefusal,
} from "@outer/services/provider-auth"
import { Effect, Option, Schema } from "effect"
import {
  SMOLVM_CLOUD_ACCOUNT_KIND,
  SMOLVM_CLOUD_ACCOUNTS_PROVIDER_ID,
  SMOLVM_CLOUD_DEFAULT_BASE_URL,
} from "#smolvm-cloud/identity"

export const SMOLVM_CLOUD_BASE_URL_SETTING = "baseUrl"

export const SmolVmCloudUserSettingsSchema = Schema.Struct({
  baseUrl: Schema.optional(Schema.String),
})

const MeResponseSchema = Schema.Struct({
  subject: Schema.String,
  scopes: Schema.Array(Schema.String),
  tenantId: Schema.optional(Schema.NullOr(Schema.String)),
  tenantName: Schema.optional(Schema.NullOr(Schema.String)),
  tenantStatus: Schema.optional(Schema.NullOr(Schema.String)),
})

const ProblemResponseSchema = Schema.Struct({
  detail: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
})

const refused = (message: string) =>
  Effect.fail(new CredentialProviderCheckRefusal({ message }))

function normalizeSmolCloudBaseUrl(
  raw: string | undefined,
): Option.Option<string> {
  const trimmed = raw?.trim() ?? ""
  if (trimmed === "" || !URL.canParse(trimmed)) return Option.none()
  const parsed = new URL(trimmed)
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    return Option.none()
  return Option.some(parsed.toString().replace(/\/+$/u, ""))
}

export function resolveSmolCloudBaseUrl(input: {
  readonly settings?: Readonly<Record<string, Schema.Json>> | undefined
  readonly envBaseUrl?: string | undefined
}): string {
  const decoded =
    input.settings === undefined
      ? Option.none()
      : Schema.decodeUnknownOption(SmolVmCloudUserSettingsSchema)(
          input.settings,
        )
  const fromSetting = Option.isSome(decoded)
    ? normalizeSmolCloudBaseUrl(decoded.value.baseUrl)
    : Option.none()
  if (Option.isSome(fromSetting)) return fromSetting.value
  const fromEnv = normalizeSmolCloudBaseUrl(input.envBaseUrl)
  if (Option.isSome(fromEnv)) return fromEnv.value
  return SMOLVM_CLOUD_DEFAULT_BASE_URL
}

export const smolvmCloudAccountsDeclaration: PluginAccountsDeclaration = {
  kinds: [
    {
      id: SMOLVM_CLOUD_ACCOUNT_KIND,
      label: "Smol Machines API key",
      description:
        "API key for Smol Machines Cloud (smk_...). Outer keeps it in the Passwords vault and uses it to launch, branch, and tunnel to your cloud VMs.",
      type: "api_key",
      instructions:
        "Create an API key with machine:create, machine:read, machine:exec, and machine:delete permissions in your Smol Machines account, then paste it here.",
      site: "smolmachines.com",
      family: "smolmachines",
    },
  ],
}

export const smolvmCloudAccountAdapters: PluginHostDeclarations["credentialOperationAdapters"] =
  [
    {
      adapterId: "smolvm-cloud-account-check",
      targetKind: "credentialProviderRegistry",
      targetProviderId: SMOLVM_CLOUD_ACCOUNTS_PROVIDER_ID,
      subjectProviderIds: [SMOLVM_CLOUD_ACCOUNT_KIND],
      operations: ["account.check"],
      timeoutMs: 30_000,
      httpRoutes: [
        {
          subjectProviderId: SMOLVM_CLOUD_ACCOUNT_KIND,
          operation: "account.check",
          method: "GET",
          url: `${SMOLVM_CLOUD_DEFAULT_BASE_URL}/v1/me`,
          sessionAuthorization: "bearer",
        },
      ],
    },
  ]

function readCheckError(response: Response) {
  return Effect.tryPromise({
    try: () => response.text(),
    catch: () =>
      new CredentialProviderCheckRefusal({
        message: "Smol Machines could not be reached.",
      }),
  }).pipe(
    Effect.map((text) => {
      try {
        const parsed = Schema.decodeUnknownOption(ProblemResponseSchema)(
          JSON.parse(text),
        )
        if (Option.isSome(parsed)) {
          return (
            parsed.value.detail ?? parsed.value.title ?? response.statusText
          )
        }
      } catch {
        return text.trim() || response.statusText
      }
      return text.trim() || response.statusText
    }),
  )
}

function checkSmolCloudKey(input: CredentialProviderCheckInput) {
  return Effect.gen(function* () {
    const key = input.secret.trim()
    if (key === "")
      return yield* refused("Paste your Smol Machines API key to continue.")
    const init: RequestInit = {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${key}`,
      },
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }
    const response = yield* Effect.tryPromise({
      try: () => input.fetch(`${SMOLVM_CLOUD_DEFAULT_BASE_URL}/v1/me`, init),
      catch: () =>
        new CredentialProviderCheckRefusal({
          message: "Smol Machines could not be reached.",
        }),
    })
    if (!response.ok) {
      const detail = yield* readCheckError(response)
      if (response.status === 401 || response.status === 403)
        return yield* refused(
          `Smol Machines did not accept that API key: ${detail || `HTTP ${String(response.status)}`}.`,
        )
      return yield* refused(
        `Smol Machines returned HTTP ${String(response.status)}: ${detail || response.statusText}.`,
      )
    }
    const payload = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: () =>
        new CredentialProviderCheckRefusal({
          message: "Smol Machines returned an unreadable account response.",
        }),
    })
    const me = yield* Schema.decodeUnknownEffect(MeResponseSchema)(
      payload,
    ).pipe(
      Effect.mapError(
        () =>
          new CredentialProviderCheckRefusal({
            message: "Smol Machines returned an unexpected account shape.",
          }),
      ),
    )
    if (me.tenantStatus === "suspended")
      return yield* refused(
        "This Smol Machines account is suspended. Check billing or account status in Smol Machines.",
      )
    const identity = me.tenantId ?? me.subject
    const label = me.tenantName
      ? `${me.tenantName} (${me.subject})`
      : me.subject
    return { identity, label }
  })
}

export const smolvmCloudAccounts = Provider.make({
  id: SMOLVM_CLOUD_ACCOUNTS_PROVIDER_ID,
  displayName: "Smol Machines accounts",
  description: "Checks Smol Machines Cloud API keys against /v1/me.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [],
  ...CredentialProviderRegistryProtocol.provide(() => ({
    listCredentialProviders: () => Effect.succeed([]),
    checkCredential: checkSmolCloudKey,
  })),
})
