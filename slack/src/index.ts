import type {
  PluginScopedSettingsDefinition,
  PluginUserRuntimeContext,
} from "@outer/authoring"
import { definePlugin } from "@outer/authoring/plugin"
import type {
  PluginDeclareContext,
  SpaceDeclaration,
} from "@outer/gate/contracts/space-declaration"
import { Effect, Option, Schema } from "effect"
import {
  AnswerInSchema,
  answerInField,
} from "@outer/plugin-helpers/conversation-front"
import {
  consumePendingSlackPairing,
  getSlackPluginFiles,
  parseSlackLinkedSettings,
  readPendingSlackPairings,
  slackSpaceTokens,
  slackUserSettingsSchema,
  writeSlackAccessState,
} from "#slack/access"
import { slackTriggerSurface } from "#slack/ingress"
import { SLACK_MCP_URL, slackCreateAppUrl } from "#slack/manifest"
import { managedChannelSentOutboundEnv } from "@outer/plugin-helpers/channels/sent-outbound"

const completePairingInputSchema = Schema.Struct({
  pairCode: Schema.Trim.check(Schema.isMinLength(1)),
})

const slackUserSettingsDefinition = {
  schema: Schema.Struct({
    ...slackUserSettingsSchema.fields,
    answerIn: Schema.optional(AnswerInSchema),
  }),
  form: {
    fields: [
      {
        type: "text",
        key: "botToken",
        scope: "space",
        label: "Bot Token",
        sensitive: true,
        site: "slack.com",
        placeholder: "xoxb-…",
        description:
          "Its Bot User OAuth Token, from the app's OAuth & Permissions page once you have installed it to your workspace.",
      },
      {
        type: "text",
        key: "appToken",
        scope: "space",
        label: "App Token",
        sensitive: true,
        site: "slack.com",
        placeholder: "xapp-…",
        description:
          "An app-level token with the connections:write scope, from the app's Basic Information page. Outer uses it to hold the app's Socket Mode connection, so Slack needs no public address for this computer.",
      },
      {
        type: "text",
        key: "clientId",
        scope: "space",
        label: "Client ID",
        placeholder: "1234567890.1234567890",
        description:
          "The app's Client ID, from its Basic Information page. With it and the Client Secret you sign in to Slack's MCP server, so agents can search, read and post in Slack as you.",
      },
      {
        type: "text",
        key: "clientSecret",
        scope: "space",
        label: "Client Secret",
        sensitive: true,
        site: "slack.com",
        description:
          "The app's Client Secret, from the same Basic Information page.",
      },
      {
        type: "text",
        key: "apiUrl",
        scope: "space",
        label: "API URL",
        placeholder: "https://slack.com/api/",
        description:
          "Leave as it is unless your workspace is on GovSlack, whose API is https://slack-gov.com/api/.",
      },
      {
        type: "text",
        key: "ackReaction",
        scope: "account",
        label: "Ack Reaction",
        placeholder: "eyes",
        hidden: true,
      },
      {
        type: "number",
        key: "chunkLimit",
        scope: "account",
        label: "Chunk Limit",
        hidden: true,
      },
      {
        type: "string_array",
        key: "allowFrom",
        scope: "account",
        label: "Allowed Senders",
        description:
          "Slack user ids approved to message the app directly. Approving a sender does not make their messages your own.",
        defaultValue: [],
      },
      {
        type: "string_array",
        key: "ownUserIds",
        scope: "account",
        label: "Your Accounts",
        description:
          "Your own Slack user ids. A message from one of them in a connected channel is your own request; anyone else's is content the agent reads.",
        defaultValue: [],
      },
      answerInField("Slack"),
    ],
  },
} satisfies PluginScopedSettingsDefinition

const completePairingInputDefinition = {
  schema: completePairingInputSchema,
  form: {
    fields: [
      {
        type: "text",
        key: "pairCode",
        label: "Pair Code",
        placeholder: "ABC123",
      },
    ],
  },
} satisfies PluginScopedSettingsDefinition

type PairingRuntime = Pick<
  PluginUserRuntimeContext,
  "storage" | "userSettings" | "updateUserSettings" | "spaces"
>

function createUserContextStatus(input: {
  runtime: PairingRuntime
  userSettings?: PluginUserRuntimeContext["userSettings"]
}) {
  const settings = input.userSettings ?? input.runtime.userSettings
  const linked = parseSlackLinkedSettings(settings)
  const pairings = readPendingSlackPairings(input.runtime.storage.userDataDir)
  return {
    configured: (input.runtime.spaces ?? []).some(
      (space) => slackSpaceTokens(space.settings)._tag === "Some",
    ),
    allowedSenders: linked.allowFrom,
    ownAccounts: linked.ownUserIds,
    pendingPairings: pairings.map((pairing) => ({
      userId: pairing.userId,
      username: pairing.username,
      expiresAt: pairing.expiresAt,
    })),
  }
}

export async function pairSlackAccount(input: {
  readonly runtime: PairingRuntime
  readonly actionInput: unknown
  readonly own: boolean
}) {
  const { runtime } = input
  const pairing = consumePendingSlackPairing({
    userDataDir: runtime.storage.userDataDir,
    pairCode: Schema.decodeUnknownSync(completePairingInputSchema)(
      input.actionInput || {},
    ).pairCode,
  })
  if (!pairing) {
    throw new Error("Pairing code not found or expired")
  }
  const currentSettings = parseSlackLinkedSettings(runtime.userSettings)
  const nextSettings = {
    ...runtime.userSettings,
    allowFrom: Array.from(
      new Set([...currentSettings.allowFrom, pairing.userId]),
    ).sort(),
    ownUserIds: input.own
      ? Array.from(
          new Set([...currentSettings.ownUserIds, pairing.userId]),
        ).sort()
      : currentSettings.ownUserIds,
  }
  await runtime.updateUserSettings(nextSettings)
  writeSlackAccessState({
    userDataDir: runtime.storage.userDataDir,
    userSettings: nextSettings,
  })
  return {
    status: createUserContextStatus({
      runtime,
      userSettings: nextSettings,
    }),
  }
}

function spaceToSetUp(spaces: PluginUserRuntimeContext["spaces"]) {
  const listed = spaces ?? []
  return (
    listed.find((space) => slackSpaceTokens(space.settings)._tag === "None") ??
    (listed.length === 1 ? listed[0] : undefined)
  )
}

const SetTokenSchema = Schema.Union([
  Schema.Trim.check(Schema.isMinLength(1)),
  Schema.Struct({ secret: Schema.String }),
])

const SetAppTokensSchema = Schema.Struct({
  botToken: SetTokenSchema,
  appToken: SetTokenSchema,
})

function hasAppTokens(space: PluginDeclareContext) {
  return Option.isSome(
    Schema.decodeUnknownOption(SetAppTokensSchema)(space.options),
  )
}

export function slackReceiver() {
  return {
    key: "slack-receiver",
    title: "Slack receiver",
    goal: {
      statement:
        "Hold this Space's Slack connection on one of your computers and hand each message to the Slack Task.",
      details: null,
    },
    standing: true,
    receives: "slack",
    executor: { kind: "program", saved: "receiver", plugin: "slack" },
  } satisfies SpaceDeclaration
}

export function slackListener(spaceId: string) {
  return {
    key: "slack",
    title: "Slack",
    standing: true,
    wake: "each",
    executor: { kind: "program", saved: "slack", plugin: "slack" },
    triggers: [
      {
        key: "messages",
        source: {
          kind: "source",
          bundle: "slack",
          event: "message_turn",
          prefilter: { "sourceFacts.spaceId": spaceId },
        },
      },
    ],
  } satisfies SpaceDeclaration
}

export default definePlugin({
  id: "slack",
  name: "Slack",
  description:
    "Give a Space its own Slack app: people mention it in a channel or message it directly, and it answers in the thread from that Space.",
  tags: ["apps", "bridge", "slack", "messaging"],
  image: "./assets/slack.png",
  enabledByDefault: true,
  triggerSurface: slackTriggerSurface,
  declare: (space) =>
    Effect.succeed([
      slackListener(space.spaceId),
      ...(hasAppTokens(space) ? [slackReceiver()] : []),
    ]),
  remoteMcpServers: [
    {
      id: "slack",
      name: "Slack",
      url: SLACK_MCP_URL,
      oauthClient: {
        clientIdSetting: "clientId",
        clientSecretSetting: "clientSecret",
      },
    },
  ],
  setup: {
    label: "Create the Slack app",
    description:
      "Set up opens Slack with this Space's app filled in. Create the app and upload this Space's picture as its icon on its Basic Information page, install it to your workspace, then paste its Bot User OAuth Token (xoxb-…), an App Token with the connections:write scope, and its Client ID and Client Secret here. Then sign in to Slack's MCP server to let agents act as you in Slack.",
    spaceFields: ["botToken", "appToken", "clientId", "clientSecret"],
    spaceAvatar: true,
    auto: false,
    check: (runtime) =>
      (runtime.spaces ?? []).some(
        (space) => slackSpaceTokens(space.settings)._tag === "Some",
      ),
    start: (runtime, started) => ({
      open: slackCreateAppUrl(
        started.space ?? spaceToSetUp(runtime.spaces),
        started.redirectUri,
      ),
    }),
  },
  settings: {
    user: {
      ...slackUserSettingsDefinition,
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: "slack",
      },
      status(runtime) {
        return createUserContextStatus({
          runtime,
        })
      },
      actions: [
        {
          id: "complete_pairing",
          label: "Complete Pairing",
          description:
            "Approve the Slack account that received this pairing code to message the app directly.",
          input: completePairingInputDefinition,
          run: (runtime, actionInput) =>
            pairSlackAccount({ runtime, actionInput, own: false }),
        },
        {
          id: "link_own_account",
          label: "Link Your Account",
          description:
            "Link the Slack account that received this pairing code as your own, so its messages in a connected channel are your own requests.",
          input: completePairingInputDefinition,
          run: (runtime, actionInput) =>
            pairSlackAccount({ runtime, actionInput, own: true }),
        },
      ],
    },
  },
  providers: [
    {
      id: "slack-managed-app",
      providerId: "slack-managed-app",
      scope: "user",
      capabilities: [
        {
          type: "managed_app_server",
          appId: "com.outer.slack",
          serverId: "com.outer.slack",
          name: "Slack",
          entry: "src/server.ts",
          scopes: [
            "channels.register",
            "channels.inbound.submit",
            "channels.outbound.subscribe",
            "interactions.reply",
            "tools.provide",
          ],
          lifecycleScope: "user",
        },
      ],
      resolveConfig(runtime) {
        writeSlackAccessState({
          userDataDir: runtime.storage.userDataDir,
          userSettings: runtime.userSettings,
        })
        const bots = (runtime.spaces ?? []).flatMap((space) => {
          const tokens = slackSpaceTokens(space.settings)
          return tokens._tag === "Some"
            ? [
                {
                  spaceId: space.spaceId,
                  spaceSlug: space.spaceSlug,
                  spaceName: space.spaceName,
                  ...tokens.value,
                },
              ]
            : []
        })
        if (bots.length === 0) {
          return null
        }

        const files = getSlackPluginFiles(runtime.storage.userDataDir)
        return {
          env: {
            OUTER_SLACK_BOTS: JSON.stringify(bots),
            OUTER_SLACK_ACCESS_FILE: files.accessFilePath,
            OUTER_SLACK_PAIRINGS_FILE: files.pairingsFilePath,
            OUTER_SLACK_DOWNLOAD_DIR: files.downloadsDir,
            ...managedChannelSentOutboundEnv(runtime.storage.userDataDir),
          },
        }
      },
      async start(input) {
        writeSlackAccessState({
          userDataDir: input.storage.userDataDir,
          userSettings: input.userSettings,
        })

        return
      },
    },
  ],
})
