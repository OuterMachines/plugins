import { definePlugin, modelLoginKinds } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import { openCodeZenModelCatalog } from "#opencode-zen/model-catalog"
import { CredentialProviderRegistryProtocol } from "@outer/services/protocols"
import type { CredentialProviderDescriptor } from "@outer/services/provider-auth"
import { Effect } from "effect"

const OPENCODE_ZEN_CREDENTIAL_PROVIDER_ID = "opencode"
const OPENCODE_ZEN_ACCOUNT_PROVIDER_ID = "opencode"
const OPENCODE_ZEN_CREDENTIAL_PROVIDER_REGISTRY_ID = "opencode-zen-credentials"

export const openCodeZenModels = Provider.make({
  id: "opencode-zen-models",
  displayName: "OpenCode Zen Models",
  description: "OpenCode Zen model metadata from models.dev.",
  enabledByDefault: true,
  capabilities: [openCodeZenModelCatalog],
})

const openCodeZenCredentialProvider: CredentialProviderDescriptor = {
  id: OPENCODE_ZEN_CREDENTIAL_PROVIDER_ID,
  accountProviderId: OPENCODE_ZEN_ACCOUNT_PROVIDER_ID,
  providerId: OPENCODE_ZEN_CREDENTIAL_PROVIDER_ID,
  name: "OpenCode Zen",
  description:
    "Your OpenCode Zen API key, shared with every harness that uses OpenCode Zen's models.",
  methods: [
    {
      type: "api_key",
      label: "OpenCode Zen API key",
      instructions: "Create a key at opencode.ai/zen.",
    },
  ],
}

const openCodeZenCredentialProviders = [openCodeZenCredentialProvider]

export const openCodeZenCredentialProviderRegistry = Provider.make({
  id: OPENCODE_ZEN_CREDENTIAL_PROVIDER_REGISTRY_ID,
  displayName: "OpenCode Zen Credentials",
  description: "Keeps your OpenCode Zen API key in custody.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [
    {
      type: "credential_provider_registry",
      protocol: CredentialProviderRegistryProtocol.ref,
      providerId: OPENCODE_ZEN_CREDENTIAL_PROVIDER_REGISTRY_ID,
      displayName: "OpenCode Zen Credentials",
      description: "Keeps your OpenCode Zen API key in custody.",
      providers: openCodeZenCredentialProviders,
    },
  ],
  ...CredentialProviderRegistryProtocol.provide(() => ({
    listCredentialProviders: () =>
      Effect.succeed(openCodeZenCredentialProviders),
  })),
})

export default definePlugin({
  id: "opencode-zen",
  name: "OpenCode Zen",
  description: "OpenCode Zen models and your OpenCode Zen API key.",
  tags: ["opencode", "zen", "credentials", "models"],
  image: "./assets/opencode-zen.svg",
  enabledByDefault: false,
  accounts: {
    kinds: modelLoginKinds(openCodeZenCredentialProviders, {
      site: () => "opencode.ai",
    }),
  },
  providers: [openCodeZenModels, openCodeZenCredentialProviderRegistry],
})
