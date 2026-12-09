import { definePlugin } from "@outer/authoring/plugin"

const SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
]

export default definePlugin({
  id: "calendar",
  name: "Google Calendar",
  description:
    "Google Calendar through Google's hosted MCP server, as the Google account each Space chooses: your calendars and their events, read and changed, with Google asking you before a change to a shared event.",
  tags: ["google", "calendar"],
  image: "./assets/calendar.svg",
  enabledByDefault: false,
  requiresPlugins: ["google"],
  accounts: { uses: [{ family: "google", scopes: SCOPES }] },
  remoteMcpServers: [
    {
      id: "calendar",
      name: "Google Calendar",
      url: "https://calendarmcp.googleapis.com/mcp/v1",
      auth: "account",
      scopes: SCOPES,
    },
  ],
  providers: [],
})
