import { discoverPiModels } from "#pi/models"
import { accountModelAdapters } from "@outer/plugin-helpers/account-models"
import { piHarnessToolManifest } from "#pi/pi-native-tools"
import { definePlugin, modelLoginKinds } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  ProcessorNativeMaterializedCapabilities,
  ProcessorProtocol,
} from "@outer/services/processor"
import {
  CredentialProviderRegistryProtocol,
  ModelGraphProviderProtocol,
  ModelProviderProtocol,
} from "@outer/services/protocols"
import { Effect, Predicate, Schema } from "effect"
import { piExecutor } from "#pi/pi-executor"
import { PI_PLACE_TOOL_NAMES } from "#pi/pi-places"
import { EXEC_SERVER_TARGETS } from "@outer/gate/contracts/place"
import {
  PI_CODEMODE_TOOL,
  PI_CODING_AGENT_ADAPTER_ID,
} from "#pi/pi-native-tools"
import {
  createPiModelGraphProvider,
  PI_MODEL_GRAPH_ID,
  PI_MODEL_GRAPH_PROVIDER_ID,
} from "#pi/model-graph-provider"
import {
  createPiModelProvider,
  PI_MODEL_CREDENTIAL_PROVIDER_IDS,
  PI_MODEL_PROVIDER_ID,
} from "#pi/model-provider"
import {
  PI_CREDENTIAL_PROVIDERS,
  PI_REGISTRY_CREDENTIAL_PROVIDER_IDS,
  piCredentialSite,
} from "#pi/provider-catalog"
import { getPiOAuth, piAuthInteraction } from "#pi/pi-ai"
import type {
  CredentialProviderOAuthLoginInput,
  CredentialProviderOAuthRefreshInput,
} from "@outer/services/provider-auth"
import { PROVIDER_CREDENTIALS_JSON_FORMAT } from "@outer/gate/contracts/processor-setup"

export { PI_REGISTRY_CREDENTIAL_PROVIDER_IDS } from "#pi/provider-catalog"

export { piExecutor } from "#pi/pi-executor"
export {
  PI_CODING_AGENT_ADAPTER_ID,
  PI_CODING_AGENT_VERSION,
} from "#pi/pi-native-tools"
export {
  createPiModelGraphProvider,
  PI_MODEL_ACCESS_PROVIDER_ID,
  PI_MODEL_GRAPH_ID,
  PI_MODEL_GRAPH_PROVIDER_ID,
  piModelGraphDescriptor,
  piModelGraphSnapshot,
} from "#pi/model-graph-provider"
export { createPiModelProvider, PI_MODEL_PROVIDER_ID } from "#pi/model-provider"

export const PI_PLUGIN_ID = "pi"
export const PI_PROVIDER_ID = "pi"
export const PI_CREDENTIAL_PROVIDER_REGISTRY_ID = "pi-credentials"

function credentialProviderIdFromUnknown(value: string): string | null {
  return Schema.is(Schema.Literals(PI_REGISTRY_CREDENTIAL_PROVIDER_IDS))(value)
    ? value
    : null
}

function createPiCredentialProviderRegistry() {
  return {
    listCredentialProviders: () => Effect.succeed(PI_CREDENTIAL_PROVIDERS),
    loginCredentialProviderOAuth: (input: CredentialProviderOAuthLoginInput) =>
      Effect.gen(function* () {
        if (!Predicate.isFunction(input.fetch))
          return yield* Effect.fail(
            new Error("OAuth requires an enrolled host transport."),
          )
        const providerId = credentialProviderIdFromUnknown(input.providerId)
        if (!providerId) {
          return yield* Effect.fail(
            new Error(
              `Unsupported Pi credential provider "${input.providerId}".`,
            ),
          )
        }
        const oauth = getPiOAuth(providerId)
        if (!oauth) {
          return yield* Effect.fail(
            new Error(
              `Pi credential provider "${providerId}" does not support OAuth.`,
            ),
          )
        }
        return yield* Effect.tryPromise({
          try: () =>
            oauth.login({
              ...piAuthInteraction(input.callbacks),
              signal: input.callbacks.signal ?? new AbortController().signal,
              fetch: input.fetch,
            }),
          catch: (error) => error,
        })
      }).pipe(Effect.orDie),
    refreshCredentialProviderOAuth: (
      input: CredentialProviderOAuthRefreshInput,
    ) =>
      Effect.gen(function* () {
        if (!Predicate.isFunction(input.fetch))
          return yield* Effect.fail(
            new Error("OAuth requires an enrolled host transport."),
          )
        const providerId = credentialProviderIdFromUnknown(input.providerId)
        if (!providerId) {
          return yield* Effect.fail(
            new Error(
              `Unsupported Pi credential provider "${input.providerId}".`,
            ),
          )
        }
        const oauth = getPiOAuth(providerId)
        if (!oauth) {
          return yield* Effect.fail(
            new Error(
              `Pi credential provider "${providerId}" does not support OAuth refresh.`,
            ),
          )
        }
        return yield* Effect.tryPromise({
          try: () =>
            oauth.refresh(
              {
                ...input.credentials,
                type: "oauth",
              },
              input.signal ?? new AbortController().signal,
              input.fetch,
            ),
          catch: (error) => error,
        })
      }).pipe(Effect.orDie),
  }
}

export const piProvider = Provider.make({
  id: PI_PROVIDER_ID,
  displayName: "Pi",
  description: "Provides Outer's Pi processor.",
  enabledByDefault: true,
  storage: [{ kind: "kv", scope: "user", namespace: "model-discovery" }],
  capabilities: [
    {
      type: "processor",
      protocol: ProcessorProtocol.ref,
      processorId: PI_PROVIDER_ID,
      trustTier: "internal",
      claimContract: "structured",
      modelRouteSources: ["model_graph_provider"],
      modelDiscovery: true,
      modelDiscoveryCredentialProviderIds: [
        ...PI_MODEL_CREDENTIAL_PROVIDER_IDS,
      ],
      discoverModels: discoverPiModels,
      displayName: "Pi",
      capabilities: {
        ...ProcessorNativeMaterializedCapabilities,
        ownCodeMode: true,
        compactionStopsWithItsPlace: true,
        codeModeTool: PI_CODEMODE_TOOL,
        placeHosted: {
          name: "Pi's file and shell tools",
          tools: [...PI_PLACE_TOOL_NAMES],
          targets: EXEC_SERVER_TARGETS,
          needs: ["commands", "task_folders"],
        },
      },
      requiredConfinementClass: "kernel_confined",
      harnessId: PI_CODING_AGENT_ADAPTER_ID,
      harnessToolManifest: piHarnessToolManifest,
      setup: {
        presence: [{ kind: "executable", name: "pi" }],
        accountImport: {
          source: "pi",
          label: "Pi accounts",
          location: {
            homeDirectory: ".pi/agent",
            directoryEnvironmentVariable: "PI_CODING_AGENT_DIR",
            relativePath: "auth.json",
          },
          format: PROVIDER_CREDENTIALS_JSON_FORMAT,
          credentialTypes: { api_key: "api_key", oauth: "oauth" },
          excludedOAuthProviderIds: ["anthropic"],
          providerMappings: [
            {
              sourceProviderId: "openai-codex",
              credentialType: "oauth",
              providerId: "openai-codex",
              accountProviderId: "openai",
              methodId: "oauth",
            },
          ],
        },
      },
    },
  ],
  processors: [piExecutor],
})

export const piModelGraphProvider = Provider.make({
  id: PI_MODEL_GRAPH_PROVIDER_ID,
  displayName: "Pi Model Graph",
  description: "Enumerates pi-ai models and Outer model routes.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [
    {
      type: "model_graph_provider",
      protocol: ModelGraphProviderProtocol.ref,
      providerId: PI_MODEL_GRAPH_PROVIDER_ID,
      graphId: PI_MODEL_GRAPH_ID,
      executorProviderId: PI_MODEL_PROVIDER_ID,
      displayName: "Pi Model Graph",
      description: "Enumerates pi-ai models and Outer model routes.",
    },
  ],
  ...ModelGraphProviderProtocol.provide(createPiModelGraphProvider),
})

export const piModelProvider = Provider.make({
  id: PI_MODEL_PROVIDER_ID,
  displayName: "Pi Model Provider",
  description: "Provides stateless outer.model turns through pi-ai.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [
    {
      type: "model_provider",
      protocol: ModelProviderProtocol.ref,
      providerId: PI_MODEL_PROVIDER_ID,
      displayName: "Pi Model Provider",
      description: "Runs single-turn model requests through pi-ai.",
      library: "@earendil-works/pi-ai",
      credentialProviderIds: [...PI_MODEL_CREDENTIAL_PROVIDER_IDS],
    },
  ],
  ...ModelProviderProtocol.provide(createPiModelProvider),
})

export const piCredentialProviderRegistry = Provider.make({
  id: PI_CREDENTIAL_PROVIDER_REGISTRY_ID,
  displayName: "Pi Credentials",
  description: "Enumerates Pi credential providers for model and service auth.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [
    {
      type: "credential_provider_registry",
      protocol: CredentialProviderRegistryProtocol.ref,
      providerId: PI_CREDENTIAL_PROVIDER_REGISTRY_ID,
      displayName: "Pi Credentials",
      description:
        "Enumerates Pi credential providers for model and service auth.",
      providers: [...PI_CREDENTIAL_PROVIDERS],
    },
  ],
  ...CredentialProviderRegistryProtocol.provide(
    createPiCredentialProviderRegistry,
  ),
})

export default definePlugin({
  prepare: {
    assets: [
      {
        kind: "copy",
        fromPackage: "@earendil-works/pi-codemode",
        path: "quickjs-wasi/quickjs.wasm",
        target: "quickjs.wasm",
        resolve: true,
        when: ['(import.meta.dir + "/quickjs.wasm")'],
        moduleLookup: "quickjs-wasi/quickjs.wasm",
      },
      {
        kind: "bundle",
        fromPackage: "@earendil-works/pi-codemode",
        path: "dist/runtime/worker.js",
        target: "worker.js",
        when: ['(import.meta.dir + "/quickjs.wasm")'],
      },
      {
        kind: "copy",
        fromPackage: "@silvia-odwyer/photon-node",
        path: "photon_rs_bg.wasm",
        target: "photon_rs_bg.wasm",
        when: ['"photon_rs_bg.wasm"'],
      },
      {
        kind: "directory",
        fromPackage: "typescript",
        path: "lib",
        target: ".",
        when: ['"typesMap.json"', '"diagnosticMessages.generated.json"'],
        include: [
          "lib.*.d.ts",
          "typesMap.json",
          "diagnosticMessages.generated.json",
        ],
      },
    ],
  },
  credentialHttpAdapters: accountModelAdapters("pi"),
  accounts: {
    kinds: modelLoginKinds(PI_CREDENTIAL_PROVIDERS, { site: piCredentialSite }),
  },
  id: PI_PLUGIN_ID,
  name: "Pi",
  displayName: "Pi",
  description: "Provides Outer's Pi processor.",
  tags: ["pi", "processors"],
  image: "./assets/pi.svg",
  enabledByDefault: false,
  providers: [
    piProvider,
    piModelGraphProvider,
    piModelProvider,
    piCredentialProviderRegistry,
  ],
})
