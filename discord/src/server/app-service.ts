import { toolArgumentText } from "@outer/plugin-helpers/channels/app-socket"
import {
  CHANNEL_MESSAGE_RETRY_EVERY_MS,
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
  outerChannelDeliveryMetadata,
  outerChannelDeliveryRouteFromMetadata,
} from "@outer/sdk/apps"
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  type Channel,
  ChannelType,
  type Interaction,
  type Message,
  type MessageCreateOptions,
  type TextBasedChannel,
} from "discord.js"
import {
  Duration,
  Effect,
  Context as EffectContext,
  Layer,
  Option,
  Predicate,
  Schedule,
  Schema,
} from "effect"

import {
  readDiscordAccessState,
  upsertPendingDiscordPairing,
} from "#discord/access"
import {
  buildDiscordAttachmentPlaceholder,
  buildDiscordAttachmentStorageName,
  buildDiscordInboundMessageContent,
  inferDiscordAttachmentKind,
} from "#discord/attachments"
import { makeDiscordMessagePayload } from "#discord/ingress"
import {
  DiscordAppSocketService,
  type DiscordAppSocketServiceApi,
} from "#discord/server/app-socket-service"
import {
  discordChatJid,
  discordChatRef,
  readDiscordChatJid,
} from "#discord/server/chat-jid"
import {
  type DiscordBot,
  DiscordClientService,
} from "#discord/server/client-service"
import { DiscordServerConfig } from "#discord/server/config"
import { discordInteractionRequestNotificationSchema } from "#discord/server/interaction-request-schema"
import { DiscordServerState } from "#discord/server/state-service"

const DISCORD_MESSAGE_TEXT_LIMIT = 1_900
const THREAD_LOOKUP_LIMIT = 50
const NOT_YOURS_TO_ANSWER =
  "Only the person this asks can answer it, from an account they linked."

const DiscordOutboundMetadataSchema = Schema.Struct({
  runId: Schema.optional(Schema.String),
})
const decodeDiscordOutboundMetadata = Schema.decodeUnknownOption(
  DiscordOutboundMetadataSchema,
)
function errorText(error: Error | string): string {
  return Predicate.isString(error) ? error : error.stack || error.message
}

function caughtText(cause: unknown): string {
  return Predicate.isError(cause) ? errorText(cause) : String(cause)
}

function toError(cause: unknown): Error {
  return Predicate.isError(cause) ? cause : new Error(String(cause))
}

const InboundSubmitSummarySchema = Schema.Struct({
  accepted: Schema.optional(Schema.Boolean),
  arrivalId: Schema.optional(Schema.String),
  admission: Schema.optional(Schema.String),
  held: Schema.optional(Schema.Json),
})
const summarizeInboundSubmitResult = Schema.decodeUnknownOption(
  InboundSubmitSummarySchema,
)

const DiscordApiErrorCodeSchema = Schema.Union([Schema.Number, Schema.String])
const DiscordApiErrorSchema = Schema.Struct({
  code: Schema.optional(DiscordApiErrorCodeSchema),
  message: Schema.optional(Schema.String),
  rawError: Schema.optional(
    Schema.Struct({ code: Schema.optional(DiscordApiErrorCodeSchema) }),
  ),
})
const decodeDiscordApiError = Schema.decodeUnknownOption(DiscordApiErrorSchema)

function isDiscordUnknownMessageError(
  error: Option.Option<Schema.Schema.Type<typeof DiscordApiErrorSchema>>,
): boolean {
  if (Option.isNone(error)) return false
  const code = error.value.code ?? error.value.rawError?.code
  return (
    code === 10_008 ||
    code === "10008" ||
    error.value.message?.includes("Unknown Message") === true
  )
}

const DiscordDmMessageCreatePacketSchema = Schema.Struct({
  t: Schema.Literal("MESSAGE_CREATE"),
  d: Schema.Struct({
    id: Schema.String,
    channel_id: Schema.String,
    guild_id: Schema.optional(Schema.NullOr(Schema.String)),
    author: Schema.Struct({
      id: Schema.String,
      bot: Schema.optional(Schema.Boolean),
    }),
  }),
})
type DiscordDmMessageCreatePacket = Schema.Schema.Type<
  typeof DiscordDmMessageCreatePacketSchema
>
const decodeDiscordDmMessageCreatePacket = Schema.decodeUnknownOption(
  DiscordDmMessageCreatePacketSchema,
)

function chunkDiscordOutboundText(
  text: string,
  limit = DISCORD_MESSAGE_TEXT_LIMIT,
): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim()
  if (!normalized) return []
  const chunks: string[] = []
  let remaining = normalized
  while (remaining.length > limit) {
    const candidates = [
      remaining.lastIndexOf("\n\n", limit),
      remaining.lastIndexOf("\n", limit),
      remaining.lastIndexOf(" ", limit),
    ].filter((index) => index > Math.floor(limit * 0.5))
    const splitAt = candidates.length > 0 ? Math.max(...candidates) : limit
    chunks.push(remaining.slice(0, splitAt).trimEnd())
    remaining = remaining.slice(splitAt).trimStart()
  }
  if (remaining) {
    chunks.push(remaining)
  }
  return chunks
}

function channelName(channel: Channel): string | undefined {
  if ("name" in channel && typeof channel.name === "string" && channel.name) {
    return channel.name
  }
  if (channel.isDMBased()) {
    const recipient = "recipient" in channel ? channel.recipient : null
    return recipient?.username || "Discord DM"
  }
  return undefined
}

function channelChatType(channel: Channel): "direct" | "group" | "channel" {
  if (channel.type === ChannelType.DM) {
    return "direct"
  }
  if (channel.type === ChannelType.GuildAnnouncement) {
    return "channel"
  }
  return "group"
}

function isDiscordThreadChannel(channel: Channel): boolean {
  return (
    channel.type === ChannelType.PublicThread ||
    channel.type === ChannelType.PrivateThread ||
    channel.type === ChannelType.AnnouncementThread
  )
}

const DiscordProviderRouteSchema = Schema.Struct({
  discord: Schema.Struct({
    channelId: Schema.String,
    threadId: Schema.optional(Schema.String),
    parentChannelId: Schema.optional(Schema.String),
  }),
})
const decodeDiscordProviderRoute = Schema.decodeUnknownOption(
  DiscordProviderRouteSchema,
  { onExcessProperty: "error" },
)

function discordChannelIdFromRoute(route: OuterChannelDeliveryRoute): string {
  const provider = decodeDiscordProviderRoute(route.provider)
  const discordRoute =
    provider._tag === "Some" ? provider.value.discord : undefined
  return (
    discordRoute?.threadId?.trim() ||
    discordRoute?.channelId?.trim() ||
    Option.match(readDiscordChatJid(route.laneJid), {
      onNone: () => "",
      onSome: (ref) => ref.channelId,
    })
  )
}

function discordDeliveryRoute(input: {
  botUserId: string
  channelId: string
  messageId?: string
  parentChannelId?: string | null
}): OuterChannelDeliveryRoute {
  const channelId = input.channelId.trim()
  const parentChannelId = input.parentChannelId?.trim()
  const threadParentChannelId =
    parentChannelId && parentChannelId !== channelId
      ? parentChannelId
      : undefined
  return {
    routeVersion: 1,
    appChannelId: "discord",
    laneJid: discordChatJid(input.botUserId, channelId),
    replyToMessageId: input.messageId || undefined,
    parentLaneJid: threadParentChannelId
      ? discordChatJid(input.botUserId, threadParentChannelId)
      : undefined,
    provider: {
      discord: {
        channelId,
        ...(threadParentChannelId
          ? {
              threadId: channelId,
              parentChannelId: threadParentChannelId,
            }
          : {}),
      },
    },
  }
}

function discordRouteFromMetadata(input: {
  metadata: unknown
  label: string
}): OuterChannelDeliveryRoute {
  const route = outerChannelDeliveryRouteFromMetadata(input.metadata)
  if (!route) {
    throw new Error(`Discord ${input.label} requires route metadata`)
  }
  return route
}

function resolveDiscordDmParticipantId(input: {
  channel: Channel
  fallbackUserId?: string
}): string | null {
  if (input.fallbackUserId?.trim()) {
    return input.fallbackUserId.trim()
  }

  const recipient =
    "recipient" in input.channel ? input.channel.recipient : null
  if (recipient?.id) {
    return recipient.id
  }

  const recipients = Predicate.hasProperty(input.channel, "recipients")
    ? input.channel.recipients
    : null
  if (Array.isArray(recipients))
    for (const entry of recipients)
      if (Predicate.hasProperty(entry, "id") && Predicate.isString(entry.id))
        return entry.id

  return null
}

function discordOutboundRunId(
  metadata: DiscordOutboundDraft["metadata"],
): string | undefined {
  const decoded = decodeDiscordOutboundMetadata(metadata)
  const runId =
    decoded._tag === "Some" ? decoded.value.runId?.trim() : undefined
  return runId || undefined
}

function discordDraftRunId(draft: DiscordOutboundDraft): string {
  return discordOutboundRunId(draft.metadata) || draft.draftId
}

type PendingDiscordElicitation = {
  requestId: string
  chatJid: string
  channelId: string
  message: string
  fields: InteractionFormField[]
  values: Record<
    string,
    string | string[] | boolean | number | QuestionLocationValue
  >
  fieldIndex: number
  meta?: unknown
}

type PendingDiscordPermission = {
  requestId: string
  channelId: string
  chatJid: string
  options: Array<{
    id: string
    label: string
    description?: string
    style?: "primary" | "secondary" | "danger"
  }>
}

function isSendableTextChannel(
  channel: Channel,
): channel is TextBasedChannel & {
  send: (options: MessageCreateOptions | string) => Promise<Message>
  sendTyping: () => Promise<void>
  messages: {
    fetch: (messageId: string) => Promise<Message>
  }
} {
  return (
    channel.isTextBased() &&
    "send" in channel &&
    "sendTyping" in channel &&
    typeof channel.send === "function" &&
    typeof channel.sendTyping === "function" &&
    "messages" in channel
  )
}

const DISCORD_DOWNLOAD_TIMEOUT_MS = 30_000
const DISCORD_MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024

async function fetchBoundedDiscordBytes(
  url: string,
  errorPrefix: string,
): Promise<Uint8Array> {
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(DISCORD_DOWNLOAD_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`${errorPrefix}_${response.status}`)
  }
  const contentLength = Number(response.headers.get("content-length"))
  if (
    Number.isFinite(contentLength) &&
    contentLength > DISCORD_MAX_DOWNLOAD_BYTES
  ) {
    throw new Error(`${errorPrefix}_too_large`)
  }
  if (response.body === null) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > DISCORD_MAX_DOWNLOAD_BYTES) {
        await reader.cancel()
        throw new Error(`${errorPrefix}_too_large`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const payload = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    payload.set(chunk, offset)
    offset += chunk.byteLength
  }
  return payload
}

async function downloadDiscordInboundAttachment(input: {
  attachment: {
    id: string
    name?: string | null
    contentType?: string | null
    size?: number
    url: string
  }
  messageId: string
  index: number
  downloadDir: string
}): Promise<string | undefined> {
  const payload = await fetchBoundedDiscordBytes(
    input.attachment.url,
    "discord_inbound_attachment_download",
  )
  if (payload.length === 0) {
    return undefined
  }

  const outputPath = path.join(
    input.downloadDir,
    buildDiscordAttachmentStorageName({
      messageId: input.messageId,
      index: input.index,
      fileName: input.attachment.name || undefined,
      contentType: input.attachment.contentType || undefined,
    }),
  )
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  fs.writeFileSync(outputPath, payload)
  return outputPath
}

function buildPairingInstructions(pairCode: string): string {
  return `Your Discord account is not paired with Outer yet.\n\nPairing code: \`${pairCode}\`\n\nTo pair, ask your Space in Outer to pair your Discord with this code.`
}

interface ReplyToolArgs {
  readonly chatJid: string
  readonly text?: string
  readonly replyToMessageId?: string
  readonly attachmentPath?: string
  readonly attachmentMimeType?: string
  readonly attachmentFileName?: string
}

type DiscordOutboundMessage = Parameters<
  Parameters<DiscordAppSocketServiceApi["onOutboundMessage"]>[0]
>[0]
type DiscordOutboundDraft = Parameters<
  Parameters<DiscordAppSocketServiceApi["onOutboundDraft"]>[0]
>[0]

type QuestionPresentation = {
  readonly title?: string
  readonly message: string
  readonly options?: ReadonlyArray<{
    readonly id: string
    readonly label: string
    readonly description?: string
    readonly style?: "primary" | "secondary" | "danger"
  }>
}

function buildQuestionContent(input: {
  requestId: string
  presentation: QuestionPresentation
}) {
  const lines = ["Outer question"]
  if (input.presentation.title?.trim()) {
    lines.push(input.presentation.title.trim())
  }
  if (input.presentation.message.trim()) {
    lines.push(input.presentation.message.trim())
  }
  const instructions = buildPermissionOptionInstructions({
    token: input.requestId,
    options: input.presentation.options || [],
  })
  if (instructions) {
    lines.push("")
    lines.push(instructions)
  }
  return lines.join("\n")
}

interface DiscordServerAppApi {
  readonly start: () => Effect.Effect<void, Error>
}

export class DiscordServerApp extends EffectContext.Service<
  DiscordServerApp,
  DiscordServerAppApi
>()("@outer/plugin-discord/DiscordServerApp") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* DiscordServerConfig
      const discord = yield* DiscordClientService
      const appSocket = yield* DiscordAppSocketService
      const state = yield* DiscordServerState

      const pendingPermissions = new Map<string, PendingDiscordPermission>()
      const pendingElicitations = new Map<string, PendingDiscordElicitation>()
      const permissionBots = new Map<string, string>()
      const disabledDraftRunIds = new Set<string>()
      const activeIntervals = new Set<ReturnType<typeof setInterval>>()
      const allTypingHeartbeats = new Set<
        Map<string, ReturnType<typeof setInterval>>
      >()

      const answerFromChannel = (
        reply: Parameters<typeof appSocket.replyToInteraction>[0],
      ) =>
        appSocket.replyToInteraction(reply).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            appSocket
              .log(
                "info",
                `Discord answer to request ${reply.requestId} was not taken: ${error.message}`,
              )
              .pipe(Effect.as(false)),
          ),
        )

      const readAccessState = () =>
        readDiscordAccessState(config.accessFilePath)

      const logDiscord = (level: "info" | "warning" | "error", data: string) =>
        appSocket.log(level, data)

      const resolveAuthenticatedChannelId = (
        channel: Channel,
        options?: {
          dmUserId?: string
        },
      ) =>
        Effect.sync(() => {
          const accessState = readAccessState()
          if (channel.type === ChannelType.DM) {
            const participantId = resolveDiscordDmParticipantId({
              channel,
              fallbackUserId: options?.dmUserId,
            })
            if (
              !participantId ||
              !accessState.pairedDmUserIds.includes(participantId)
            ) {
              return null
            }
            return channel.id
          }

          if ("parentId" in channel && channel.parentId) {
            return channel.parentId
          }

          return channel.id
        })

      const rawMessageFetchRetryPolicy = Schedule.addDelay(
        Schedule.recurs(4),
        () => Effect.succeed(Duration.millis(150)),
      )

      const botRuntime = (bot: DiscordBot) => {
        const knownThreads = new Map<string, boolean>()
        const typingHeartbeats = new Map<
          string,
          ReturnType<typeof setInterval>
        >()
        allTypingHeartbeats.add(typingHeartbeats)

        const ownsChat = (chatJid: string) =>
          Option.exists(
            readDiscordChatJid(chatJid),
            (ref) => ref.botUserId === bot.botUserId,
          )

        const assertToolAccess = (chatJid: string) =>
          Effect.gen(function* () {
            const ref = yield* discordChatRef(chatJid)
            if (ref.botUserId !== bot.botUserId) {
              return yield* Effect.fail(
                new Error(
                  `Discord chat ${chatJid} belongs to another Space's bot`,
                ),
              )
            }
            const channel = yield* bot.fetchChannelById(ref.channelId)
            const allowedChannelId =
              yield* resolveAuthenticatedChannelId(channel)
            if (!allowedChannelId) {
              return yield* Effect.fail(
                new Error(`Discord access is not allowed for ${chatJid}`),
              )
            }
            return channel
          })

        const rememberThread = (channel: Channel) =>
          Effect.sync(() => {
            if (isDiscordThreadChannel(channel)) {
              knownThreads.set(channel.id, true)
            }
          })

        const botIsInThread = (channel: Channel) =>
          Effect.gen(function* () {
            const held = knownThreads.get(channel.id)
            if (held !== undefined) {
              return held
            }
            if (!isSendableTextChannel(channel)) {
              return false
            }
            const owned =
              "ownerId" in channel && channel.ownerId === bot.botUserId
            const inThread =
              owned ||
              (yield* Effect.tryPromise({
                try: () =>
                  channel.messages.fetch({ limit: THREAD_LOOKUP_LIMIT }),
                catch: toError,
              }).pipe(
                Effect.map((messages) =>
                  Array.from(messages.values()).some(
                    (entry) =>
                      entry.author.id === bot.botUserId ||
                      entry.mentions.users.has(bot.botUserId),
                  ),
                ),
                Effect.orElseSucceed(() => false),
              ))
            knownThreads.set(channel.id, inThread)
            return inThread
          })

        const discordMessageAddressesOuter = (message: Message) =>
          Effect.promise(async () => {
            if (message.mentions.has(bot.botUserId)) {
              return true
            }

            if (message.reference?.messageId) {
              try {
                const referenced = await message.fetchReference()
                return referenced.author.id === bot.botUserId
              } catch {
                return false
              }
            }

            return false
          })

        const maybeSendPairingInstructions = (message: Message) =>
          Effect.gen(function* () {
            if (message.channel.type !== ChannelType.DM) {
              return false
            }

            const accessState = readAccessState()
            if (accessState.pairedDmUserIds.includes(message.author.id)) {
              return false
            }

            const pairing = upsertPendingDiscordPairing({
              userDataDir: config.pairingsUserDataDir,
              userId: message.author.id,
              username: message.author.username,
            })

            const dm = yield* Effect.tryPromise({
              try: () => message.author.createDM(),
              catch: toError,
            })
            yield* Effect.tryPromise({
              try: () => dm.send(buildPairingInstructions(pairing.code)),
              catch: toError,
            })
            return true
          })

        const inboundRoute = (input: {
          message: Message
          allowedChannelId: string
        }) => {
          const channel = input.message.channel
          const threadParentId = isDiscordThreadChannel(channel)
            ? "parentId" in channel && Predicate.isString(channel.parentId)
              ? channel.parentId
              : input.allowedChannelId
            : undefined
          const parentChannelId =
            threadParentId && threadParentId !== input.message.channelId
              ? threadParentId
              : undefined
          return {
            parentChannelId,
            route: discordDeliveryRoute({
              botUserId: bot.botUserId,
              channelId: input.message.channelId,
              messageId: input.message.id,
              parentChannelId,
            }),
          }
        }

        const inboundAttachments = (message: Message) =>
          Effect.forEach(
            Array.from(message.attachments.values()),
            (attachment, index) =>
              Effect.gen(function* () {
                const kind = inferDiscordAttachmentKind({
                  contentType: attachment.contentType || undefined,
                  fileName: attachment.name || undefined,
                })
                const placeholder = buildDiscordAttachmentPlaceholder({
                  kind,
                  fileName: attachment.name || undefined,
                })

                const downloaded = attachment.url
                  ? yield* Effect.tryPromise({
                      try: () =>
                        downloadDiscordInboundAttachment({
                          attachment: {
                            id: attachment.id,
                            name: attachment.name,
                            contentType: attachment.contentType,
                            size: attachment.size,
                            url: attachment.url,
                          },
                          messageId: message.id,
                          index,
                          downloadDir: config.downloadDir,
                        }),
                      catch: toError,
                    }).pipe(
                      Effect.map((saved) =>
                        saved
                          ? { path: saved, failure: undefined }
                          : {
                              path: undefined,
                              failure: "Discord gave no file for it",
                            },
                      ),
                      Effect.catch((error) =>
                        logDiscord(
                          "warning",
                          `Failed to persist Discord attachment ${attachment.id} from message ${message.id}: ${error.message}`,
                        ).pipe(
                          Effect.as({
                            path: undefined,
                            failure: error.message,
                          }),
                        ),
                      ),
                    )
                  : { path: undefined, failure: "Discord gave no link to it" }

                return {
                  failure: downloaded.failure,
                  attachment: {
                    id: attachment.id,
                    kind,
                    placeholder,
                    fileName: attachment.name || undefined,
                    contentType: attachment.contentType || undefined,
                    sizeBytes: Predicate.isNumber(attachment.size)
                      ? attachment.size
                      : undefined,
                    path: downloaded.path || undefined,
                  },
                }
              }),
          )

        const sendInboundMessageNotification = (message: Message) =>
          Effect.gen(function* () {
            if (!message.inGuild() && message.channel.type !== ChannelType.DM) {
              return
            }

            if (message.author.bot || message.author.id === bot.botUserId) {
              return
            }

            if (yield* maybeSendPairingInstructions(message)) {
              return
            }

            const direct = message.channel.type === ChannelType.DM
            const addressed = yield* discordMessageAddressesOuter(message)
            const allowedChannelId = yield* resolveAuthenticatedChannelId(
              message.channel,
              {
                dmUserId: direct ? message.author.id : undefined,
              },
            )
            if (!allowedChannelId) {
              if (direct) {
                yield* logDiscord(
                  "warning",
                  `Discord DM ${message.id} from ${message.author.id} was ignored because the paired DM access check did not resolve an allowed channel`,
                )
              } else if (addressed) {
                yield* logDiscord(
                  "warning",
                  `Discord message ${message.id} from channel ${message.channelId} failed authenticated channel resolution`,
                )
              }
              return
            }

            if (
              !direct &&
              !addressed &&
              !(
                isDiscordThreadChannel(message.channel) &&
                (yield* botIsInThread(message.channel))
              )
            ) {
              return
            }
            fresh.set(message.id, message)
            yield* retry
              .handle(message.id, {
                channelId: message.channelId,
                messageId: message.id,
              })
              .pipe(
                Effect.ensuring(Effect.sync(() => fresh.delete(message.id))),
              )
          })

        const deliverStoredMessage = (
          item: { readonly channelId: string; readonly messageId: string },
          at: ChannelMessageTry,
        ) =>
          Effect.gen(function* () {
            const held = fresh.get(item.messageId)
            fresh.delete(item.messageId)
            const message = held ?? (yield* bot.fetchMessageFromChannel(item))
            if (!message)
              return channelMessageAgain(
                `Discord did not return message ${item.messageId} from channel ${item.channelId}`,
              )
            const direct = message.channel.type === ChannelType.DM
            const addressed = yield* discordMessageAddressesOuter(message)
            const allowedChannelId = yield* resolveAuthenticatedChannelId(
              message.channel,
              {
                dmUserId: direct ? message.author.id : undefined,
              },
            )
            if (!allowedChannelId) {
              if (direct) {
                yield* logDiscord(
                  "warning",
                  `Discord DM ${message.id} from ${message.author.id} was ignored because the paired DM access check did not resolve an allowed channel`,
                )
              } else if (addressed) {
                yield* logDiscord(
                  "warning",
                  `Discord message ${message.id} from channel ${message.channelId} failed authenticated channel resolution`,
                )
              }
              return channelMessageTaken
            }

            if (
              !direct &&
              !addressed &&
              !(
                isDiscordThreadChannel(message.channel) &&
                (yield* botIsInThread(message.channel))
              )
            ) {
              return channelMessageTaken
            }
            yield* rememberThread(message.channel)

            const { route, parentChannelId } = inboundRoute({
              message,
              allowedChannelId,
            })
            const downloads = yield* inboundAttachments(message)
            const unfetched = downloads.flatMap((download) =>
              download.failure === undefined ? [] : [download.failure],
            )
            if (unfetched.length > 0 && !at.last)
              return channelMessageAgain(
                `Discord's file could not be fetched: ${unfetched.join("; ")}`,
              )
            const attachments = downloads.map((download) =>
              download.failure === undefined
                ? download.attachment
                : {
                    ...download.attachment,
                    placeholder: channelFileUnfetched(
                      download.attachment.placeholder,
                      "Discord",
                    ),
                  },
            )
            const missing = attachments
              .filter((_, at) => downloads[at]?.failure !== undefined)
              .map((attachment) => attachment.placeholder)
            const content = [
              buildDiscordInboundMessageContent({
                text: message.content,
                attachments,
              }),
              ...(message.content.trim().length > 0 ? missing : []),
            ]
              .join("\n")
              .trim()

            const inboundChannel = message.channel
            if (isSendableTextChannel(inboundChannel)) {
              yield* Effect.tryPromise({
                try: () => inboundChannel.sendTyping(),
                catch: toError,
              }).pipe(Effect.ignore)
            }

            const chatJid = route.laneJid
            const chatType = channelChatType(message.channel)
            const resolvedChannelName = channelName(message.channel)
            const threadId = isDiscordThreadChannel(message.channel)
              ? message.channel.id
              : undefined
            const ingress = makeDiscordMessagePayload({
              actorId: message.author.id,
              actorName: message.author.username || "Discord",
              spaceId: bot.spaceId,
              botUserId: bot.botUserId,
              guildId: message.guildId || undefined,
              channelId: message.channel.id,
              threadId,
              parentChannelId,
              kind: chatType,
              addressed,
              botHandle: `<@${bot.botUserId}>`,
              externalEventId: message.id,
              text: content,
              attachments: attachments.length > 0 ? attachments : undefined,
              reply: {
                ...route,
                appChannelId: "discord",
              },
            })
            const submitResult = yield* appSocket.submitInboundMessage({
              chatJid,
              chatType,
              channelName: resolvedChannelName || undefined,
              message: {
                id: message.id,
                ...(message.reference?.messageId
                  ? { replyToMessageId: message.reference.messageId }
                  : {}),
                content,
                timestamp: message.createdAt.toISOString(),
                sender: message.author.id,
                senderName: message.author.username || "Discord",
                attachments: attachments.length > 0 ? attachments : undefined,
              },
              metadata: {
                ...outerChannelDeliveryMetadata(
                  {
                    chatType,
                    timestamp: message.createdAt.toISOString(),
                    messageId: message.id,
                    senderId: message.author.id,
                    senderName: message.author.username || "Discord",
                    content,
                    channelName: resolvedChannelName || undefined,
                    attachments:
                      attachments.length > 0 ? attachments : undefined,
                  },
                  route,
                ),
                ingress,
              },
            })
            yield* logDiscord(
              "info",
              `Discord inbound submitted ${JSON.stringify({
                spaceSlug: bot.spaceSlug,
                messageId: message.id,
                chatJid,
                chatType,
                result: Option.getOrUndefined(
                  summarizeInboundSubmitResult(submitResult),
                ),
              })}`,
            )
            return channelMessageTaken
          })

        const fresh = new Map<string, Message>()
        const retryFile = path.join(
          path.dirname(config.accessFilePath),
          `pending-messages-${bot.botUserId}.json`,
        )
        const retry = Effect.runSync(
          makeChannelMessageRetry({
            label: "Discord message",
            itemSchema: Schema.Struct({
              channelId: Schema.String,
              messageId: Schema.String,
            }),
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
              deliverStoredMessage(item, at).pipe(
                Effect.catch((error) =>
                  Effect.succeed(channelMessageAgain(error.message)),
                ),
              ),
            untaken: (item, reason) =>
              bot.fetchMessageFromChannel(item).pipe(
                Effect.flatMap((message) =>
                  message
                    ? Effect.tryPromise({
                        try: () =>
                          message.reply(channelMessageUntakenText(reason)),
                        catch: toError,
                      }).pipe(Effect.as(true))
                    : Effect.succeed(false),
                ),
                Effect.orElseSucceed(() => false),
              ),
            log: logDiscord,
          }),
        )
        const retrying = setInterval(() => {
          void Effect.runPromise(retry.retryPending)
        }, CHANNEL_MESSAGE_RETRY_EVERY_MS)
        retrying.unref?.()
        activeIntervals.add(retrying)

        const fetchMessageFromRawEvent = (input: {
          messageId: string
          channelId: string
        }) =>
          bot.fetchMessageFromChannel(input).pipe(
            Effect.flatMap((message) =>
              message
                ? Effect.succeed(message)
                : Effect.fail(
                    new Error(
                      `Discord raw fallback could not fetch DM ${input.messageId} from channel ${input.channelId}`,
                    ),
                  ),
            ),
            Effect.retry(rawMessageFetchRetryPolicy),
          )

        const messageKey = (messageId: string) =>
          `${bot.botUserId}:${messageId}`

        const handleRawDiscordDmFallback = (
          packet: DiscordDmMessageCreatePacket,
        ) =>
          Effect.gen(function* () {
            if (packet.d.guild_id) {
              return
            }

            const author = packet.d.author
            if (!author || author.bot || author.id === bot.botUserId) {
              return
            }

            yield* state.runForMessageId(
              messageKey(packet.d.id),
              Effect.gen(function* () {
                const message = yield* fetchMessageFromRawEvent({
                  messageId: packet.d.id,
                  channelId: packet.d.channel_id,
                })
                if (
                  (yield* handlePermissionMessage(message)) ||
                  (yield* handleElicitationMessage(message))
                ) {
                  return
                }
                yield* sendInboundMessageNotification(message)
              }),
            )
          })

        const sendQuestionToChannel = (input: {
          requestId: string
          chatJid: string
          presentation: QuestionPresentation
        }) =>
          Effect.gen(function* () {
            const channel = yield* assertToolAccess(input.chatJid)
            if (!isSendableTextChannel(channel)) {
              return
            }

            const options = input.presentation.options || []
            const components = Array.from({
              length: Math.ceil(options.length / 5),
            }).map((_, rowIndex) =>
              new ActionRowBuilder<ButtonBuilder>().addComponents(
                ...options
                  .slice(rowIndex * 5, rowIndex * 5 + 5)
                  .map((option, optionOffset) =>
                    new ButtonBuilder()
                      .setCustomId(
                        `outer:perm:${input.requestId}:${rowIndex * 5 + optionOffset}`,
                      )
                      .setLabel(option.label.slice(0, 80))
                      .setStyle(
                        option.style === "danger"
                          ? ButtonStyle.Danger
                          : option.style === "secondary"
                            ? ButtonStyle.Secondary
                            : ButtonStyle.Primary,
                      ),
                  ),
              ),
            )

            const sent = yield* Effect.tryPromise({
              try: () =>
                channel.send({
                  content: buildQuestionContent({
                    requestId: input.requestId,
                    presentation: input.presentation,
                  }),
                  components,
                }),
              catch: toError,
            })

            permissionBots.set(input.requestId, bot.botUserId)
            pendingPermissions.set(input.requestId, {
              requestId: input.requestId,
              channelId: sent.channelId,
              chatJid: input.chatJid,
              options: options.map((option) => ({
                id: option.id,
                label: option.label,
                description: option.description || undefined,
                style: option.style || undefined,
              })),
            })

            yield* state.rememberPermissionTargetChannelId(
              input.requestId,
              sent.channelId,
            )
            yield* state.rememberPermissionMessages(input.requestId, [
              {
                channelId: sent.channelId,
                messageId: sent.id,
              },
            ])
          })

        const sendElicitationRequestToChannel = (input: {
          requestId: string
          chatJid: string
          message: string
          question: unknown
          meta?: unknown
        }) =>
          Effect.gen(function* () {
            const channel = yield* assertToolAccess(input.chatJid)
            if (!isSendableTextChannel(channel)) {
              return
            }

            const resolved = resolveInteractionFormFields(input.question)
            if (!resolved.supported) {
              const reason =
                "reason" in resolved
                  ? resolved.reason
                  : "Unsupported elicitation schema."
              yield* Effect.tryPromise({
                try: () =>
                  channel.send({
                    content: `Outer request could not be completed here.\n\n${reason}`,
                  }),
                catch: toError,
              }).pipe(Effect.ignore)
              yield* appSocket.replyToInteraction({
                kind: "elicitation",
                requestId: input.requestId,
                decision: "cancel",
              })
              return
            }

            permissionBots.set(input.requestId, bot.botUserId)
            pendingElicitations.set(input.requestId, {
              requestId: input.requestId,
              chatJid: input.chatJid,
              channelId: channel.id,
              message: input.message,
              fields: resolved.fields,
              values: {},
              fieldIndex: 0,
              meta: input.meta,
            })

            const content =
              resolved.fields.length === 0
                ? [
                    "Outer request",
                    input.message.trim(),
                    "",
                    `Reply "submit ${input.requestId}" to continue, "decline ${input.requestId}" to refuse, or "cancel ${input.requestId}" to cancel.`,
                  ].join("\n")
                : buildInteractionFormPrompt({
                    token: input.requestId,
                    message: input.message,
                    field: resolved.fields[0]!,
                    index: 0,
                    total: resolved.fields.length,
                  })

            yield* Effect.tryPromise({
              try: () =>
                channel.send({
                  content,
                }),
              catch: toError,
            })
          })

        const replyQuietly = (message: Message, content: string) =>
          Effect.tryPromise({
            try: () => message.reply({ content }),
            catch: toError,
          }).pipe(Effect.ignore)

        const handlePermissionMessage = (message: Message) =>
          Effect.gen(function* () {
            if (message.author.bot) {
              return false
            }
            if (
              message.channel.type === ChannelType.DM &&
              !readAccessState().pairedDmUserIds.includes(message.author.id)
            ) {
              return false
            }
            const match = message.content.match(
              /^\s*([A-Za-z0-9:_-]+)\s+(\d+)\s*$/i,
            )
            if (!match) {
              return false
            }

            const [, requestId = "", optionIndexRaw = ""] = match
            const pending = pendingPermissions.get(requestId)
            if (!pending || !ownsChat(pending.chatJid)) {
              return false
            }
            if (pending.channelId !== message.channelId) {
              yield* replyQuietly(
                message,
                "This channel cannot answer that request.",
              )
              return true
            }

            const parsed = parseInteractionPermissionOptionReply(
              pending.options,
              optionIndexRaw || "",
            )
            if (!parsed.ok) {
              yield* replyQuietly(
                message,
                "error" in parsed ? parsed.error : "Invalid option.",
              )
              return true
            }

            if (
              !(yield* answerFromChannel({
                kind: "question",
                requestId,
                optionId: parsed.option.id,
                presser: message.author.id,
              }))
            ) {
              yield* replyQuietly(message, NOT_YOURS_TO_ANSWER)
              return true
            }
            pendingPermissions.delete(requestId)
            permissionBots.delete(requestId)
            yield* state.clearPermissionRequest(requestId)
            yield* replyQuietly(message, `Selected ${parsed.option.label}.`)
            return true
          })

        const handleElicitationMessage = (message: Message) =>
          Effect.gen(function* () {
            if (message.author.bot) {
              return false
            }
            if (
              message.channel.type === ChannelType.DM &&
              !readAccessState().pairedDmUserIds.includes(message.author.id)
            ) {
              return false
            }

            const decisionMatch = message.content.match(
              /^\s*(submit|decline|cancel)\s+([A-Za-z0-9:_-]+)\s*$/i,
            )
            if (decisionMatch) {
              const [, decisionRaw = "", token = ""] = decisionMatch
              const decision = decisionRaw.toLowerCase()
              const pending = pendingElicitations.get(token)
              if (!pending || !ownsChat(pending.chatJid)) {
                return false
              }
              if (pending.channelId !== message.channelId) {
                yield* replyQuietly(
                  message,
                  "This channel cannot answer that request.",
                )
                return true
              }
              if (
                decision === "submit" &&
                pending.fieldIndex < pending.fields.length
              ) {
                yield* replyQuietly(
                  message,
                  `Request ${token} still needs more fields. Reply with "${token} <value>" for the current field.`,
                )
                return true
              }

              if (
                !(yield* answerFromChannel({
                  kind: "elicitation",
                  requestId: pending.requestId,
                  decision,
                  content: decision === "submit" ? pending.values : undefined,
                  meta: pending.meta,
                  presser: message.author.id,
                }))
              ) {
                yield* replyQuietly(message, NOT_YOURS_TO_ANSWER)
                return true
              }
              pendingElicitations.delete(token)
              permissionBots.delete(pending.requestId)
              yield* state.clearPermissionRequest(pending.requestId)
              yield* replyQuietly(
                message,
                decision === "submit"
                  ? `Submitted ${token} to Outer.`
                  : decision === "decline"
                    ? `Declined ${token}.`
                    : `Canceled ${token}.`,
              )
              return true
            }

            const valueMatch = message.content.match(
              /^\s*([A-Za-z0-9:_-]+)\s+([\s\S]+?)\s*$/i,
            )
            if (!valueMatch) {
              return false
            }

            const [, token = "", rawValue = ""] = valueMatch
            const pending = pendingElicitations.get(token)
            if (!pending || !ownsChat(pending.chatJid)) {
              return false
            }
            if (pending.channelId !== message.channelId) {
              yield* replyQuietly(
                message,
                "This channel cannot answer that request.",
              )
              return true
            }
            if (
              !readAccessState().pairedDmUserIds.includes(message.author.id)
            ) {
              yield* replyQuietly(message, NOT_YOURS_TO_ANSWER)
              return true
            }

            const field = pending.fields[pending.fieldIndex]
            if (!field) {
              yield* replyQuietly(
                message,
                `Request ${token} is ready. Reply "submit ${token}".`,
              )
              return true
            }

            const parsed = parseInteractionFormReply(field, rawValue || "")
            if (!parsed.ok) {
              yield* replyQuietly(
                message,
                "error" in parsed
                  ? parsed.error
                  : "Invalid elicitation response.",
              )
              return true
            }

            pending.values[field.key] = parsed.value
            pending.fieldIndex += 1
            const nextField = pending.fields[pending.fieldIndex]
            yield* replyQuietly(
              message,
              nextField
                ? buildInteractionFormPrompt({
                    token,
                    message: pending.message,
                    field: nextField,
                    index: pending.fieldIndex,
                    total: pending.fields.length,
                  })
                : buildInteractionSummary({
                    token,
                    message: pending.message,
                    fields: pending.fields,
                    values: pending.values,
                  }),
            )
            return true
          })

        const handleButtonInteraction = (interaction: Interaction) =>
          Effect.gen(function* () {
            if (!interaction.isButton()) {
              return
            }

            const match = interaction.customId.match(
              /^outer:perm:([^:]+):(\d+)$/,
            )
            if (!match) {
              return
            }

            const [, requestId = "", optionIndexRaw = ""] = match
            const askedBy = permissionBots.get(requestId)
            if (askedBy !== undefined && askedBy !== bot.botUserId) {
              return
            }
            const answerEphemeral = (content: string) =>
              Effect.tryPromise({
                try: () => interaction.reply({ content, ephemeral: true }),
                catch: toError,
              }).pipe(Effect.ignore)
            const targetChannelId =
              yield* state.getPermissionTargetChannelId(requestId)
            if (targetChannelId && interaction.channelId !== targetChannelId) {
              yield* answerEphemeral("This channel cannot answer that request.")
              return
            }

            const option =
              pendingPermissions.get(requestId)?.options[Number(optionIndexRaw)]
            if (!option) {
              yield* answerEphemeral("That option is no longer available.")
              return
            }

            if (
              !(yield* answerFromChannel({
                kind: "question",
                requestId,
                optionId: option.id,
                presser: interaction.user.id,
              }))
            ) {
              yield* answerEphemeral(NOT_YOURS_TO_ANSWER)
              return
            }
            pendingPermissions.delete(requestId)
            permissionBots.delete(requestId)
            yield* state.clearPermissionRequest(requestId)

            yield* Effect.tryPromise({
              try: () =>
                interaction.update({
                  content: `Selected ${option.label} by ${interaction.user.username}.`,
                  components: [],
                }),
              catch: async () => {
                if (!interaction.replied && !interaction.deferred) {
                  await interaction.reply({
                    content:
                      "Failed to send the permission decision back to Outer.",
                    ephemeral: true,
                  })
                }
                return undefined
              },
            }).pipe(Effect.ignore)
          })

        const stopTypingHeartbeat = (chatJid: string) =>
          Effect.sync(() => {
            const heartbeat = typingHeartbeats.get(chatJid)
            if (heartbeat) {
              clearInterval(heartbeat)
              typingHeartbeats.delete(chatJid)
            }
          })

        const startTypingHeartbeat = (chatJid: string) =>
          Effect.gen(function* () {
            const channel = yield* assertToolAccess(chatJid)
            if (!isSendableTextChannel(channel)) {
              return
            }

            yield* stopTypingHeartbeat(chatJid)
            yield* Effect.tryPromise({
              try: () => channel.sendTyping(),
              catch: toError,
            })

            const heartbeat = setInterval(() => {
              void channel.sendTyping().catch(() => undefined)
            }, 8_000)
            typingHeartbeats.set(chatJid, heartbeat)
          })

        const setDiscordTyping = (input: {
          isTyping: boolean
          route: OuterChannelDeliveryRoute
        }) =>
          input.isTyping
            ? startTypingHeartbeat(input.route.laneJid)
            : stopTypingHeartbeat(input.route.laneJid)

        const replyToDiscord = (args: ReplyToolArgs) =>
          Effect.gen(function* () {
            yield* stopTypingHeartbeat(args.chatJid)
            const channel = yield* assertToolAccess(args.chatJid)
            if (!isSendableTextChannel(channel)) {
              return yield* Effect.fail(
                new Error(
                  `Discord channel ${args.chatJid} does not support messages`,
                ),
              )
            }

            const files =
              args.attachmentPath && fs.existsSync(args.attachmentPath)
                ? [
                    new AttachmentBuilder(args.attachmentPath, {
                      name: args.attachmentFileName || undefined,
                    }),
                  ]
                : []
            const textChunks = chunkDiscordOutboundText(args.text || "")
            if (textChunks.length === 0 && files.length === 0) {
              return yield* Effect.fail(
                new Error("Discord reply requires text or an attachment"),
              )
            }

            const sentMessage = yield* Effect.tryPromise({
              try: async () => {
                let firstSentMessage: Message | null = null
                if (args.replyToMessageId) {
                  try {
                    const replyTarget = await channel.messages.fetch(
                      args.replyToMessageId,
                    )
                    firstSentMessage = await replyTarget.reply({
                      content: textChunks[0] ? textChunks[0] : undefined,
                      files: files.length > 0 ? files : undefined,
                    })
                  } catch (error) {
                    if (
                      !isDiscordUnknownMessageError(
                        decodeDiscordApiError(error),
                      )
                    ) {
                      throw error
                    }
                  }
                }
                if (!firstSentMessage) {
                  firstSentMessage = await channel.send({
                    content: textChunks[0] ? textChunks[0] : undefined,
                    files: files.length > 0 ? files : undefined,
                  })
                }

                for (const chunk of textChunks.slice(1)) {
                  await channel.send({ content: chunk })
                }

                return firstSentMessage
              },
              catch: toError,
            })
            yield* rememberThread(channel)

            return {
              content: [
                {
                  type: "text" as const,
                  text: `Sent Discord message ${sentMessage.id}`,
                },
              ],
              structuredContent: {
                messageId: sentMessage.id,
                chatJid: discordChatJid(bot.botUserId, sentMessage.channelId),
              },
            }
          })

        const reactToDiscordMessage = (args: {
          chatJid: string
          messageId: string
          emoji: string
          action: "add" | "remove"
        }) =>
          Effect.gen(function* () {
            const channel = yield* assertToolAccess(args.chatJid)
            if (!isSendableTextChannel(channel)) {
              return yield* Effect.fail(
                new Error(
                  `Discord channel ${args.chatJid} does not support reactions`,
                ),
              )
            }
            const message = yield* Effect.tryPromise({
              try: () => channel.messages.fetch(args.messageId),
              catch: toError,
            })
            yield* Effect.tryPromise({
              try: async () => {
                if (args.action === "add") {
                  await message.react(args.emoji)
                  return
                }
                const reaction =
                  message.reactions.resolve(args.emoji) ??
                  message.reactions.cache.find(
                    (entry) => entry.emoji.toString() === args.emoji,
                  )
                if (reaction?.me) await reaction.users.remove()
              },
              catch: toError,
            })
            return {
              content: [
                {
                  type: "text" as const,
                  text: `${args.action === "add" ? "Added" : "Removed"} reaction ${args.emoji}`,
                },
              ],
              structuredContent: {
                messageId: args.messageId,
                emoji: args.emoji,
              },
            }
          })

        const editDiscordMessage = (args: {
          chatJid: string
          messageId: string
          text: string
        }) =>
          Effect.gen(function* () {
            const channel = yield* assertToolAccess(args.chatJid)
            if (!isSendableTextChannel(channel)) {
              return yield* Effect.fail(
                new Error(
                  `Discord channel ${args.chatJid} does not support edits`,
                ),
              )
            }
            const message = yield* Effect.tryPromise({
              try: () => channel.messages.fetch(args.messageId),
              catch: toError,
            })
            if (message.author.id !== bot.botUserId) {
              return yield* Effect.fail(
                new Error("Discord can only edit messages authored by the bot"),
              )
            }
            yield* Effect.tryPromise({
              try: () => message.edit(args.text),
              catch: toError,
            })
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Edited Discord message ${args.messageId}`,
                },
              ],
              structuredContent: {
                messageId: args.messageId,
              },
            }
          })

        const sendDiscordOverflowChunks = (input: {
          chatJid: string
          chunks: ReadonlyArray<string>
        }) =>
          Effect.gen(function* () {
            if (input.chunks.length === 0) {
              return yield* Effect.void
            }

            const channel = yield* assertToolAccess(input.chatJid)
            if (!isSendableTextChannel(channel)) {
              return yield* Effect.fail(
                new Error(
                  `Discord channel ${input.chatJid} does not support messages`,
                ),
              )
            }

            return yield* Effect.forEach(
              input.chunks,
              (chunk) =>
                Effect.tryPromise({
                  try: () => channel.send({ content: chunk }),
                  catch: toError,
                }),
              { discard: true },
            )
          })

        const rememberDiscordDraftPreview = (input: {
          runId: string
          draftId: string
          route: OuterChannelDeliveryRoute
          messageId: string
          lastText: string
        }) =>
          Effect.gen(function* () {
            const chatJid = input.route.laneJid.trim()
            yield* discordChatRef(chatJid)

            return yield* state.rememberDraftPreview({
              runId: input.runId,
              draftId: input.draftId,
              chatJid,
              channelId: discordChannelIdFromRoute(input.route),
              messageId: input.messageId,
              lastText: input.lastText,
            })
          })

        const sendDiscordDraftPreview = (draft: DiscordOutboundDraft) => {
          const runId = discordDraftRunId(draft)
          if (disabledDraftRunIds.has(runId)) {
            return Effect.void
          }

          return state.runForDraftRunId(
            runId,
            Effect.gen(function* () {
              if (disabledDraftRunIds.has(runId)) {
                return yield* Effect.void
              }

              const route = discordRouteFromMetadata({
                metadata: draft.metadata,
                label: `draft ${draft.id}`,
              })
              const previewText = chunkDiscordOutboundText(draft.text)[0]
              if (!previewText) {
                return yield* Effect.void
              }

              const current = yield* state.getDraftPreview(runId)
              if (current) {
                if (current.chatJid !== route.laneJid) {
                  return yield* Effect.fail(
                    new Error(
                      `Discord draft preview route changed from ${current.chatJid} to ${route.laneJid}`,
                    ),
                  )
                }

                if (current.lastText === previewText) {
                  return yield* Effect.void
                }

                yield* editDiscordMessage({
                  chatJid: current.chatJid,
                  messageId: current.messageId,
                  text: previewText,
                }).pipe(Effect.asVoid)
                return yield* state.rememberDraftPreview({
                  ...current,
                  lastText: previewText,
                })
              }

              const sent = yield* replyToDiscord({
                chatJid: route.laneJid,
                text: previewText,
                replyToMessageId:
                  draft.replyToMessageId || route.replyToMessageId || undefined,
              })
              const messageId = sent.structuredContent.messageId
              const chatJid = sent.structuredContent.chatJid
              if (!messageId) {
                return yield* Effect.fail(
                  new Error(
                    "Discord draft preview send did not return a message id",
                  ),
                )
              }

              return yield* rememberDiscordDraftPreview({
                runId,
                draftId: draft.draftId,
                route: {
                  ...route,
                  laneJid: chatJid,
                },
                messageId,
                lastText: previewText,
              })
            }).pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  disabledDraftRunIds.add(runId)
                  yield* state.forgetDraftPreview(runId)
                  yield* logDiscord(
                    "warning",
                    `Discord draft streaming disabled for run ${runId}: ${caughtText(error)}`,
                  )
                }),
              ),
            ),
          )
        }

        const finalizeDiscordPreview = (input: {
          preview: {
            chatJid: string
            messageId: string
          }
          text: string
        }) =>
          Effect.gen(function* () {
            const chunks = chunkDiscordOutboundText(input.text)
            if (chunks.length === 0) {
              return yield* Effect.fail(
                new Error("Discord preview finalization requires text"),
              )
            }

            yield* stopTypingHeartbeat(input.preview.chatJid)
            yield* editDiscordMessage({
              chatJid: input.preview.chatJid,
              messageId: input.preview.messageId,
              text: chunks[0] ?? "",
            }).pipe(Effect.asVoid)
            return yield* sendDiscordOverflowChunks({
              chatJid: input.preview.chatJid,
              chunks: chunks.slice(1),
            })
          })

        const sendOrFinalizeDiscordOutboundMessage = (
          message: DiscordOutboundMessage,
        ) => {
          const runId = discordOutboundRunId(message.metadata)
          const effect = Effect.gen(function* () {
            const route = discordRouteFromMetadata({
              metadata: message.metadata,
              label: `outbound message ${message.id}`,
            })
            if (runId) {
              const preview = yield* state.takeDraftPreview(runId)
              if (preview) {
                if (preview.chatJid !== route.laneJid) {
                  return yield* Effect.fail(
                    new Error(
                      `Discord preview route changed from ${preview.chatJid} to ${route.laneJid}`,
                    ),
                  )
                }
                if (!message.text || message.attachment) {
                  return yield* Effect.fail(
                    new Error(
                      "Discord preview finalization requires a text-only final message",
                    ),
                  )
                }
                yield* finalizeDiscordPreview({
                  preview,
                  text: message.text,
                }).pipe(
                  Effect.catch((error) =>
                    Effect.gen(function* () {
                      yield* logDiscord(
                        "warning",
                        `Discord preview finalization failed for run ${runId}: ${caughtText(error)}`,
                      )
                      return yield* Effect.fail(error)
                    }),
                  ),
                )
                disabledDraftRunIds.add(runId)
                return {}
              }
            }

            const sent = yield* replyToDiscord({
              chatJid: route.laneJid,
              text: message.text || undefined,
              replyToMessageId:
                message.replyToMessageId || route.replyToMessageId || undefined,
              attachmentPath: message.attachment?.path,
              attachmentMimeType: message.attachment?.mimeType || undefined,
              attachmentFileName: message.attachment?.fileName || undefined,
            })
            if (runId) {
              disabledDraftRunIds.add(runId)
            }
            return { platformMessageId: sent.structuredContent.messageId }
          })
          return runId ? state.runForDraftRunId(runId, effect) : effect
        }

        const downloadDiscordAttachment = (args: {
          chatJid: string
          messageId: string
          attachmentId: string
        }) =>
          Effect.gen(function* () {
            const channel = yield* assertToolAccess(args.chatJid)
            if (!isSendableTextChannel(channel)) {
              return yield* Effect.fail(
                new Error(
                  `Discord channel ${args.chatJid} does not support attachments`,
                ),
              )
            }

            const message = yield* Effect.tryPromise({
              try: () => channel.messages.fetch(args.messageId),
              catch: toError,
            })
            const attachment = message.attachments.get(args.attachmentId)
            if (!attachment?.url) {
              return yield* Effect.fail(
                new Error(`Attachment ${args.attachmentId} not found`),
              )
            }

            const payload = yield* Effect.tryPromise({
              try: () =>
                fetchBoundedDiscordBytes(
                  attachment.url,
                  "discord_attachment_download",
                ),
              catch: toError,
            })
            const fileName = buildDiscordAttachmentStorageName({
              messageId: args.messageId,
              index: 0,
              fileName: attachment.name || `${attachment.id}.bin`,
              contentType: attachment.contentType || undefined,
            })
            const outputPath = path.join(config.downloadDir, fileName)
            yield* Effect.sync(() => {
              fs.mkdirSync(path.dirname(outputPath), { recursive: true })
              fs.writeFileSync(outputPath, payload)
            })

            return {
              content: [
                {
                  type: "text" as const,
                  text: outputPath,
                },
              ],
              structuredContent: {
                path: outputPath,
                fileName,
              },
            }
          })

        const fetchDiscordMessages = (args: {
          chatJid: string
          limit?: number
        }) =>
          Effect.gen(function* () {
            const channel = yield* assertToolAccess(args.chatJid)
            if (!isSendableTextChannel(channel)) {
              return yield* Effect.fail(
                new Error(
                  `Discord channel ${args.chatJid} does not support history`,
                ),
              )
            }

            const result = yield* Effect.tryPromise({
              try: () =>
                channel.messages.fetch({
                  limit: args.limit || 20,
                }),
              catch: toError,
            })
            const messages = Array.from(result.values())
              .sort(
                (left, right) => left.createdTimestamp - right.createdTimestamp,
              )
              .map((message) => ({
                id: message.id,
                chatJid: discordChatJid(bot.botUserId, message.channelId),
                senderId: message.author.id,
                senderName: message.author.username,
                content: message.content,
                timestamp: message.createdAt.toISOString(),
                attachments: Array.from(message.attachments.values()).map(
                  (attachment) => ({
                    id: attachment.id,
                    fileName: attachment.name || undefined,
                    contentType: attachment.contentType || undefined,
                    url: attachment.url || undefined,
                  }),
                ),
              }))

            return {
              content: [
                {
                  type: "text" as const,
                  text: `Fetched ${messages.length} Discord messages`,
                },
              ],
              structuredContent: {
                messages,
              },
            }
          })

        const handleMessageCreate = (message: Message) =>
          state
            .runForMessageId(
              messageKey(message.id),
              Effect.gen(function* () {
                if (
                  (yield* handlePermissionMessage(message)) ||
                  (yield* handleElicitationMessage(message))
                ) {
                  return
                }
                yield* sendInboundMessageNotification(message)
              }),
            )
            .pipe(Effect.asVoid)

        return {
          bot,
          handleMessageCreate,
          handleRawDiscordDmFallback,
          handleButtonInteraction,
          sendQuestionToChannel,
          sendElicitationRequestToChannel,
          setDiscordTyping,
          replyToDiscord,
          reactToDiscordMessage,
          editDiscordMessage,
          downloadDiscordAttachment,
          fetchDiscordMessages,
          sendDiscordDraftPreview,
          sendOrFinalizeDiscordOutboundMessage,
        }
      }

      const runtimes = new Map(
        discord.bots.map((bot) => [bot.botUserId, botRuntime(bot)] as const),
      )

      const runtimeForJid = (chatJid: string) =>
        discordChatRef(chatJid).pipe(
          Effect.flatMap((ref) => {
            const runtime = runtimes.get(ref.botUserId)
            return runtime === undefined
              ? Effect.fail(
                  new Error(`No Discord bot here answers for ${chatJid}`),
                )
              : Effect.succeed(runtime)
          }),
        )

      const onJid = <A, E>(
        chatJid: string,
        run: (runtime: ReturnType<typeof botRuntime>) => Effect.Effect<A, E>,
      ) => runtimeForJid(chatJid).pipe(Effect.flatMap(run))

      let started = false

      const runAndLog = <E>(label: string, effect: Effect.Effect<void, E>) => {
        void Effect.runPromise(effect).catch((error) => {
          void Effect.runPromise(
            logDiscord("error", `${label}: ${caughtText(error)}`),
          )
        })
      }
      const runAndLogPromise = async <A, E>(
        label: string,
        effect: Effect.Effect<A, E>,
      ) => {
        try {
          return await Effect.runPromise(effect)
        } catch (error) {
          await Effect.runPromise(
            logDiscord("error", `${label}: ${caughtText(error)}`),
          )
          throw error
        }
      }

      const optionalText = (value: unknown) =>
        Predicate.isString(value) ? value : undefined

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const timer of activeIntervals) clearInterval(timer)
          activeIntervals.clear()
          for (const map of allTypingHeartbeats) {
            for (const timer of map.values()) clearInterval(timer)
            map.clear()
          }
          allTypingHeartbeats.clear()
        }),
      )

      return DiscordServerApp.of({
        start: () =>
          Effect.gen(function* () {
            if (started) {
              return
            }
            started = true

            appSocket.onInteractionRequest((request) => {
              const notification = Schema.decodeUnknownSync(
                discordInteractionRequestNotificationSchema,
              )({
                method: "notifications/outer/discord/interaction_request",
                params: request,
              })
              const params = notification.params
              if (params.kind === "question") {
                runAndLog(
                  "Discord question handler failed",
                  onJid(params.chatJid, (runtime) =>
                    runtime.sendQuestionToChannel({
                      requestId: params.requestId,
                      chatJid: params.chatJid,
                      presentation: params.presentation,
                    }),
                  ),
                )
                return
              }

              runAndLog(
                "Discord elicitation request handler failed",
                onJid(params.chatJid, (runtime) =>
                  runtime.sendElicitationRequestToChannel({
                    requestId: params.requestId,
                    chatJid: params.chatJid,
                    message: params.presentation.message,
                    question: params.payload.question,
                    meta: params.payload.meta,
                  }),
                ),
              )
            })

            appSocket.onInteractionResolved((resolution) => {
              pendingPermissions.delete(resolution.requestId)
              pendingElicitations.delete(resolution.requestId)
              permissionBots.delete(resolution.requestId)
              runAndLog(
                "Discord interaction resolved cleanup failed",
                state.clearPermissionRequest(resolution.requestId),
              )
            })

            appSocket.onOutboundMessage((message) =>
              runAndLogPromise(
                `Discord outbound message handler failed for ${message.id} (${message.chatJid})`,
                onJid(message.chatJid, (runtime) =>
                  runtime.sendOrFinalizeDiscordOutboundMessage(message),
                ),
              ),
            )

            appSocket.onOutboundDraft((draft) =>
              runAndLogPromise(
                `Discord draft handler failed for ${draft.id} (${draft.chatJid})`,
                onJid(draft.chatJid, (runtime) =>
                  runtime.sendDiscordDraftPreview(draft),
                ),
              ),
            )

            appSocket.onTypingIndicator((typing) =>
              runAndLogPromise(
                `Discord typing handler failed for ${typing.id} (${typing.chatJid})`,
                onJid(typing.chatJid, (runtime) =>
                  runtime.setDiscordTyping({
                    isTyping: typing.isTyping,
                    route: discordRouteFromMetadata({
                      metadata: typing.metadata,
                      label: `typing ${typing.id}`,
                    }),
                  }),
                ),
              ),
            )

            yield* appSocket.serveTools({
              providerId: "discord",
              displayName: "Discord",
              tools: [
                {
                  name: "reply",
                  description:
                    "Send a Discord message or reply into an allowed chat.",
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
                    "Add or remove the bot's emoji reaction on a Discord message.",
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
                  description:
                    "Edit a Discord message previously sent by the bot.",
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
                {
                  name: "download_attachment",
                  description:
                    "Download an attachment from a Discord message into local plugin storage.",
                  inputSchema: {
                    type: "object",
                    properties: {
                      chatJid: { type: "string" },
                      messageId: { type: "string" },
                      attachmentId: { type: "string" },
                    },
                    required: ["chatJid", "messageId", "attachmentId"],
                    additionalProperties: false,
                  },
                },
                {
                  name: "fetch_messages",
                  description:
                    "Fetch recent Discord messages from an allowed chat.",
                  inputSchema: {
                    type: "object",
                    properties: {
                      chatJid: { type: "string" },
                      limit: { type: "number" },
                    },
                    required: ["chatJid"],
                    additionalProperties: false,
                  },
                },
              ],
              handlers: {
                reply: async (args) =>
                  await Effect.runPromise(
                    onJid(toolArgumentText(args.chatJid), (runtime) =>
                      runtime.replyToDiscord({
                        chatJid: toolArgumentText(args.chatJid),
                        text: optionalText(args.text),
                        replyToMessageId: optionalText(args.replyToMessageId),
                      }),
                    ),
                  ),
                react_to_message: async (args) =>
                  await Effect.runPromise(
                    onJid(toolArgumentText(args.chatJid), (runtime) =>
                      runtime.reactToDiscordMessage({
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
                  ),
                edit_message: async (args) =>
                  await Effect.runPromise(
                    onJid(toolArgumentText(args.chatJid), (runtime) =>
                      runtime.editDiscordMessage({
                        chatJid: toolArgumentText(args.chatJid),
                        messageId: toolArgumentText(args.messageId),
                        text: toolArgumentText(args.text),
                      }),
                    ),
                  ),
                download_attachment: async (args) =>
                  await Effect.runPromise(
                    onJid(toolArgumentText(args.chatJid), (runtime) =>
                      runtime.downloadDiscordAttachment({
                        chatJid: toolArgumentText(args.chatJid),
                        messageId: toolArgumentText(args.messageId),
                        attachmentId: toolArgumentText(args.attachmentId),
                      }),
                    ),
                  ),
                fetch_messages: async (args) =>
                  await Effect.runPromise(
                    onJid(toolArgumentText(args.chatJid), (runtime) =>
                      runtime.fetchDiscordMessages({
                        chatJid: toolArgumentText(args.chatJid),
                        limit: Predicate.isNumber(args.limit)
                          ? Math.trunc(args.limit)
                          : undefined,
                      }),
                    ),
                  ),
              },
            })

            for (const runtime of runtimes.values()) {
              const { bot } = runtime
              bot.client.on("messageCreate", (message) => {
                runAndLog(
                  `Discord messageCreate handler failed for ${message.id}`,
                  runtime.handleMessageCreate(message),
                )
              })

              bot.client.on("raw", (raw) => {
                const packet = decodeDiscordDmMessageCreatePacket(raw)
                if (Option.isSome(packet))
                  runAndLog(
                    "Discord raw DM fallback failed",
                    runtime.handleRawDiscordDmFallback(packet.value),
                  )
              })

              bot.client.on("interactionCreate", (interaction) => {
                runAndLog(
                  "Discord interaction handler failed",
                  runtime.handleButtonInteraction(interaction),
                )
              })

              bot.client.on("warn", (message) => {
                runAndLog(
                  "Discord client warning",
                  logDiscord(
                    "warning",
                    `Discord client warning for Space ${bot.spaceSlug}: ${message}`,
                  ),
                )
              })

              bot.client.on("error", (error) => {
                runAndLog(
                  "Discord client error",
                  logDiscord(
                    "error",
                    `Discord client error for Space ${bot.spaceSlug}: ${caughtText(error)}`,
                  ),
                )
              })
            }

            yield* appSocket.connectChannel()
            for (const bot of discord.bots) {
              yield* logDiscord(
                "info",
                `Discord connected as ${bot.botUserTag} (${bot.botUserId}) for Space ${bot.spaceSlug}`,
              )
            }
          }),
      })
    }),
  )
}
