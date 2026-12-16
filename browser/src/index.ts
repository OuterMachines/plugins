import { definePlugin, Provider } from "@outer/authoring/plugin"
import {
  BROWSER_PLUGIN_ID,
  PLAYWRIGHT_PACK_ID,
  browserRuntimePacks,
  headlessShellPackProvision,
  playwrightPackProvision,
} from "#browser/runtime-packs"
import { browserToolDescriptors } from "#browser/tool-specs"
import { browserVmSetup } from "#browser/vm-setup"

export const BROWSER_SERVER_ID = "browser"

const macServer = { entry: "src/mcp-server.ts" } as const
const linuxServer = { entry: "src/linux-mcp-server.ts" } as const

export default definePlugin({
  id: BROWSER_PLUGIN_ID,
  displayName: "Browser",
  description:
    "A headless browser for agents, in the Task's own place. Each Task gets its own cookies and storage, shared by its tabs and Attempts.",
  image: "./assets/chrome.svg",
  enabledByDefault: true,
  runtimePacks: browserRuntimePacks,
  runtimePackProvisions: [playwrightPackProvision, headlessShellPackProvision],
  runtimePackPackageVersionLocks: [
    { packId: PLAYWRIGHT_PACK_ID, packageName: "playwright-core" },
  ],
  providers: [
    Provider.make({
      id: "browser",
      displayName: "Browser",
      description:
        "Open, read and drive web pages in the Task's own headless browser.",
      enabledByDefault: true,
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: BROWSER_SERVER_ID,
          name: "Browser",
          transport: "stdio",
          targets: {
            "darwin-arm64": macServer,
            "darwin-x64": macServer,
            "linux-arm64-glibc": linuxServer,
            "linux-x64-glibc": linuxServer,
          },
          tools: browserToolDescriptors.map((tool) =>
            tool.name === "browser_snapshot"
              ? {
                  ...tool,
                  execution: {
                    mode: "pinned",
                    residency: "fleet",
                    network: "inherit",
                    effects: "read_only",
                    retry: "idempotent",
                  },
                }
              : tool,
          ),
          handles: {
            scope: "place",
            kind: "browser_tab",
            argument: "tabId",
            list: "browser_status",
            sharing: "exclusive",
            inherit: "none",
            releaseOn: "task_end",
          },
          review: "reuse",
          typing: [
            {
              tool: "browser_type",
              element: "ref",
              page: { tool: "browser_snapshot", from: ["tabId"] },
            },
          ],
        },
      ],
    }),
  ],
  vmSetup: browserVmSetup,
})
