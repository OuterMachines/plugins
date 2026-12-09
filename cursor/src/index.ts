import { cursorModelEndpointAdapter } from "#cursor/model-endpoint"
import {
  CURSOR_KEYCHAIN_SIGN_IN,
  cursorCredentialProviderRegistry,
  cursorCredentialProviders,
  cursorHarnessEgressRoutes,
} from "#cursor/cursor-credentials"
import {
  CURSOR_HARNESS_ID,
  CURSOR_PLUGIN_ID,
  CURSOR_PROCESSOR_ID,
  CURSOR_RIPGREP_ENTRYPOINT,
  CURSOR_RUNTIME_PACK_ID,
  CURSOR_SDK_ENTRYPOINT,
  CURSOR_SDK_PACK_ID,
  cursorHarnessToolManifest,
  cursorRuntimePackProvision,
  cursorSdkPackProvision,
} from "#cursor/cursor-harness"
import { cursorExecutor } from "#cursor/cursor-executor"
import { CURSOR_PLACE_TOOL_NAMES } from "#cursor/cursor-file-tree"
import { EXEC_SERVER_TARGETS } from "@outer/gate/contracts/place"
import { discoverCursorModels } from "#cursor/models"
import { definePlugin, modelLoginKinds } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  ProcessorMcpToolSurfaceCapabilities,
  ProcessorProtocol,
} from "@outer/services/processor"

export {
  CURSOR_HARNESS_ID,
  CURSOR_PLUGIN_ID,
  CURSOR_PROCESSOR_ID,
  cursorHarnessToolManifest,
} from "#cursor/cursor-harness"
export {
  CURSOR_REFUSALS,
  type CursorExecutorDependencies,
  cursorExecutor,
  makeCursorExecutor,
} from "#cursor/cursor-executor"

export const cursorProvider = Provider.make({
  id: CURSOR_PROCESSOR_ID,
  displayName: "Cursor",
  description: "Runs Cursor's agent.",
  enabledByDefault: true,
  storage: [{ kind: "kv", scope: "user", namespace: "model-discovery" }],
  capabilities: [
    {
      type: "processor",
      protocol: ProcessorProtocol.ref,
      processorId: CURSOR_PROCESSOR_ID,
      trustTier: "native_agent",
      claimContract: "structured",
      modelRouteSources: ["processor_native"],
      modelDiscovery: true,
      discoverModels: discoverCursorModels,
      displayName: "Cursor",
      capabilities: {
        ...ProcessorMcpToolSurfaceCapabilities,
        compactionStopsWithItsPlace: true,
        placeHosted: {
          name: "Cursor's file and shell tools",
          tools: [...CURSOR_PLACE_TOOL_NAMES],
          targets: EXEC_SERVER_TARGETS,
          needs: ["commands", "task_folders"],
        },
      },
      harnessId: CURSOR_HARNESS_ID,
      modelEndpointAdapters: [
        {
          id: cursorModelEndpointAdapter.id,
          version: cursorModelEndpointAdapter.version,
        },
      ],
      harnessToolManifest: cursorHarnessToolManifest,
      harnessEgressRoutes: cursorHarnessEgressRoutes,
      setup: {
        presence: [
          { kind: "application", bundleName: "Cursor.app" },
          { kind: "executable", name: "cursor-agent" },
        ],
        signIn: CURSOR_KEYCHAIN_SIGN_IN,
      },
    },
  ],
  processors: [cursorExecutor],
})

export default definePlugin({
  scriptedModelAdapters: [
    {
      id: "cursor.agent",
      module: "dist/scripted-model.mjs",
      exportName: "cursorScriptedModelAdapter",
    },
  ],
  credentialHttpAdapters: [
    {
      adapterId: "outer.cursor.model-discovery.v1",
      credentialProviderIds: ["cursor"],
      routes: [
        {
          scheme: "https",
          hostname: "api.cursor.com",
          port: 443,
          methods: ["GET"],
          pathPrefix: "/v1/models",
          credentialLocations: ["authorization_header"],
        },
      ],
    },
  ],
  id: CURSOR_PLUGIN_ID,
  accounts: {
    kinds: modelLoginKinds(cursorCredentialProviders, {
      site: () => "cursor.com",
    }),
  },
  name: "Cursor",
  description: "Runs Cursor's agent.",
  tags: ["cursor", "coding", "processors"],
  credentialOperationAdapters: [
    {
      adapterId: "outer.cursor.browser-sign-in.v1",
      httpRoutes: [
        {
          subjectProviderId: "cursor",
          operation: "oauth.login",
          method: "POST",
          url: "https://api2.cursor.sh/auth/poll",
        },
        {
          subjectProviderId: "cursor",
          operation: "oauth.login",
          method: "POST",
          url: "https://api2.cursor.sh/aiserver.v1.DashboardService/CreateUserApiKey",
          sessionAuthorization: "bearer",
        },
        {
          subjectProviderId: "cursor",
          operation: "oauth.login",
          method: "POST",
          url: "https://api2.cursor.sh/aiserver.v1.DashboardService/GetMe",
          sessionAuthorization: "bearer",
        },
      ],
      targetKind: "credentialProviderRegistry",
      targetProviderId: "cursor-credentials",
      subjectProviderIds: ["cursor"],
      operations: ["oauth.login"],
      timeoutMs: 960000,
    },
  ],
  image: "./assets/cursor.svg",
  enabledByDefault: false,
  runtimePacks: [
    {
      packId: CURSOR_RUNTIME_PACK_ID,
      versionRange: `^${cursorRuntimePackProvision.version}`,
      entrypoint: CURSOR_RIPGREP_ENTRYPOINT,
    },
    {
      packId: CURSOR_SDK_PACK_ID,
      versionRange: `^${cursorSdkPackProvision.version}`,
      entrypoint: CURSOR_SDK_ENTRYPOINT,
      environment: {
        harness: true,
        homeIsolation: {
          names: ["CURSOR_DATA_DIR"],
          privateDirectories: [".cursor"],
        },
      },
    },
  ],
  runtimePackProvisions: [cursorRuntimePackProvision, cursorSdkPackProvision],
  runtimePackPackageVersionLocks: [
    {
      packId: CURSOR_RUNTIME_PACK_ID,
      packageName: "@cursor/sdk",
    },
    {
      packId: CURSOR_SDK_PACK_ID,
      packageName: "@cursor/sdk",
    },
  ],
  providers: [cursorProvider, cursorCredentialProviderRegistry],
})
