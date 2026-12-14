import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  cuaDriverChildEnvironment,
  resolveCuaDriverConfig,
} from "#computer-use/driver-app"
import {
  CUA_DRIVER_BUNDLE_IDENTIFIER,
  CUA_DRIVER_ENTRYPOINT,
  CUA_DRIVER_PACK_ID,
  CUA_DRIVER_VERSION,
  CUA_DRIVER_VERSION_RANGE,
  cuaDriverRuntimePackProvision,
} from "#computer-use/driver-pack"
import {
  COMPUTER_USE_PLUGIN_ID,
  CUA_CHECK_PERMISSIONS_TOOL,
  CUA_DRIVER_PERMISSIONS,
  CUA_DRIVER_SERVER_ID,
  CUA_REQUEST_PERMISSIONS_TOOL,
} from "#computer-use/driver-socket"
import { computerUseVmSetup } from "#computer-use/vm-setup"
import { VM_DESKTOP_PLUGIN_ID } from "@outer/plugin-vm-desktop/guest"

export { COMPUTER_USE_PLUGIN_ID, CUA_DRIVER_SERVER_ID }

const cuaDriverServer = { entry: "src/mcp-server.ts" } as const
const linuxDriverServer = { entry: "src/linux-mcp-server.ts" } as const

export const cuaDriverPermissions = {
  application: {
    bundleIdentifier: CUA_DRIVER_BUNDLE_IDENTIFIER,
    displayName: "Cua Driver",
  },
  permissions: CUA_DRIVER_PERMISSIONS.map((permission) => permission.id),
  probe: { tool: CUA_CHECK_PERMISSIONS_TOOL, arguments: { prompt: false } },
  grant: { tool: CUA_REQUEST_PERMISSIONS_TOOL, arguments: {} },
} as const

export const computerUseProvider = Provider.make({
  id: "computer-use",
  displayName: "Cua Computer Use",
  description:
    "Sees and operates the apps on this Mac through Cua's signed driver, and the desktop of a Linux computer or of the Space's Linux VM through Cua's Linux driver.",
  capabilities: [
    {
      type: "managed_mcp_server",
      serverId: CUA_DRIVER_SERVER_ID,
      name: "Cua Computer Use",
      transport: "stdio",
      targets: {
        "darwin-arm64": cuaDriverServer,
        "darwin-x64": cuaDriverServer,
        "linux-arm64-glibc": linuxDriverServer,
        "linux-x64-glibc": linuxDriverServer,
      },
      needs: ["screen"],
      toolsFrom: { program: "cua-driver", version: CUA_DRIVER_VERSION },
      setup: { permissions: cuaDriverPermissions },
      review: "reuse",
      typing: [
        {
          tool: "browser_type",
          element: "ref",
          page: {
            tool: "get_browser_state",
            from: ["session", "target_id", "tab_id"],
            arguments: { snapshot_format: "dom_refs_v1" },
          },
        },
      ],
    },
  ],
  resolveConfig: resolveCuaDriverConfig,
})

export default definePlugin({
  id: COMPUTER_USE_PLUGIN_ID,
  name: "Cua Computer Use",
  displayName: "Cua Computer Use",
  description:
    "Computer use as one MCP server in the Space's tool list: on this Mac through Cua's signed driver, and through Cua's Linux driver on a Linux computer's own desktop or on a desktop of the Space's Linux VM, with Chrome.",
  image: "./assets/cua.svg",
  tags: ["computer-use", "automation", "mcp"],
  enabledByDefault: false,
  requiresPlugins: [VM_DESKTOP_PLUGIN_ID],
  promptSections: {
    window: {
      content:
        "For Cua clicks and scrolls at window coordinates, first call `get_window_state` and take coordinates from that window's screenshot. Reuse the same `session`, `pid` and `window_id` for the action and read the window again to verify movement. On `screenshot_context_missing`, refresh the target window's screenshot before retrying.",
      place: {
        targets: [
          "darwin-arm64",
          "darwin-x64",
          "linux-arm64-glibc",
          "linux-x64-glibc",
        ],
        needs: ["screen"],
      },
    },
  },
  runtimePacks: [
    {
      packId: CUA_DRIVER_PACK_ID,
      versionRange: CUA_DRIVER_VERSION_RANGE,
      entrypoint: CUA_DRIVER_ENTRYPOINT,
      environment: cuaDriverChildEnvironment,
    },
  ],
  runtimePackProvisions: [cuaDriverRuntimePackProvision],
  providers: [computerUseProvider],
  vmSetup: computerUseVmSetup,
})
