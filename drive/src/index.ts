import { definePlugin } from "@outer/authoring/plugin"

const SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/drive.file",
]

export default definePlugin({
  id: "drive",
  name: "Google Drive",
  description:
    "Google Drive through Google's hosted MCP server, as the Google account each Space chooses: find and read your files, and make and change the ones your agents create.",
  tags: ["google", "drive", "files"],
  image: "./assets/drive.svg",
  enabledByDefault: false,
  requiresPlugins: ["google"],
  accounts: { uses: [{ family: "google", scopes: SCOPES }] },
  remoteMcpServers: [
    {
      id: "drive",
      name: "Google Drive",
      url: "https://drivemcp.googleapis.com/mcp/v1",
      auth: "account",
      scopes: SCOPES,
    },
  ],
  providers: [],
})
