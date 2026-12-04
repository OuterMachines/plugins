import { definePlugin } from "@outer/authoring/plugin"

const SCOPES = ["https://www.googleapis.com/auth/documents"]

export default definePlugin({
  id: "docs",
  name: "Google Docs",
  description:
    "Google Docs through Google's hosted MCP server, as the Google account each Space chooses: read and write your documents.",
  tags: ["google", "docs", "documents"],
  image: "./assets/docs.svg",
  enabledByDefault: false,
  requiresPlugins: ["google"],
  accounts: { uses: [{ family: "google", scopes: SCOPES }] },
  remoteMcpServers: [
    {
      id: "docs",
      name: "Google Docs",
      url: "https://docsmcp.googleapis.com/mcp/v1",
      auth: "account",
      scopes: SCOPES,
    },
  ],
  providers: [],
})
