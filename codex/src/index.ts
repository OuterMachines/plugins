import { codexCredentialFileFormat } from "#codex/account-import"
import { openAiModelEndpointAdapter } from "@outer/plugin-helpers/model-endpoint"
import { CODEX_PATCH_TOOL, codexHarnessToolManifest } from "#codex/native-tools"
import { discoverCodexModels } from "#codex/models"
import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  ProcessorDynamicToolSurfaceCapabilities,
  ProcessorProtocol,
} from "@outer/services/processor"
import {
  placeTargetsOfProvision,
  runtimePackProvisionFingerprint,
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"
import {
  CODEX_APPS_OPTION,
  CODEX_IMAGES_OPTION,
  CODEX_SEARCH_OPTION,
  CODEX_PLUGIN_ID,
  CODEX_PROCESSOR_ID,
} from "#codex/config"
import {
  CODEX_CHILD_ENVIRONMENT_NAMES,
  CODEX_CONNECTORS_TOKEN_ENVIRONMENT_NAME,
} from "#codex/codex-environment"
import { codexExecutor } from "#codex/codex-executor"
import {
  CODEX_CHATGPT_CREDENTIAL_PROVIDER_ID,
  codexHarnessEgressRoutes,
} from "#codex/harness-egress"
import { CODEX_VM_SETUP_ENTRYPOINT_PATH, codexVmSetup } from "#codex/vm-setup"
import { runtimePackNpmPins } from "#codex/runtime-pack-pins"
import {
  CODEX_HARNESS_ID,
  CODEX_PINNED_VERSION,
  CODEX_VERSION_REQUIREMENT,
} from "#codex/version-policy"

const CODEX_NPM_TARBALL_ORIGIN = "https://registry.npmjs.org"
const CODEX_RUNTIME_PACK_ID = "openai.codex"
const CODEX_GUEST_VENDOR_TARGETS = {
  arm64: "aarch64-unknown-linux-musl",
  x64: "x86_64-unknown-linux-musl",
} as const

const codexPackageMembers = [
  { archivePath: "bin/codex", path: "bin/codex", executable: true },
  {
    archivePath: "bin/codex-code-mode-host",
    path: "bin/codex-code-mode-host",
    executable: true,
  },
  {
    archivePath: "codex-resources/bwrap",
    path: "codex-resources/bwrap",
    executable: true,
  },
  {
    archivePath: "codex-package.json",
    path: "codex-package.json",
    executable: false,
  },
] as const

const codexRipgrepMember = {
  archivePath: "codex-path/rg",
  path: "codex-path/rg",
  executable: true,
} as const

const codexGuestAssetUrlTemplate = (npmPlatform: string) =>
  `${CODEX_NPM_TARBALL_ORIGIN}/@openai%2Fcodex/-/codex-{version}-${npmPlatform}.tgz`

const codexGuestMembers = [...codexPackageMembers, codexRipgrepMember]

function codexPinnedTarget(input: {
  readonly platform: "linux" | "darwin"
  readonly architecture: "arm64" | "x64"
  readonly compatibilityTier: "musl" | "native" | "baseline"
  readonly npmPlatform: keyof typeof runtimePackNpmPins.platforms
  readonly vendorTarget: string
}) {
  const pinned = runtimePackNpmPins.platforms[input.npmPlatform]
  return {
    target: {
      platform: input.platform,
      architecture: input.architecture,
      compatibilityTier: input.compatibilityTier,
    },
    source: {
      kind: "npm-package" as const,
      packageName: pinned.packageName,
      version: pinned.version,
      integrity: pinned.integrity,
      tarballSha256: pinned.tarballSha256,
      bytes: pinned.bytes,
    },
    files: pinned.files,
    entrypoints: [
      {
        name: "codex",
        path: `vendor/${input.vendorTarget}/bin/codex`,
        kind: "executable" as const,
      },
    ],
    totalBytes: pinned.totalBytes,
  }
}

export { codexAmbientEnvironment } from "#codex/codex-environment"
export { defaultCodexProcessorDependencies } from "#codex/codex-harness"
export { makeCodexExecutor } from "#codex/codex-executor"
export {
  CODEX_WEB_SEARCH_TOOL,
  codexHarnessToolManifest,
} from "#codex/native-tools"
export {
  CODEX_HARNESS_ID,
  CODEX_PINNED_VERSION,
  CODEX_VERSION_FLOOR,
} from "#codex/version-policy"

export const codexRuntimePackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: CODEX_RUNTIME_PACK_ID,
    version: CODEX_PINNED_VERSION,
    provider: { providerId: CODEX_PLUGIN_ID },
    managedTargets: [
      codexPinnedTarget({
        platform: "linux",
        architecture: "arm64",
        compatibilityTier: "musl",
        npmPlatform: "linux-arm64",
        vendorTarget: "aarch64-unknown-linux-musl",
      }),
      codexPinnedTarget({
        platform: "linux",
        architecture: "x64",
        compatibilityTier: "musl",
        npmPlatform: "linux-x64",
        vendorTarget: "x86_64-unknown-linux-musl",
      }),
      codexPinnedTarget({
        platform: "linux",
        architecture: "arm64",
        compatibilityTier: "native",
        npmPlatform: "linux-arm64",
        vendorTarget: CODEX_GUEST_VENDOR_TARGETS.arm64,
      }),
      codexPinnedTarget({
        platform: "linux",
        architecture: "x64",
        compatibilityTier: "native",
        npmPlatform: "linux-x64",
        vendorTarget: CODEX_GUEST_VENDOR_TARGETS.x64,
      }),
      codexPinnedTarget({
        platform: "darwin",
        architecture: "arm64",
        compatibilityTier: "native",
        npmPlatform: "darwin-arm64",
        vendorTarget: "aarch64-apple-darwin",
      }),
      codexPinnedTarget({
        platform: "darwin",
        architecture: "x64",
        compatibilityTier: "native",
        npmPlatform: "darwin-x64",
        vendorTarget: "x86_64-apple-darwin",
      }),
      codexPinnedTarget({
        platform: "darwin",
        architecture: "x64",
        compatibilityTier: "baseline",
        npmPlatform: "darwin-x64",
        vendorTarget: "x86_64-apple-darwin",
      }),
    ],
    ambientWitnesses: [],
    manualRemediation: {
      responsibleParty: "user",
      summary: "Outer downloads the Codex release this plugin pins.",
      instructions: `Allow Outer to download Codex ${CODEX_PINNED_VERSION} for this computer, then recheck Runtime Pack convergence. Outer never runs a separately installed Codex.`,
      documentationUrl: "https://github.com/openai/codex",
    },
    dependencies: [],
    revoked: false,
  }),
)

export const codexService = Provider.make({
  id: CODEX_PLUGIN_ID,
  storage: [{ kind: "kv", scope: "user", namespace: "model-discovery" }],
  displayName: "Codex",
  description: "Runs the Codex agent.",
  enabledByDefault: true,
  capabilities: [
    {
      type: "processor",
      protocol: ProcessorProtocol.ref,
      processorId: CODEX_PROCESSOR_ID,
      trustTier: "native_agent",
      claimContract: "structured",
      modelRouteSources: ["processor_native"],
      modelDiscovery: true,
      discoverModels: discoverCodexModels,
      displayName: "Codex",
      capabilities: {
        ...ProcessorDynamicToolSurfaceCapabilities,
        placeHosted: {
          name: "Codex's apply_patch",
          tools: [CODEX_PATCH_TOOL],
          targets: placeTargetsOfProvision(
            codexRuntimePackProvision.managedTargets.map(
              (managed) => managed.target,
            ),
          ),
          needs: ["commands", "task_folders"],
          runtimePack: codexRuntimePackProvision.packId,
        },
      },
      harnessId: CODEX_HARNESS_ID,
      modelEndpointAdapters: [openAiModelEndpointAdapter].map(
        ({ id, version }) => ({ id, version }),
      ),
      harnessToolManifest: codexHarnessToolManifest(
        runtimePackProvisionFingerprint(codexRuntimePackProvision),
      ),
      harnessEgressRoutes: codexHarnessEgressRoutes,
      setup: {
        presence: [
          { kind: "executable", name: "codex" },
          { kind: "application", bundleName: "Codex.app" },
          {
            kind: "file",
            location: {
              homeDirectory: ".codex",
              directoryEnvironmentVariable: "CODEX_HOME",
              relativePath: "auth.json",
            },
          },
          {
            kind: "file",
            location: {
              homeDirectory: ".codex",
              directoryEnvironmentVariable: "CODEX_HOME",
              relativePath: "config.toml",
            },
          },
        ],
        signIn: {
          kind: "file",
          location: {
            homeDirectory: ".codex",
            directoryEnvironmentVariable: "CODEX_HOME",
            relativePath: "auth.json",
          },
          method: "ChatGPT sign-in",
        },
        accountImport: {
          source: "codex",
          label: "Codex sign-in",
          location: {
            homeDirectory: ".codex",
            directoryEnvironmentVariable: "CODEX_HOME",
            relativePath: "auth.json",
          },
          format: codexCredentialFileFormat,
          oauthExpiryRequired: false,
          credentialTypes: { api_key: "api_key", oauth: "oauth" },
          excludedOAuthProviderIds: [],
        },
        options: [
          {
            id: CODEX_APPS_OPTION,
            label: "Use app integrations",
            description:
              "Lets Codex use the apps and connectors on this agent's ChatGPT sign-in, such as Gmail.",
            signIn: CODEX_CHATGPT_CREDENTIAL_PROVIDER_ID,
            defaultOn: false,
          },
          {
            id: CODEX_SEARCH_OPTION,
            label: "Use hosted web search",
            description:
              "Allow the selected OpenAI model to search the web through its provider when this Task permits web access.",
            defaultOn: false,
          },
          {
            id: CODEX_IMAGES_OPTION,
            label: "Generate images",
            description:
              "Allow the selected ChatGPT model to create images when this Task permits image generation.",
            signIn: CODEX_CHATGPT_CREDENTIAL_PROVIDER_ID,
            defaultOn: false,
          },
        ],
      },
    },
  ],
  processors: [codexExecutor],
})

export default definePlugin({
  credentialHttpAdapters: [
    {
      adapterId: "outer.codex.model-discovery.v1",
      credentialProviderIds: ["openai-codex", "openai"],
      routes: [
        {
          scheme: "https",
          hostname: "chatgpt.com",
          port: 443,
          methods: ["GET"],
          pathPrefix: "/backend-api/codex/models",
          credentialLocations: ["authorization_header"],
        },
        {
          scheme: "https",
          hostname: "api.openai.com",
          port: 443,
          methods: ["GET"],
          pathPrefix: "/v1/models",
          credentialLocations: ["authorization_header"],
        },
      ],
    },
  ],
  id: CODEX_PLUGIN_ID,
  name: "Codex Agent",
  requiresPlugins: ["openai"],
  description: "Runs the Codex agent.",
  tags: ["codex", "coding", "processors"],
  image: "./assets/openai.png",
  enabledByDefault: false,
  runtimePacks: [
    {
      packId: "openai.codex",
      versionRange: CODEX_VERSION_REQUIREMENT,
      entrypoint: "codex",
      inPlaces: true,
      environment: {
        homeIsolation: {
          names: ["CODEX_HOME"],
          privateDirectories: [".codex"],
        },
        harness: true,
        names: [...CODEX_CHILD_ENVIRONMENT_NAMES],
        credentialPlaceholders: [
          "CODEX_API_KEY",
          "OPENAI_API_KEY",
          CODEX_CONNECTORS_TOKEN_ENVIRONMENT_NAME,
        ],
      },
    },
  ],
  runtimePackProvisions: [codexRuntimePackProvision],
  vmSetup: codexVmSetup({
    packId: CODEX_RUNTIME_PACK_ID,
    assetUrlTemplates: {
      arm64: codexGuestAssetUrlTemplate("linux-arm64"),
      x64: codexGuestAssetUrlTemplate("linux-x64"),
    },
    archiveRoots: {
      arm64: `package/vendor/${CODEX_GUEST_VENDOR_TARGETS.arm64}`,
      x64: `package/vendor/${CODEX_GUEST_VENDOR_TARGETS.x64}`,
    },
    entrypointPath: CODEX_VM_SETUP_ENTRYPOINT_PATH,
    members: codexGuestMembers,
  }),
  providers: [codexService],
})
