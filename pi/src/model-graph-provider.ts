import {
  anthropicRateLimit,
  openAiRateLimit,
  openAiResponsesUsage,
  openAiChatUsage,
  anthropicMessagesUsage,
  googleGenerativeUsage,
} from "@outer/plugin-helpers/model-usage"
import { piModelServiceTierMappings } from "#pi/model-speed"
import {
  AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
  MODEL_PROTOCOL_ID,
  type ModelEgressRoutePolicy,
} from "@outer/services/model"
import type {
  ModelAccessProviderIdentity,
  ModelAuthMethod,
  ModelCapabilities,
  ModelGraphProviderDescriptor,
  ModelGraphSnapshot,
  ModelIdentity,
  ModelRoute,
  ModelSpeedTier,
  ModelVariant,
  NormalizedModelRoute,
  RuntimeModelGraphProviderServiceApi,
} from "@outer/services/model-graph"
import { ModelProviderProtocol } from "@outer/services/protocols"
import {
  getSupportedThinkingLevels,
  type Api as PiApi,
  type Model as PiModel,
} from "@earendil-works/pi-ai"
import { Effect, Schema } from "effect"
import { PI_MODEL_PROVIDER_ID } from "#pi/model-provider"
import {
  isSupportedPiModel,
  PI_MODEL_CREDENTIAL_PROVIDER_IDS,
} from "#pi/provider-catalog"
import { getPiModels, getPiOAuth, getPiProvider } from "#pi/pi-ai"

export const PI_MODEL_GRAPH_PROVIDER_ID = "pi-model-graph"
export const PI_MODEL_GRAPH_ID = "pi-model-graph"
export const PI_MODEL_ACCESS_PROVIDER_ID = PI_MODEL_PROVIDER_ID

function compactMetadata(input: {
  readonly source: string
  readonly api: PiApi
  readonly cost: PiModel<PiApi>["cost"]
  readonly baseUrl: string
  readonly speedTierMappings: ReturnType<typeof piModelServiceTierMappings>
  readonly supportedThinkingLevels?: ReturnType<
    typeof getSupportedThinkingLevels
  >
  readonly providerIds?: readonly string[]
  readonly modelProviderId?: string
  readonly credentialProviderId?: string
  readonly modelTransport?: ModelEgressRoutePolicy
}): Record<string, Schema.Json> {
  return Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
  )(JSON.stringify(input))
}

function piModelTransportPolicy(api: PiApi): ModelEgressRoutePolicy {
  const usageExtractor = (() => {
    switch (api) {
      case "openai-responses":
      case "openai-codex-responses":
        return openAiResponsesUsage
      case "openai-completions":
      case "mistral-conversations":
        return openAiChatUsage
      case "anthropic-messages":
        return anthropicMessagesUsage
      case "google-generative-ai":
        return googleGenerativeUsage
      default:
        return "none" as const
    }
  })()
  const completionPath = (() => {
    switch (api) {
      case "anthropic-messages":
        return { kind: "exact" as const, value: "/v1/messages" }
      case "openai-completions":
        return { kind: "exact" as const, value: "/chat/completions" }
      case "mistral-conversations":
        return { kind: "exact" as const, value: "/v1/chat/completions" }
      case "openai-codex-responses":
        return { kind: "exact" as const, value: "/codex/responses" }
      case "google-generative-ai":
        return { kind: "prefix" as const, value: "/models/" }
      case "google-vertex":
        return { kind: "prefix" as const, value: "/v1/projects/" }
      default:
        return { kind: "exact" as const, value: "/responses" }
    }
  })()
  const supportsWebSocket = api === "openai-codex-responses"
  return {
    schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
    transports: supportsWebSocket ? ["http", "websocket"] : ["http"],
    operations: ["completion"],
    requestTargets: [
      {
        operation: "completion",
        transport: "http",
        methods: ["POST"],
        path: completionPath,
      },
      ...(supportsWebSocket
        ? [
            {
              operation: "completion" as const,
              transport: "websocket" as const,
              methods: ["CONNECT"],
              path: completionPath,
            },
          ]
        : []),
    ],
    redirects: "deny",
    capture: { mode: "receipt_only" },
    usageExtractor,
    ...(api === "anthropic-messages"
      ? { rateLimit: anthropicRateLimit }
      : api.startsWith("openai")
        ? { rateLimit: openAiRateLimit }
        : {}),
  }
}

function piModelCapabilities(model: PiModel<PiApi>): ModelCapabilities {
  return {
    inputModalities: [...model.input],
    outputModalities: ["text"],
    toolModes: ["function_calling"],
    ...(model.reasoning ? { reasoningFormats: ["pi-thinking-levels"] } : {}),
    contextWindowTokens: model.contextWindow,
    maxOutputTokens: model.maxTokens,
  }
}

function piModelVariants(model: PiModel<PiApi>): ReadonlyArray<ModelVariant> {
  if (!model.reasoning) return []
  return getSupportedThinkingLevels(model)
    .filter((level) => level !== "off")
    .map((level) => ({ variantId: level }))
}

function piModelSpeedTiers(
  model: PiModel<PiApi>,
): ReadonlyArray<ModelSpeedTier> {
  return piModelServiceTierMappings(model.id) ? [{ speedId: "fast" }] : []
}

function piAuthMethod(providerId: string): ModelAuthMethod {
  const provider = getPiProvider(providerId)
  const oauth = provider?.auth.apiKey ? undefined : getPiOAuth(providerId)
  return oauth
    ? {
        methodId: `${providerId}:oauth`,
        kind: "oauth",
        displayName: oauth.name ?? providerId,
        required: true,
        metadata: {
          providerId,
          accountProviderId:
            providerId === "openai-codex" ? "openai" : providerId,
          source: "pi-ai-oauth",
        },
      }
    : {
        methodId: `${providerId}:api_key`,
        kind: "api_key",
        displayName: `${providerId} API key`,
        required: true,
        metadata: {
          providerId,
          source: "pi-ai-provider",
        },
      }
}

type PiCatalogEntry = {
  readonly model: PiModel<PiApi>
  readonly providerIds: ReadonlyArray<string>
}

function collectPiCatalogEntries(): ReadonlyArray<PiCatalogEntry> {
  const byModelId = new Map<
    string,
    { model: PiModel<PiApi>; providerIds: string[] }
  >()
  for (const providerId of PI_MODEL_CREDENTIAL_PROVIDER_IDS) {
    for (const model of getPiModels(providerId)) {
      if (!isSupportedPiModel(model)) continue
      const entry = byModelId.get(model.id)
      if (entry) {
        entry.providerIds.push(providerId)
        continue
      }
      byModelId.set(model.id, { model, providerIds: [providerId] })
    }
  }
  return [...byModelId.values()].map((entry) => ({
    model: entry.model,
    providerIds: [...entry.providerIds].sort(),
  }))
}

function piModelIdentity(entry: PiCatalogEntry): ModelIdentity {
  const supportedThinkingLevels = entry.model.reasoning
    ? getSupportedThinkingLevels(entry.model)
    : []
  const variants = piModelVariants(entry.model)
  const speedTiers = piModelSpeedTiers(entry.model)
  const identity: ModelIdentity = {
    modelId: entry.model.id,
    displayName: entry.model.name,
    capabilities: piModelCapabilities(entry.model),
    metadata: compactMetadata({
      source: "pi-ai",
      providerIds: entry.providerIds,
      api: entry.model.api,
      cost: { ...entry.model.cost },
      baseUrl: entry.model.baseUrl,
      speedTierMappings: piModelServiceTierMappings(entry.model.id),
      supportedThinkingLevels:
        supportedThinkingLevels.length > 0
          ? supportedThinkingLevels
          : undefined,
    }),
  }
  if (variants.length > 0) Object.assign(identity, { variants })
  if (speedTiers.length > 0) Object.assign(identity, { speedTiers })
  return identity
}

function piModelRoute(input: {
  readonly providerId: string
  readonly model: PiModel<PiApi>
}): ModelRoute {
  const supportedThinkingLevels = input.model.reasoning
    ? getSupportedThinkingLevels(input.model)
    : []
  const variants = piModelVariants(input.model)
  const speedTiers = piModelSpeedTiers(input.model)
  const route: ModelRoute = {
    routeId: `${input.providerId}:${input.model.id}`,
    displayName: `${input.model.name} via ${input.providerId}`,
    modelRef: {
      kind: "model",
      modelId: input.model.id,
    },
    nativeModelId: input.model.id,
    protocols: [
      {
        protocolId: MODEL_PROTOCOL_ID,
        version: ModelProviderProtocol.version,
        endpointSemantics: ["stateless-turn"],
        metadata: {
          modelProviderId: PI_MODEL_PROVIDER_ID,
          credentialProviderId: input.providerId,
        },
      },
    ],
    authMethods: [piAuthMethod(input.providerId)],
    capabilities: piModelCapabilities(input.model),
    metadata: compactMetadata({
      source: "pi-ai",
      modelProviderId: PI_MODEL_PROVIDER_ID,
      credentialProviderId: input.providerId,
      api: input.model.api,
      cost: { ...input.model.cost },
      baseUrl: input.model.baseUrl,
      modelTransport: piModelTransportPolicy(input.model.api),
      speedTierMappings: piModelServiceTierMappings(input.model.id),
      supportedThinkingLevels:
        supportedThinkingLevels.length > 0
          ? supportedThinkingLevels
          : undefined,
    }),
  }
  if (variants.length > 0) Object.assign(route, { variants })
  if (speedTiers.length > 0) Object.assign(route, { speedTiers })
  return route
}

function piNormalizedModelRoute(input: {
  readonly providerId: string
  readonly model: PiModel<PiApi>
}): NormalizedModelRoute {
  const route = piModelRoute(input)
  const modelRouteRef = {
    kind: "model_route" as const,
    accessProviderId: PI_MODEL_ACCESS_PROVIDER_ID,
    routeId: route.routeId,
  }
  return {
    ...route,
    accessProviderId: PI_MODEL_ACCESS_PROVIDER_ID,
    modelRouteRef,
  }
}

function piAccessProvider(providerIds: ReadonlyArray<string>) {
  const authMethodsById = new Map(
    providerIds.map((providerId) => [providerId, piAuthMethod(providerId)]),
  )
  return {
    accessProviderId: PI_MODEL_ACCESS_PROVIDER_ID,
    displayName: "Pi model access",
    authMethods: [...authMethodsById.values()],
    metadata: {
      source: "pi-ai",
      modelProviderId: PI_MODEL_PROVIDER_ID,
    },
  } satisfies ModelAccessProviderIdentity
}

export function piModelGraphDescriptor(): ModelGraphProviderDescriptor {
  return {
    providerId: PI_MODEL_GRAPH_PROVIDER_ID,
    graphId: PI_MODEL_GRAPH_ID,
    displayName: "Pi Model Graph",
    description: "Enumerates pi-ai model identities and Outer model routes.",
    executorProviderId: PI_MODEL_PROVIDER_ID,
    metadata: {
      source: "pi-ai",
      modelProviderId: PI_MODEL_PROVIDER_ID,
    },
  }
}

export function piModelGraphSnapshot(): ModelGraphSnapshot {
  const providerIds = PI_MODEL_CREDENTIAL_PROVIDER_IDS
  return {
    schemaVersion: 1,
    providerId: PI_MODEL_GRAPH_PROVIDER_ID,
    graphId: PI_MODEL_GRAPH_ID,
    models: collectPiCatalogEntries().map(piModelIdentity),
    accessProviders: [piAccessProvider(providerIds)],
    routes: providerIds.flatMap((providerId) =>
      getPiModels(providerId).flatMap((model) =>
        isSupportedPiModel(model)
          ? [piNormalizedModelRoute({ providerId, model })]
          : [],
      ),
    ),
    metadata: {
      source: "pi-ai",
      modelProviderId: PI_MODEL_PROVIDER_ID,
    },
  }
}

export function createPiModelGraphProvider(): RuntimeModelGraphProviderServiceApi {
  return {
    describe: () => Effect.succeed(piModelGraphDescriptor()),
    snapshot: () => Effect.succeed(piModelGraphSnapshot()),
  }
}
