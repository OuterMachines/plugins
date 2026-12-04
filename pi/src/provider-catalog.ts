import type { CredentialProviderDescriptor } from "@outer/services/provider-auth"
import type { Api, Model } from "@earendil-works/pi-ai"
import { Option, Schema } from "effect"
import { getPiModels, getPiProvider, getPiProviders } from "#pi/pi-ai"

const AuthorizedPiModelApiSchema = Schema.Literals([
  "anthropic-messages",
  "azure-openai-responses",
  "google-generative-ai",
  "google-vertex",
  "mistral-conversations",
  "openai-codex-responses",
  "openai-completions",
  "openai-responses",
])

export const isAuthorizedPiModelApi = Schema.is(AuthorizedPiModelApiSchema)

const decodeBaseUrl = Schema.decodeUnknownOption(Schema.URLFromString)

export function isSupportedPiModel(model: Model<Api>): boolean {
  if (!isAuthorizedPiModelApi(model.api) || /[{}]/u.test(model.baseUrl))
    return false
  const base = decodeBaseUrl(model.baseUrl)
  return (
    Option.isSome(base) &&
    (base.value.protocol === "https:" || base.value.protocol === "http:") &&
    !base.value.username &&
    !base.value.password &&
    !base.value.search &&
    !base.value.hash
  )
}

const DedicatedCredentialProviderSchema = Schema.Literals([
  "anthropic",
  "openai",
  "openai-codex",
])
const hasDedicatedCredentialProvider = Schema.is(
  DedicatedCredentialProviderSchema,
)

export const PI_MODEL_CREDENTIAL_PROVIDER_IDS = getPiProviders().filter(
  (providerId) =>
    (getPiProvider(providerId)?.auth.apiKey !== undefined ||
      hasDedicatedCredentialProvider(providerId)) &&
    getPiModels(providerId).some(isSupportedPiModel),
)

const PI_ACCOUNT_FAMILIES = new Map([["google", "gemini"]])

const LIST_PRICE_PROVIDER_IDS = new Map([
  ["fireworks", "fireworks-ai"],
  ["kimi-coding", "kimi-code-plan-cn"],
  ["qwen-token-plan", "alibaba-token-plan"],
  ["qwen-token-plan-cn", "alibaba-token-plan-cn"],
  ["qwen-token-plan-individual", "alibaba-token-plan"],
  ["together", "togetherai"],
  ["vercel-ai-gateway", "vercel"],
  ["zai-coding-cn", "zhipuai-coding-plan"],
])

export const PI_CREDENTIAL_PROVIDERS: ReadonlyArray<CredentialProviderDescriptor> =
  PI_MODEL_CREDENTIAL_PROVIDER_IDS.flatMap((providerId) => {
    const provider = getPiProvider(providerId)
    if (!provider?.auth.apiKey || hasDedicatedCredentialProvider(providerId))
      return []
    const descriptor: CredentialProviderDescriptor = {
      id: providerId,
      accountProviderId: PI_ACCOUNT_FAMILIES.get(providerId) ?? providerId,
      providerId,
      name: provider.name,
      description: `${provider.name} credentials for Pi model routes.`,
      methods: [{ type: "api_key", label: provider.auth.apiKey.name }],
      metadata: { source: "pi-ai-provider", modelProviderId: "pi-model" },
    }
    const listPriceProviderId = LIST_PRICE_PROVIDER_IDS.get(providerId)
    return listPriceProviderId === undefined
      ? [descriptor]
      : [{ ...descriptor, listPriceProviderId }]
  })

export function piCredentialSite(descriptor: CredentialProviderDescriptor) {
  for (const model of getPiModels(descriptor.id)) {
    const base = decodeBaseUrl(model.baseUrl)
    if (isSupportedPiModel(model) && Option.isSome(base))
      return base.value.hostname
  }
  return "pi.dev"
}

export const PI_REGISTRY_CREDENTIAL_PROVIDER_IDS = PI_CREDENTIAL_PROVIDERS.map(
  (provider) => provider.id,
)
