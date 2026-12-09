import { Effect, Option } from "effect"

type DiscordChatRef = {
  readonly botUserId: string
  readonly channelId: string
}

export function readDiscordChatJid(
  chatJid: string,
): Option.Option<DiscordChatRef> {
  const trimmed = chatJid.trim()
  if (!trimmed.startsWith("dc:")) return Option.none()
  const [botUserId = "", channelId = "", ...rest] = trimmed.slice(3).split(":")
  return botUserId && channelId && rest.length === 0
    ? Option.some({ botUserId, channelId })
    : Option.none()
}

export function discordChatRef(
  chatJid: string,
): Effect.Effect<DiscordChatRef, Error> {
  return Option.match(readDiscordChatJid(chatJid), {
    onNone: () =>
      Effect.fail(
        new Error(
          `Discord chat JID must be dc:<bot user id>:<channel id>: ${chatJid}`,
        ),
      ),
    onSome: Effect.succeed,
  })
}

export function discordChatJid(botUserId: string, channelId: string): string {
  return `dc:${botUserId}:${channelId.trim()}`
}
