import { getPiModels } from "#pi/pi-ai"
import { PI_MODEL_ACCESS_PROVIDER_ID } from "#pi/model-graph-provider"
import {
  isSupportedPiModel,
  PI_MODEL_CREDENTIAL_PROVIDER_IDS,
} from "#pi/provider-catalog"
import { piModelServiceTierMappings } from "#pi/model-speed"
import {
  cachedModelDiscovery,
  discoverModelRoutes,
  modelDiscoveryCacheKey,
  type ModelDiscoveryContext,
} from "@outer/authoring/model-discovery"
import { discoverAccountModelIds } from "@outer/plugin-helpers/account-models"
import {
  ProcessorModelCatalogSchema,
  type ProcessorNativeModel,
} from "@outer/services/processor"
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai"
import { Effect } from "effect"

const PI_MODEL_DISCOVERY_VERSION = "1.10.0"

function piModelsForAccount(
  providerId: string,
  available: ReadonlyArray<string> | undefined,
): ReadonlyArray<ProcessorNativeModel> {
  const ids = available === undefined ? undefined : new Set(available)
  return getPiModels(providerId).flatMap((model) => {
    if (!isSupportedPiModel(model) || (ids && !ids.has(model.id))) return []
    return [
      {
        processorModelId: `${providerId}:${model.id}`,
        modelRef: { kind: "model" as const, modelId: model.id },
        modelRouteRef: {
          kind: "model_route" as const,
          accessProviderId: PI_MODEL_ACCESS_PROVIDER_ID,
          routeId: `${providerId}:${model.id}`,
        },
        displayName: model.name,
        capabilities: { inputModalities: model.input },
        variants: model.reasoning
          ? getSupportedThinkingLevels(model).filter((level) => level !== "off")
          : [],
        speedTiers: piModelServiceTierMappings(model.id) ? ["fast"] : [],
        metadata: {
          source: "packaged-pi",
          availabilitySource: ids
            ? "connected_account"
            : "bundled_compatibility",
          credentialProviderId: providerId,
        },
      },
    ]
  })
}

export function discoverPiModels(context: ModelDiscoveryContext) {
  return discoverModelRoutes({
    bundled: PI_MODEL_CREDENTIAL_PROVIDER_IDS.filter(
      (providerId) => !context.credentialRefs.has(providerId),
    ).flatMap((providerId) => piModelsForAccount(providerId, undefined)),
    routes: PI_MODEL_CREDENTIAL_PROVIDER_IDS.filter((providerId) =>
      context.credentialRefs.has(providerId),
    ).map((providerId) => {
      const bundled = piModelsForAccount(providerId, undefined)
      return {
        routeId: providerId,
        credentialProviderId: providerId,
        offered: bundled,
        discover: Effect.gen(function* () {
          return yield* cachedModelDiscovery({
            cacheScope: `${context.pluginId}:${context.personId}`,
            storage: context.storage?.kv,
            key: yield* modelDiscoveryCacheKey({
              kind: "pi-models.v1",
              version: PI_MODEL_DISCOVERY_VERSION,
              providerId,
              credential: context.credentialRefs.getRef(providerId),
              bundled,
            }),
            schema: ProcessorModelCatalogSchema,
            refresh: discoverAccountModelIds(
              context,
              providerId,
              PI_MODEL_DISCOVERY_VERSION,
            ).pipe(
              Effect.map((available) =>
                piModelsForAccount(providerId, available),
              ),
            ),
          })
        }),
      }
    }),
    concurrency: 4,
  })
}
