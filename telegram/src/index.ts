import type {
  PluginScopedSettingsDefinition,
  PluginUserRuntimeContext,
  PluginUserServiceRuntimeContext,
} from "@outer/authoring"
import { definePlugin, type PluginDeclare } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import { Effect, Option, Schema } from "effect"
import {
  AnswerInSchema,
  answerInField,
} from "@outer/plugin-helpers/conversation-front"
import {
  consumePendingTelegramPairing,
  getTelegramPluginFiles,
  parseTelegramLinkedSettings,
  readPendingTelegramPairings,
  telegramSpaceToken,
  telegramUserSettingsSchema,
  writeTelegramAccessState,
} from "#telegram/access"
import { telegramTriggerSurface } from "#telegram/ingress"
import { managedChannelSentOutboundEnv } from "@outer/plugin-helpers/channels/sent-outbound"

const BOT_FATHER_URL = "https://t.me/BotFather"

type SpaceDeclaration = Effect.Success<ReturnType<PluginDeclare>>[number]

const completePairingInputSchema = Schema.Struct({
  pairCode: Schema.Trim.check(Schema.isMinLength(1)),
})

const telegramUserSettingsDefinition = {
  schema: Schema.Struct({
    ...telegramUserSettingsSchema.fields,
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
        site: "api.telegram.org",
        placeholder: "123456:ABCDEF...",
        description:
          "The token BotFather gave you for this Space's bot. Each Space has its own bot.",
      },
      {
        type: "text",
        key: "apiRoot",
        scope: "space",
        label: "Bot API URL",
        placeholder: "https://api.telegram.org",
        description:
          "Leave this empty unless you run your own Telegram Bot API server; then give its address.",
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
        type: "number",
        key: "draftUpdateIntervalMs",
        scope: "account",
        label: "Draft Update Interval",
        hidden: true,
      },
      {
        type: "string_array",
        key: "allowFrom",
        scope: "account",
        label: "Allowed Senders",
        description:
          "Telegram user ids approved to message the bot directly. Approving a sender does not make their messages your own.",
        defaultValue: [],
      },
      {
        type: "string_array",
        key: "ownUserIds",
        scope: "account",
        label: "Your Accounts",
        description:
          "Your own Telegram user ids. A message from one of them to a Space's bot is your own request; anyone else's is content the agent reads.",
        defaultValue: [],
      },
      answerInField("Telegram"),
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

const telegramManagedAppScopes = [
  "channels.register",
  "channels.inbound.submit",
  "channels.outbound.subscribe",
  "interactions.reply",
  "tools.provide",
]

const telegramTransportService = Provider.make({
  providerId: "telegram-transport",
  scope: "user",
  capabilities: [
    {
      type: "managed_app_server",
      serverId: "com.outer.telegram",
      appId: "com.outer.telegram",
      name: "Telegram",
      entry: "src/server.ts",
      scopes: telegramManagedAppScopes,
      lifecycleScope: "user",
      activation: "onUserRuntimeStart",
    },
  ],
  resolveConfig(runtime: PluginUserServiceRuntimeContext) {
    writeTelegramAccessState({
      userDataDir: runtime.storage.userDataDir,
      userSettings: runtime.userSettings,
    })
    const bots = (runtime.spaces ?? []).flatMap((space) =>
      Option.match(telegramSpaceToken(space.settings), {
        onNone: () => [],
        onSome: (token) => [
          {
            spaceId: space.spaceId,
            spaceSlug: space.spaceSlug,
            spaceName: space.spaceName,
            ...token,
          },
        ],
      }),
    )
    if (bots.length === 0) {
      return null
    }

    const files = getTelegramPluginFiles(runtime.storage.userDataDir)
    return {
      env: {
        OUTER_TELEGRAM_BOTS: JSON.stringify(bots),
        OUTER_TELEGRAM_ACCESS_FILE: files.accessFilePath,
        OUTER_TELEGRAM_PAIRINGS_FILE: files.pairingsFilePath,
        OUTER_TELEGRAM_DOWNLOAD_DIR: files.downloadsDir,
        ...managedChannelSentOutboundEnv(runtime.storage.userDataDir),
      },
    }
  },
  start(input: PluginUserServiceRuntimeContext) {
    writeTelegramAccessState({
      userDataDir: input.storage.userDataDir,
      userSettings: input.userSettings,
    })
  },
})

type PairingRuntime = Pick<
  PluginUserRuntimeContext,
  "storage" | "userSettings" | "updateUserSettings" | "spaces"
>

function hasSpaceBot(runtime: Pick<PluginUserRuntimeContext, "spaces">) {
  return (runtime.spaces ?? []).some((space) =>
    Option.isSome(telegramSpaceToken(space.settings)),
  )
}

export function createTelegramUserContextStatus(input: {
  runtime: PairingRuntime
  userSettings?: unknown
}) {
  const linked = parseTelegramLinkedSettings(
    input.userSettings ?? input.runtime.userSettings,
  )
  const pairings = readPendingTelegramPairings(
    input.runtime.storage.userDataDir,
  )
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

export async function pairTelegramAccount(input: {
  readonly runtime: PairingRuntime
  readonly actionInput: unknown
  readonly own: boolean
}) {
  const { runtime } = input
  const pairing = consumePendingTelegramPairing({
    userDataDir: runtime.storage.userDataDir,
    pairCode: Schema.decodeUnknownSync(completePairingInputSchema)(
      input.actionInput || {},
    ).pairCode,
  })
  if (!pairing) {
    throw new Error("Pairing code not found or expired")
  }
  const currentSettings = parseTelegramLinkedSettings(runtime.userSettings)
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
  writeTelegramAccessState({
    userDataDir: runtime.storage.userDataDir,
    userSettings: nextSettings,
  })
  return {
    status: createTelegramUserContextStatus({
      runtime,
      userSettings: nextSettings,
    }),
  }
}

export function telegramListener(spaceId: string) {
  return {
    key: "telegram",
    title: "Telegram",
    standing: true,
    wake: "each",
    executor: { kind: "program", saved: "telegram", plugin: "telegram" },
    triggers: [
      {
        key: "messages",
        source: {
          kind: "source",
          bundle: "telegram",
          event: "message_turn",
          prefilter: { "sourceFacts.spaceId": spaceId },
        },
      },
    ],
  } satisfies SpaceDeclaration
}

const SetBotTokenSchema = Schema.Struct({
  botToken: Schema.Union([
    Schema.Trim.check(Schema.isMinLength(1)),
    Schema.Struct({ secret: Schema.String }),
  ]),
})

function hasBotToken(space: Parameters<PluginDeclare>[0]) {
  return Option.isSome(
    Schema.decodeUnknownOption(SetBotTokenSchema)(space.options),
  )
}

export function telegramReceiver() {
  return {
    key: "telegram-receiver",
    title: "Telegram receiver",
    goal: {
      statement:
        "Receive this Space's Telegram bot messages on one of your computers and hand each to the Telegram Task.",
      details: null,
    },
    standing: true,
    receives: "telegram",
    executor: { kind: "program", saved: "receiver", plugin: "telegram" },
  } satisfies SpaceDeclaration
}

export default definePlugin({
  id: "telegram",
  name: "Telegram",
  description:
    "Give a Space its own Telegram bot: people message it directly or in a group it is in, and it answers in that chat from that Space.",
  tags: ["apps", "bridge", "messaging", "telegram"],
  image: "./assets/telegram.png",
  enabledByDefault: true,
  triggerSurface: telegramTriggerSurface,
  declare: (space) =>
    Effect.succeed([
      telegramListener(space.spaceId),
      ...(hasBotToken(space) ? [telegramReceiver()] : []),
    ]),
  setup: {
    label: "Create the Telegram bot",
    description:
      "Set up opens BotFather in Telegram. Send it /newbot, choose a name and username for this Space's bot, then paste the token it gives you here.",
    spaceFields: ["botToken"],
    auto: false,
    check: (runtime) => hasSpaceBot(runtime),
    start: () => ({ open: BOT_FATHER_URL }),
  },
  settings: {
    user: {
      ...telegramUserSettingsDefinition,
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: "telegram",
      },
      status(runtime) {
        return createTelegramUserContextStatus({
          runtime,
        })
      },
      actions: [
        {
          id: "complete_pairing",
          label: "Complete Pairing",
          description:
            "Approve the Telegram account that received this pairing code to message the bot directly.",
          input: completePairingInputDefinition,
          run: (runtime, actionInput) =>
            pairTelegramAccount({ runtime, actionInput, own: false }),
        },
        {
          id: "link_own_account",
          label: "Link Your Account",
          description:
            "Link the Telegram account that received this pairing code as your own, so its messages to a Space's bot are your own requests.",
          input: completePairingInputDefinition,
          run: (runtime, actionInput) =>
            pairTelegramAccount({ runtime, actionInput, own: true }),
        },
      ],
    },
  },
  providers: [telegramTransportService],
})
