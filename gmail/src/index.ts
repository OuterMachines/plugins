import { definePlugin } from "@outer/authoring/plugin"

const SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.settings.basic",
]

export default definePlugin({
  id: "gmail",
  name: "Gmail",
  description:
    "Gmail through Google's hosted MCP server, as the Google account each Space chooses: search, read, label, draft, and send, reply or forward once you approve each send on its card.",
  tags: ["google", "gmail", "email"],
  image: "./assets/gmail.svg",
  enabledByDefault: false,
  requiresPlugins: ["google"],
  accounts: { uses: [{ family: "google", scopes: SCOPES }] },
  remoteMcpServers: [
    {
      id: "gmail",
      name: "Gmail",
      url: "https://gmailmcp.googleapis.com/mcp/v1",
      auth: "account",
      scopes: SCOPES,
    },
  ],
  providers: [],
})
