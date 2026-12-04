import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  EVIDENCE_SEARCH_RANK_RESPONSE_SCHEMA_VERSION,
  EvidenceSearchProtocol,
  type RuntimeEvidenceSearchProviderServiceApi,
} from "@outer/services/evidence-search"
import { Effect } from "effect"
import { rankCandidates } from "#search-ranking/ranking"

const PROVIDER_ID = "local-ranking"
const PROVIDER_DISPLAY_NAME = "Local Search Ranking"
const PROVIDER_DESCRIPTION =
  "Ranks search results by keyword match and recency, with no model and no stored index."

export const searchRanking: RuntimeEvidenceSearchProviderServiceApi = {
  rank: (input) =>
    Effect.succeed({
      schemaVersion: EVIDENCE_SEARCH_RANK_RESPONSE_SCHEMA_VERSION,
      ranked: rankCandidates(input),
    }),
}

const searchRankingService = Provider.make({
  providerId: PROVIDER_ID,
  displayName: PROVIDER_DISPLAY_NAME,
  description: PROVIDER_DESCRIPTION,
  enabledByDefault: true,
  scope: "user",
  capabilities: [
    {
      type: "evidence_search_provider",
      providerId: PROVIDER_ID,
      displayName: PROVIDER_DISPLAY_NAME,
      serviceId: PROVIDER_ID,
      description: PROVIDER_DESCRIPTION,
      protocol: EvidenceSearchProtocol.ref,
    },
  ],
  resolveState() {
    return { available: true }
  },
  ...EvidenceSearchProtocol.provide(searchRanking),
})

export const searchRankingPlugin = definePlugin({
  id: "search-ranking",
  displayName: "Search Ranking",
  description:
    "Ranks search over the Journal and Task state by keyword match and recency.",
  image: "./assets/icon.png",
  enabledByDefault: true,
  providers: [searchRankingService],
})

export default searchRankingPlugin
