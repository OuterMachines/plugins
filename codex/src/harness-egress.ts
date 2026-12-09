import { openAiRateLimit } from "@outer/plugin-helpers/model-usage"
import { openAiResponsesUsage } from "@outer/plugin-helpers/model-usage"
import {
  AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
  type ModelEgressRequestTargetRule,
  type ModelEgressRoutePolicy,
  type ProcessorHarnessEgressRoute,
} from "@outer/services/model"
import { CODEX_APPS_OPTION } from "#codex/config"

function codexRoutePolicy(
  pathPrefix: `/${string}/` | "/",
  more: ReadonlyArray<ModelEgressRequestTargetRule> = [],
): ModelEgressRoutePolicy {
  const requestTargets: ReadonlyArray<ModelEgressRequestTargetRule> = [
    ...more,
    {
      operation: "completion",
      transport: "http",
      methods: ["POST"],
      path: { kind: "prefix", value: pathPrefix },
      metering: "usage_required",
    },
    {
      operation: "completion",
      transport: "http",
      methods: ["GET"],
      path: { kind: "prefix", value: pathPrefix },
      metering: "unmetered",
    },
  ]
  return {
    schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
    transports: ["http"],
    operations: ["completion"],
    requestTargets,
    redirects: "deny",
    capture: { mode: "receipt_only" },
    usageExtractor: openAiResponsesUsage,
    rateLimit: openAiRateLimit,
  }
}

export const CODEX_CHATGPT_ROUTE_ID = "chatgpt"
export const CODEX_OPENAI_API_KEY_ROUTE_ID = "openai-api-key"
export const CODEX_CHATGPT_CREDENTIAL_PROVIDER_ID = "openai-codex"
const CODEX_APPS_MCP_PATH = "/ps/mcp"

export const codexHarnessEgressRoutes = [
  {
    routeId: CODEX_CHATGPT_ROUTE_ID,
    credentialProviderId: CODEX_CHATGPT_CREDENTIAL_PROVIDER_ID,
    credentialKinds: ["oauth"],
    credentialPresentation: { kind: "bearer_authorization" },
    baseUrl: "https://chatgpt.com/backend-api",
    policy: codexRoutePolicy("/codex/", [
      {
        operation: "completion",
        transport: "http",
        methods: ["POST", "GET", "DELETE"],
        path: { kind: "exact", value: CODEX_APPS_MCP_PATH },
        metering: "unmetered",
        option: CODEX_APPS_OPTION,
      },
    ]),
  },
  {
    routeId: CODEX_OPENAI_API_KEY_ROUTE_ID,
    credentialProviderId: "openai",
    credentialKinds: ["api_key"],
    credentialPresentation: { kind: "bearer_authorization" },
    baseUrl: "https://api.openai.com/v1",
    policy: codexRoutePolicy("/"),
  },
] satisfies ReadonlyArray<ProcessorHarnessEgressRoute>
