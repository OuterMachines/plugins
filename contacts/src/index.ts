import { definePlugin } from "@outer/authoring/plugin"

const SCOPES = [
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/contacts.readonly",
  "https://www.googleapis.com/auth/directory.readonly",
]

export default definePlugin({
  id: "contacts",
  name: "Google Contacts",
  description:
    "Google Contacts through Google's hosted MCP server, as the Google account each Space chooses: your profile and contacts, read only; searching your organization's directory needs a Workspace account.",
  tags: ["google", "contacts", "people"],
  image: "./assets/contacts.svg",
  enabledByDefault: false,
  requiresPlugins: ["google"],
  accounts: { uses: [{ family: "google", scopes: SCOPES }] },
  remoteMcpServers: [
    {
      id: "contacts",
      name: "Google Contacts",
      url: "https://people.googleapis.com/mcp/v1",
      auth: "account",
      scopes: SCOPES,
    },
  ],
  providers: [],
})
