import { anthropicRateLimit } from "@outer/plugin-helpers/model-usage"
import { anthropicMessagesUsage } from "@outer/plugin-helpers/model-usage"
import {
  AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
  type ModelEgressRoutePolicy,
  type ProcessorHarnessEgressRoute,
} from "@outer/services/model"

const CLAUDE_CODE_CREDENTIAL_PROVIDER_ID = "claude-code"
const ANTHROPIC_API_KEY_CREDENTIAL_PROVIDER_ID = "anthropic"
const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20"

const anthropicMessagesPolicy: ModelEgressRoutePolicy = {
  schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
  transports: ["http"],
  operations: ["completion"],
  requestTargets: [
    {
      operation: "completion",
      transport: "http",
      methods: ["POST"],
      path: { kind: "exact", value: "/v1/messages" },
      metering: "usage_required",
    },
    {
      operation: "completion",
      transport: "http",
      methods: ["POST"],
      path: { kind: "exact", value: "/v1/messages/count_tokens" },
      metering: "unmetered",
    },
  ],
  redirects: "deny",
  capture: { mode: "receipt_only" },
  usageExtractor: anthropicMessagesUsage,
  rateLimit: anthropicRateLimit,
}

export const claudeHarnessEgressRoutes = [
  {
    routeId: "claude-code-oauth",
    credentialProviderId: CLAUDE_CODE_CREDENTIAL_PROVIDER_ID,
    credentialKinds: ["oauth"],
    credentialPresentation: { kind: "bearer_authorization" },
    requiredHeaders: [
      { name: "anthropic-beta", listMember: ANTHROPIC_OAUTH_BETA },
    ],
    baseUrl: "https://api.anthropic.com",
    policy: anthropicMessagesPolicy,
  },
  {
    routeId: "anthropic-api-key",
    credentialProviderId: ANTHROPIC_API_KEY_CREDENTIAL_PROVIDER_ID,
    credentialKinds: ["api_key"],
    credentialPresentation: {
      kind: "api_key_header",
      headerName: "x-api-key",
    },
    baseUrl: "https://api.anthropic.com",
    policy: anthropicMessagesPolicy,
  },
] satisfies ReadonlyArray<ProcessorHarnessEgressRoute>
