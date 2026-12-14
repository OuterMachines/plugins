import {
  anthropicRateLimit,
  openAiRateLimit,
} from "@outer/plugin-helpers/model-usage"
import {
  openAiResponsesUsage,
  openAiChatUsage,
  anthropicMessagesUsage,
  googleGenerativeUsage,
} from "@outer/plugin-helpers/model-usage"
import {
  AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
  type ModelEgressRoutePolicy,
  type ModelEgressUsageExtractor,
  type ProcessorHarnessEgressRoute,
} from "@outer/services/model"

export const OPENCODE_CHATGPT_ROUTE_ID = "chatgpt"
export const OPENCODE_OPENAI_API_KEY_ROUTE_ID = "openai-api-key"
export const OPENCODE_CLAUDE_CODE_ROUTE_ID = "claude-code"
export const OPENCODE_ANTHROPIC_API_KEY_ROUTE_ID = "anthropic-api-key"
export const OPENCODE_ZEN_CHAT_ROUTE_ID = "zen-chat"
export const OPENCODE_ZEN_RESPONSES_ROUTE_ID = "zen-responses"
export const OPENCODE_ZEN_MESSAGES_ROUTE_ID = "zen-messages"
export const OPENCODE_ZEN_GEMINI_ROUTE_ID = "zen-gemini"
const OPENCODE_ZEN_CREDENTIAL_PROVIDER_ID = "opencode"
const OPENCODE_ZEN_BASE_URL = "https://opencode.ai/zen/v1"
const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20"

function openaiResponsesPolicy(
  pathPrefix: `/${string}/` | "/",
): ModelEgressRoutePolicy {
  return {
    schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
    transports: ["http"],
    operations: ["completion"],
    requestTargets: [
      {
        operation: "completion",
        transport: "http",
        methods: ["POST"],
        path: { kind: "prefix", value: pathPrefix },
        metering: "usage_required",
      },
    ],
    redirects: "deny",
    capture: { mode: "receipt_only" },
    usageExtractor: openAiResponsesUsage,
    rateLimit: openAiRateLimit,
  }
}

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

function zenPolicy(
  path: ModelEgressRoutePolicy["requestTargets"][number]["path"],
  usageExtractor: ModelEgressUsageExtractor,
): ModelEgressRoutePolicy {
  return {
    schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
    transports: ["http"],
    operations: ["completion"],
    requestTargets: [
      {
        operation: "completion",
        transport: "http",
        methods: ["POST"],
        path,
        metering: "usage_required",
      },
    ],
    redirects: "deny",
    capture: { mode: "receipt_only" },
    usageExtractor,
  }
}

export const openCodeHarnessEgressRoutes = [
  {
    routeId: OPENCODE_CHATGPT_ROUTE_ID,
    credentialProviderId: "openai-codex",
    credentialKinds: ["oauth"],
    credentialPresentation: { kind: "bearer_authorization" },
    baseUrl: "https://chatgpt.com/backend-api",
    policy: openaiResponsesPolicy("/codex/"),
  },
  {
    routeId: OPENCODE_OPENAI_API_KEY_ROUTE_ID,
    credentialProviderId: "openai",
    credentialKinds: ["api_key"],
    credentialPresentation: { kind: "bearer_authorization" },
    baseUrl: "https://api.openai.com/v1",
    policy: openaiResponsesPolicy("/"),
  },
  {
    routeId: OPENCODE_CLAUDE_CODE_ROUTE_ID,
    credentialProviderId: "claude-code",
    credentialKinds: ["oauth"],
    credentialPresentation: { kind: "bearer_authorization" },
    requiredHeaders: [
      { name: "anthropic-beta", listMember: ANTHROPIC_OAUTH_BETA },
    ],
    baseUrl: "https://api.anthropic.com",
    policy: anthropicMessagesPolicy,
  },
  {
    routeId: OPENCODE_ANTHROPIC_API_KEY_ROUTE_ID,
    credentialProviderId: "anthropic",
    credentialKinds: ["api_key"],
    credentialPresentation: {
      kind: "api_key_header",
      headerName: "x-api-key",
    },
    baseUrl: "https://api.anthropic.com",
    policy: anthropicMessagesPolicy,
  },
  {
    routeId: OPENCODE_ZEN_CHAT_ROUTE_ID,
    credentialProviderId: OPENCODE_ZEN_CREDENTIAL_PROVIDER_ID,
    credentialKinds: ["api_key"],
    credentialPresentation: { kind: "bearer_authorization" },
    baseUrl: OPENCODE_ZEN_BASE_URL,
    policy: zenPolicy(
      { kind: "exact", value: "/chat/completions" },
      openAiChatUsage,
    ),
  },
  {
    routeId: OPENCODE_ZEN_RESPONSES_ROUTE_ID,
    credentialProviderId: OPENCODE_ZEN_CREDENTIAL_PROVIDER_ID,
    credentialKinds: ["api_key"],
    credentialPresentation: { kind: "bearer_authorization" },
    baseUrl: OPENCODE_ZEN_BASE_URL,
    policy: zenPolicy(
      { kind: "exact", value: "/responses" },
      openAiResponsesUsage,
    ),
  },
  {
    routeId: OPENCODE_ZEN_MESSAGES_ROUTE_ID,
    credentialProviderId: OPENCODE_ZEN_CREDENTIAL_PROVIDER_ID,
    credentialKinds: ["api_key"],
    credentialPresentation: { kind: "api_key_header", headerName: "x-api-key" },
    baseUrl: OPENCODE_ZEN_BASE_URL,
    policy: zenPolicy(
      { kind: "exact", value: "/messages" },
      anthropicMessagesUsage,
    ),
  },
  {
    routeId: OPENCODE_ZEN_GEMINI_ROUTE_ID,
    credentialProviderId: OPENCODE_ZEN_CREDENTIAL_PROVIDER_ID,
    credentialKinds: ["api_key"],
    credentialPresentation: {
      kind: "api_key_header",
      headerName: "x-goog-api-key",
    },
    baseUrl: OPENCODE_ZEN_BASE_URL,
    policy: zenPolicy(
      { kind: "prefix", value: "/models/" },
      googleGenerativeUsage,
    ),
  },
] satisfies ReadonlyArray<ProcessorHarnessEgressRoute>
