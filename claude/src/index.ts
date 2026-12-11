import { anthropicModelEndpointAdapter } from "@outer/plugin-helpers/model-endpoint"
import { claudeExecutor } from "#outer-plugin-claude/claude-executor"
import {
  CLAUDE_PROCESSOR_ID,
  CLAUDE_RUNTIME_PACK_CHILD_ENVIRONMENT,
} from "#outer-plugin-claude/claude-environment"
import {
  CLAUDE_CODE_HARNESS_ID,
  CLAUDE_CODE_RUNTIME_PACK_ENTRYPOINT,
  CLAUDE_CODE_RUNTIME_PACK_ID,
  claudeCodeHarnessToolManifest,
} from "#outer-plugin-claude/claude-native-tools"
import { claudeCodeRuntimePackProvision } from "#outer-plugin-claude/runtime-pack-provision"
import {
  CLAUDE_PLACE_TOOL_SERVER_SPEC,
  CLAUDE_STAND_IN_TOOLS,
} from "#outer-plugin-claude/claude-places"
import { placeTargetsOfProvision } from "@outer/services/runtime-executable"
import { claudeVmSetup } from "#outer-plugin-claude/vm-setup"
import { claudeHarnessEgressRoutes } from "#outer-plugin-claude/harness-egress"
import { discoverClaudeModels } from "#outer-plugin-claude/models"
import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  ProcessorMcpToolSurfaceCapabilities,
  ProcessorProtocol,
} from "@outer/services/processor"

export {
  CLAUDE_CODE_DEFAULT_PROCESSOR_MODEL_ID,
  type ClaudeExecutorDependencies,
  claudeExecutor,
  makeClaudeExecutor,
} from "#outer-plugin-claude/claude-executor"
export {
  CLAUDE_RUNTIME_PACK_CHILD_ENVIRONMENT,
  claudeCodeDirectories,
  claudeCodeEnvironment,
  claudeRuntimePackChildEnvironment,
  ensureClaudeCodeDirectories,
} from "#outer-plugin-claude/claude-environment"
export {
  CLAUDE_CODE_HARNESS_ID,
  CLAUDE_CODE_SUBAGENT_TOOL,
  claudeCodeHarnessToolManifest,
} from "#outer-plugin-claude/claude-native-tools"

export const CLAUDE_PLUGIN_ID = "claude"
export const CLAUDE_PROVIDER_ID = CLAUDE_PROCESSOR_ID

export const claudeProvider = Provider.make({
  id: CLAUDE_PROVIDER_ID,
  storage: [{ kind: "kv", scope: "user", namespace: "model-discovery" }],
  displayName: "Claude",
  description: "Runs the Claude agent.",
  enabledByDefault: true,
  capabilities: [
    {
      type: "processor",
      protocol: ProcessorProtocol.ref,
      processorId: CLAUDE_PROVIDER_ID,
      trustTier: "native_agent",
      claimContract: "structured",
      modelRouteSources: ["processor_native"],
      modelDiscovery: true,
      discoverModels: discoverClaudeModels,
      displayName: "Claude",
      capabilities: {
        ...ProcessorMcpToolSurfaceCapabilities,
        defersTools: true,
        promptCacheSeconds: 3600,
        placeHosted: {
          name: "Claude Code's file and shell tools",
          tools: [...CLAUDE_STAND_IN_TOOLS],
          targets: placeTargetsOfProvision(
            claudeCodeRuntimePackProvision.managedTargets.map(
              (managed) => managed.target,
            ),
          ),
          needs: ["commands", "task_folders"],
          runtimePack: CLAUDE_CODE_RUNTIME_PACK_ID,
        },
        placeToolServer: CLAUDE_PLACE_TOOL_SERVER_SPEC,
      },
      harnessId: CLAUDE_CODE_HARNESS_ID,
      modelEndpointAdapters: [anthropicModelEndpointAdapter].map(
        ({ id, version }) => ({ id, version }),
      ),
      harnessToolManifest: claudeCodeHarnessToolManifest,
      harnessEgressRoutes: claudeHarnessEgressRoutes,
      setup: {
        presence: [{ kind: "executable", name: "claude" }],
      },
    },
  ],
  processors: [claudeExecutor],
})

export default definePlugin({
  credentialHttpAdapters: [
    {
      adapterId: "outer.claude.model-discovery.v1",
      credentialProviderIds: ["anthropic"],
      routes: [
        {
          scheme: "https",
          hostname: "api.anthropic.com",
          port: 443,
          methods: ["GET"],
          pathPrefix: "/v1/models",
          credentialLocations: ["named_header"],
        },
      ],
    },
  ],
  id: CLAUDE_PLUGIN_ID,
  name: "Claude Agent",
  requiresPlugins: ["anthropic"],
  description: "Runs the Claude agent.",
  tags: ["claude", "anthropic", "coding", "processors"],
  image: "./assets/claude.svg",
  enabledByDefault: false,
  runtimePacks: [
    {
      packId: CLAUDE_CODE_RUNTIME_PACK_ID,
      versionRange: "^0.3.0",
      entrypoint: CLAUDE_CODE_RUNTIME_PACK_ENTRYPOINT,
      inPlaces: true,
      environment: { ...CLAUDE_RUNTIME_PACK_CHILD_ENVIRONMENT, harness: true },
    },
  ],
  runtimePackProvisions: [claudeCodeRuntimePackProvision],
  vmSetup: claudeVmSetup,
  runtimePackPackageVersionLocks: [
    {
      packId: CLAUDE_CODE_RUNTIME_PACK_ID,
      packageName: "@anthropic-ai/claude-agent-sdk",
    },
  ],
  providers: [claudeProvider],
})
