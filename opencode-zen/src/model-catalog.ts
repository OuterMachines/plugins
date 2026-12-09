import { modelsDevModelCatalog } from "@outer/authoring/model-catalog"
import { refreshedModelsDevCatalog } from "@outer/authoring/model-discovery"
import type { ModelDiscoveryContext } from "@outer/authoring/model-discovery"
import snapshot from "#opencode-zen/models.dev.json" with { type: "json" }

export const openCodeZenModelCatalog = modelsDevModelCatalog(snapshot)
export const resolveOpenCodeZenModelCatalog = (
  context: ModelDiscoveryContext,
) => refreshedModelsDevCatalog(context, snapshot)
