import { toolArgumentText } from "@outer/plugin-helpers/channels/app-socket"
import {
  type OuterChannelDeliveryRoute,
  type OuterSocketChannelReceiveEnd,
  type OuterSocketChannelReceiveWindow,
  outerChannelDeliveryMetadata,
} from "@outer/sdk/apps"
import {
  Cause,
  Clock,
  Effect,
  Context as EffectContext,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect"
import { type LinqAttachment, makeLinqMessagePayload } from "#linq/ingress"
import { sameHandle } from "#linq/phone"
import {
  type LinqAppSocketServiceApi,
  LinqAppSocketService,
} from "#linq/server/app-socket-service"
import { type LinqLine, LinqServerConfig } from "#linq/server/config"
import {
  type LinqApi,
  type LinqOutboundPart,
  type LinqPart,
  LinqPartSchema,
  type LinqReaction,
  makeLinqApi,
} from "#linq/server/linq-api"
import { type LinqRelay, startLinqRelay } from "#linq/server/relay"
import { LinqServerState } from "#linq/server/state"

const TEXT_CHUNK = 4000
const OUTBOUND_MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["png", "image/png"],
  ["gif", "image/gif"],
  ["heic", "image/heic"],
  ["mp4", "video/mp4"],
  ["mov", "video/quicktime"],
  ["m4a", "audio/x-m4a"],
  ["mp3", "audio/mpeg"],
  ["pdf", "application/pdf"],
  ["txt", "text/plain"],
  ["csv", "text/csv"],
])

type OutboundAttachment = {
  readonly path: string
  readonly mimeType?: string | undefined
  readonly fileName?: string | undefined
}
const TYPING_REFRESH_MS = 60_000
const MAX_TRIES = 5
const CATCH_UP_OVERLAP_MS = 60_000
const MISSED_CHECK_EVERY_MS = 60_000
const RELAY_DELIVERY_GRACE_MS = 15_000

const MessageReceivedSchema = Schema.Struct({
  event_type: Schema.String,
  data: Schema.Struct({
    id: Schema.String,
    direction: Schema.String,
    chat: Schema.Struct({
      id: Schema.String,
      is_group: Schema.optional(Schema.NullOr(Schema.Boolean)),
    }),
    sender_handle: Schema.Struct({ handle: Schema.String }),
    parts: Schema.Array(LinqPartSchema),
    sent_at: Schema.optional(Schema.NullOr(Schema.String)),
    reply_to: Schema.optional(
      Schema.NullOr(Schema.Struct({ message_id: Schema.String })),
    ),
  }),
})
const decodeMessageReceived = Schema.decodeUnknownOption(
  Schema.fromJsonString(MessageReceivedSchema),
)

const TAPBACKS = new Map<string, LinqReaction>([
  ["heart", "love"],
  ["red_heart", "love"],
  ["love", "love"],
  ["❤️", "love"],
  ["+1", "like"],
  ["thumbsup", "like"],
  ["like", "like"],
  ["👍", "like"],
  ["-1", "dislike"],
  ["thumbsdown", "dislike"],
  ["dislike", "dislike"],
  ["👎", "dislike"],
  ["joy", "laugh"],
  ["laughing", "laugh"],
  ["laugh", "laugh"],
  ["😂", "laugh"],
  ["bangbang", "emphasize"],
  ["exclamation", "emphasize"],
  ["emphasize", "emphasize"],
  ["‼️", "emphasize"],
  ["question", "question"],
  ["❓", "question"],
  ["?", "question"],
])

type Incoming = {
  readonly messageId: string
  readonly chatId: string
  readonly sender: string
  readonly parts: ReadonlyArray<LinqPart>
  readonly sentAt: string
  readonly replyTo?: string | undefined
}

const CardOptionSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  description: Schema.optional(Schema.String),
})

const CardRequestSchema = Schema.Struct({
  kind: Schema.String,
  requestId: Schema.NonEmptyString,
  chatJid: Schema.NonEmptyString,
  presentation: Schema.Struct({
    title: Schema.optional(Schema.String),
    message: Schema.String,
    options: Schema.optional(Schema.Array(CardOptionSchema)),
  }),
})
const decodeCardRequest = Schema.decodeUnknownOption(CardRequestSchema)

type CardOption = Schema.Schema.Type<typeof CardOptionSchema>

type CardRequest = Schema.Schema.Type<typeof CardRequestSchema>

type OpenCard = {
  readonly requestId: string
  readonly accountId: string
  readonly chatId: string
  readonly options: ReadonlyArray<CardOption>
  readonly messageIds: ReadonlyArray<string>
}

const CardFieldsSchema = Schema.Struct({
  payload: Schema.Struct({
    question: Schema.Struct({
      fields: Schema.NonEmptyArray(Schema.Struct({ kind: Schema.String })),
    }),
  }),
})
const decodeCardFields = Schema.decodeUnknownOption(CardFieldsSchema)

const FIELDS_ANSWERED_BY_REPLY: ReadonlySet<string> = new Set([
  "choice",
  "text",
  "config",
])

function answeredByReply(card: Option.Option<typeof CardFieldsSchema.Type>) {
  return Option.match(card, {
    onNone: () => false,
    onSome: (fields) =>
      fields.payload.question.fields.every((field) =>
        FIELDS_ANSWERED_BY_REPLY.has(field.kind),
      ),
  })
}

function cardText(
  presentation: Schema.Schema.Type<typeof CardRequestSchema>["presentation"],
  replied: boolean,
): string {
  const options = presentation.options ?? []
  const said = [presentation.title, presentation.message]
    .flatMap((text) =>
      text === undefined || text.trim() === "" ? [] : [plainText(text).trim()],
    )
    .join("\n")
  const answer =
    options.length > 0
      ? `Reply ${options.map((option, at) => `${at + 1} to ${option.label}`).join(", ")}.`
      : replied
        ? "Reply here to say what to do, or answer it in the Outer app."
        : "Answer it in the Outer app."
  return [said, answer].filter((part) => part.length > 0).join("\n\n")
}

function chosenOption(
  options: ReadonlyArray<CardOption>,
  words: string,
): CardOption | undefined {
  const said = words
    .trim()
    .toLowerCase()
    .replace(/[.!\s]+$/u, "")
  if (/^\d+$/u.test(said)) return options[Number(said) - 1]
  return options.find((option) => option.label.toLowerCase() === said)
}

function textOf(parts: ReadonlyArray<LinqPart>): string {
  return parts
    .flatMap((part) =>
      part.type === "text" && part.value !== undefined ? [part.value] : [],
    )
    .join("\n")
    .trim()
}

type SavedAttachment =
  | { readonly saved: true; readonly attachment: LinqAttachment }
  | {
      readonly saved: false
      readonly attachment: LinqAttachment
      readonly reason: string
    }

type ReceivingSpace = { received: number; readonly from: number }

type LineRuntime = {
  readonly line: LinqLine
  readonly api: LinqApi
  readonly number: string
}

type LaneRef = {
  readonly spaceId: string
  readonly accountId: string
  readonly chatId: string
}

function linqLaneJid(lane: LaneRef): string {
  return `lq:${lane.spaceId}:${lane.accountId}:${lane.chatId}`
}

function parseLinqLaneJid(chatJid: string): Option.Option<LaneRef> {
  const [prefix, spaceId, accountId, chatId, ...rest] = chatJid.split(":")
  return prefix === "lq" &&
    spaceId !== undefined &&
    accountId !== undefined &&
    chatId !== undefined &&
    rest.length === 0 &&
    spaceId.length > 0 &&
    accountId.length > 0 &&
    chatId.length > 0
    ? Option.some({ spaceId, accountId, chatId })
    : Option.none()
}

function plainText(markdown: string): string {
  return markdown
    .replace(/```[a-zA-Z0-9_-]*\n?/gu, "")
    .replace(/`([^`\n]+)`/gu, "$1")
    .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
    .replace(/__([^_\n]+)__/gu, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*/gu, "$1$2")
    .replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/gu, "$1 ($2)")
    .replace(/^#{1,6}\s+/gmu, "")
    .replace(/^\s*[-*]\s+/gmu, "• ")
    .trim()
}

function textChunks(text: string, limit: number): ReadonlyArray<string> {
  const chunks: Array<string> = []
  let rest = text
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    const cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"))
    const at = cut > limit / 2 ? cut : limit
    chunks.push(rest.slice(0, at).trimEnd())
    rest = rest.slice(at).trimStart()
  }
  if (rest.length > 0) chunks.push(rest)
  return chunks
}

function attachmentKind(mimeType: string | undefined): LinqAttachment["kind"] {
  const type = mimeType ?? ""
  return type.startsWith("image/")
    ? "image"
    : type.startsWith("audio/")
      ? "audio"
      : type.startsWith("video/")
        ? "video"
        : "document"
}

function safeName(name: string | undefined, fallback: string): string {
  const cleaned = (name ?? "").replace(/[^a-zA-Z0-9._-]+/gu, "-").slice(0, 80)
  return cleaned.replace(/^[.-]+/u, "").length > 0 ? cleaned : fallback
}

function reactionOf(emoji: string): LinqReaction {
  const name = emoji.trim().replace(/^:|:$/gu, "").toLowerCase()
  return TAPBACKS.get(name) ?? TAPBACKS.get(emoji.trim()) ?? "like"
}

function linqMessageId(messageId: string): string {
  return messageId.split(":").at(-1) ?? messageId
}

async function digestHex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  )
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
}

interface LinqServerAppApi {
  readonly start: () => Effect.Effect<void, Error>
}

export class LinqServerApp extends EffectContext.Service<
  LinqServerApp,
  LinqServerAppApi
>()("@outer/plugin-linq/LinqServerApp") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* LinqServerConfig
      const state = yield* LinqServerState
      const appSocket: LinqAppSocketServiceApi = yield* LinqAppSocketService
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const runtimes = new Map<string, LineRuntime>()
      const relays = new Map<string, LinqRelay>()
      const receiving = new Map<string, Map<string, ReceivingSpace>>()
      const typing = new Map<string, ReturnType<typeof setInterval>>()
      const cards = new Map<string, OpenCard>()
      const missedChecks = new Map<string, ReturnType<typeof setInterval>>()
      const checking = new Set<string>()
      const queues = new Map<string, Promise<void>>()

      const log = (level: "info" | "warning" | "error", text: string) =>
        Effect.runFork(appSocket.log(level, text))

      const inOrder = (accountId: string, work: Effect.Effect<void>) => {
        const next = (queues.get(accountId) ?? Promise.resolve()).then(() =>
          Effect.runPromise(work),
        )
        queues.set(
          accountId,
          next.catch(() => undefined),
        )
      }

      const stopTyping = (lane: string) => {
        const timer = typing.get(lane)
        if (timer !== undefined) clearInterval(timer)
        typing.delete(lane)
      }

      const saveAttachments = (incoming: Incoming, runtime: LineRuntime) =>
        Effect.gen(function* () {
          const media = incoming.parts.filter(
            (part) => part.type === "media" && part.url !== undefined,
          )
          if (media.length === 0) return []
          yield* fs
            .makeDirectory(config.downloadDir, { recursive: true })
            .pipe(Effect.ignore)
          return yield* Effect.forEach(media, (part, index) =>
            Effect.gen(function* () {
              const fileName = safeName(
                part.filename,
                `attachment-${index + 1}`,
              )
              const kind = attachmentKind(part.mime_type)
              const described: LinqAttachment = {
                id: part.id ?? `${incoming.messageId}-${index + 1}`,
                kind,
                placeholder: `[${kind}: ${fileName}]`,
                fileName,
                ...(part.mime_type === undefined
                  ? {}
                  : { contentType: part.mime_type }),
              }
              const target = path.join(
                config.downloadDir,
                `${safeName(incoming.messageId, "text")}-${index + 1}-${fileName}`,
              )
              return yield* runtime.api.download(part.url ?? "").pipe(
                Effect.flatMap((bytes) =>
                  fs.writeFile(target, bytes).pipe(
                    Effect.as<SavedAttachment>({
                      saved: true,
                      attachment: {
                        ...described,
                        sizeBytes: bytes.byteLength,
                        path: target,
                      },
                    }),
                  ),
                ),
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.succeed<SavedAttachment>({
                        saved: false,
                        attachment: described,
                        reason: `Linq's file ${fileName} could not be fetched: ${String(Cause.squash(cause))}`,
                      }),
                ),
              )
            }),
          )
        })

      const tellUntaken = (
        runtime: LineRuntime,
        incoming: Incoming,
        reason: string,
      ) =>
        sendParts({
          runtime,
          chatId: incoming.chatId,
          parts: [
            {
              type: "text",
              value: `Outer could not take this text after ${MAX_TRIES} tries, so no agent has seen it. Please send it again. (${reason.slice(0, 300)})`,
            },
          ],
          key: `${incoming.messageId}:untaken`,
          replyTo: incoming.messageId,
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.sync(() =>
                  log(
                    "error",
                    `Linq text ${incoming.messageId} was not taken, and telling its sender failed too: ${String(Cause.squash(cause))}`,
                  ),
                ),
          ),
          Effect.asVoid,
        )

      const tellChat = (
        runtime: LineRuntime,
        incoming: Incoming,
        text: string,
        key: string,
      ) =>
        sendParts({
          runtime,
          chatId: incoming.chatId,
          parts: [{ type: "text", value: text }],
          key: `${incoming.messageId}:${key}`,
          replyTo: incoming.messageId,
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.sync(() =>
                  log(
                    "warning",
                    `Linq could not tell the chat about its answer to a card: ${String(Cause.squash(cause))}`,
                  ),
                ),
          ),
          Effect.asVoid,
        )

      const answeredCard = (runtime: LineRuntime, incoming: Incoming) =>
        Effect.gen(function* () {
          const open = [...cards.values()].filter(
            (card) =>
              card.accountId === runtime.line.accountId &&
              card.chatId === incoming.chatId,
          )
          const replied =
            incoming.replyTo === undefined
              ? undefined
              : open.find((card) =>
                  card.messageIds.includes(incoming.replyTo ?? ""),
                )
          const card = replied ?? (open.length === 1 ? open[0] : undefined)
          if (card === undefined) return false
          const option = chosenOption(card.options, textOf(incoming.parts))
          if (option === undefined) {
            if (replied === undefined) return false
            yield* tellChat(
              runtime,
              incoming,
              `Reply ${card.options.map((choice, at) => `${at + 1} to ${choice.label}`).join(", ")}.`,
              "card-choices",
            )
            return true
          }
          const answered = yield* appSocket
            .replyToInteraction({
              kind: "question",
              requestId: card.requestId,
              optionId: option.id,
              presser: incoming.sender,
            })
            .pipe(
              Effect.as(true),
              Effect.catch((failure) =>
                Effect.sync(() => {
                  log(
                    "info",
                    `Linq answer to card ${card.requestId} was not taken: ${failure.message}`,
                  )
                  return false
                }),
              ),
            )
          cards.delete(card.requestId)
          yield* tellChat(
            runtime,
            incoming,
            answered
              ? `${option.label}: done.`
              : "That was already answered, or it is not yours to answer.",
            "card-answered",
          )
          return true
        })

      const showCard = (request: CardRequest, replied: boolean) =>
        Effect.gen(function* () {
          const found = runtimeForLane(request.chatJid)
          if (Option.isNone(found)) {
            log(
              "warning",
              `No Linq account here sends to ${request.chatJid}, so card ${request.requestId} is not shown there`,
            )
            return
          }
          const { lane, runtime } = found.value
          const options =
            request.kind === "question"
              ? (request.presentation.options ?? [])
              : []
          const messageIds: Array<string> = []
          for (const [at, chunk] of textChunks(
            cardText({ ...request.presentation, options }, replied),
            TEXT_CHUNK,
          ).entries())
            messageIds.push(
              yield* sendParts({
                runtime,
                chatId: lane.chatId,
                parts: [{ type: "text", value: chunk }],
                key: `card:${request.requestId}:${at}`,
                replyTo: undefined,
              }),
            )
          log(
            "info",
            `Linq showed card ${request.requestId} in chat ${lane.chatId}`,
          )
          if (options.length > 0)
            cards.set(request.requestId, {
              requestId: request.requestId,
              accountId: lane.accountId,
              chatId: lane.chatId,
              options,
              messageIds,
            })
        })

      const owedTo = (accountId: string, incoming: Incoming) =>
        Effect.gen(function* () {
          const settled = yield* state.settledFor(accountId, incoming.messageId)
          const owed = new Set<string>()
          if (settled === undefined) return owed
          const sentAt = Date.parse(incoming.sentAt)
          for (const [spaceId, space] of receiving.get(accountId) ?? [])
            if (space.from <= sentAt && !settled.includes(spaceId))
              owed.add(spaceId)
          return owed
        })

      const handleText = (runtime: LineRuntime, incoming: Incoming) =>
        Effect.gen(function* () {
          const accountId = runtime.line.accountId
          const owed = (yield* state.handled(accountId, incoming.messageId))
            ? yield* owedTo(accountId, incoming)
            : undefined
          if (owed !== undefined && owed.size === 0) return false
          const fresh = owed === undefined
          if (fresh) {
            yield* state.seen(accountId, incoming.sentAt)
            if (!sameHandle(incoming.sender, runtime.line.phone)) {
              yield* state.markHandled(accountId, incoming.messageId)
              log(
                "info",
                `Linq text ${incoming.messageId} came from a number other than the account's phone, so no Space hears it`,
              )
              return true
            }
            if (yield* answeredCard(runtime, incoming)) {
              yield* state.markHandled(accountId, incoming.messageId)
              return true
            }
          }
          const prior = (yield* state.pending(accountId)).find(
            (text) => text.messageId === incoming.messageId,
          )
          const tries = (prior?.tries ?? 0) + 1
          const last = tries >= MAX_TRIES
          const listening = receiving.get(accountId)
          const spaces = runtime.line.spaces.filter(
            (space) =>
              listening?.has(space.spaceId) === true &&
              owed?.has(space.spaceId) !== false &&
              (prior === undefined || prior.spaces.includes(space.spaceId)),
          )
          const settle = (settled: ReadonlyArray<string>) =>
            state.settle(accountId, incoming.messageId, settled)
          if (spaces.length === 0) {
            if (prior === undefined)
              yield* state.markHandled(accountId, incoming.messageId)
            yield* settle([])
            return fresh
          }
          const later = (reason: string, left: ReadonlyArray<string>) =>
            state
              .keepPending(accountId, {
                messageId: incoming.messageId,
                chatId: incoming.chatId,
                sender: incoming.sender,
                parts: incoming.parts,
                sentAt: incoming.sentAt,
                tries,
                spaces: left,
                reason,
              })
              .pipe(
                Effect.andThen(
                  Effect.sync(() =>
                    log(
                      "warning",
                      `Linq text ${incoming.messageId} is tried again within a minute (try ${tries} of ${MAX_TRIES}): ${reason}`,
                    ),
                  ),
                ),
              )
          const words = incoming.parts
            .flatMap((part) =>
              part.type === "text" && part.value !== undefined
                ? [part.value]
                : part.type === "link" && part.value !== undefined
                  ? [part.value]
                  : [],
            )
            .join("\n")
            .trim()
          const downloads = yield* saveAttachments(incoming, runtime)
          const unfetched = downloads.flatMap((download) =>
            download.saved ? [] : [download.reason],
          )
          if (unfetched.length > 0 && !last) {
            yield* later(
              unfetched.join("; "),
              spaces.map((space) => space.spaceId),
            )
            return fresh
          }
          const attachments = downloads.map((download) => download.attachment)
          const placeholders = downloads.map((download) =>
            download.saved
              ? download.attachment.placeholder
              : `${download.attachment.placeholder} (Linq's file could not be fetched)`,
          )
          const content =
            words.length > 0
              ? [
                  words,
                  ...placeholders.filter((_, at) => !downloads[at]?.saved),
                ]
                  .join("\n")
                  .trim()
              : placeholders.join("\n")
          if (content.length === 0) {
            yield* state.markHandled(accountId, incoming.messageId)
            yield* settle(spaces.map((space) => space.spaceId))
            return fresh
          }
          if (prior === undefined && fresh) {
            yield* runtime.api.read(incoming.chatId).pipe(Effect.ignore)
            yield* runtime.api.typing(incoming.chatId, true).pipe(Effect.ignore)
          }
          const failed = yield* Effect.forEach(spaces, (space) =>
            Effect.gen(function* () {
              const laneJid = linqLaneJid({
                spaceId: space.spaceId,
                accountId,
                chatId: incoming.chatId,
              })
              const messageId = `${space.spaceId}:${incoming.messageId}`
              const route: OuterChannelDeliveryRoute = {
                routeVersion: 1,
                appChannelId: "linq",
                laneJid,
                replyToMessageId: incoming.messageId,
              }
              const ingress = makeLinqMessagePayload({
                sender: incoming.sender,
                spaceId: space.spaceId,
                line: runtime.number,
                chatId: incoming.chatId,
                laneJid,
                externalEventId: messageId,
                messageId: incoming.messageId,
                text: content,
                attachments,
              })
              const outcome = yield* appSocket.submitInboundMessage({
                chatJid: laneJid,
                chatType: "direct",
                message: {
                  id: messageId,
                  content,
                  timestamp: incoming.sentAt,
                  sender: incoming.sender,
                  ...(attachments.length > 0
                    ? { attachments: [...attachments] }
                    : {}),
                },
                metadata: {
                  ...outerChannelDeliveryMetadata(
                    {
                      chatType: "direct",
                      timestamp: incoming.sentAt,
                      messageId,
                      senderId: incoming.sender,
                      content,
                    },
                    route,
                  ),
                  ingress,
                },
              })
              yield* settle([space.spaceId])
              if (Predicate.hasProperty(outcome, "held")) {
                log(
                  "warning",
                  `Linq text ${incoming.messageId} was not passed to Space ${space.spaceSlug}: the app held it (${outcome.held})`,
                )
                return []
              }
              const heard = listening?.get(space.spaceId)
              if (heard !== undefined) heard.received += 1
              log(
                "info",
                `Linq text ${incoming.messageId} submitted to Space ${space.spaceSlug}`,
              )
              return []
            }).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.sync(() => {
                      const reason = String(Cause.squash(cause))
                      log(
                        "error",
                        `Linq text ${incoming.messageId} was not submitted to Space ${space.spaceSlug}: ${reason}`,
                      )
                      return [{ spaceId: space.spaceId, reason }]
                    }),
              ),
            ),
          ).pipe(Effect.map((each) => each.flat()))
          if (failed.length === 0) {
            yield* state.markHandled(accountId, incoming.messageId)
            return fresh
          }
          const reason = failed.map((failure) => failure.reason).join("; ")
          if (!last) {
            yield* later(
              reason,
              failed.map((failure) => failure.spaceId),
            )
            return fresh
          }
          yield* state.markHandled(accountId, incoming.messageId)
          yield* settle(failed.map((failure) => failure.spaceId))
          yield* tellUntaken(runtime, incoming, reason)
          return fresh
        })

      const retryPending = (runtime: LineRuntime) =>
        Effect.gen(function* () {
          const held = yield* state.pending(runtime.line.accountId)
          for (const text of held)
            yield* handleText(runtime, {
              messageId: text.messageId,
              chatId: text.chatId,
              sender: text.sender,
              parts: text.parts,
              sentAt: text.sentAt,
            })
          return new Set(held.map((text) => text.messageId))
        })

      const onEvent = (runtime: LineRuntime) => (payload: string) => {
        const event = decodeMessageReceived(payload)
        if (
          Option.isNone(event) ||
          event.value.event_type !== "message.received" ||
          event.value.data.direction !== "inbound" ||
          event.value.data.chat.is_group === true
        )
          return
        const data = event.value.data
        inOrder(
          runtime.line.accountId,
          handleText(runtime, {
            messageId: data.id,
            chatId: data.chat.id,
            sender: data.sender_handle.handle,
            parts: data.parts,
            sentAt: data.sent_at ?? new Date().toISOString(),
            replyTo: data.reply_to?.message_id,
          }).pipe(Effect.asVoid),
        )
      }

      const catchUp = (runtime: LineRuntime, from: string | undefined) =>
        Effect.gen(function* () {
          const accountId = runtime.line.accountId
          const now = new Date().toISOString()
          const lastSeenAt = from ?? (yield* state.lastSeenAt(accountId))
          if (lastSeenAt === null) {
            yield* state.seen(accountId, now)
            return 0
          }
          const since = new Date(
            Date.parse(lastSeenAt) - CATCH_UP_OVERLAP_MS,
          ).toISOString()
          const chats = yield* runtime.api.chats(runtime.number)
          const recent = chats.filter(
            (chat) =>
              chat.is_group !== true &&
              (chat.updated_at === undefined || chat.updated_at >= since),
          )
          const missed = yield* Effect.forEach(recent, (chat) =>
            runtime.api.messages(chat.id).pipe(
              Effect.map((messages) =>
                messages
                  .filter(
                    (message) =>
                      !message.is_from_me &&
                      message.created_at >= since &&
                      message.from_handle !== undefined &&
                      message.from_handle !== null,
                  )
                  .map(
                    (message): Incoming => ({
                      messageId: message.id,
                      chatId: chat.id,
                      sender: message.from_handle?.handle ?? "",
                      parts: message.parts,
                      sentAt: message.created_at,
                      replyTo: message.reply_to?.message_id,
                    }),
                  ),
              ),
            ),
          )
          const retried = yield* retryPending(runtime)
          const ordered = missed
            .flat()
            .filter((incoming) => !retried.has(incoming.messageId))
            .toSorted((left, right) => left.sentAt.localeCompare(right.sentAt))
          const deliverableBefore = Date.parse(now) - RELAY_DELIVERY_GRACE_MS
          let undelivered = 0
          for (const incoming of ordered) {
            const took = yield* handleText(runtime, incoming)
            if (took && Date.parse(incoming.sentAt) < deliverableBefore)
              undelivered += 1
          }
          yield* state.seen(accountId, now)
          return undelivered
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.sync(() => {
                  log(
                    "warning",
                    `Linq texts missed while the relay was away were not read: ${String(cause)}`,
                  )
                  return 0
                }),
          ),
        )

      const checkMissed = (runtime: LineRuntime) => {
        const accountId = runtime.line.accountId
        if (checking.has(accountId)) return
        checking.add(accountId)
        inOrder(
          accountId,
          catchUp(runtime, undefined).pipe(
            Effect.flatMap((undelivered) =>
              undelivered === 0
                ? Effect.void
                : Effect.sync(() => {
                    log(
                      "warning",
                      `Linq relay for ${runtime.number} did not deliver ${undelivered} ${undelivered === 1 ? "text" : "texts"} that the minute's check found, so it connects again`,
                    )
                    relays.get(accountId)?.reconnect()
                  }),
            ),
            Effect.ensuring(Effect.sync(() => checking.delete(accountId))),
          ),
        )
      }

      const runtimeForLane = (chatJid: string) =>
        Option.flatMap(parseLinqLaneJid(chatJid), (lane) =>
          Option.map(
            Option.fromNullishOr(runtimes.get(lane.accountId)),
            (runtime) => ({ lane, runtime }),
          ),
        )

      const uploaded = (runtime: LineRuntime, attachment: OutboundAttachment) =>
        Effect.gen(function* () {
          const bytes = yield* fs.readFile(attachment.path)
          const fileName = attachment.fileName ?? path.basename(attachment.path)
          const contentType =
            attachment.mimeType ??
            OUTBOUND_MEDIA_TYPES.get(
              path.extname(fileName).slice(1).toLowerCase(),
            ) ??
            "application/octet-stream"
          const owned = new Uint8Array(new ArrayBuffer(bytes.byteLength))
          owned.set(bytes)
          const attachmentId = yield* runtime.api.attach({
            filename: fileName,
            contentType,
            bytes: owned,
          })
          return { type: "media", attachment_id: attachmentId } as const
        })

      const sendParts = (input: {
        readonly runtime: LineRuntime
        readonly chatId: string
        readonly parts: ReadonlyArray<LinqOutboundPart>
        readonly key: string
        readonly replyTo: string | undefined
      }) =>
        input.runtime.api
          .message({
            chatId: input.chatId,
            parts: input.parts,
            idempotencyKey: input.key,
            replyTo: input.replyTo,
          })
          .pipe(
            Effect.catchTag("LinqApiError", (failure) =>
              input.replyTo === undefined || failure.status !== 400
                ? Effect.fail(failure)
                : Effect.sync(() =>
                    log(
                      "warning",
                      `Linq did not take text ${input.key} as a reply to ${input.replyTo}, so it is sent on its own: ${failure.message}`,
                    ),
                  ).pipe(
                    Effect.andThen(
                      input.runtime.api.message({
                        chatId: input.chatId,
                        parts: input.parts,
                        idempotencyKey: `${input.key}:alone`,
                      }),
                    ),
                  ),
            ),
          )

      const deliver = (input: {
        readonly id: string
        readonly chatJid: string
        readonly text: string
        readonly replyToMessageId?: string | undefined
        readonly attachment?: OutboundAttachment | undefined
      }) =>
        Effect.gen(function* () {
          const found = runtimeForLane(input.chatJid)
          if (Option.isNone(found))
            return yield* Effect.fail(
              new Error(`No Linq account here sends to ${input.chatJid}`),
            )
          const { lane, runtime } = found.value
          stopTyping(input.chatJid)
          const texts: Array<ReadonlyArray<LinqOutboundPart>> = textChunks(
            plainText(input.text),
            TEXT_CHUNK,
          ).map((chunk) => [{ type: "text", value: chunk }])
          if (input.attachment !== undefined) {
            const media = yield* uploaded(runtime, input.attachment)
            const last = texts.pop()
            texts.push([...(last ?? []), media])
          }
          const replyTo =
            input.replyToMessageId === undefined
              ? undefined
              : linqMessageId(input.replyToMessageId)
          let sent: string | undefined
          for (const [index, parts] of texts.entries())
            sent = yield* sendParts({
              runtime,
              chatId: lane.chatId,
              parts,
              key: `${input.id}:${index}`,
              replyTo: index === 0 ? replyTo : undefined,
            })
          return sent === undefined ? {} : { platformMessageId: sent }
        })

      const openRelay = (runtime: LineRuntime, from: string | undefined) =>
        Effect.gen(function* () {
          const accountId = runtime.line.accountId
          if (relays.has(accountId)) {
            inOrder(accountId, catchUp(runtime, from).pipe(Effect.asVoid))
            return
          }
          const tag = (yield* Effect.promise(() =>
            digestHex(`${accountId}:${process.env.OUTER_RUNTIME_ROOT ?? ""}`),
          )).slice(0, 16)
          let first = true
          relays.set(
            accountId,
            startLinqRelay({
              api: runtime.api,
              addresses: config.addresses,
              key: runtime.line.key,
              line: runtime.number,
              tag,
              onEvent: onEvent(runtime),
              onConnected: () => {
                inOrder(
                  accountId,
                  catchUp(runtime, first ? from : undefined).pipe(
                    Effect.asVoid,
                  ),
                )
                first = false
              },
              log,
            }),
          )
          missedChecks.set(
            accountId,
            setInterval(() => checkMissed(runtime), MISSED_CHECK_EVERY_MS),
          )
        })

      const closeRelay = (accountId: string) =>
        Effect.promise(async () => {
          if ((receiving.get(accountId)?.size ?? 0) > 0) return
          receiving.delete(accountId)
          clearInterval(missedChecks.get(accountId))
          missedChecks.delete(accountId)
          const relay = relays.get(accountId)
          relays.delete(accountId)
          await relay?.stop()
        })

      const windowEnds = (window: OuterSocketChannelReceiveWindow) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              if (window.signal.aborted) {
                resolve()
                return
              }
              const timer = setTimeout(resolve, window.windowMs)
              window.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer)
                  resolve()
                },
                { once: true },
              )
            }),
        )

      const receiveWindow = (
        window: OuterSocketChannelReceiveWindow,
      ): Promise<OuterSocketChannelReceiveEnd> =>
        Effect.runPromise(
          Effect.gen(function* () {
            const runtime = [...runtimes.values()].find((candidate) =>
              candidate.line.spaces.some(
                (space) => space.spaceId === window.spaceId,
              ),
            )
            if (runtime === undefined) {
              yield* windowEnds(window)
              return {
                outcome: window.signal.aborted ? "stopped" : "elapsed",
                received: 0,
                message: `No Linq account on this computer is used by the Space ${window.spaceId} yet, so nothing was received.`,
              } satisfies OuterSocketChannelReceiveEnd
            }
            const accountId = runtime.line.accountId
            const spaces =
              receiving.get(accountId) ?? new Map<string, ReceivingSpace>()
            receiving.set(accountId, spaces)
            const entry: ReceivingSpace = {
              received: 0,
              from:
                window.since === undefined
                  ? yield* Clock.currentTimeMillis
                  : Date.parse(window.since),
            }
            spaces.set(window.spaceId, entry)
            yield* openRelay(runtime, window.since)
            yield* windowEnds(window)
            const received = entry.received
            if (spaces.get(window.spaceId) === entry) {
              spaces.delete(window.spaceId)
              yield* closeRelay(accountId)
            }
            return {
              outcome: window.signal.aborted ? "stopped" : "elapsed",
              received,
            } satisfies OuterSocketChannelReceiveEnd
          }),
        )

      const start = () =>
        Effect.gen(function* () {
          appSocket.onOutboundMessage((message) =>
            Effect.runPromise(
              deliver({
                id: message.id,
                chatJid: message.chatJid,
                text: message.text ?? "",
                replyToMessageId: message.replyToMessageId,
                attachment: message.attachment,
              }),
            ),
          )
          appSocket.onInteractionRequest((request) => {
            const card = decodeCardRequest(request)
            const shown = Option.isNone(card)
              ? Effect.sync(() => {
                  log("warning", "Linq was sent a card it cannot read")
                })
              : showCard(
                  card.value,
                  answeredByReply(decodeCardFields(request)),
                ).pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.sync(() => {
                          log(
                            "warning",
                            `Linq could not show a card in its chat: ${String(Cause.squash(cause))}`,
                          )
                        }),
                  ),
                )
            return Effect.runPromise(shown)
          })
          appSocket.onInteractionResolved((resolution) => {
            cards.delete(resolution.requestId)
          })
          appSocket.onTypingIndicator((indicator) => {
            const found = runtimeForLane(indicator.chatJid)
            if (Option.isNone(found)) return
            const { lane, runtime } = found.value
            stopTyping(indicator.chatJid)
            if (!indicator.isTyping) {
              void Effect.runPromise(
                runtime.api.typing(lane.chatId, false).pipe(Effect.ignore),
              )
              return
            }
            const show = () =>
              void Effect.runPromise(
                runtime.api.typing(lane.chatId, true).pipe(Effect.ignore),
              )
            show()
            typing.set(indicator.chatJid, setInterval(show, TYPING_REFRESH_MS))
          })
          yield* appSocket.serveTools({
            providerId: "linq",
            displayName: "Linq",
            tools: [
              {
                name: "react_to_message",
                description:
                  "Add or remove a tapback on a text: love, like, dislike, laugh, emphasize or question. The emoji may be one of those words or its emoji.",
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
            ],
            handlers: {
              react_to_message: async (args) => {
                const found = runtimeForLane(toolArgumentText(args.chatJid))
                if (Option.isNone(found))
                  throw new Error("No Linq account here holds that text.")
                await Effect.runPromise(
                  found.value.runtime.api.react(
                    linqMessageId(toolArgumentText(args.messageId)),
                    reactionOf(toolArgumentText(args.emoji)),
                    args.action === "remove" ? "remove" : "add",
                  ),
                )
                return { ok: true }
              },
            },
          })
          for (const line of config.lines) {
            const api = makeLinqApi({
              addresses: config.addresses,
              key: line.key,
            })
            const number = yield* api.line().pipe(
              Effect.catchTag("LinqApiError", (failure) =>
                Effect.sync(() => {
                  log(
                    "error",
                    `Linq account ${line.phone} did not start: ${failure.message}`,
                  )
                  return null
                }),
              ),
            )
            if (number === null) continue
            const runtime: LineRuntime = { line, api, number }
            runtimes.set(line.accountId, runtime)
          }
          appSocket.onReceive((window) => receiveWindow(window))
          yield* appSocket.connectChannel()
          if (runtimes.size === 0)
            yield* Effect.fail(new Error("No Linq account started."))
        })

      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          for (const timer of typing.values()) clearInterval(timer)
          typing.clear()
          for (const timer of missedChecks.values()) clearInterval(timer)
          missedChecks.clear()
          cards.clear()
          await Promise.all([...relays.values()].map((relay) => relay.stop()))
          relays.clear()
        }),
      )

      return LinqServerApp.of({ start })
    }),
  )
}
