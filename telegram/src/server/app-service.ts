import { toolArgumentText } from "@outer/plugin-helpers/channels/app-socket"
import {
  CHANNEL_MESSAGE_RETRY_EVERY_MS,
  type ChannelMessageOutcome,
  type ChannelMessageTry,
  channelFileUnfetched,
  channelMessageAgain,
  channelMessageTaken,
  channelMessageUntakenText,
  makeChannelMessageRetry,
} from "@outer/plugin-helpers/channels/message-retry"
import type { QuestionLocationValue } from "@outer/plugin-helpers/channels/interaction-form"
import fs from "node:fs"
import path from "node:path"
import {
  buildInteractionFormPrompt,
  buildInteractionSummary,
  buildPermissionOptionInstructions,
  type InteractionFormField,
  parseInteractionFormReply,
  parseInteractionPermissionOptionReply,
  resolveInteractionFormFields,
} from "@outer/plugin-helpers/channels/interaction-form"
import {
  type OuterChannelDeliveryRoute,
  type OuterSocketChannelReceiveEnd,
  type OuterSocketChannelReceiveWindow,
  outerChannelDeliveryRouteFromMetadata,
} from "@outer/sdk/apps"
import {
  Effect,
  Context as EffectContext,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect"
import { GrammyError, InlineKeyboard, InputFile } from "grammy"

import {
  readPendingTelegramPairings,
  readTelegramAccessState,
  upsertPendingTelegramPairing,
} from "#telegram/access"
import {
  makeTelegramMessagePayload,
  telegramExternalEventId,
} from "#telegram/ingress"
import {
  TelegramAppSocketService,
  type TelegramAppSocketServiceApi,
} from "#telegram/server/app-socket-service"
import {
  type TelegramBotLike,
  TelegramReactionEmojiSchema,
  type TelegramSendOptions,
} from "#telegram/server/bot-types"
import {
  type TelegramBot,
  TelegramClientService,
} from "#telegram/server/client-service"
import {
  TelegramServerConfig,
  type TelegramServerConfigApi,
} from "#telegram/server/config"
import { telegramInteractionRequestNotificationSchema } from "#telegram/server/interaction-request-schema"
import { makeTelegramRichMessages } from "#telegram/server/rich-message-service"
import {
  TelegramServerState,
  type TelegramServerStateStore,
} from "#telegram/server/state-service"
import { TELEGRAM_RICH_MESSAGE_MAX_CHARS } from "#telegram/telegram-rich-message-constants"

const PHOTO_SERVICES = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"])
const TELEGRAM_NATIVE_BOT_COMMANDS = [
  { command: "start", description: "Show setup help" },
  { command: "status", description: "Show pairing status" },
  { command: "chatid", description: "Show this chat ID" },
  { command: "ping", description: "Check bot status" },
] as const
const TELEGRAM_NATIVE_COMMAND_NAMES = new Set<string>(
  TELEGRAM_NATIVE_BOT_COMMANDS.map((command) => command.command),
)
const TELEGRAM_DRAFT_ID_MODULO = 2_147_483_647
const TELEGRAM_DRAFT_FAILURE_DISABLE_THRESHOLD = 3
const TELEGRAM_GENERAL_TOPIC_THREAD_ID = 1

const TelegramOutboundDraftMetadataSchema = Schema.Struct({
  runId: Schema.optional(Schema.String),
})
const decodeTelegramOutboundDraftMetadata = Schema.decodeUnknownOption(
  TelegramOutboundDraftMetadataSchema,
)
const TelegramRetryAfterParametersSchema = Schema.Struct({
  retry_after: Schema.optional(
    Schema.Union([Schema.Number, Schema.NumberFromString]),
  ),
})
const TelegramRetryAfterErrorSchema = Schema.Struct({
  parameters: Schema.optional(TelegramRetryAfterParametersSchema),
  payload: Schema.optional(
    Schema.Struct({
      parameters: Schema.optional(TelegramRetryAfterParametersSchema),
      description: Schema.optional(Schema.String),
    }),
  ),
  description: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
})
const decodeTelegramRetryAfterError = Schema.decodeUnknownOption(
  TelegramRetryAfterErrorSchema,
)
const TelegramTopicChatSchema = Schema.Struct({
  type: Schema.optional(Schema.String),
  is_forum: Schema.optional(Schema.Boolean),
})
const TelegramTopicContextSchema = Schema.Struct({
  chat: Schema.optional(TelegramTopicChatSchema),
  message: Schema.optional(
    Schema.Struct({
      chat: Schema.optional(TelegramTopicChatSchema),
      message_thread_id: Schema.optional(Schema.Number),
      is_topic_message: Schema.optional(Schema.Boolean),
    }),
  ),
})
const decodeTelegramTopicContext = Schema.decodeUnknownOption(
  TelegramTopicContextSchema,
)

function telegramRetryAfterMs(error: Error): number | null {
  const decoded = decodeTelegramRetryAfterError(error)
  if (decoded._tag === "Some") {
    const retryAfter =
      decoded.value.parameters?.retry_after ??
      decoded.value.payload?.parameters?.retry_after
    if (typeof retryAfter === "number" && Number.isFinite(retryAfter)) {
      return Math.max(1, Math.ceil(retryAfter * 1_000))
    }
    const text =
      decoded.value.description ??
      decoded.value.payload?.description ??
      decoded.value.message
    const match = text?.match(/retry after (?<seconds>\d+(?:\.\d+)?)/i)
    const seconds = match?.groups?.seconds ? Number(match.groups.seconds) : NaN
    if (Number.isFinite(seconds)) {
      return Math.max(1, Math.ceil(seconds * 1_000))
    }
  }
  const match = error.message.match(/retry after (?<seconds>\d+(?:\.\d+)?)/i)
  const seconds = match?.groups?.seconds ? Number(match.groups.seconds) : NaN
  return Number.isFinite(seconds)
    ? Math.max(1, Math.ceil(seconds * 1_000))
    : null
}

type PendingTelegramElicitation = {
  requestId: string
  token: string
  chatId: string
  chatJid: string
  message: string
  fields: InteractionFormField[]
  values: Record<
    string,
    string | string[] | boolean | number | QuestionLocationValue
  >
  fieldIndex: number
  meta?: unknown
}

type PendingTelegramPermission = {
  requestId: string
  token: string
  chatId: string
  chatJid: string
  options: Array<{
    id: string
    label: string
    description?: string
  }>
}

interface TelegramAppSocketRuntime {
  readonly connectChannel: () => Promise<void>
  readonly close: () => Promise<void>
  readonly submitInboundMessage: (
    input: Parameters<TelegramAppSocketServiceApi["submitInboundMessage"]>[0],
  ) => Promise<
    Effect.Success<
      ReturnType<TelegramAppSocketServiceApi["submitInboundMessage"]>
    >
  >
  readonly onOutboundMessage: TelegramAppSocketServiceApi["onOutboundMessage"]
  readonly onTypingIndicator: TelegramAppSocketServiceApi["onTypingIndicator"]
  readonly onOutboundDraft: TelegramAppSocketServiceApi["onOutboundDraft"]
  readonly serveTools: (
    input: Parameters<TelegramAppSocketServiceApi["serveTools"]>[0],
  ) => Promise<void>
  readonly replyToInteraction: (
    input: Parameters<TelegramAppSocketServiceApi["replyToInteraction"]>[0],
  ) => Promise<void>
  readonly onInteractionRequest: TelegramAppSocketServiceApi["onInteractionRequest"]
  readonly onInteractionResolved: TelegramAppSocketServiceApi["onInteractionResolved"]
  readonly onReceive: TelegramAppSocketServiceApi["onReceive"]
  readonly log: (
    level: "info" | "warning" | "error",
    data: string,
  ) => Promise<void>
}

type TelegramOutboundDraft = Parameters<
  Parameters<TelegramAppSocketServiceApi["onOutboundDraft"]>[0]
>[0]

type TelegramInboundAttachment = {
  id: string
  kind:
    | "audio"
    | "image"
    | "video"
    | "document"
    | "sticker"
    | "location"
    | "contact"
    | "other"
  placeholder: string
  fileName?: string
  contentType?: string
  sizeBytes?: number
  path?: string
}

interface TelegramServerAppInstance {
  readonly state: TelegramServerStateStore
  readonly start: () => Promise<void>
  readonly shutdown: () => Promise<void>
}

function deriveChatTypeFromTelegramChatKind(
  kind: string,
): "direct" | "group" | "channel" {
  if (kind === "private") return "direct"
  if (kind === "channel") return "channel"
  return "group"
}

function deriveSenderName(ctx: any): string {
  return (
    ctx.from?.first_name ||
    ctx.from?.username ||
    ctx.from?.id?.toString() ||
    "Unknown"
  )
}

function buildPairingInstructions(pairCode: string): string {
  return `Your Telegram account is not paired with Outer yet.\n\nPairing code: \`${pairCode}\`\n\nTo pair, ask your Space in Outer to pair your Telegram with this code.`
}

function buildStartMessage(spaceName: string): string {
  return (
    `This bot answers for the Outer Space ${spaceName}.\n\n` +
    "To pair:\n" +
    "1. DM me anything to get a pairing code\n" +
    "2. Ask your Space in Outer to pair your Telegram with that code\n\n" +
    "After that, your DMs here reach Outer."
  )
}

type TelegramChatRef = {
  readonly botId: string
  readonly chatId: string
  readonly messageThreadId?: number
}

function parseTelegramChatJid(chatJid: string): TelegramChatRef {
  const trimmed = chatJid.trim()
  if (!trimmed.startsWith("tg:")) {
    throw new Error(`Telegram chat JID must start with "tg:": ${chatJid}`)
  }
  const [botId = "", chatId = "", marker, threadId] = trimmed
    .slice(3)
    .split(":")
  if (!botId || !chatId) {
    throw new Error(`Telegram chat JID names no bot and chat: ${chatJid}`)
  }
  const messageThreadId = marker === "topic" ? Number(threadId) : NaN
  return Number.isInteger(messageThreadId) && messageThreadId > 0
    ? { botId, chatId, messageThreadId }
    : { botId, chatId }
}

function telegramChatJid(ref: TelegramChatRef): string {
  return ref.messageThreadId
    ? `tg:${ref.botId}:${ref.chatId}:topic:${ref.messageThreadId}`
    : `tg:${ref.botId}:${ref.chatId}`
}

function telegramMessageNumber(messageId: string): number {
  return Number(messageId.split(":").pop()?.trim() ?? "")
}

function telegramMessageThreadId(ctx: any): number | undefined {
  const decoded = Option.getOrUndefined(decodeTelegramTopicContext(ctx))
  const message = decoded?.message
  const chat = message?.chat ?? decoded?.chat
  const chatType = chat?.type
  const isGroupChat = chatType === "group" || chatType === "supergroup"
  const isForumGroup = isGroupChat && chat?.is_forum === true
  const isTopicMessage = message?.is_topic_message === true
  const value = message?.message_thread_id
  const validThreadId =
    typeof value === "number" && Number.isInteger(value) && value > 0
      ? value
      : undefined

  if (isGroupChat && (isTopicMessage || isForumGroup)) {
    return (
      validThreadId ??
      (isForumGroup ? TELEGRAM_GENERAL_TOPIC_THREAD_ID : undefined)
    )
  }
  if (chatType === "private" && isTopicMessage) {
    return validThreadId
  }
  return undefined
}

function telegramDeliveryRoute(input: {
  botId: string
  chatId: string
  messageId?: string
  messageThreadId?: number
}): OuterChannelDeliveryRoute {
  const laneJid = telegramChatJid(input)
  return {
    routeVersion: 1,
    appChannelId: "telegram",
    laneJid,
    replyToMessageId: input.messageId || undefined,
    parentLaneJid: input.messageThreadId
      ? telegramChatJid({ botId: input.botId, chatId: input.chatId })
      : undefined,
    provider: {
      telegram: {
        chatId: input.chatId,
        messageThreadId: input.messageThreadId || undefined,
      },
    },
  }
}

const TelegramProviderRouteSchema = Schema.Struct({
  telegram: Schema.Struct({
    chatId: Schema.String,
    messageThreadId: Schema.optional(Schema.Number),
  }),
})
const decodeTelegramProviderRoute = Schema.decodeUnknownOption(
  TelegramProviderRouteSchema,
  { onExcessProperty: "error" },
)

function telegramRouteOptions(
  route: OuterChannelDeliveryRoute | null | undefined,
): TelegramSendOptions {
  const provider = decodeTelegramProviderRoute(route?.provider)
  const options: TelegramSendOptions = {}
  if (
    provider._tag === "Some" &&
    provider.value.telegram.messageThreadId !== undefined
  )
    options.message_thread_id = provider.value.telegram.messageThreadId
  return options
}

function isDirectTelegramChatId(chatId: string): boolean {
  return !chatId.startsWith("-")
}

function telegramDraftRunId(draft: TelegramOutboundDraft): string {
  const decoded = decodeTelegramOutboundDraftMetadata(draft.metadata)
  const runId =
    decoded._tag === "Some" ? decoded.value.runId?.trim() : undefined
  return runId || draft.draftId
}

function telegramDraftIdNumber(draftId: string): number {
  let hash = 0
  for (const char of draftId) {
    hash = (hash * 31 + char.charCodeAt(0)) % TELEGRAM_DRAFT_ID_MODULO
  }
  return hash || 1
}

function isNativeTelegramCommand(text: string): boolean {
  const match = text
    .trim()
    .match(/^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s|$)/)
  if (!match) return false
  return TELEGRAM_NATIVE_COMMAND_NAMES.has((match[1] ?? "").toLowerCase())
}

function safeFileName(input: string | undefined, fallback: string): string {
  const trimmed = input?.trim() || fallback
  const baseName = path.basename(trimmed).replace(/[^A-Za-z0-9._-]/g, "_")
  return baseName || fallback
}

function buildReplyOptions(input: {
  replyToMessageId?: string
  route?: OuterChannelDeliveryRoute | null
  ref: TelegramChatRef
}): TelegramSendOptions {
  const options: TelegramSendOptions = input.route
    ? telegramRouteOptions(input.route)
    : input.ref.messageThreadId
      ? { message_thread_id: input.ref.messageThreadId }
      : {}
  const replyTo = input.replyToMessageId
    ? telegramMessageNumber(input.replyToMessageId)
    : NaN
  if (Number.isInteger(replyTo) && replyTo > 0)
    options.reply_parameters = { message_id: replyTo }
  return options
}

function chunkTelegramText(text: string, limit: number): string[] {
  if (!text) {
    return []
  }
  if (text.length <= limit) {
    return [text]
  }

  const chunks: string[] = []
  for (let index = 0; index < text.length; index += limit) {
    chunks.push(text.slice(index, index + limit))
  }
  return chunks
}

function isPhotoAttachment(input: {
  attachmentPath: string
  attachmentMimeType?: string
}): boolean {
  if (input.attachmentMimeType?.startsWith("image/")) {
    return true
  }
  const service = path.extname(input.attachmentPath).toLowerCase()
  return PHOTO_SERVICES.has(service)
}

const TELEGRAM_DOWNLOAD_TIMEOUT_MS = 30_000
const TELEGRAM_MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024
const TELEGRAM_MAX_DRAFT_TRACKING = 256

function trimSet(set: Set<string>, limit: number): void {
  while (set.size > limit) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

function trimMap<V>(map: Map<string, V>, limit: number): void {
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

async function persistTelegramFile(input: {
  bot: TelegramBotLike
  apiRoot: string
  botToken: string
  fileId: string
  downloadDir: string
  fallbackName: string
}): Promise<string | undefined> {
  const file = await input.bot.api.getFile(input.fileId)
  const filePath = file.file_path
  if (!filePath) {
    return undefined
  }

  const response = await fetch(
    `${input.apiRoot}/file/bot${input.botToken}/${filePath}`,
    {
      redirect: "manual",
      signal: AbortSignal.timeout(TELEGRAM_DOWNLOAD_TIMEOUT_MS),
    },
  )
  if (!response.ok) {
    throw new Error(`telegram_file_download_${response.status}`)
  }

  const contentLength = Number(response.headers.get("content-length"))
  if (
    Number.isFinite(contentLength) &&
    contentLength > TELEGRAM_MAX_DOWNLOAD_BYTES
  ) {
    throw new Error("telegram_file_too_large")
  }

  if (response.body === null) {
    return undefined
  }
  const reader = response.body.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > TELEGRAM_MAX_DOWNLOAD_BYTES) {
        await reader.cancel()
        throw new Error("telegram_file_too_large")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (total === 0) {
    return undefined
  }
  const payload = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    payload.set(chunk, offset)
    offset += chunk.byteLength
  }

  const service = path.extname(filePath) || path.extname(input.fallbackName)
  const outputName = safeFileName(
    `${Date.now()}-${input.fallbackName}${service}`,
    `${Date.now()}-${input.fallbackName}`,
  )
  const outputPath = path.join(input.downloadDir, outputName)
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  fs.writeFileSync(outputPath, payload)
  return outputPath
}

function buildQuestionText(input: {
  token: string
  presentation: {
    readonly title?: string
    readonly message: string
    readonly options?: ReadonlyArray<{
      readonly id: string
      readonly label: string
      readonly description?: string
    }>
  }
}): string {
  const lines = [`Outer question [${input.token}]`]
  if (input.presentation.title?.trim()) {
    lines.push(input.presentation.title.trim())
  }
  if (input.presentation.message.trim()) {
    lines.push(input.presentation.message.trim())
  }
  const instructions = buildPermissionOptionInstructions({
    token: input.token,
    options: input.presentation.options || [],
  })
  if (instructions) {
    lines.push("")
    lines.push(instructions)
  }
  return lines.join("\n")
}

const NOT_YOURS_TO_ANSWER =
  "Only the person this asks can answer it, from an account they linked."

function createTelegramServerApp(input: {
  config: TelegramServerConfigApi
  bots: ReadonlyArray<TelegramBot>
  appSocket: TelegramAppSocketRuntime
  state: TelegramServerStateStore
}): TelegramServerAppInstance {
  const state = input.state
  let started = false
  let shuttingDown = false
  const privateChatJids = new Set<string>()
  const draftDisabledRunIds = new Set<string>()
  const draftFailureCounts = new Map<string, number>()
  const draftNextAllowedAtMs = new Map<string, number>()

  const loadAccessState = () =>
    readTelegramAccessState(input.config.accessFilePath)

  const logTelegram = (level: "info" | "warning" | "error", message: string) =>
    input.appSocket.log(level, message)

  const answerFromChat = async (
    reply: Parameters<TelegramAppSocketRuntime["replyToInteraction"]>[0],
  ) => {
    try {
      await input.appSocket.replyToInteraction(reply)
      return true
    } catch (error) {
      await logTelegram(
        "info",
        `Telegram press on request ${reply.requestId} was not taken as its answer: ${Predicate.isError(error) ? error.message : String(error)}`,
      )
      return false
    }
  }

  const disableDraft = async (draft: TelegramOutboundDraft, reason: string) => {
    const runId = telegramDraftRunId(draft)
    if (draftDisabledRunIds.has(runId)) {
      return
    }
    draftDisabledRunIds.add(runId)
    trimSet(draftDisabledRunIds, TELEGRAM_MAX_DRAFT_TRACKING)
    await logTelegram(
      "warning",
      `Telegram draft streaming disabled for run ${runId}: ${reason}`,
    )
  }

  const botRuntime = (client: TelegramBot) => {
    const { bot } = client
    const richMessages = makeTelegramRichMessages(bot)
    let botUsername = client.username
    let receiving: Promise<OuterSocketChannelReceiveEnd> | null = null
    let receivedInWindow = 0
    const pollingGate = client.pollingGate
    const closePolling = () => {
      pollingGate.open = false
      return Promise.resolve(bot.stop()).catch(() => undefined)
    }
    const pendingPermissions = new Map<string, PendingTelegramPermission>()
    const pendingElicitations = new Map<string, PendingTelegramElicitation>()

    const assertToolAccess = (chatJid: string): string => {
      const ref = parseTelegramChatJid(chatJid)
      if (ref.botId !== client.botId) {
        throw new Error(
          `Telegram chat ${chatJid} belongs to another Space's bot`,
        )
      }
      const chatId = ref.chatId
      const accessState = loadAccessState()
      if (isDirectTelegramChatId(chatId)) {
        if (!accessState.pairedDmUserIds.includes(chatId)) {
          throw new Error(`Telegram access is not allowed for ${chatJid}`)
        }
      }
      return chatId
    }

    const stopTypingHeartbeat = async (chatJid: string): Promise<void> => {
      state.clearTypingHeartbeat(chatJid)
    }

    const setTelegramTyping = async (
      chatJid: string,
      isTyping: boolean,
      route: OuterChannelDeliveryRoute | null,
    ) => {
      if (!route) {
        throw new Error(
          `Telegram typing requires route metadata for ${chatJid}`,
        )
      }
      const laneJid = route.laneJid
      if (!isTyping) {
        await stopTypingHeartbeat(laneJid)
        return
      }

      const chatId = assertToolAccess(laneJid)
      await stopTypingHeartbeat(laneJid)
      await bot.api.sendChatAction(
        chatId,
        "typing",
        telegramRouteOptions(route),
      )
      const heartbeat = setInterval(() => {
        void bot.api
          .sendChatAction(chatId, "typing", telegramRouteOptions(route))
          .catch(() => undefined)
      }, 4_000)
      state.setTypingHeartbeat(laneJid, heartbeat)
    }

    const sendTelegramDraft = async (draft: TelegramOutboundDraft) => {
      const runId = telegramDraftRunId(draft)
      if (draftDisabledRunIds.has(runId)) {
        return
      }

      const route = outerChannelDeliveryRouteFromMetadata(draft.metadata)
      if (!route) {
        await disableDraft(draft, "missing route metadata")
        return
      }
      const chatJid = route.laneJid

      let chatId: string
      try {
        chatId = assertToolAccess(chatJid)
      } catch (error) {
        draftDisabledRunIds.add(runId)
        trimSet(draftDisabledRunIds, TELEGRAM_MAX_DRAFT_TRACKING)
        await logTelegram(
          "warning",
          Predicate.isError(error) ? error.message : String(error),
        )
        return
      }

      const accessState = loadAccessState()
      if (
        !isDirectTelegramChatId(chatId) ||
        (!privateChatJids.has(chatJid) &&
          !accessState.pairedDmUserIds.includes(chatId))
      ) {
        return
      }

      const now = Date.now()
      if ((draftNextAllowedAtMs.get(runId) ?? 0) > now) {
        return
      }

      const text = draft.text.trim()
      if (!text) {
        return
      }

      const chunkLimit = Math.max(
        1,
        Math.min(
          accessState.chunkLimit || TELEGRAM_RICH_MESSAGE_MAX_CHARS,
          TELEGRAM_RICH_MESSAGE_MAX_CHARS,
        ),
      )
      const preview = chunkTelegramText(text, chunkLimit)[0]?.trim()
      if (!preview) {
        return
      }

      try {
        draftNextAllowedAtMs.set(runId, now + accessState.draftUpdateIntervalMs)
        trimMap(draftNextAllowedAtMs, TELEGRAM_MAX_DRAFT_TRACKING)
        await Effect.runPromise(
          richMessages.sendDraft({
            chatId: Number(chatId),
            draftId: telegramDraftIdNumber(draft.draftId),
            markdown: preview,
            options: telegramRouteOptions(route),
          }),
        )
        draftFailureCounts.delete(runId)
      } catch (caught) {
        const error = Predicate.isError(caught)
          ? caught
          : new Error(String(caught))
        const retryAfterMs = telegramRetryAfterMs(error)
        draftNextAllowedAtMs.set(
          runId,
          now + Math.max(accessState.draftUpdateIntervalMs, retryAfterMs ?? 0),
        )
        trimMap(draftNextAllowedAtMs, TELEGRAM_MAX_DRAFT_TRACKING)
        const failures = (draftFailureCounts.get(runId) ?? 0) + 1
        draftFailureCounts.set(runId, failures)
        trimMap(draftFailureCounts, TELEGRAM_MAX_DRAFT_TRACKING)
        const shouldDisable =
          failures >= TELEGRAM_DRAFT_FAILURE_DISABLE_THRESHOLD
        if (shouldDisable) {
          draftDisabledRunIds.add(runId)
          trimSet(draftDisabledRunIds, TELEGRAM_MAX_DRAFT_TRACKING)
        }
        await logTelegram(
          "warning",
          shouldDisable
            ? `Telegram rich draft streaming disabled for run ${runId} after ${failures} failures: ${error.message}`
            : `Telegram rich draft frame failed for run ${runId} (${failures}/${TELEGRAM_DRAFT_FAILURE_DISABLE_THRESHOLD}): ${error.message}`,
        )
      }
    }

    const sendQuestionToChat = async (inputRequest: {
      requestId: string
      chatJid: string
      presentation: {
        readonly title?: string
        readonly message: string
        readonly options?: ReadonlyArray<{
          readonly id: string
          readonly label: string
          readonly description?: string
        }>
      }
    }) => {
      const chatId = assertToolAccess(inputRequest.chatJid)
      const token = state.getOrCreatePermissionToken(inputRequest.requestId)
      const options = inputRequest.presentation.options || []
      const keyboard = new InlineKeyboard()
      options.forEach((option, index) => {
        keyboard.text(option.label, `outer:perm:${token}:${index}`)
      })

      const sent = await bot.api.sendMessage(
        chatId,
        buildQuestionText({
          token,
          presentation: inputRequest.presentation,
        }),
        {
          reply_markup: keyboard,
        },
      )
      pendingPermissions.set(inputRequest.requestId, {
        requestId: inputRequest.requestId,
        token,
        chatId,
        chatJid: inputRequest.chatJid,
        options: options.map((option) => ({
          id: option.id,
          label: option.label,
          description: option.description || undefined,
        })),
      })
      state.rememberPermissionTargetChatId(inputRequest.requestId, chatId)
      state.rememberPermissionMessages(inputRequest.requestId, [
        {
          chatId: String(sent.chat?.id ?? chatId),
          messageId: String(sent.message_id),
        },
      ])
    }

    const handlePermissionTextReply = async (ctx: any): Promise<boolean> => {
      const text = ctx.message?.text || ""
      const match = text.match(/^\s*([A-Z0-9_-]{6,})\s+(\d+)\s*$/i)
      if (!match) {
        return false
      }

      const [, token, optionIndexRaw] = match
      const requestId = state.resolvePermissionRequestId(token)
      if (!requestId) {
        await ctx.reply(`No pending request matches ${token}.`)
        return true
      }

      const pending = pendingPermissions.get(requestId)
      if (!pending) {
        return false
      }
      const chatId = ctx.chat?.id?.toString() || ""
      if (pending.chatId && pending.chatId !== chatId) {
        await ctx.reply("This chat cannot answer that request.")
        return true
      }

      const parsed = parseInteractionPermissionOptionReply(
        pending.options,
        optionIndexRaw || "",
      )
      if (!parsed.ok) {
        await ctx.reply("error" in parsed ? parsed.error : "Invalid option.")
        return true
      }

      const answered = await answerFromChat({
        kind: "question",
        requestId,
        optionId: parsed.option.id,
        presser: ctx.from?.id?.toString() || "",
      })
      if (!answered) {
        await ctx.reply(NOT_YOURS_TO_ANSWER)
        return true
      }
      pendingPermissions.delete(requestId)
      state.clearPermissionRequest(requestId)
      await ctx.reply(`Selected ${parsed.option.label}.`)
      return true
    }

    const sendElicitationRequestToChat = async (inputRequest: {
      requestId: string
      chatJid: string
      message: string
      question: unknown
      meta?: unknown
    }) => {
      const chatId = assertToolAccess(inputRequest.chatJid)
      const token = state.getOrCreatePermissionToken(inputRequest.requestId)
      state.rememberPermissionTargetChatId(inputRequest.requestId, chatId)

      const resolved = resolveInteractionFormFields(inputRequest.question)
      if (!resolved.supported) {
        const reason =
          "reason" in resolved
            ? resolved.reason
            : "Unsupported elicitation schema."
        pendingElicitations.delete(inputRequest.requestId)
        await bot.api.sendMessage(
          chatId,
          `Outer request [${token}] could not be completed in Telegram.\n\n${reason}`,
        )
        await input.appSocket.replyToInteraction({
          kind: "elicitation",
          requestId: inputRequest.requestId,
          decision: "cancel",
        })
        return
      }

      const pending: PendingTelegramElicitation = {
        requestId: inputRequest.requestId,
        token,
        chatId,
        chatJid: inputRequest.chatJid,
        message: inputRequest.message,
        fields: resolved.fields,
        values: {},
        fieldIndex: 0,
        meta: inputRequest.meta,
      }
      pendingElicitations.set(inputRequest.requestId, pending)

      if (pending.fields.length === 0) {
        await bot.api.sendMessage(
          chatId,
          [
            `Outer request [${token}]`,
            inputRequest.message.trim(),
            "",
            `Reply "submit ${token}" to continue, "decline ${token}" to refuse, or "cancel ${token}" to cancel.`,
          ].join("\n"),
        )
        return
      }

      await bot.api.sendMessage(
        chatId,
        buildInteractionFormPrompt({
          token,
          message: inputRequest.message,
          field: pending.fields[0]!,
          index: 0,
          total: pending.fields.length,
        }),
      )
    }

    const handleElicitationTextReply = async (ctx: any): Promise<boolean> => {
      const text = ctx.message?.text || ""
      const senderId = ctx.from?.id?.toString() || ""
      const username = deriveSenderName(ctx)
      const chatId = ctx.chat?.id?.toString() || ""

      const decisionMatch = text.match(
        /^\s*(submit|decline|cancel)\s+([A-Z0-9_-]{6,})\s*$/i,
      )
      if (decisionMatch) {
        const [, decisionRaw, token] = decisionMatch
        const decision = (decisionRaw || "").toLowerCase()
        const requestId = state.resolvePermissionRequestId(token)
        if (!requestId) {
          await ctx.reply(`No pending request matches ${token}.`)
          return true
        }

        const pending = pendingElicitations.get(requestId)
        if (!pending) {
          return false
        }
        if (pending.chatId && pending.chatId !== chatId) {
          await ctx.reply("This chat cannot answer that request.")
          return true
        }
        if (
          decision === "submit" &&
          pending.fieldIndex < pending.fields.length
        ) {
          await ctx.reply(
            `Request ${token} still needs more fields. Reply with "${token} <value>" for the current field.`,
          )
          return true
        }

        void username
        const answered = await answerFromChat({
          kind: "elicitation",
          requestId,
          decision,
          content: decision === "submit" ? pending.values : undefined,
          meta: pending.meta,
          presser: senderId,
        })
        if (!answered) {
          await ctx.reply(NOT_YOURS_TO_ANSWER)
          return true
        }
        pendingElicitations.delete(requestId)
        state.clearPermissionRequest(requestId)
        await ctx.reply(
          decision === "submit"
            ? `Submitted ${token} to Outer.`
            : decision === "decline"
              ? `Declined ${token}.`
              : `Canceled ${token}.`,
        )
        return true
      }

      const valueMatch = text.match(/^\s*([A-Z0-9_-]{6,})\s+([\s\S]+?)\s*$/i)
      if (!valueMatch) {
        return false
      }

      const [, token, rawValue] = valueMatch
      const requestId = state.resolvePermissionRequestId(token)
      if (!requestId) {
        return false
      }
      const pending = pendingElicitations.get(requestId)
      if (!pending) {
        return false
      }
      if (pending.chatId && pending.chatId !== chatId) {
        await ctx.reply("This chat cannot answer that request.")
        return true
      }
      if (!loadAccessState().pairedDmUserIds.includes(senderId)) {
        await ctx.reply(NOT_YOURS_TO_ANSWER)
        return true
      }

      const field = pending.fields[pending.fieldIndex]
      if (!field) {
        await ctx.reply(`Request ${token} is ready. Reply "submit ${token}".`)
        return true
      }

      const parsed = parseInteractionFormReply(field, rawValue || "")
      if (!parsed.ok) {
        const message =
          "error" in parsed ? parsed.error : "Invalid elicitation response."
        await ctx.reply(message)
        await ctx.reply(
          buildInteractionFormPrompt({
            token,
            message: pending.message,
            field,
            index: pending.fieldIndex,
            total: pending.fields.length,
          }),
        )
        return true
      }

      pending.values[field.key] = parsed.value
      pending.fieldIndex += 1
      const nextField = pending.fields[pending.fieldIndex]
      if (nextField) {
        await ctx.reply(
          buildInteractionFormPrompt({
            token,
            message: pending.message,
            field: nextField,
            index: pending.fieldIndex,
            total: pending.fields.length,
          }),
        )
        return true
      }

      await ctx.reply(
        buildInteractionSummary({
          token,
          message: pending.message,
          fields: pending.fields,
          values: pending.values,
        }),
      )
      return true
    }

    const maybeSendPairingInstructions = async (ctx: any): Promise<boolean> => {
      if (ctx.chat?.type !== "private") {
        return false
      }

      const senderId = ctx.from?.id?.toString()
      if (!senderId) {
        return false
      }

      const accessState = loadAccessState()
      if (accessState.pairedDmUserIds.includes(senderId)) {
        return false
      }

      const pairing = upsertPendingTelegramPairing({
        userDataDir: input.config.pairingsUserDataDir,
        userId: senderId,
        username: deriveSenderName(ctx),
      })

      await ctx.reply(buildPairingInstructions(pairing.code), {
        parse_mode: "Markdown",
      })
      return true
    }

    const telegramMessageAddressesOuter = (
      ctx: any,
      content: string,
    ): boolean => {
      if (!botUsername) {
        return false
      }

      const entities =
        ctx.message?.entities || ctx.message?.caption_entities || []
      const text = content
      const isMentioned = entities.some((entity: any) => {
        if (entity.type !== "mention") {
          return false
        }
        const mentionText = text
          .substring(entity.offset, entity.offset + entity.length)
          .toLowerCase()
        return mentionText === `@${botUsername.toLowerCase()}`
      })
      const isReplyToBot =
        ctx.message?.reply_to_message?.from?.username?.toLowerCase() ===
        botUsername.toLowerCase()

      return isMentioned || isReplyToBot
    }

    const dispatchInboundMessage = async (inputMessage: {
      ctx: any
      content: string
      attachments?: TelegramInboundAttachment[]
    }) => {
      const ctx = inputMessage.ctx
      const senderId = ctx.from?.id?.toString()
      if (!senderId) {
        await logTelegram(
          "warning",
          `Telegram inbound message ${ctx.message?.message_id ?? "unknown"} was ignored because sender id is missing`,
        )
        return
      }

      if (await maybeSendPairingInstructions(ctx)) {
        return
      }

      const accessState = loadAccessState()
      const chatId = ctx.chat?.id?.toString() || ""
      const messageThreadId = telegramMessageThreadId(ctx)
      const messageId = ctx.message?.message_id?.toString()
      const route = telegramDeliveryRoute({
        botId: client.botId,
        chatId,
        messageId: messageId || undefined,
        messageThreadId: messageThreadId || undefined,
      })
      const chatJid = route.laneJid
      if (!chatId) {
        await logTelegram(
          "warning",
          `Telegram inbound message ${ctx.message?.message_id ?? "unknown"} from ${senderId} was ignored because chat id is missing`,
        )
        return
      }

      const paired = accessState.pairedDmUserIds.includes(senderId)
      if (ctx.chat?.type === "private" && !paired) {
        await logTelegram(
          "warning",
          `Telegram DM ${ctx.message?.message_id ?? "unknown"} from ${senderId} was ignored because the sender is not paired`,
        )
        return
      }

      const timestamp = new Date((ctx.message?.date || 0) * 1_000).toISOString()
      const senderName = deriveSenderName(ctx)
      const chatType = deriveChatTypeFromTelegramChatKind(ctx.chat.type)
      if (ctx.chat.type === "private") {
        privateChatJids.add(chatJid)
      }
      const channelName =
        ctx.chat.type === "private" ? senderName : ctx.chat?.title || chatJid
      const content = inputMessage.content
      const addressed = telegramMessageAddressesOuter(ctx, content)
      const externalEventId = telegramExternalEventId({
        botId: client.botId,
        chatId,
        messageId: messageId || `${Date.now()}`,
      })
      const ingress = makeTelegramMessagePayload({
        actorId: senderId,
        actorName: senderName,
        spaceId: client.spaceId,
        botId: client.botId,
        chatId,
        kind: chatType,
        threadId: messageThreadId ? messageThreadId.toString() : undefined,
        addressed,
        botHandle: botUsername ? `@${botUsername}` : undefined,
        externalEventId,
        text: content,
        reply: {
          routeVersion: 1,
          appChannelId: "telegram",
          laneJid: route.laneJid,
          replyToMessageId: route.replyToMessageId || undefined,
          parentLaneJid: route.parentLaneJid || undefined,
        },
      })

      void bot.api
        .sendChatAction(chatId, "typing", telegramRouteOptions(route))
        .catch(() => undefined)
      const ackReaction = Schema.decodeUnknownOption(
        TelegramReactionEmojiSchema,
      )(accessState.ackReaction)
      if (ackReaction._tag === "Some" && messageId) {
        void bot.api
          .setMessageReaction(chatId, Number(messageId), [
            { type: "emoji", emoji: ackReaction.value },
          ])
          .catch(() => undefined)
      }

      receivedInWindow += 1
      await input.appSocket.submitInboundMessage({
        chatJid,
        chatType,
        channelName: channelName || undefined,
        message: {
          id: externalEventId,
          replyToMessageId: ctx.message?.reply_to_message?.message_id
            ? telegramExternalEventId({
                botId: client.botId,
                chatId,
                messageId: String(ctx.message.reply_to_message.message_id),
              })
            : undefined,
          content,
          timestamp,
          sender: senderId,
          senderName,
          attachments: inputMessage.attachments?.length
            ? inputMessage.attachments
            : undefined,
        },
        metadata: {
          messageId: externalEventId,
          senderId,
          route,
          ingress,
        },
      })
    }

    const retryFile = path.join(
      path.dirname(input.config.accessFilePath),
      `pending-messages-${client.botId}.json`,
    )
    const retry = Effect.runSync(
      makeChannelMessageRetry({
        label: "Telegram message",
        itemSchema: Schema.Struct({ message: Schema.Json }),
        store: {
          load: Effect.sync(() =>
            fs.existsSync(retryFile)
              ? fs.readFileSync(retryFile, "utf8")
              : null,
          ),
          save: (text) =>
            Effect.sync(() => {
              fs.writeFileSync(`${retryFile}.next`, text)
              fs.renameSync(`${retryFile}.next`, retryFile)
            }),
        },
        attempt: (item, at) =>
          Effect.promise(() => deliverStoredMessage(item.message, at)),
        untaken: (item, reason) =>
          Effect.promise(() => tellUntaken(item.message, reason)),
        log: (level, text) => Effect.promise(() => logTelegram(level, text)),
      }),
    )

    const storedKey = (message: any) =>
      telegramExternalEventId({
        botId: client.botId,
        chatId: message?.chat?.id?.toString() || "",
        messageId: message?.message_id?.toString() || "",
      })

    const handOff = async (ctx: any) => {
      const message: Schema.Json = JSON.parse(JSON.stringify(ctx.message))
      await Effect.runPromise(retry.handle(storedKey(ctx.message), { message }))
    }

    const tellUntaken = async (message: any, reason: string) => {
      const forOuter =
        message?.chat?.type === "private" ||
        telegramMessageAddressesOuter(
          { message },
          message?.text ?? message?.caption ?? "",
        )
      if (!forOuter) return false
      await bot.api.sendMessage(
        message.chat.id,
        channelMessageUntakenText(reason),
        {
          reply_parameters: { message_id: message.message_id },
          ...(message.message_thread_id
            ? { message_thread_id: message.message_thread_id }
            : {}),
        },
      )
      return true
    }

    const handleTextMessage = async (ctx: any) => {
      if (await maybeSendPairingInstructions(ctx)) {
        return
      }
      if (await handlePermissionTextReply(ctx)) {
        return
      }
      if (await handleElicitationTextReply(ctx)) {
        return
      }
      if (isNativeTelegramCommand(ctx.message.text || "")) {
        return
      }
      await handOff(ctx)
    }

    const buildDownloadedAttachment = async (inputAttachment: {
      ctx: any
      fileId: string
      kind: TelegramInboundAttachment["kind"]
      placeholder: string
      contentType?: string
      fileName?: string
      sizeBytes?: number
      fallbackName: string
    }): Promise<{
      readonly attachment: TelegramInboundAttachment
      readonly failure: string | undefined
    }> => {
      let attachmentPath: string | undefined
      let failure: string | undefined
      try {
        attachmentPath = await persistTelegramFile({
          bot,
          apiRoot: client.apiRoot,
          botToken: client.botToken,
          fileId: inputAttachment.fileId,
          downloadDir: input.config.downloadDir,
          fallbackName: inputAttachment.fallbackName,
        })
        if (!attachmentPath) failure = "Telegram gave no file for it"
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
        await logTelegram(
          "warning",
          `Failed to persist Telegram attachment ${inputAttachment.fileId} from message ${
            inputAttachment.ctx.message?.message_id ?? "unknown"
          }: ${failure}`,
        )
      }

      return {
        attachment: {
          id: inputAttachment.fileId,
          kind: inputAttachment.kind,
          placeholder: inputAttachment.placeholder,
          fileName: inputAttachment.fileName || undefined,
          contentType: inputAttachment.contentType || undefined,
          sizeBytes: inputAttachment.sizeBytes,
          path: attachmentPath || undefined,
        },
        failure,
      }
    }

    const mediaOf = (message: any) => {
      const caption: string = message.caption?.trim() || ""
      const photos = message.photo || []
      const largestPhoto = photos[photos.length - 1]
      if (largestPhoto)
        return {
          caption,
          placeholder: "[Photo]",
          file: {
            fileId: largestPhoto.file_id,
            kind: "image" as const,
            contentType: "image/jpeg",
            sizeBytes: largestPhoto.file_size,
            fallbackName: largestPhoto.file_unique_id || largestPhoto.file_id,
          },
        }
      const video = message.video
      if (video)
        return {
          caption,
          placeholder: "[Video]",
          file: {
            fileId: video.file_id,
            kind: "video" as const,
            contentType: video.mime_type,
            fileName: video.file_name,
            sizeBytes: video.file_size,
            fallbackName: video.file_name || video.file_id,
          },
        }
      const voice = message.voice
      if (voice)
        return {
          caption,
          placeholder: "[Voice message]",
          file: {
            fileId: voice.file_id,
            kind: "audio" as const,
            contentType: voice.mime_type,
            sizeBytes: voice.file_size,
            fallbackName: voice.file_unique_id || voice.file_id,
          },
        }
      const audio = message.audio
      if (audio)
        return {
          caption,
          placeholder: "[Audio]",
          file: {
            fileId: audio.file_id,
            kind: "audio" as const,
            contentType: audio.mime_type,
            fileName: audio.file_name,
            sizeBytes: audio.file_size,
            fallbackName: audio.file_name || audio.file_id,
          },
        }
      const document = message.document
      if (document) {
        const name = document.file_name || "file"
        return {
          caption,
          placeholder: `[Document: ${name}]`,
          file: {
            fileId: document.file_id,
            kind: "document" as const,
            contentType: document.mime_type,
            fileName: document.file_name,
            sizeBytes: document.file_size,
            fallbackName: document.file_name || document.file_id,
          },
        }
      }
      if (message.sticker) {
        const emoji = message.sticker.emoji || ""
        const placeholder = emoji ? `[Sticker ${emoji}]` : "[Sticker]"
        return {
          caption: "",
          placeholder,
          attachment: {
            id: message.sticker.file_id || `sticker:${message.message_id}`,
            kind: "sticker" as const,
            placeholder,
            sizeBytes: message.sticker.file_size,
          },
        }
      }
      if (message.location)
        return {
          caption: "",
          placeholder: "[Location]",
          attachment: {
            id: `location:${message.message_id}`,
            kind: "location" as const,
            placeholder: "[Location]",
          },
        }
      if (message.contact)
        return {
          caption: "",
          placeholder: "[Contact]",
          attachment: {
            id: `contact:${message.message_id}`,
            kind: "contact" as const,
            placeholder: "[Contact]",
          },
        }
      return null
    }

    const deliverStoredMessage = async (
      message: any,
      at: ChannelMessageTry,
    ): Promise<ChannelMessageOutcome> => {
      const ctx = {
        message,
        chat: message?.chat,
        from: message?.from,
        reply: (
          text: string,
          other?: Parameters<typeof bot.api.sendMessage>[2],
        ) =>
          bot.api.sendMessage(message.chat.id, text, {
            ...(message.message_thread_id
              ? { message_thread_id: message.message_thread_id }
              : {}),
            ...other,
          }),
      }
      if (await maybeSendPairingInstructions(ctx)) {
        return channelMessageTaken
      }
      if (Predicate.isString(message?.text)) {
        await dispatchInboundMessage({ ctx, content: message.text })
        return channelMessageTaken
      }
      const media = mediaOf(message)
      if (media === null) return channelMessageTaken
      if (media.attachment) {
        await dispatchInboundMessage({
          ctx,
          content: media.placeholder,
          attachments: [media.attachment],
        })
        return channelMessageTaken
      }
      const built = await buildDownloadedAttachment({
        ctx,
        placeholder: media.placeholder,
        ...media.file,
      })
      if (built.failure !== undefined && !at.last)
        return channelMessageAgain(
          `Telegram's file could not be fetched: ${built.failure}`,
        )
      const placeholder =
        built.failure === undefined
          ? media.placeholder
          : channelFileUnfetched(media.placeholder, "Telegram")
      try {
        await dispatchInboundMessage({
          ctx,
          content:
            media.caption.length > 0
              ? built.failure === undefined
                ? media.caption
                : `${media.caption}\n${placeholder}`
              : placeholder,
          attachments: [{ ...built.attachment, placeholder }],
        })
      } finally {
        if (built.attachment.path) {
          fs.rmSync(built.attachment.path, { force: true })
        }
      }
      return channelMessageTaken
    }

    const replyToTelegram = async (args: {
      chatJid: string
      route?: OuterChannelDeliveryRoute | null
      text?: string
      replyToMessageId?: string
      attachmentPath?: string
      attachmentMimeType?: string
      attachmentFileName?: string
    }) => {
      if (!args.text && !args.attachmentPath) {
        throw new Error("Telegram reply requires text or an attachment")
      }

      const chatId = assertToolAccess(args.chatJid)
      const ref = parseTelegramChatJid(args.chatJid)
      const accessState = loadAccessState()
      const chunkLimit = Math.max(
        1,
        Math.min(
          accessState.chunkLimit || TELEGRAM_RICH_MESSAGE_MAX_CHARS,
          TELEGRAM_RICH_MESSAGE_MAX_CHARS,
        ),
      )
      const chunks = chunkTelegramText(args.text || "", chunkLimit)
      const sentIds: number[] = []

      for (let index = 0; index < chunks.length; index += 1) {
        const sent = await Effect.runPromise(
          richMessages.sendMessage({
            chatId,
            markdown: chunks[index] || "",
            options: {
              ...buildReplyOptions({
                replyToMessageId:
                  index === 0 ? args.replyToMessageId : undefined,
                route: args.route,
                ref,
              }),
            },
          }),
        )
        sentIds.push(sent.messageId)
      }

      if (args.attachmentPath) {
        if (!fs.existsSync(args.attachmentPath)) {
          throw new Error(
            `Attachment path does not exist: ${args.attachmentPath}`,
          )
        }

        const inputFile = new InputFile(
          args.attachmentPath,
          args.attachmentFileName || undefined,
        )
        if (
          isPhotoAttachment({
            attachmentPath: args.attachmentPath,
            attachmentMimeType: args.attachmentMimeType,
          })
        ) {
          const sent = await bot.api.sendPhoto(chatId, inputFile, {
            ...buildReplyOptions({
              replyToMessageId: args.replyToMessageId,
              route: args.route,
              ref,
            }),
          })
          sentIds.push(sent.message_id)
        } else {
          const sent = await bot.api.sendDocument(chatId, inputFile, {
            ...buildReplyOptions({
              replyToMessageId: args.replyToMessageId,
              route: args.route,
              ref,
            }),
          })
          sentIds.push(sent.message_id)
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text:
              sentIds.length === 1
                ? `Sent Telegram message ${sentIds[0]}`
                : `Sent Telegram messages ${sentIds.join(", ")}`,
          },
        ],
        structuredContent: {
          messageIds: sentIds,
          chatJid: args.route?.laneJid ?? telegramChatJid(ref),
        },
      }
    }

    const reactToTelegramMessage = (args: {
      chatJid: string
      messageId: string
      emoji: string
      action: "add" | "remove"
    }) =>
      Effect.gen(function* () {
        const chatId = yield* Effect.try(() => assertToolAccess(args.chatJid))
        const emoji = yield* Schema.decodeUnknownEffect(
          TelegramReactionEmojiSchema,
        )(args.emoji)
        yield* Effect.tryPromise(() =>
          bot.api.setMessageReaction(
            chatId,
            telegramMessageNumber(args.messageId),
            args.action === "remove" ? [] : [{ type: "emoji", emoji }],
          ),
        )
        return {
          content: [
            {
              type: "text" as const,
              text: `${args.action === "add" ? "Added" : "Removed"} reaction ${args.emoji}`,
            },
          ],
          structuredContent: { messageId: args.messageId, emoji: args.emoji },
        }
      })

    const editTelegramMessage = async (args: {
      chatJid: string
      messageId: string
      text: string
    }) => {
      const chatId = assertToolAccess(args.chatJid)
      await bot.api.editMessageText(
        chatId,
        telegramMessageNumber(args.messageId),
        args.text,
      )
      return {
        content: [
          {
            type: "text" as const,
            text: `Edited Telegram message ${args.messageId}`,
          },
        ],
        structuredContent: {
          messageId: args.messageId,
        },
      }
    }

    const syncTelegramBotCommands = async () => {
      if (typeof bot.api.setMyCommands !== "function") {
        return
      }
      await bot.api.setMyCommands([...TELEGRAM_NATIVE_BOT_COMMANDS])
    }

    const markStarted = (botInfo: { username: string; id: number }) => {
      botUsername = botInfo.username
      void logTelegram(
        "info",
        `Telegram bot receiving as @${botInfo.username} (${botInfo.id}) for Space ${client.spaceSlug}`,
      )
      void syncTelegramBotCommands().catch(() => undefined)
    }

    const stopReceiving = async () => {
      const current = receiving
      if (current === null) return
      await closePolling()
      await current.catch(() => undefined)
    }

    const receiveOnce = async (
      window: OuterSocketChannelReceiveWindow,
    ): Promise<OuterSocketChannelReceiveEnd> => {
      receivedInWindow = 0
      pollingGate.open = true
      pollingGate.stillHere = window.stillHere
      const stop = () => {
        void closePolling()
      }
      const timer = setTimeout(stop, window.windowMs)
      const retrying = setInterval(() => {
        void Effect.runPromise(retry.retryPending)
      }, CHANNEL_MESSAGE_RETRY_EVERY_MS)
      window.signal.addEventListener("abort", stop, { once: true })
      try {
        if (!window.signal.aborted)
          await Promise.resolve(bot.start({ onStart: markStarted }))
        return {
          outcome: window.signal.aborted ? "stopped" : "elapsed",
          received: receivedInWindow,
        }
      } catch (error) {
        if (error instanceof GrammyError && error.error_code === 409)
          return {
            outcome: "conflict",
            received: receivedInWindow,
            message:
              "Telegram says another computer is receiving for this bot, so this computer stopped receiving.",
          }
        return {
          outcome: "failed",
          received: receivedInWindow,
          message: `Telegram receiving stopped: ${
            Predicate.isError(error) ? error.message : String(error)
          }`,
        }
      } finally {
        pollingGate.open = false
        clearTimeout(timer)
        clearInterval(retrying)
        window.signal.removeEventListener("abort", stop)
      }
    }

    const receiveWindow = async (
      window: OuterSocketChannelReceiveWindow,
    ): Promise<OuterSocketChannelReceiveEnd> => {
      await stopReceiving()
      if (shuttingDown)
        return {
          outcome: "stopped",
          received: 0,
          message: "The Telegram app is shutting down.",
        }
      const current = receiveOnce(window)
      receiving = current
      try {
        return await current
      } finally {
        if (receiving === current) receiving = null
      }
    }

    const registerHandlers = () => {
      bot.command("start", async (ctx) => {
        if (ctx.chat?.type !== "private") {
          return
        }
        await ctx.reply(buildStartMessage(client.spaceName))
      })

      bot.command("status", async (ctx) => {
        if (ctx.chat?.type !== "private") {
          return
        }
        const senderId = ctx.from?.id?.toString()
        if (!senderId) {
          return
        }
        const accessState = loadAccessState()
        if (accessState.pairedDmUserIds.includes(senderId)) {
          await ctx.reply(`Paired as ${deriveSenderName(ctx)}.`)
          return
        }
        const pairing =
          readPendingTelegramPairings(input.config.pairingsUserDataDir).find(
            (entry) => entry.userId === senderId,
          ) || null
        if (pairing?.code) {
          await ctx.reply(
            `Pending pairing. Finish it in Outer with code ${pairing.code}.`,
          )
          return
        }
        await ctx.reply("Not paired yet. Send a message to get a pairing code.")
      })

      bot.command("chatid", async (ctx) => {
        const chatId = ctx.chat?.id
        const chatType = ctx.chat?.type
        const chatName =
          chatType === "private"
            ? deriveSenderName(ctx)
            : ctx.chat?.title || "Unknown"

        await ctx.reply(
          `Chat ID: \`${telegramChatJid({ botId: client.botId, chatId: String(chatId) })}\`\nName: ${chatName}\nType: ${chatType}`,
          { parse_mode: "Markdown" },
        )
      })

      bot.command("ping", async (ctx) => {
        await ctx.reply("Outer is online.")
      })

      bot.on("message:text", async (ctx) => {
        await handleTextMessage(ctx)
      })
      bot.on("message:photo", async (ctx) => {
        await handOff(ctx)
      })
      bot.on("message:video", async (ctx) => {
        await handOff(ctx)
      })
      bot.on("message:voice", async (ctx) => {
        await handOff(ctx)
      })
      bot.on("message:audio", async (ctx) => {
        await handOff(ctx)
      })
      bot.on("message:document", async (ctx) => {
        await handOff(ctx)
      })
      bot.on("message:sticker", async (ctx) => {
        await handOff(ctx)
      })
      bot.on("message:location", async (ctx) => {
        await handOff(ctx)
      })
      bot.on("message:contact", async (ctx) => {
        await handOff(ctx)
      })
      bot.on("callback_query:data", async (ctx) => {
        const match = ctx.callbackQuery?.data?.match(
          /^outer:perm:([^:]+):(\d+)$/,
        )
        if (!match) {
          if (typeof ctx.answerCallbackQuery === "function") {
            await Promise.resolve(ctx.answerCallbackQuery()).catch(
              () => undefined,
            )
          }
          return
        }

        const [, token, optionIndexRaw] = match
        const requestId = state.resolvePermissionRequestId(token)
        if (!requestId) {
          if (typeof ctx.answerCallbackQuery === "function") {
            await Promise.resolve(
              ctx.answerCallbackQuery({
                text: "That request has expired.",
              }),
            ).catch(() => undefined)
          }
          return
        }

        const targetChatId = state.getPermissionTargetChatId(requestId)
        const callbackChatId = ctx.chat?.id?.toString() || ""
        if (targetChatId && callbackChatId !== targetChatId) {
          if (typeof ctx.answerCallbackQuery === "function") {
            await Promise.resolve(
              ctx.answerCallbackQuery({
                text: "This chat cannot answer that request.",
              }),
            ).catch(() => undefined)
          }
          return
        }

        const pending = pendingPermissions.get(requestId)
        const option = pending?.options[Number(optionIndexRaw)]
        if (!option) {
          if (typeof ctx.answerCallbackQuery === "function") {
            await Promise.resolve(
              ctx.answerCallbackQuery({
                text: "That option is no longer available.",
              }),
            ).catch(() => undefined)
          }
          return
        }

        const answered = await answerFromChat({
          kind: "question",
          requestId,
          optionId: option.id,
          presser: ctx.from?.id?.toString() || "",
        })
        if (!answered) {
          if (typeof ctx.answerCallbackQuery === "function") {
            await Promise.resolve(
              ctx.answerCallbackQuery({ text: NOT_YOURS_TO_ANSWER }),
            ).catch(() => undefined)
          }
          return
        }
        pendingPermissions.delete(requestId)
        state.clearPermissionRequest(requestId)
        if (typeof ctx.answerCallbackQuery === "function") {
          await Promise.resolve(
            ctx.answerCallbackQuery({
              text: `Selected ${option.label}.`,
            }),
          ).catch(() => undefined)
        }
        const message = ctx.callbackQuery?.message
        if (message?.text && typeof ctx.editMessageText === "function") {
          await Promise.resolve(
            ctx.editMessageText(
              `${message.text}\n\nSelected ${option.label} by ${deriveSenderName(ctx)}.`,
              {
                reply_markup: undefined,
              },
            ),
          ).catch(() => undefined)
        }
      })

      bot.catch((error) => {
        void logTelegram(
          "error",
          `Telegram bot error: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      })
    }

    const forgetRequest = (requestId: string) => {
      pendingPermissions.delete(requestId)
      pendingElicitations.delete(requestId)
    }

    const stop = async () => {
      await stopReceiving()
    }

    return {
      client,
      sendQuestionToChat,
      sendElicitationRequestToChat,
      forgetRequest,
      replyToTelegram,
      sendTelegramDraft,
      setTelegramTyping,
      reactToTelegramMessage,
      editTelegramMessage,
      registerHandlers,
      receiveWindow,
      stop,
    }
  }

  const runtimes = new Map(
    input.bots.map((client) => [client.botId, botRuntime(client)] as const),
  )

  const runtimeForJid = (chatJid: string) => {
    const runtime = runtimes.get(parseTelegramChatJid(chatJid).botId)
    if (!runtime) {
      throw new Error(`No Telegram bot here answers for ${chatJid}`)
    }
    return runtime
  }

  return {
    state,
    start: async () => {
      if (started) {
        return
      }
      started = true

      input.appSocket.onInteractionRequest(async (request) => {
        const notification = Schema.decodeUnknownSync(
          telegramInteractionRequestNotificationSchema,
        )({
          method: "notifications/outer/telegram/interaction_request",
          params: request,
        })
        const runtime = runtimeForJid(notification.params.chatJid)
        if (notification.params.kind === "question") {
          await runtime.sendQuestionToChat({
            requestId: notification.params.requestId,
            chatJid: notification.params.chatJid,
            presentation: notification.params.presentation,
          })
          return
        }

        await runtime.sendElicitationRequestToChat({
          requestId: notification.params.requestId,
          chatJid: notification.params.chatJid,
          message: notification.params.presentation.message,
          question: notification.params.payload.question,
          meta: notification.params.payload.meta,
        })
      })

      input.appSocket.onInteractionResolved((resolution) => {
        for (const runtime of runtimes.values()) {
          runtime.forgetRequest(resolution.requestId)
        }
        state.clearPermissionRequest(resolution.requestId)
      })

      input.appSocket.onOutboundMessage(async (message) => {
        const route = outerChannelDeliveryRouteFromMetadata(message.metadata)
        if (!route) {
          throw new Error(
            `Telegram outbound message ${message.id} requires route metadata`,
          )
        }
        const sent = await runtimeForJid(route.laneJid).replyToTelegram({
          chatJid: route.laneJid,
          route,
          text: message.text || undefined,
          replyToMessageId:
            message.replyToMessageId || route.replyToMessageId || undefined,
          attachmentPath: message.attachment?.path,
          attachmentMimeType: message.attachment?.mimeType || undefined,
          attachmentFileName: message.attachment?.fileName || undefined,
        })
        const [first] = sent.structuredContent.messageIds
        return first === undefined ? {} : { platformMessageId: String(first) }
      })

      input.appSocket.onOutboundDraft(async (draft) => {
        const route = outerChannelDeliveryRouteFromMetadata(draft.metadata)
        const runtime = route
          ? runtimes.get(parseTelegramChatJid(route.laneJid).botId)
          : undefined
        if (!runtime) {
          await disableDraft(
            draft,
            route
              ? `no Telegram bot here answers for ${route.laneJid}`
              : "missing route metadata",
          )
          return
        }
        await runtime.sendTelegramDraft(draft)
      })

      input.appSocket.onTypingIndicator(async (typing) => {
        const route = outerChannelDeliveryRouteFromMetadata(typing.metadata)
        await runtimeForJid(route?.laneJid ?? typing.chatJid).setTelegramTyping(
          typing.chatJid,
          typing.isTyping,
          route,
        )
      })

      await input.appSocket.serveTools({
        providerId: "telegram",
        displayName: "Telegram",
        tools: [
          {
            name: "reply",
            description:
              "Send a Telegram message or reply into an allowed chat.",
            inputSchema: {
              type: "object",
              properties: {
                chatJid: { type: "string" },
                text: { type: "string" },
                replyToMessageId: { type: "string" },
              },
              required: ["chatJid", "text"],
              additionalProperties: false,
            },
          },
          {
            name: "react_to_message",
            description:
              "Set or remove the bot's reaction on a Telegram message. Telegram permits one bot reaction per message; remove clears it.",
            inputSchema: {
              type: "object",
              properties: {
                chatJid: { type: "string" },
                messageId: { type: "string" },
                emoji: { type: "string" },
                action: { type: "string", enum: ["add", "remove"] },
              },
              required: ["chatJid", "messageId", "emoji"],
              additionalProperties: false,
            },
          },
          {
            name: "edit_message",
            description: "Edit a Telegram message previously sent by the bot.",
            inputSchema: {
              type: "object",
              properties: {
                chatJid: { type: "string" },
                messageId: { type: "string" },
                text: { type: "string" },
              },
              required: ["chatJid", "messageId", "text"],
              additionalProperties: false,
            },
          },
        ],
        handlers: {
          reply: async (args) =>
            await runtimeForJid(toolArgumentText(args.chatJid)).replyToTelegram(
              {
                chatJid: toolArgumentText(args.chatJid),
                text: typeof args.text === "string" ? args.text : undefined,
                replyToMessageId:
                  typeof args.replyToMessageId === "string"
                    ? args.replyToMessageId
                    : undefined,
              },
            ),
          react_to_message: async (args) =>
            await Effect.runPromise(
              runtimeForJid(
                toolArgumentText(args.chatJid),
              ).reactToTelegramMessage({
                action:
                  args.action === undefined
                    ? "add"
                    : Schema.decodeUnknownSync(
                        Schema.Literals(["add", "remove"]),
                      )(args.action),
                chatJid: toolArgumentText(args.chatJid),
                messageId: toolArgumentText(args.messageId),
                emoji: toolArgumentText(args.emoji),
              }),
            ),
          edit_message: async (args) =>
            await runtimeForJid(
              toolArgumentText(args.chatJid),
            ).editTelegramMessage({
              chatJid: toolArgumentText(args.chatJid),
              messageId: toolArgumentText(args.messageId),
              text: toolArgumentText(args.text),
            }),
        },
      })

      for (const runtime of runtimes.values()) {
        runtime.registerHandlers()
      }

      input.appSocket.onReceive(async (window) => {
        const runtime = [...runtimes.values()].find(
          (candidate) => candidate.client.spaceId === window.spaceId,
        )
        if (runtime === undefined)
          return {
            outcome: "failed",
            received: 0,
            message: `No Telegram bot here answers for the Space ${window.spaceId}: its bot token is missing or Telegram refused it.`,
          }
        return await runtime.receiveWindow(window)
      })
      await input.appSocket.connectChannel()
    },
    shutdown: async () => {
      if (shuttingDown) {
        return
      }
      shuttingDown = true
      state.clearAllTypingHeartbeats()
      await Promise.all([...runtimes.values()].map((runtime) => runtime.stop()))
      await input.appSocket.close().catch(() => undefined)
    },
  }
}

function createTelegramAppSocketRuntime(
  appSocket: TelegramAppSocketServiceApi,
): TelegramAppSocketRuntime {
  return {
    connectChannel: () => Effect.runPromise(appSocket.connectChannel()),
    close: () => Effect.runPromise(appSocket.close()),
    submitInboundMessage: (input) =>
      Effect.runPromise(appSocket.submitInboundMessage(input)),
    onOutboundMessage: appSocket.onOutboundMessage,
    onTypingIndicator: appSocket.onTypingIndicator,
    onOutboundDraft: appSocket.onOutboundDraft,
    serveTools: (input) => Effect.runPromise(appSocket.serveTools(input)),
    replyToInteraction: (input) =>
      Effect.runPromise(appSocket.replyToInteraction(input)),
    onInteractionRequest: appSocket.onInteractionRequest,
    onInteractionResolved: appSocket.onInteractionResolved,
    onReceive: appSocket.onReceive,
    log: (level, data) => Effect.runPromise(appSocket.log(level, data)),
  }
}

interface TelegramServerAppApi {
  readonly start: () => Effect.Effect<void, Error>
}

export class TelegramServerApp extends EffectContext.Service<
  TelegramServerApp,
  TelegramServerAppApi
>()("@outer/plugin-telegram/TelegramServerApp") {
  static readonly layer = Layer.effect(
    this,
    Effect.acquireRelease(
      Effect.gen(function* () {
        const config = yield* TelegramServerConfig
        const client = yield* TelegramClientService
        const appSocket = yield* TelegramAppSocketService
        const state = yield* TelegramServerState

        const app = createTelegramServerApp({
          config,
          bots: client.bots,
          appSocket: createTelegramAppSocketRuntime(appSocket),
          state: state.store,
        })

        return {
          app,
          service: TelegramServerApp.of({
            start: () =>
              Effect.tryPromise({
                try: () => app.start(),
                catch: (cause) =>
                  Predicate.isError(cause) ? cause : new Error(String(cause)),
              }),
          }),
        }
      }),
      ({ app }) =>
        Effect.promise(async () => {
          await app.shutdown().catch(() => undefined)
        }),
    ).pipe(Effect.map(({ service }) => service)),
  )
}
