import { modelsDevModelCatalog } from "@outer/authoring/model-catalog"
import { refreshedModelsDevCatalog } from "@outer/authoring/model-discovery"
import type { ModelDiscoveryContext } from "@outer/authoring/model-discovery"
import snapshot from "#openai/models.dev.json" with { type: "json" }

export const openaiModelCatalog = modelsDevModelCatalog(snapshot)
export const resolveOpenaiModelCatalog = (context: ModelDiscoveryContext) =>
  refreshedModelsDevCatalog(context, snapshot)
