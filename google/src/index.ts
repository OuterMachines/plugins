import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import { CredentialProviderRegistryProtocol } from "@outer/services/protocols"
import { Effect, Schema } from "effect"
import {
  GOOGLE_ACCOUNT_KIND,
  GOOGLE_TOKEN_URL,
  loginGoogle,
  refreshGoogle,
} from "#google/sign-in"

const GOOGLE_ACCOUNTS_PROVIDER = "google-accounts"
const CLIENT_ID_SETTING = "clientId"
const CLIENT_SECRET_SETTING = "clientSecret"
const CHAT_CONFIGURATION_URL =
  "https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat"
const PERSONAL_SETUP_URL =
  "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true"

const GoogleSettingsSchema = Schema.Struct({
  clientId: Schema.optional(Schema.String),
  clientSecret: Schema.optional(
    Schema.Union([Schema.String, Schema.Struct({ secret: Schema.String })]),
  ),
})

export const googleAccounts = Provider.make({
  id: GOOGLE_ACCOUNTS_PROVIDER,
  displayName: "Google accounts",
  description:
    "Signs in to your Google accounts with your own OAuth client and keeps the sign-ins fresh.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [],
  ...CredentialProviderRegistryProtocol.provide(() => ({
    listCredentialProviders: () => Effect.succeed([]),
    loginCredentialProviderOAuth: loginGoogle,
    refreshCredentialProviderOAuth: refreshGoogle,
  })),
})

export default definePlugin({
  id: "google",
  name: "Google",
  description:
    "Your Google accounts, signed in once with an OAuth client of your own. Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat, Tasks and Contacts use them, and each Space chooses which one.",
  tags: ["google", "accounts", "workspace"],
  image: "./assets/google.svg",
  enabledByDefault: false,
  accounts: {
    kinds: [
      {
        id: GOOGLE_ACCOUNT_KIND,
        label: "Google account",
        description:
          "A Google account of yours, signed in on Google's own page with your OAuth client. Outer keeps the sign-in on this computer, refreshes it each hour and adds its token at the proxy, so agents never see it.",
        type: "oauth",
        refreshable: true,
        family: "google",
        site: "google.com",
        oauthClient: {
          clientIdSetting: CLIENT_ID_SETTING,
          clientSecretSetting: CLIENT_SECRET_SETTING,
        },
        instructions:
          "Google's sign-in page opens in your browser. Sign in from Outer on the computer it runs on: Google hands the sign-in back to that computer alone.",
      },
    ],
  },
  settings: {
    user: {
      schema: GoogleSettingsSchema,
      form: {
        fields: [
          {
            type: "text",
            key: CLIENT_ID_SETTING,
            scope: "account",
            label: "OAuth client ID",
            placeholder: "1234567890-abc.apps.googleusercontent.com",
            description:
              "The Client ID of the OAuth client Google's personal setup made for you. Every Google account you add signs in with it.",
          },
          {
            type: "text",
            key: CLIENT_SECRET_SETTING,
            scope: "account",
            label: "OAuth client secret",
            sensitive: true,
            site: "google.com",
            description:
              "The Client Secret from the same page. Outer keeps it in the Passwords vault.",
          },
        ],
      },
    },
  },
  setup: {
    label: "Set up your Google client",
    description:
      "Google's Workspace tools sign in with an OAuth client of your own, made once for all your Google accounts. Your own project allows 5,000 requests a day for each Google product.",
    account: GOOGLE_ACCOUNT_KIND,
    steps: [
      {
        text: "Open Google's personal setup page.",
        link: { label: "Open Google's setup page", url: PERSONAL_SETUP_URL },
      },
      {
        text: 'Choose or make a Cloud project and keep "Use this client for an AI-powered agent" ticked: without it every call fails with invalid token. Agree to the policy and press Continue.',
      },
      {
        text: "Paste the Client ID and Client Secret Google shows into this plugin's settings.",
      },
      { text: "Sign in with Google." },
      {
        text: "Only for sending in Google Chat: in your project's Google Chat API configuration, name the app Chat MCP, give it the avatar URL https://developers.google.com/chat/images/quickstart-app-avatar.png and the description Chat MCP server, turn off interactive features, keep Log errors to Logging, and save.",
        link: {
          label: "Open the Chat API configuration",
          url: CHAT_CONFIGURATION_URL,
        },
      },
    ],
  },
  credentialOperationAdapters: [
    {
      adapterId: "outer.google.sign-in.v1",
      httpRoutes: [
        {
          subjectProviderId: GOOGLE_ACCOUNT_KIND,
          operation: "oauth.login",
          method: "POST",
          url: GOOGLE_TOKEN_URL,
        },
        {
          subjectProviderId: GOOGLE_ACCOUNT_KIND,
          operation: "oauth.refresh",
          method: "POST",
          url: GOOGLE_TOKEN_URL,
        },
      ],
      targetKind: "credentialProviderRegistry",
      targetProviderId: GOOGLE_ACCOUNTS_PROVIDER,
      subjectProviderIds: [GOOGLE_ACCOUNT_KIND],
      operations: ["oauth.login", "oauth.refresh"],
      timeoutMs: 900000,
    },
  ],
  providers: [googleAccounts],
})
