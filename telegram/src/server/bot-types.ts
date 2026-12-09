import { Schema } from "effect"
import type { FilterQuery, InlineKeyboard, InputFile } from "grammy"

export const TELEGRAM_REACTION_EMOJIS = [
  "👍",
  "👎",
  "❤",
  "🔥",
  "🥰",
  "👏",
  "😁",
  "🤔",
  "🤯",
  "😱",
  "🤬",
  "😢",
  "🎉",
  "🤩",
  "🤮",
  "💩",
  "🙏",
  "👌",
  "🕊",
  "🤡",
  "🥱",
  "🥴",
  "😍",
  "🐳",
  "❤‍🔥",
  "🌚",
  "🌭",
  "💯",
  "🤣",
  "⚡",
  "🍌",
  "🏆",
  "💔",
  "🤨",
  "😐",
  "🍓",
  "🍾",
  "💋",
  "🖕",
  "😈",
  "😴",
  "😭",
  "🤓",
  "👻",
  "👨‍💻",
  "👀",
  "🎃",
  "🙈",
  "😇",
  "😨",
  "🤝",
  "✍",
  "🤗",
  "🫡",
  "🎅",
  "🎄",
  "☃",
  "💅",
  "🤪",
  "🗿",
  "🆒",
  "💘",
  "🙉",
  "🦄",
  "😘",
  "💊",
  "🙊",
  "😎",
  "👾",
  "🤷‍♂",
  "🤷",
  "🤷‍♀",
  "😡",
] as const

export const TelegramReactionEmojiSchema = Schema.Literals(
  TELEGRAM_REACTION_EMOJIS,
)

export type TelegramApiAnswer = boolean | { readonly message_id?: number }

export type TelegramRichPayload = Schema.Json

export type TelegramRawMethod = (
  payload: TelegramRichPayload,
) => Promise<TelegramApiAnswer>

export type TelegramSendOptions = {
  message_thread_id?: number
  reply_parameters?: { readonly message_id: number }
  reply_markup?: InlineKeyboard
  parse_mode?: "Markdown"
}

export type TelegramReaction = {
  type: "emoji"
  emoji: (typeof TELEGRAM_REACTION_EMOJIS)[number]
}

export interface TelegramRawApiLike {
  getMe(): Promise<{ readonly id: number }>
  sendRichMessage?: TelegramRawMethod
  sendRichMessageDraft?: TelegramRawMethod
}

export interface TelegramBotLike {
  readonly api: {
    readonly raw?: TelegramRawApiLike
    getFile(fileId: string): Promise<{ file_path?: string }>
    sendMessage(
      chatId: string,
      text: string,
      options?: TelegramSendOptions,
    ): Promise<{
      message_id: number
      chat?: {
        id?: string | number
      }
    }>
    sendPhoto(
      chatId: string,
      photo: InputFile | string,
      options?: TelegramSendOptions,
    ): Promise<{ message_id: number }>
    sendDocument(
      chatId: string,
      document: InputFile | string,
      options?: TelegramSendOptions,
    ): Promise<{ message_id: number }>
    sendChatAction(
      chatId: string,
      action: "typing",
      options?: TelegramSendOptions,
    ): Promise<TelegramApiAnswer>
    setMessageReaction(
      chatId: string,
      messageId: number,
      reaction: Array<TelegramReaction>,
    ): Promise<TelegramApiAnswer>
    editMessageText(
      chatId: string,
      messageId: number,
      text: string,
      options?: TelegramSendOptions,
    ): Promise<TelegramApiAnswer>
    setMyCommands?(
      commands: ReadonlyArray<{ command: string; description: string }>,
    ): Promise<TelegramApiAnswer>
  }
  command(name: string, handler: (ctx: any) => Promise<void> | void): void
  on(event: FilterQuery, handler: (ctx: any) => Promise<void> | void): void
  catch(handler: (error: Error) => void): void
  start(input?: {
    onStart?: (botInfo: { username: string; id: number }) => void
  }): Promise<void> | void
  stop(): Promise<void> | void
}
