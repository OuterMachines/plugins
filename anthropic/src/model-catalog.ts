import { modelsDevModelCatalog } from "@outer/authoring/model-catalog"
import { refreshedModelsDevCatalog } from "@outer/authoring/model-discovery"
import type { ModelDiscoveryContext } from "@outer/authoring/model-discovery"
import snapshot from "#anthropic/models.dev.json" with { type: "json" }

export const anthropicModelCatalog = modelsDevModelCatalog(snapshot)
export const resolveAnthropicModelCatalog = (context: ModelDiscoveryContext) =>
  refreshedModelsDevCatalog(context, snapshot)
