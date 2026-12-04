import { cursorAgentUsage } from "#cursor/model-usage"
import { Provider } from "@outer/authoring/runtime"
import {
  AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
  type ProcessorHarnessEgressRoute,
} from "@outer/services/model"
import { CredentialProviderRegistryProtocol } from "@outer/services/protocols"
import type { CredentialProviderDescriptor } from "@outer/services/provider-auth"
import { Effect } from "effect"
import { loginCursorInBrowser } from "#cursor/cursor-sign-in"

const CURSOR_CREDENTIAL_PROVIDER_ID = "cursor"
const CURSOR_CREDENTIAL_PROVIDER_REGISTRY_ID = "cursor-credentials"
const CURSOR_API_KEY_ROUTE_ID = "cursor-api-key"
const CURSOR_BACKEND_URL = "https://api2.cursor.sh"

export const cursorHarnessEgressRoutes = [
  {
    routeId: CURSOR_API_KEY_ROUTE_ID,
    credentialProviderId: CURSOR_CREDENTIAL_PROVIDER_ID,
    credentialKinds: ["oauth", "api_key"],
    credentialPresentation: {
      kind: "bearer_exchange",
      requestTarget: "/auth/exchange_user_api_key",
      responseTokenField: "accessToken",
      maximumAgeSeconds: 300,
    },
    baseUrl: CURSOR_BACKEND_URL,
    policy: {
      schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
      transports: ["http"],
      operations: ["completion"],
      requestTargets: [
        {
          operation: "completion",
          transport: "http",
          methods: ["GET"],
          path: { kind: "exact", value: "/v1/models" },
          metering: "unmetered",
        },
        ...[
          "/auth/exchange_user_api_key",
          "/agent.v1.AgentService/RunSSE",
          "/aiserver.v1.BidiService/BidiAppend",
          "/agent.v1.AgentService/GetUsableModels",
          "/agent.v1.AgentService/GetDefaultModelForCli",
          "/agent.v1.AgentService/GetAllowedModelIntents",
          "/aiserver.v1.DashboardService/GetUserPrivacyMode",
          "/aiserver.v1.DashboardService/GetTeamReposOrEmptyIfNotInTeam",
          "/aiserver.v1.DashboardService/GetTeamAdminSettingsOrEmptyIfNotInTeam",
          "/aiserver.v1.ServerConfigService/GetServerConfig",
          "/aiserver.v1.AnalyticsService/BootstrapStatsig",
        ].map((value) => ({
          operation: "completion" as const,
          transport: "http" as const,
          methods: ["POST"],
          path: { kind: "exact" as const, value },
          metering:
            value === "/agent.v1.AgentService/RunSSE"
              ? ("usage_required" as const)
              : ("unmetered" as const),
        })),
      ],
      redirects: "deny",
      capture: { mode: "receipt_only" },
      usageExtractor: cursorAgentUsage,
    },
  },
] satisfies ReadonlyArray<ProcessorHarnessEgressRoute>

const cursorCredentialProvider: CredentialProviderDescriptor = {
  id: CURSOR_CREDENTIAL_PROVIDER_ID,
  accountProviderId: CURSOR_CREDENTIAL_PROVIDER_ID,
  providerId: CURSOR_CREDENTIAL_PROVIDER_ID,
  name: "Cursor",
  description:
    "The person's Cursor sign-in or API key, held by Outer's credential broker.",
  methods: [
    {
      type: "device_code",
      label: "Cursor sign-in",
      instructions:
        "Sign in to Cursor in your browser; Outer keeps the key Cursor makes for it.",
      billing: "subscription",
    },
    {
      type: "api_key",
      label: "Cursor API key",
      instructions:
        "Create a user API key in the Cursor dashboard under Integrations, then paste it here.",
      billing: "subscription",
    },
  ],
  oauth: { name: "Cursor", usesCallbackServer: false },
}

export const cursorCredentialProviders = [cursorCredentialProvider]

export const cursorCredentialProviderRegistry = Provider.make({
  id: CURSOR_CREDENTIAL_PROVIDER_REGISTRY_ID,
  displayName: "Cursor Credentials",
  description: "Holds the person's Cursor accounts for Cursor.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [
    {
      type: "credential_provider_registry",
      protocol: CredentialProviderRegistryProtocol.ref,
      providerId: CURSOR_CREDENTIAL_PROVIDER_REGISTRY_ID,
      displayName: "Cursor Credentials",
      description: "Holds the person's Cursor accounts for Cursor.",
      providers: cursorCredentialProviders,
    },
  ],
  ...CredentialProviderRegistryProtocol.provide(() => ({
    listCredentialProviders: () => Effect.succeed(cursorCredentialProviders),
    loginCredentialProviderOAuth: loginCursorInBrowser,
  })),
})

export const CURSOR_KEYCHAIN_SIGN_IN = {
  kind: "keychain" as const,
  service: "cursor-access-token",
  account: "cursor-user",
  method: "Cursor sign-in",
}
