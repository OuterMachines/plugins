import {
  anthropicModelEndpointAdapter,
  openAiModelEndpointAdapter,
} from "@outer/plugin-helpers/model-endpoint"
import {
  OPENCODE_CLAUDE_ENTRYPOINT,
  OPENCODE_CLAUDE_PACK_ID,
  OPENCODE_HARNESS_ID,
  OPENCODE_PLUGIN_ID,
  OPENCODE_PROCESSOR_ID,
  OPENCODE_RIPGREP_ENTRYPOINT,
  OPENCODE_RIPGREP_PACK_ID,
  OPENCODE_RUNTIME_PACK_ENTRYPOINT,
  OPENCODE_RUNTIME_PACK_ID,
} from "#opencode/config"
import {
  OPENCODE_CLAUDE_PACKAGE_NAME,
  openCodeClaudePackProvision,
} from "#opencode/claude-pack"
import { openCodeHarnessEgressRoutes } from "#opencode/harness-egress"
import { openCodeHarnessToolManifest } from "#opencode/native-tools"
import {
  OPENCODE_CHILD_ENVIRONMENT_NAMES,
  OPENCODE_CHILD_FIXED_ENVIRONMENT,
} from "#opencode/opencode-environment"
import { openCodeExecutor } from "#opencode/opencode-executor"
import {
  OPENCODE_WORKSPACE_METHODS,
  openCodePlaceToolServerSpec,
} from "#opencode/opencode-places"
import { discoverOpenCodeModels } from "#opencode/models"
import { accountModelAdapters } from "@outer/plugin-helpers/account-models"
import {
  OPENCODE_CLI_PACKAGE_NAME,
  OPENCODE_PINNED_VERSION,
  openCodeRuntimePackProvision,
} from "#opencode/runtime-pack-provision"
import { OPENCODE_VERSION_REQUIREMENT } from "#opencode/version-policy"
import {
  OPENCODE_RIPGREP_PACKAGE_NAME,
  OPENCODE_RIPGREP_VERSION,
  openCodeRipgrepPackProvision,
} from "#opencode/ripgrep-pack"
import { openCodeVmSetup } from "#opencode/vm-setup"
import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  ProcessorDynamicToolSurfaceCapabilities,
  ProcessorProtocol,
} from "@outer/services/processor"
import {
  placeTargetsOfProvision,
  runtimePackProvisionFingerprint,
} from "@outer/services/runtime-executable"
import {
  PROVIDER_CREDENTIALS_JSON_FORMAT,
  INTEGRATION_CREDENTIALS_SQLITE_FORMAT,
} from "@outer/gate/contracts/processor-setup"

export {
  OPENCODE_HARNESS_ID,
  OPENCODE_PLUGIN_ID,
  OPENCODE_PROCESSOR_ID,
} from "#opencode/config"
export { openCodeHarnessToolManifest } from "#opencode/native-tools"
export {
  makeOpenCodeExecutor,
  openCodeExecutor,
} from "#opencode/opencode-executor"
export { openCodeRuntimePackProvision } from "#opencode/runtime-pack-provision"

export const openCodeProvider = Provider.make({
  id: OPENCODE_PROCESSOR_ID,
  displayName: "OpenCode",
  description: "Runs OpenCode.",
  enabledByDefault: true,
  storage: [{ kind: "kv", scope: "user", namespace: "model-discovery" }],
  capabilities: [
    {
      type: "processor",
      protocol: ProcessorProtocol.ref,
      processorId: OPENCODE_PROCESSOR_ID,
      trustTier: "native_agent",
      claimContract: "structured",
      modelRouteSources: ["processor_native"],
      modelDiscovery: true,
      modelDiscoveryCredentialProviderIds: [
        "openai-codex",
        "openai",
        "claude-code",
        "anthropic",
        "opencode",
      ],
      discoverModels: discoverOpenCodeModels,
      displayName: "OpenCode",
      description:
        "Runs OpenCode with Outer programs and Place-backed workspace tools.",
      capabilities: {
        ...ProcessorDynamicToolSurfaceCapabilities,
        placeHosted: {
          name: "OpenCode's workspace tools",
          tools: Object.values(OPENCODE_WORKSPACE_METHODS),
          targets: placeTargetsOfProvision(
            openCodeRuntimePackProvision.managedTargets.map(
              (managed) => managed.target,
            ),
          ),
          needs: ["commands", "task_folders"],
          runtimePack: openCodeRuntimePackProvision.packId,
        },
        placeToolServer: openCodePlaceToolServerSpec(),
      },
      harnessId: OPENCODE_HARNESS_ID,
      modelEndpointAdapters: [
        anthropicModelEndpointAdapter,
        openAiModelEndpointAdapter,
      ].map(({ id, version }) => ({ id, version })),
      localHttpServer: true,
      harnessToolManifest: openCodeHarnessToolManifest({
        version: OPENCODE_PINNED_VERSION,
        runtimePackDigest: runtimePackProvisionFingerprint(
          openCodeRuntimePackProvision,
        ),
      }),
      harnessEgressRoutes: openCodeHarnessEgressRoutes,
      setup: {
        presence: [
          { kind: "executable", name: "opencode" },
          {
            kind: "file",
            location: {
              homeDirectory: ".opencode",
              relativePath: "bin/opencode2",
            },
          },
        ],
        accountImport: {
          source: "opencode",
          label: "OpenCode accounts",
          location: {
            homeDirectory: ".local/share",
            directoryEnvironmentVariable: "XDG_DATA_HOME",
            relativePath: "opencode/auth.json",
          },
          format: PROVIDER_CREDENTIALS_JSON_FORMAT,
          credentialTypes: { api: "api_key", key: "api_key", oauth: "oauth" },
          database: {
            location: {
              homeDirectory: ".local/share",
              directoryEnvironmentVariable: "XDG_DATA_HOME",
              relativePath: "opencode/opencode.db",
            },
            format: INTEGRATION_CREDENTIALS_SQLITE_FORMAT,
            additionalToFile: true,
          },
          excludedOAuthProviderIds: ["anthropic"],
          providerMappings: [
            {
              sourceProviderId: "openai",
              sourceMethodIds: ["chatgpt-browser", "chatgpt-headless"],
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
  processors: [openCodeExecutor],
})

export default definePlugin({
  credentialHttpAdapters: accountModelAdapters("opencode"),
  id: OPENCODE_PLUGIN_ID,
  name: "OpenCode",
  displayName: "OpenCode",
  description: "Runs OpenCode.",
  tags: ["opencode", "coding", "processors"],
  image: "./assets/opencode.svg",
  enabledByDefault: false,
  requiresPlugins: ["opencode-zen"],
  runtimePacks: [
    {
      packId: OPENCODE_RUNTIME_PACK_ID,
      versionRange: OPENCODE_VERSION_REQUIREMENT,
      entrypoint: OPENCODE_RUNTIME_PACK_ENTRYPOINT,
      inPlaces: true,
      environment: {
        harness: true,
        homeIsolation: {
          names: [
            "OPENCODE_CONFIG_DIR",
            "OPENCODE_CONFIG",
            "CLAUDE_CONFIG_DIR",
          ],
          privateDirectories: [".opencode", ".claude"],
        },
        names: [...OPENCODE_CHILD_ENVIRONMENT_NAMES],
        fixed: { ...OPENCODE_CHILD_FIXED_ENVIRONMENT },
        credentialPlaceholders: ["CLAUDE_CODE_OAUTH_TOKEN"],
      },
    },
    {
      packId: OPENCODE_RIPGREP_PACK_ID,
      versionRange: `^${OPENCODE_RIPGREP_VERSION}`,
      entrypoint: OPENCODE_RIPGREP_ENTRYPOINT,
      inPlaces: true,
    },
    {
      packId: OPENCODE_CLAUDE_PACK_ID,
      versionRange: "^0.3.0",
      entrypoint: OPENCODE_CLAUDE_ENTRYPOINT,
      inPlaces: true,
      environment: {
        homeIsolation: {
          names: ["CLAUDE_CONFIG_DIR"],
          privateDirectories: [".claude"],
        },
        names: ["CLAUDE_CONFIG_DIR"],
        fixed: {
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        },
      },
    },
  ],
  runtimePackProvisions: [
    openCodeRuntimePackProvision,
    openCodeRipgrepPackProvision,
    openCodeClaudePackProvision,
  ],
  runtimePackPackageVersionLocks: [
    {
      packId: OPENCODE_RUNTIME_PACK_ID,
      packageName: OPENCODE_CLI_PACKAGE_NAME,
    },
    {
      packId: OPENCODE_RIPGREP_PACK_ID,
      packageName: OPENCODE_RIPGREP_PACKAGE_NAME,
    },
    {
      packId: OPENCODE_CLAUDE_PACK_ID,
      packageName: OPENCODE_CLAUDE_PACKAGE_NAME,
    },
  ],
  vmSetup: openCodeVmSetup,
  providers: [openCodeProvider],
})
