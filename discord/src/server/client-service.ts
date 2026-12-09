import {
  type Channel,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  type Message,
  Partials,
} from "discord.js"
import { Effect, Context as EffectContext, Layer, Predicate } from "effect"

import { DISCORD_DEFAULT_API_URL } from "#discord/access"
import { discordChatRef } from "#discord/server/chat-jid"
import {
  type DiscordBotConfig,
  DiscordServerConfig,
} from "#discord/server/config"

const READY_TIMEOUT_MS = 60_000

function toError(cause: unknown): Error {
  return Predicate.isError(cause) ? cause : new Error(String(cause))
}

export interface DiscordBot {
  readonly spaceId: string
  readonly spaceSlug: string
  readonly spaceName: string
  readonly client: Client
  readonly botUserId: string
  readonly botUserTag: string
  readonly fetchChannelById: (
    channelId: string,
  ) => Effect.Effect<Channel, Error>
  readonly fetchChannelForChatJid: (
    chatJid: string,
  ) => Effect.Effect<Channel, Error>
  readonly fetchMessageFromChannel: (input: {
    channelId: string
    messageId: string
  }) => Effect.Effect<Message | null, Error>
}

interface DiscordClientServiceApi {
  readonly bots: ReadonlyArray<DiscordBot>
}

function readyWithin(ready: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Discord did not report ready within ${ms} ms`)),
      ms,
    )
    void ready.then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function loginDiscordClient(config: DiscordBotConfig) {
  const apiUrl =
    config.apiUrl?.trim().replace(/\/+$/u, "") || DISCORD_DEFAULT_API_URL
  const rest =
    apiUrl === DISCORD_DEFAULT_API_URL
      ? undefined
      : {
          api: apiUrl,
          cdn: new URL(apiUrl).origin,
        }
  const client = new Client({
    ...(rest === undefined ? {} : { rest }),
    intents: [
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.DirectMessageReactions,
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message, Partials.Reaction],
  })
  const ready = new Promise<void>((resolve) => {
    client.once(Events.ClientReady, () => resolve())
  })
  try {
    await client.login(config.botToken)
    await readyWithin(ready, READY_TIMEOUT_MS)
  } catch (cause) {
    await client.destroy().catch(() => undefined)
    throw cause
  }
  const user = client.user
  if (!user) {
    await client.destroy().catch(() => undefined)
    throw new Error("Discord logged in without a bot user")
  }
  return { client, user }
}

function makeDiscordBot(config: DiscordBotConfig) {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () => loginDiscordClient(config),
      catch: toError,
    }),
    ({ client }) =>
      Effect.promise(() => client.destroy().catch(() => undefined)),
  ).pipe(
    Effect.map(({ client, user }): DiscordBot => {
      const fetchChannelById = (channelId: string) =>
        Effect.tryPromise({
          try: async () => {
            const channel = await client.channels.fetch(channelId)
            if (!channel) {
              throw new Error(
                `Discord channel not found for channel ID ${channelId}`,
              )
            }
            return channel
          },
          catch: toError,
        })
      return {
        spaceId: config.spaceId,
        spaceSlug: config.spaceSlug,
        spaceName: config.spaceName,
        client,
        botUserId: user.id,
        botUserTag: user.tag,
        fetchChannelById,
        fetchChannelForChatJid: (chatJid) =>
          discordChatRef(chatJid).pipe(
            Effect.flatMap((ref) => fetchChannelById(ref.channelId)),
          ),
        fetchMessageFromChannel: (input) =>
          Effect.tryPromise({
            try: async () => {
              const channel = await client.channels.fetch(input.channelId)
              if (
                !channel ||
                channel.type === ChannelType.GuildForum ||
                !channel.isTextBased() ||
                !("messages" in channel)
              ) {
                return null
              }
              return await channel.messages.fetch(input.messageId)
            },
            catch: toError,
          }),
      }
    }),
  )
}

export class DiscordClientService extends EffectContext.Service<
  DiscordClientService,
  DiscordClientServiceApi
>()("@outer/plugin-discord/DiscordClientService") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* DiscordServerConfig
      const bots: Array<DiscordBot> = []
      for (const botConfig of config.bots) {
        const made = yield* makeDiscordBot(botConfig).pipe(Effect.result)
        if (made._tag === "Success") bots.push(made.success)
        else
          process.stderr.write(
            `Discord bot for Space ${botConfig.spaceSlug} did not start: ${made.failure.message}\n`,
          )
      }
      return DiscordClientService.of({ bots })
    }),
  )
}
