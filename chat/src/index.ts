import { definePlugin } from "@outer/authoring/plugin"

const SCOPES = [
  "https://www.googleapis.com/auth/chat.spaces.readonly",
  "https://www.googleapis.com/auth/chat.memberships.readonly",
  "https://www.googleapis.com/auth/chat.messages.readonly",
  "https://www.googleapis.com/auth/chat.messages.create",
  "https://www.googleapis.com/auth/chat.users.readstate",
  "https://www.googleapis.com/auth/chat.users.spacesettings",
]

export default definePlugin({
  id: "chat",
  name: "Google Chat",
  description:
    "Google Chat through Google's hosted MCP server, as the Google account each Space chooses: your spaces and messages, and sending once you approve each message. Sending needs a Chat app in your Google Cloud project; the Google plugin's setup says how.",
  tags: ["google", "chat", "messages"],
  image: "./assets/chat.svg",
  enabledByDefault: false,
  requiresPlugins: ["google"],
  setup: {
    label: "Sign in with Google",
    description: "Google Chat uses the Google account each Space chooses.",
    account: "google",
    steps: [
      {
        text: "Sending messages needs step 5 of Google's setup: a Chat app in your Cloud project.",
        link: { label: "Open Google's setup", plugin: "google" },
      },
    ],
  },
  accounts: { uses: [{ family: "google", scopes: SCOPES }] },
  remoteMcpServers: [
    {
      id: "chat",
      name: "Google Chat",
      url: "https://chatmcp.googleapis.com/mcp/v1",
      auth: "account",
      scopes: SCOPES,
    },
  ],
  providers: [],
})
