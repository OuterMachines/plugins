import { definePlugin } from "@outer/authoring/plugin"

const SCOPES = ["https://www.googleapis.com/auth/spreadsheets"]

export default definePlugin({
  id: "sheets",
  name: "Google Sheets",
  description:
    "Google Sheets through Google's hosted MCP server, as the Google account each Space chooses: read and change your spreadsheets.",
  tags: ["google", "sheets", "spreadsheets"],
  image: "./assets/sheets.svg",
  enabledByDefault: false,
  requiresPlugins: ["google"],
  accounts: { uses: [{ family: "google", scopes: SCOPES }] },
  remoteMcpServers: [
    {
      id: "sheets",
      name: "Google Sheets",
      url: "https://sheetsmcp.googleapis.com/mcp/v1",
      auth: "account",
      scopes: SCOPES,
    },
  ],
  providers: [],
})
