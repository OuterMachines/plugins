import { definePlugin } from "@outer/authoring/plugin"

const SCOPES = ["https://www.googleapis.com/auth/tasks"]

export default definePlugin({
  id: "tasks",
  name: "Google Tasks",
  description:
    "Google Tasks through Google's hosted MCP server, as the Google account each Space chooses: your task lists and tasks.",
  tags: ["google", "tasks", "todo"],
  image: "./assets/tasks.svg",
  enabledByDefault: false,
  requiresPlugins: ["google"],
  accounts: { uses: [{ family: "google", scopes: SCOPES }] },
  remoteMcpServers: [
    {
      id: "tasks",
      name: "Google Tasks",
      url: "https://tasksmcp.googleapis.com/mcp/v1",
      auth: "account",
      scopes: SCOPES,
    },
  ],
  providers: [],
})
