import { definePlugin, modelLoginKinds } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import { anthropicModelCatalog } from "#anthropic/model-catalog"
import { CredentialProviderRegistryProtocol } from "@outer/services/protocols"
import type { CredentialProviderDescriptor } from "@outer/services/provider-auth"
import { Effect } from "effect"

const CLAUDE_CODE_CREDENTIAL_PROVIDER_ID = "claude-code"
const ANTHROPIC_API_KEY_CREDENTIAL_PROVIDER_ID = "anthropic"
const ANTHROPIC_ACCOUNT_PROVIDER_ID = "anthropic"
const ANTHROPIC_CREDENTIAL_PROVIDER_REGISTRY_ID = "anthropic-credentials"

export const anthropicModels = Provider.make({
  id: "anthropic-models",
  displayName: "Anthropic Models",
  description: "Anthropic model metadata from models.dev.",
  enabledByDefault: true,
  capabilities: [anthropicModelCatalog],
})

const claudeCodeCredentialProvider: CredentialProviderDescriptor = {
  id: CLAUDE_CODE_CREDENTIAL_PROVIDER_ID,
  accountProviderId: ANTHROPIC_ACCOUNT_PROVIDER_ID,
  providerId: CLAUDE_CODE_CREDENTIAL_PROVIDER_ID,
  listPriceProviderId: ANTHROPIC_API_KEY_CREDENTIAL_PROVIDER_ID,
  name: "Claude Code",
  description:
    "Your Claude subscription, through a setup token from Claude Code. Outer adds it to model calls at its egress, so agents never see it.",
  methods: [
    {
      type: "token",
      label: "Claude setup token",
      instructions:
        "Run `claude setup-token` in Terminal, then paste the token here.",
      billing: "subscription",
    },
  ],
}

const anthropicApiKeyCredentialProvider: CredentialProviderDescriptor = {
  id: ANTHROPIC_API_KEY_CREDENTIAL_PROVIDER_ID,
  accountProviderId: ANTHROPIC_ACCOUNT_PROVIDER_ID,
  providerId: ANTHROPIC_API_KEY_CREDENTIAL_PROVIDER_ID,
  name: "Anthropic API key",
  description:
    "Your Anthropic API key, billed to your Anthropic account. Outer adds it to model calls at its egress, so agents never see it.",
  methods: [{ type: "api_key", label: "Anthropic API key" }],
}

const anthropicCredentialProviders = [
  claudeCodeCredentialProvider,
  anthropicApiKeyCredentialProvider,
]

export const anthropicCredentialProviderRegistry = Provider.make({
  id: ANTHROPIC_CREDENTIAL_PROVIDER_REGISTRY_ID,
  displayName: "Anthropic Credentials",
  description: "Provides Claude Code sign-in and Anthropic API credentials.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [
    {
      type: "credential_provider_registry",
      protocol: CredentialProviderRegistryProtocol.ref,
      providerId: ANTHROPIC_CREDENTIAL_PROVIDER_REGISTRY_ID,
      displayName: "Anthropic Credentials",
      description:
        "Provides Claude Code sign-in and Anthropic API credentials.",
      providers: anthropicCredentialProviders,
    },
  ],
  ...CredentialProviderRegistryProtocol.provide(() => ({
    listCredentialProviders: () => Effect.succeed(anthropicCredentialProviders),
  })),
})

export default definePlugin({
  id: "anthropic",
  name: "Anthropic",
  description: "Anthropic models, API credentials and Claude Code sign-in.",
  tags: ["anthropic", "claude", "credentials", "models"],
  image: "./assets/anthropic.png",
  enabledByDefault: false,
  accounts: {
    kinds: modelLoginKinds(anthropicCredentialProviders, {
      site: () => "anthropic.com",
    }),
  },
  setup: {
    label: "Add your Claude account",
    description:
      "Claude Code and every harness that uses Anthropic's models sign in with your Claude setup token or an Anthropic API key.",
    account: "claude-code",
  },
  providers: [anthropicModels, anthropicCredentialProviderRegistry],
})
