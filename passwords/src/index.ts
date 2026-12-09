import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import { PASSWORDS_SERVER_ID, passwordTools } from "#passwords/tools"

const passwordsServer = { entry: "src/mcp-server.ts" } as const

export const PASSWORDS_PLUGIN_ID = "passwords"

export const passwordsProvider = Provider.make({
  id: "passwords",
  displayName: "Passwords",
  description:
    "Lets agents list, fill, use, save and request saved passwords without ever reading them.",
  capabilities: [
    {
      type: "managed_mcp_server",
      serverId: PASSWORDS_SERVER_ID,
      name: "Passwords",
      transport: "stdio",
      runs: "gateway",
      targets: {
        "darwin-arm64": passwordsServer,
        "darwin-x64": passwordsServer,
        "linux-arm64-glibc": passwordsServer,
        "linux-x64-glibc": passwordsServer,
      },
      tools: passwordTools,
      passwords: true,
    },
  ],
})

export default definePlugin({
  id: PASSWORDS_PLUGIN_ID,
  name: "Passwords",
  displayName: "Passwords",
  description:
    "Passwords as agent tools, turned on per Space: agents use a saved password but never read it, and each use is recorded.",
  tags: ["passwords", "credentials", "mcp"],
  image: "./assets/icon.svg",
  enabledByDefault: false,
  providers: [passwordsProvider],
})
