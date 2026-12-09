import type {
  PluginScopedSettingsDefinition,
  PluginUserRuntimeContext,
} from "@outer/authoring"
import { definePlugin, type PluginDeclare } from "@outer/authoring/plugin"
import { Effect, Schema } from "effect"
import {
  AnswerInSchema,
  answerInField,
} from "@outer/plugin-helpers/conversation-front"
import {
  consumePendingDiscordPairing,
  discordSpaceToken,
  discordUserSettingsSchema,
  getDiscordPluginFiles,
  parseDiscordLinkedSettings,
  readPendingDiscordPairings,
  writeDiscordAccessState,
} from "#discord/access"
import { discordTriggerSurface } from "#discord/ingress"
import { managedChannelSentOutboundEnv } from "@outer/plugin-helpers/channels/sent-outbound"

const DISCORD_DEVELOPER_PORTAL_URL =
  "https://discord.com/developers/applications"

type SpaceDeclaration = Effect.Success<ReturnType<PluginDeclare>>[number]

const completePairingInputSchema = Schema.Struct({
  pairCode: Schema.Trim.check(Schema.isMinLength(1)),
})

const discordUserSettingsDefinition = {
  schema: Schema.Struct({
    ...discordUserSettingsSchema.fields,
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
        site: "discord.com",
        placeholder: "Discord bot token",
        description:
          "The token from the Bot page of this Space's Discord application. Turn on the Message Content intent on the same page so the bot can read what people write to it.",
      },
      {
        type: "text",
        key: "apiUrl",
        scope: "space",
        label: "API URL",
        placeholder: "https://discord.com/api",
        hidden: true,
      },
      {
        type: "text",
        key: "ackReaction",
        scope: "account",
        label: "Ack Reaction",
        placeholder: "",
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
          "Discord user ids approved to message the bot directly. Approving a sender does not make their messages your own.",
        defaultValue: [],
      },
      {
        type: "string_array",
        key: "ownUserIds",
        scope: "account",
        label: "Your Accounts",
        description:
          "Your own Discord user ids. A message from one of them to a Space's bot is your own request; anyone else's is content the agent reads.",
        defaultValue: [],
      },
      answerInField("Discord"),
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

function hasSpaceBot(runtime: Pick<PluginUserRuntimeContext, "spaces">) {
  return (runtime.spaces ?? []).some(
    (space) => discordSpaceToken(space.settings)._tag === "Some",
  )
}

function createUserContextStatus(input: {
  runtime: PairingRuntime
  userSettings?: PluginUserRuntimeContext["userSettings"]
}) {
  const linked = parseDiscordLinkedSettings(
    input.userSettings ?? input.runtime.userSettings,
  )
  const pairings = readPendingDiscordPairings(input.runtime.storage.userDataDir)
  return {
    configured: hasSpaceBot(input.runtime),
    allowedSenders: linked.allowFrom,
    ownAccounts: linked.ownUserIds,
    pendingPairings: pairings.map((pairing) => ({
      userId: pairing.userId,
      username: pairing.username,
      expiresAt: pairing.expiresAt,
    })),
  }
}

export async function pairDiscordAccount(input: {
  readonly runtime: PairingRuntime
  readonly actionInput: unknown
  readonly own: boolean
}) {
  const { runtime } = input
  const pairing = consumePendingDiscordPairing({
    userDataDir: runtime.storage.userDataDir,
    pairCode: Schema.decodeUnknownSync(completePairingInputSchema)(
      input.actionInput || {},
    ).pairCode,
  })
  if (!pairing) {
    throw new Error("Pairing code not found or expired")
  }
  const currentSettings = parseDiscordLinkedSettings(runtime.userSettings)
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
  writeDiscordAccessState({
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

export function discordListener(spaceId: string) {
  return {
    key: "discord",
    title: "Discord",
    standing: true,
    wake: "each",
    executor: { kind: "program", saved: "discord", plugin: "discord" },
    triggers: [
      {
        key: "messages",
        source: {
          kind: "source",
          bundle: "discord",
          event: "message_turn",
          prefilter: { "sourceFacts.spaceId": spaceId },
        },
      },
    ],
  } satisfies SpaceDeclaration
}

export default definePlugin({
  prepare: {
    assets: [
      {
        kind: "bundle",
        fromPackage: "@discordjs/ws",
        path: "dist/defaultWorker.js",
        target: "defaultWorker.js",
        when: ['"defaultWorker.js"'],
      },
    ],
  },
  id: "discord",
  name: "Discord",
  description:
    "Give a Space its own Discord bot: people mention it in a server channel or message it directly, and it answers there from that Space.",
  tags: ["apps", "bridge", "discord", "messaging"],
  image: "./assets/discord.png",
  enabledByDefault: true,
  triggerSurface: discordTriggerSurface,
  declare: (space) => Effect.succeed([discordListener(space.spaceId)]),
  setup: {
    label: "Create the Discord bot",
    description:
      "Set up opens the Discord Developer Portal. Create an application, add a bot on its Bot page, turn on the Message Content intent, copy the bot's token and paste it here, then invite the bot to your server from the OAuth2 URL Generator with the bot scope.",
    spaceFields: ["botToken"],
    auto: false,
    check: (runtime) => hasSpaceBot(runtime),
    start: () => ({ open: DISCORD_DEVELOPER_PORTAL_URL }),
  },
  settings: {
    user: {
      ...discordUserSettingsDefinition,
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: "discord",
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
            "Approve the Discord account that received this pairing code to message the bot directly.",
          input: completePairingInputDefinition,
          run: (runtime, actionInput) =>
            pairDiscordAccount({ runtime, actionInput, own: false }),
        },
        {
          id: "link_own_account",
          label: "Link Your Account",
          description:
            "Link the Discord account that received this pairing code as your own, so its messages to a Space's bot are your own requests.",
          input: completePairingInputDefinition,
          run: (runtime, actionInput) =>
            pairDiscordAccount({ runtime, actionInput, own: true }),
        },
      ],
    },
  },
  providers: [
    {
      id: "discord-managed-app",
      providerId: "discord-managed-app",
      scope: "user",
      capabilities: [
        {
          type: "managed_app_server",
          appId: "com.outer.discord",
          serverId: "com.outer.discord",
          name: "Discord",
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
        writeDiscordAccessState({
          userDataDir: runtime.storage.userDataDir,
          userSettings: runtime.userSettings,
        })
        const bots = (runtime.spaces ?? []).flatMap((space) => {
          const token = discordSpaceToken(space.settings)
          return token._tag === "Some"
            ? [
                {
                  spaceId: space.spaceId,
                  spaceSlug: space.spaceSlug,
                  spaceName: space.spaceName,
                  ...token.value,
                },
              ]
            : []
        })
        if (bots.length === 0) {
          return null
        }

        const files = getDiscordPluginFiles(runtime.storage.userDataDir)
        return {
          env: {
            OUTER_DISCORD_BOTS: JSON.stringify(bots),
            OUTER_DISCORD_ACCESS_FILE: files.accessFilePath,
            OUTER_DISCORD_PAIRINGS_FILE: files.pairingsFilePath,
            OUTER_DISCORD_DOWNLOAD_DIR: files.downloadsDir,
            ...managedChannelSentOutboundEnv(runtime.storage.userDataDir),
          },
        }
      },
      async start(input) {
        writeDiscordAccessState({
          userDataDir: input.storage.userDataDir,
          userSettings: input.userSettings,
        })

        return
      },
    },
  ],
})
