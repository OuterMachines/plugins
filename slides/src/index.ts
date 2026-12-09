import { definePlugin } from "@outer/authoring/plugin"

const SCOPES = ["https://www.googleapis.com/auth/presentations"]

export default definePlugin({
  id: "slides",
  name: "Google Slides",
  description:
    "Google Slides through Google's hosted MCP server, as the Google account each Space chooses: read and change your presentations.",
  tags: ["google", "slides", "presentations"],
  image: "./assets/slides.svg",
  enabledByDefault: false,
  requiresPlugins: ["google"],
  accounts: { uses: [{ family: "google", scopes: SCOPES }] },
  remoteMcpServers: [
    {
      id: "slides",
      name: "Google Slides",
      url: "https://slidesmcp.googleapis.com/mcp/v1",
      auth: "account",
      scopes: SCOPES,
    },
  ],
  providers: [],
})
