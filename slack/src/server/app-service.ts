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
} from "@outer/sdk/apps"
import {
  Effect,
  Context as EffectContext,
  Layer,
  Option,
  Predicate,
  Schema,
  type Types,
} from "effect"
import { readSlackAccessState, upsertPendingSlackPairing } from "#slack/access"
import {
  buildSlackAttachmentPlaceholder,
  buildSlackAttachmentStorageName,
  buildSlackInboundMessageContent,
  inferSlackAttachmentKind,
  type SlackInboundAttachmentPayload,
} from "#slack/attachments"
import {
  chunkSlackOutboundText,
  markdownToSlackMrkdwn,
  slackMentionedUserIds,
  slackTextToPlain,
} from "#slack/format"
import { makeSlackMessagePayload } from "#slack/ingress"
import {
  SlackAppSocketService,
  type SlackAppSocketServiceApi,
} from "#slack/server/app-socket-service"
import { type SlackBot, SlackClientService } from "#slack/server/client-service"
import type { OuterToolHandler } from "@outer/sdk"
import { SlackServerConfig } from "#slack/server/config"
import { slackInteractionRequestNotificationSchema } from "#slack/server/interaction-request-schema"
import { SlackServerState } from "#slack/server/state-service"
import {
  slackBotWorkspaceTools,
  slackToolProvider,
  uploadSlackFile,
} from "#slack/server/workspace-tools"

const NOT_YOURS_TO_ANSWER =
  "Only the person this asks can answer it, from an account they linked."
const PERMISSION_ACTION_PREFIX = "outer:perm:"
const TYPING_STATUS = "is typing…"
const THREAD_LOOKUP_LIMIT = 100
const IGNORED_MESSAGE_SUBTYPES = new Set([
  "bot_message",
  "channel_join",
  "channel_leave",
  "message_changed",
  "message_deleted",
  "message_replied",
])

const SlackOutboundMetadataSchema = Schema.Struct({
  runId: Schema.optional(Schema.String),
})
const decodeSlackOutboundMetadata = Schema.decodeUnknownOption(
  SlackOutboundMetadataSchema,
)

const SlackFileSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  mimetype: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Number),
  url_private_download: Schema.optional(Schema.String),
  url_private: Schema.optional(Schema.String),
})
type SlackFile = Schema.Schema.Type<typeof SlackFileSchema>

const SlackMessageEventSchema = Schema.Struct({
  type: Schema.Literals(["message", "app_mention"]),
  subtype: Schema.optional(Schema.String),
  channel: Schema.String,
  channel_type: Schema.optional(Schema.String),
  user: Schema.optional(Schema.String),
  bot_id: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  ts: Schema.String,
  thread_ts: Schema.optional(Schema.String),
  files: Schema.optional(Schema.Array(SlackFileSchema)),
})
type SlackMessageEvent = Schema.Schema.Type<typeof SlackMessageEventSchema>
const decodeSlackMessageEvent = Schema.decodeUnknownOption(
  SlackMessageEventSchema,
)

const SlackBlockActionsSchema = Schema.Struct({
  type: Schema.Literal("block_actions"),
  user: Schema.Struct({
    id: Schema.String,
    username: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
  }),
  channel: Schema.optional(Schema.Struct({ id: Schema.String })),
  container: Schema.optional(
    Schema.Struct({
      channel_id: Schema.optional(Schema.String),
      message_ts: Schema.optional(Schema.String),
      thread_ts: Schema.optional(Schema.String),
    }),
  ),
  message: Schema.optional(
    Schema.Struct({
      ts: Schema.String,
      thread_ts: Schema.optional(Schema.String),
    }),
  ),
  actions: Schema.Array(
    Schema.Struct({
      action_id: Schema.String,
      value: Schema.optional(Schema.String),
    }),
  ),
})
type SlackBlockActions = Schema.Schema.Type<typeof SlackBlockActionsSchema>
const decodeSlackBlockActions = Schema.decodeUnknownOption(
  SlackBlockActionsSchema,
)

const PostMessageSchema = Schema.Struct({
  channel: Schema.String,
  ts: Schema.String,
})
const OkSchema = Schema.Struct({ ok: Schema.Literal(true) })
const FileInfoSchema = Schema.Struct({ file: SlackFileSchema })
const HistoryMessageSchema = Schema.Struct({
  ts: Schema.String,
  user: Schema.optional(Schema.String),
  bot_id: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  thread_ts: Schema.optional(Schema.String),
  files: Schema.optional(Schema.Array(SlackFileSchema)),
})
const HistorySchema = Schema.Struct({
  messages: Schema.Array(HistoryMessageSchema),
})

function caughtText(cause: unknown): string {
  return Predicate.isError(cause) ? cause.stack || cause.message : String(cause)
}

type SlackThreadRef = {
  readonly channelId: string
  readonly threadTs?: string
}

type SlackChatRef = SlackThreadRef & {
  readonly botUserId: string
}

function parseSlackChatJid(chatJid: string): SlackChatRef {
  const trimmed = chatJid.trim()
  if (!trimmed.startsWith("sl:"))
    throw new Error(`Slack chat JID must start with "sl:": ${chatJid}`)
  const [botUserId = "", channelId = "", threadTs] = trimmed.slice(3).split(":")
  if (!botUserId || !channelId)
    throw new Error(`Slack chat JID names no app and channel: ${chatJid}`)
  return threadTs
    ? { botUserId, channelId, threadTs }
    : { botUserId, channelId }
}

function slackChatJid(botUserId: string, ref: SlackThreadRef): string {
  return ref.threadTs
    ? `sl:${botUserId}:${ref.channelId}:${ref.threadTs}`
    : `sl:${botUserId}:${ref.channelId}`
}

const SLACK_EMOJI_NAMES = new Map([
  ["❤️", "heart"],
  ["❤", "heart"],
  ["👍", "+1"],
  ["👎", "-1"],
  ["🔥", "fire"],
  ["😂", "joy"],
  ["🎉", "tada"],
  ["👀", "eyes"],
  ["✅", "white_check_mark"],
  ["🙏", "pray"],
  ["😊", "blush"],
  ["😄", "smile"],
  ["💯", "100"],
  ["🚀", "rocket"],
  ["👏", "clap"],
  ["😢", "cry"],
  ["🤔", "thinking_face"],
  ["✨", "sparkles"],
  ["💪", "muscle"],
  ["😍", "heart_eyes"],
  ["👋", "wave"],
])

function slackEmojiName(emoji: string) {
  const trimmed = emoji.trim()
  return SLACK_EMOJI_NAMES.get(trimmed) ?? trimmed.replace(/^:|:$/g, "")
}

function slackMessageTs(messageId: string): string {
  return messageId.split(":").pop()?.trim() ?? ""
}

function slackDeliveryRoute(input: {
  readonly botUserId: string
  readonly channelId: string
  readonly threadTs?: string
  readonly messageTs: string
}): OuterChannelDeliveryRoute {
  return {
    routeVersion: 1,
    appChannelId: "slack",
    laneJid: slackChatJid(input.botUserId, input),
    replyToMessageId: input.messageTs,
    parentLaneJid: input.threadTs
      ? slackChatJid(input.botUserId, { channelId: input.channelId })
      : undefined,
    provider: {
      slack: {
        channelId: input.channelId,
        ...(input.threadTs ? { threadTs: input.threadTs } : {}),
      },
    },
  }
}

function isDirectChannel(channelId: string, channelType?: string): boolean {
  return channelType === "im" || channelId.startsWith("D")
}

function slackChatType(event: SlackMessageEvent): "direct" | "group" {
  return isDirectChannel(event.channel, event.channel_type) ? "direct" : "group"
}

function slackOutboundRunId(
  metadata: SlackOutboundMessage["metadata"],
): string | undefined {
  const decoded = decodeSlackOutboundMetadata(metadata)
  const runId =
    decoded._tag === "Some" ? decoded.value.runId?.trim() : undefined
  return runId || undefined
}

function buildPairingInstructions(pairCode: string): string {
  return `Your Slack account is not paired with Outer yet.\n\nPairing code: \`${pairCode}\`\n\nTo pair, ask your Space in Outer to pair your Slack with this code.`
}

function plainTextObject(text: string) {
  return { type: "plain_text", text: text.slice(0, 75) || " ", emoji: true }
}

type SlackButtonElement = {
  type: "button"
  action_id: string
  text: ReturnType<typeof plainTextObject>
  value: string
  style?: "primary" | "danger"
}

function slackButton(input: {
  readonly actionId: string
  readonly label: string
  readonly value: string
  readonly style?: "primary" | "secondary" | "danger"
}): Schema.Json {
  const button: SlackButtonElement = {
    type: "button",
    action_id: input.actionId,
    text: plainTextObject(input.label),
    value: input.value,
  }
  if (input.style === "danger" || input.style === "primary")
    button.style = input.style
  return button
}

type PendingSlackElicitation = {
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

type PendingSlackPermission = {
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

interface ReplyToolArgs {
  readonly chatJid: string
  readonly text?: string
  readonly attachmentPath?: string
  readonly attachmentMimeType?: string
  readonly attachmentFileName?: string
}

type SlackOutboundMessage = Parameters<
  Parameters<SlackAppSocketServiceApi["onOutboundMessage"]>[0]
>[0]
type SlackOutboundDraft = Parameters<
  Parameters<SlackAppSocketServiceApi["onOutboundDraft"]>[0]
>[0]

interface SlackServerAppApi {
  readonly start: () => Effect.Effect<void, Error>
}

export class SlackServerApp extends EffectContext.Service<
  SlackServerApp,
  SlackServerAppApi
>()("@outer/plugin-slack/SlackServerApp") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* SlackServerConfig
      const slack = yield* SlackClientService
      const appSocket = yield* SlackAppSocketService
      const state = yield* SlackServerState

      const pendingPermissions = new Map<string, PendingSlackPermission>()
      const pendingElicitations = new Map<string, PendingSlackElicitation>()
      const permissionBots = new Map<string, string>()
      const disabledDraftRunIds = new Set<string>()
      const activeIntervals = new Set<ReturnType<typeof setInterval>>()

      const readAccessState = () => readSlackAccessState(config.accessFilePath)

      const logSlack = (level: "info" | "warning" | "error", data: string) =>
        appSocket.log(level, data)

      const botRuntime = (client: SlackBot) => {
        const { api } = client
        const knownThreads = new Map<string, boolean>()

        const threadKey = (ref: SlackThreadRef) =>
          `${ref.channelId}:${ref.threadTs ?? ""}`

        const rememberThread = (ref: SlackThreadRef) =>
          Effect.sync(() => {
            if (ref.threadTs) {
              knownThreads.set(threadKey(ref), true)
              if (knownThreads.size > 1024) {
                const oldest = knownThreads.keys().next().value
                if (oldest !== undefined) knownThreads.delete(oldest)
              }
            }
          })

        const appIsInThread = (ref: Required<SlackThreadRef>) =>
          Effect.gen(function* () {
            const held = knownThreads.get(threadKey(ref))
            if (held !== undefined) return held
            const replies = yield* api
              .call(
                "conversations.replies",
                {
                  channel: ref.channelId,
                  ts: ref.threadTs,
                  limit: THREAD_LOOKUP_LIMIT,
                },
                HistorySchema,
              )
              .pipe(
                Effect.map((history) => history.messages),
                Effect.orElseSucceed(() => []),
              )
            const inThread = replies.some(
              (message) =>
                message.user === client.botUserId ||
                (message.text ?? "").includes(`<@${client.botUserId}>`),
            )
            knownThreads.set(threadKey(ref), inThread)
            return inThread
          })

        const postMessage = (input: {
          readonly ref: SlackThreadRef
          readonly text: string
          readonly blocks?: ReadonlyArray<Schema.Json>
        }) =>
          api
            .call(
              "chat.postMessage",
              {
                channel: input.ref.channelId,
                thread_ts: input.ref.threadTs,
                text: input.text,
                blocks: input.blocks,
                unfurl_links: false,
                unfurl_media: false,
              },
              PostMessageSchema,
            )
            .pipe(Effect.tap(() => rememberThread(input.ref)))

        const postEphemeral = (input: {
          readonly channelId: string
          readonly threadTs?: string
          readonly user: string
          readonly text: string
        }) =>
          api
            .call(
              "chat.postEphemeral",
              {
                channel: input.channelId,
                thread_ts: input.threadTs,
                user: input.user,
                text: input.text,
              },
              OkSchema,
            )
            .pipe(Effect.ignore)

        const replyInThread = (ref: SlackThreadRef, text: string) =>
          postMessage({ ref, text }).pipe(Effect.ignore)

        const answerFromChannel = (
          reply: Parameters<typeof appSocket.replyToInteraction>[0],
        ) =>
          appSocket.replyToInteraction(reply).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              logSlack(
                "info",
                `Slack answer to request ${reply.requestId} was not taken: ${error.message}`,
              ).pipe(Effect.as(false)),
            ),
          )

        const assertToolAccess = (chatJid: string) =>
          Effect.gen(function* () {
            const ref = parseSlackChatJid(chatJid)
            if (ref.botUserId !== client.botUserId)
              return yield* Effect.fail(
                new Error(
                  `Slack chat ${chatJid} belongs to another Space's app`,
                ),
              )
            if (!isDirectChannel(ref.channelId)) return ref
            const conversation = yield* client.conversation(ref.channelId)
            if (
              conversation.user &&
              readAccessState().pairedDmUserIds.includes(conversation.user)
            )
              return ref
            return yield* Effect.fail(
              new Error(`Slack access is not allowed for ${chatJid}`),
            )
          })

        const buildQuestionText = (input: {
          requestId: string
          presentation: {
            readonly title?: string
            readonly message: string
            readonly options?: ReadonlyArray<{
              readonly id: string
              readonly label: string
              readonly description?: string
              readonly style?: "primary" | "secondary" | "danger"
            }>
          }
        }) => {
          const lines: Array<string> = []
          if (input.presentation.title?.trim())
            lines.push(`*${input.presentation.title.trim()}*`)
          if (input.presentation.message.trim())
            lines.push(markdownToSlackMrkdwn(input.presentation.message.trim()))
          const instructions = buildPermissionOptionInstructions({
            token: input.requestId,
            options: input.presentation.options || [],
          })
          return { body: lines.join("\n"), instructions }
        }

        const sendQuestionToChannel = (input: {
          requestId: string
          chatJid: string
          presentation: {
            readonly title?: string
            readonly message: string
            readonly options?: ReadonlyArray<{
              readonly id: string
              readonly label: string
              readonly description?: string
              readonly style?: "primary" | "secondary" | "danger"
            }>
          }
        }) =>
          Effect.gen(function* () {
            const ref = yield* assertToolAccess(input.chatJid)
            const options = input.presentation.options || []
            const question = buildQuestionText(input)
            const elements = options.slice(0, 25).map((option, index) =>
              slackButton({
                actionId: `${PERMISSION_ACTION_PREFIX}${input.requestId}:${index}`,
                label: option.label,
                value: String(index),
                style: option.style,
              }),
            )
            const sent = yield* postMessage({
              ref,
              text: [question.body, question.instructions]
                .filter(Boolean)
                .join("\n\n"),
              blocks: [
                {
                  type: "section",
                  text: {
                    type: "mrkdwn",
                    text: question.body.slice(0, 3_000) || "Outer question",
                  },
                },
                ...(elements.length > 0 ? [{ type: "actions", elements }] : []),
              ],
            })
            permissionBots.set(input.requestId, client.botUserId)
            pendingPermissions.set(input.requestId, {
              requestId: input.requestId,
              channelId: sent.channel,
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
              sent.channel,
            )
            yield* state.rememberPermissionMessages(input.requestId, [
              { channelId: sent.channel, messageId: sent.ts },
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
            const ref = yield* assertToolAccess(input.chatJid)
            const resolved = resolveInteractionFormFields(input.question)
            if (!resolved.supported) {
              const reason =
                "reason" in resolved
                  ? resolved.reason
                  : "Unsupported elicitation schema."
              yield* replyInThread(
                ref,
                `Outer request could not be completed here.\n\n${reason}`,
              )
              yield* appSocket.replyToInteraction({
                kind: "elicitation",
                requestId: input.requestId,
                decision: "cancel",
              })
              return
            }

            pendingElicitations.set(input.requestId, {
              requestId: input.requestId,
              chatJid: input.chatJid,
              channelId: ref.channelId,
              message: input.message,
              fields: resolved.fields,
              values: {},
              fieldIndex: 0,
              meta: input.meta,
            })

            const firstField = resolved.fields[0]
            const content =
              firstField === undefined
                ? [
                    "Outer request",
                    input.message.trim(),
                    "",
                    `Reply "submit ${input.requestId}" to continue, "decline ${input.requestId}" to refuse, or "cancel ${input.requestId}" to cancel.`,
                  ].join("\n")
                : buildInteractionFormPrompt({
                    token: input.requestId,
                    message: input.message,
                    field: firstField,
                    index: 0,
                    total: resolved.fields.length,
                  })
            yield* postMessage({ ref, text: content })
          })

        const handlePermissionMessage = (input: {
          readonly ref: SlackThreadRef
          readonly user: string
          readonly text: string
        }) =>
          Effect.gen(function* () {
            const match = input.text.match(/^\s*([A-Za-z0-9:_-]+)\s+(\d+)\s*$/i)
            if (!match) return false
            const [, requestId = "", optionIndexRaw = ""] = match
            const pending = pendingPermissions.get(requestId)
            if (!pending || permissionBots.get(requestId) !== client.botUserId)
              return false
            if (pending.channelId !== input.ref.channelId) {
              yield* replyInThread(
                input.ref,
                "This channel cannot answer that request.",
              )
              return true
            }
            const parsed = parseInteractionPermissionOptionReply(
              pending.options,
              optionIndexRaw,
            )
            if (!parsed.ok) {
              yield* replyInThread(
                input.ref,
                "error" in parsed ? parsed.error : "Invalid option.",
              )
              return true
            }
            if (
              !(yield* answerFromChannel({
                kind: "question",
                requestId,
                optionId: parsed.option.id,
                presser: input.user,
              }))
            ) {
              yield* replyInThread(input.ref, NOT_YOURS_TO_ANSWER)
              return true
            }
            pendingPermissions.delete(requestId)
            yield* closePermissionMessages(
              requestId,
              `Selected ${parsed.option.label} by <@${input.user}>.`,
            )
            return true
          })

        const handleElicitationMessage = (input: {
          readonly ref: SlackThreadRef
          readonly user: string
          readonly text: string
        }) =>
          Effect.gen(function* () {
            const decisionMatch = input.text.match(
              /^\s*(submit|decline|cancel)\s+([A-Za-z0-9:_-]+)\s*$/i,
            )
            if (decisionMatch) {
              const [, decisionRaw = "", token = ""] = decisionMatch
              const decision = decisionRaw.toLowerCase()
              const pending = pendingElicitations.get(token)
              if (
                !pending ||
                permissionBots.get(pending.requestId) !== client.botUserId
              )
                return false
              if (pending.channelId !== input.ref.channelId) {
                yield* replyInThread(
                  input.ref,
                  "This channel cannot answer that request.",
                )
                return true
              }
              if (
                decision === "submit" &&
                pending.fieldIndex < pending.fields.length
              ) {
                yield* replyInThread(
                  input.ref,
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
                  presser: input.user,
                }))
              ) {
                yield* replyInThread(input.ref, NOT_YOURS_TO_ANSWER)
                return true
              }
              pendingElicitations.delete(token)
              yield* state.clearPermissionRequest(pending.requestId)
              yield* replyInThread(
                input.ref,
                decision === "submit"
                  ? `Submitted ${token} to Outer.`
                  : decision === "decline"
                    ? `Declined ${token}.`
                    : `Canceled ${token}.`,
              )
              return true
            }

            const valueMatch = input.text.match(
              /^\s*([A-Za-z0-9:_-]+)\s+([\s\S]+?)\s*$/i,
            )
            if (!valueMatch) return false
            const [, token = "", rawValue = ""] = valueMatch
            const pending = pendingElicitations.get(token)
            if (
              !pending ||
              permissionBots.get(pending.requestId) !== client.botUserId
            )
              return false
            if (pending.channelId !== input.ref.channelId) {
              yield* replyInThread(
                input.ref,
                "This channel cannot answer that request.",
              )
              return true
            }
            if (!readAccessState().pairedDmUserIds.includes(input.user)) {
              yield* replyInThread(input.ref, NOT_YOURS_TO_ANSWER)
              return true
            }
            const field = pending.fields[pending.fieldIndex]
            if (!field) {
              yield* replyInThread(
                input.ref,
                `Request ${token} is ready. Reply "submit ${token}".`,
              )
              return true
            }
            const parsed = parseInteractionFormReply(field, rawValue)
            if (!parsed.ok) {
              yield* replyInThread(
                input.ref,
                "error" in parsed
                  ? parsed.error
                  : "Invalid elicitation response.",
              )
              return true
            }
            pending.values[field.key] = parsed.value
            pending.fieldIndex += 1
            const nextField = pending.fields[pending.fieldIndex]
            yield* replyInThread(
              input.ref,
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

        const closePermissionMessages = (requestId: string, text: string) =>
          Effect.gen(function* () {
            const refs = yield* state.takePermissionMessages(requestId)
            yield* Effect.forEach(
              refs,
              (ref) =>
                api
                  .call(
                    "chat.update",
                    {
                      channel: ref.channelId,
                      ts: ref.messageId,
                      text,
                      blocks: [
                        { type: "section", text: { type: "mrkdwn", text } },
                      ],
                    },
                    OkSchema,
                  )
                  .pipe(Effect.ignore),
              { discard: true },
            )
          })

        const handleBlockActions = (payload: SlackBlockActions) =>
          Effect.gen(function* () {
            const channelId =
              payload.channel?.id ?? payload.container?.channel_id ?? ""
            const threadTs =
              payload.message?.thread_ts ?? payload.container?.thread_ts
            for (const action of payload.actions) {
              if (!action.action_id.startsWith(PERMISSION_ACTION_PREFIX))
                continue
              const [requestId = "", optionIndexRaw = ""] = action.action_id
                .slice(PERMISSION_ACTION_PREFIX.length)
                .split(/:(?=\d+$)/)
              const reply = (text: string) =>
                postEphemeral({
                  channelId,
                  threadTs,
                  user: payload.user.id,
                  text,
                })
              const targetChannelId =
                yield* state.getPermissionTargetChannelId(requestId)
              if (
                permissionBots.get(requestId) !== undefined &&
                permissionBots.get(requestId) !== client.botUserId
              ) {
                continue
              }
              if (targetChannelId && channelId !== targetChannelId) {
                yield* reply("This channel cannot answer that request.")
                continue
              }
              const option =
                pendingPermissions.get(requestId)?.options[
                  Number(optionIndexRaw)
                ]
              if (!option) {
                yield* reply("That option is no longer available.")
                continue
              }
              if (
                !(yield* answerFromChannel({
                  kind: "question",
                  requestId,
                  optionId: option.id,
                  presser: payload.user.id,
                }))
              ) {
                yield* reply(NOT_YOURS_TO_ANSWER)
                continue
              }
              pendingPermissions.delete(requestId)
              yield* closePermissionMessages(
                requestId,
                `Selected ${option.label} by <@${payload.user.id}>.`,
              )
            }
          })

        const maybeSendPairingInstructions = (event: SlackMessageEvent) =>
          Effect.gen(function* () {
            const user = event.user ?? ""
            if (readAccessState().pairedDmUserIds.includes(user)) return false
            const pairing = upsertPendingSlackPairing({
              userDataDir: config.pairingsUserDataDir,
              userId: user,
              username: yield* client
                .userName(user)
                .pipe(Effect.orElseSucceed(() => user)),
            })
            yield* replyInThread(
              event.thread_ts === undefined
                ? { channelId: event.channel }
                : { channelId: event.channel, threadTs: event.thread_ts },
              buildPairingInstructions(pairing.code),
            )
            return true
          })

        const downloadInboundFile = (input: {
          readonly file: SlackFile
          readonly messageId: string
          readonly index: number
        }) =>
          Effect.gen(function* () {
            const url =
              input.file.url_private_download ?? input.file.url_private ?? ""
            if (!url) return undefined
            const bytes = yield* api.download(url)
            if (bytes.length === 0) return undefined
            const outputPath = path.join(
              config.downloadDir,
              buildSlackAttachmentStorageName({
                messageId: input.messageId,
                index: input.index,
                fileName: input.file.name || undefined,
                contentType: input.file.mimetype || undefined,
              }),
            )
            yield* Effect.sync(() => {
              fs.mkdirSync(path.dirname(outputPath), { recursive: true })
              fs.writeFileSync(outputPath, bytes)
            })
            return outputPath
          })

        const inboundAttachments = (
          event: SlackMessageEvent,
          messageId: string,
        ) =>
          Effect.forEach(event.files ?? [], (file, index) =>
            Effect.gen(function* () {
              const kind = inferSlackAttachmentKind({
                contentType: file.mimetype || undefined,
                fileName: file.name || undefined,
              })
              const downloaded = yield* downloadInboundFile({
                file,
                messageId,
                index,
              }).pipe(
                Effect.map((saved) =>
                  saved === undefined
                    ? { path: undefined, failure: "Slack gave no file for it" }
                    : { path: saved, failure: undefined },
                ),
                Effect.catch((error) =>
                  logSlack(
                    "warning",
                    `Failed to persist Slack file ${file.id} from message ${messageId}: ${error.message}`,
                  ).pipe(
                    Effect.as({ path: undefined, failure: error.message }),
                  ),
                ),
              )
              const attachmentPath = downloaded.path
              const attachment: Types.Mutable<SlackInboundAttachmentPayload> = {
                id: file.id,
                kind,
                placeholder: buildSlackAttachmentPlaceholder({
                  kind,
                  fileName: file.name || undefined,
                }),
              }
              if (file.name) attachment.fileName = file.name
              if (file.mimetype) attachment.contentType = file.mimetype
              if (file.size !== undefined) attachment.sizeBytes = file.size
              if (attachmentPath) attachment.path = attachmentPath
              return { attachment, failure: downloaded.failure }
            }),
          )

        const plainText = (text: string) =>
          Effect.gen(function* () {
            const userNames = new Map<string, string>()
            for (const userId of slackMentionedUserIds(text)) {
              if (userId === client.botUserId) continue
              userNames.set(
                userId,
                yield* client
                  .userName(userId)
                  .pipe(Effect.orElseSucceed(() => userId)),
              )
            }
            return slackTextToPlain({
              text,
              botUserId: client.botUserId,
              userNames,
            })
          })

        const handleMessageEvent = (input: {
          readonly teamId: string
          readonly event: SlackMessageEvent
        }) =>
          Effect.gen(function* () {
            const { event } = input
            const user = event.user
            if (
              !user ||
              event.bot_id ||
              user === client.botUserId ||
              (event.subtype !== undefined &&
                IGNORED_MESSAGE_SUBTYPES.has(event.subtype))
            )
              return
            const chatType = slackChatType(event)
            const rawText = event.text ?? ""
            const addressed =
              chatType === "direct" ||
              event.type === "app_mention" ||
              rawText.includes(`<@${client.botUserId}>`)
            const repliedThreadTs =
              event.thread_ts && event.thread_ts !== event.ts
                ? event.thread_ts
                : undefined
            if (!addressed) {
              if (!repliedThreadTs) return
              if (
                !(yield* appIsInThread({
                  channelId: event.channel,
                  threadTs: repliedThreadTs,
                }))
              )
                return
            }

            const threadTs = event.thread_ts ?? event.ts
            const ref: SlackThreadRef = threadTs
              ? { channelId: event.channel, threadTs }
              : { channelId: event.channel }
            const text = yield* plainText(rawText)

            if (
              chatType === "direct" &&
              (yield* maybeSendPairingInstructions(event))
            )
              return

            if (
              (yield* handlePermissionMessage({ ref, user, text })) ||
              (yield* handleElicitationMessage({ ref, user, text }))
            )
              return

            yield* retry.handle(`${event.channel}:${event.ts}`, {
              teamId: input.teamId,
              event,
            })
          })

        const deliverMessageEvent = (
          input: { readonly teamId: string; readonly event: SlackMessageEvent },
          at: ChannelMessageTry,
        ) =>
          Effect.gen(function* () {
            const { event } = input
            const user = event.user ?? ""
            const chatType = slackChatType(event)
            const rawText = event.text ?? ""
            const addressed =
              chatType === "direct" ||
              event.type === "app_mention" ||
              rawText.includes(`<@${client.botUserId}>`)
            const repliedThreadTs =
              event.thread_ts && event.thread_ts !== event.ts
                ? event.thread_ts
                : undefined
            const threadTs = event.thread_ts ?? event.ts
            const ref: SlackThreadRef = threadTs
              ? { channelId: event.channel, threadTs }
              : { channelId: event.channel }
            const text = yield* plainText(rawText)

            const messageId = `${event.channel}:${event.ts}`
            const downloads = yield* inboundAttachments(event, messageId)
            const unfetched = downloads.flatMap((download) =>
              download.failure === undefined ? [] : [download.failure],
            )
            if (unfetched.length > 0 && !at.last)
              return channelMessageAgain(
                `Slack's file could not be fetched: ${unfetched.join("; ")}`,
              )
            const attachments = downloads.map((download) =>
              download.failure === undefined
                ? download.attachment
                : {
                    ...download.attachment,
                    placeholder: channelFileUnfetched(
                      download.attachment.placeholder,
                      "Slack",
                    ),
                  },
            )
            const missing = attachments
              .filter((_, at) => downloads[at]?.failure !== undefined)
              .map((attachment) => attachment.placeholder)
            const content = [
              buildSlackInboundMessageContent({ text, attachments }),
              ...(text.trim().length > 0 ? missing : []),
            ]
              .join("\n")
              .trim()
            if (!content) return channelMessageTaken

            const accessState = readAccessState()
            if (addressed && accessState.ackReaction)
              yield* api
                .call(
                  "reactions.add",
                  {
                    channel: event.channel,
                    timestamp: event.ts,
                    name: accessState.ackReaction,
                  },
                  OkSchema,
                )
                .pipe(Effect.ignore)
            yield* rememberThread(ref)

            const route = slackDeliveryRoute({
              botUserId: client.botUserId,
              channelId: event.channel,
              threadTs,
              messageTs: event.ts,
            })
            const senderName = yield* client
              .userName(user)
              .pipe(Effect.orElseSucceed(() => user))
            const channelName =
              chatType === "direct"
                ? senderName
                : yield* client.conversation(event.channel).pipe(
                    Effect.map((conversation) => conversation.name),
                    Effect.orElseSucceed(() => undefined),
                  )
            const timestamp = new Date(
              Number.parseFloat(event.ts) * 1000,
            ).toISOString()
            const ingress = makeSlackMessagePayload({
              actorId: user,
              actorName: senderName,
              teamId: input.teamId,
              spaceId: client.spaceId,
              botUserId: client.botUserId,
              channelId: event.channel,
              threadTs,
              kind: chatType,
              addressed,
              botHandle: `<@${client.botUserId}>`,
              externalEventId: messageId,
              text: content,
              attachments: attachments.length > 0 ? attachments : undefined,
              reply: { ...route, appChannelId: "slack", routeVersion: 1 },
            })
            const submitResult = yield* appSocket.submitInboundMessage({
              chatJid: route.laneJid,
              chatType,
              channelName: channelName || undefined,
              message: {
                id: messageId,
                ...(repliedThreadTs
                  ? { replyToMessageId: repliedThreadTs }
                  : {}),
                content,
                timestamp,
                sender: user,
                senderName,
                attachments: attachments.length > 0 ? attachments : undefined,
              },
              metadata: {
                ...outerChannelDeliveryMetadata(
                  {
                    chatType,
                    timestamp,
                    messageId,
                    senderId: user,
                    senderName,
                    content,
                    channelName: channelName || undefined,
                    attachments:
                      attachments.length > 0 ? attachments : undefined,
                  },
                  route,
                ),
                ingress,
              },
            })
            yield* logSlack(
              "info",
              `Slack inbound submitted ${JSON.stringify({
                messageId,
                chatJid: route.laneJid,
                chatType,
                result: submitResult,
              })}`,
            )
            return channelMessageTaken
          })

        const retryFile = path.join(
          path.dirname(config.accessFilePath),
          `pending-messages-${client.botUserId}.json`,
        )
        const retry = Effect.runSync(
          makeChannelMessageRetry({
            label: "Slack message",
            itemSchema: Schema.Struct({
              teamId: Schema.String,
              event: SlackMessageEventSchema,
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
              deliverMessageEvent(item, at).pipe(
                Effect.catch((error) =>
                  Effect.succeed(channelMessageAgain(error.message)),
                ),
              ),
            untaken: (item, reason) =>
              replyInThread(
                {
                  channelId: item.event.channel,
                  threadTs: item.event.thread_ts ?? item.event.ts,
                },
                channelMessageUntakenText(reason),
              ).pipe(Effect.as(true)),
            log: logSlack,
          }),
        )
        const retrying = setInterval(() => {
          void Effect.runPromise(retry.retryPending)
        }, CHANNEL_MESSAGE_RETRY_EVERY_MS)
        retrying.unref?.()
        activeIntervals.add(retrying)

        const uploadAttachment = (input: {
          readonly ref: SlackThreadRef
          readonly path: string
          readonly fileName?: string
        }) =>
          uploadSlackFile({
            api,
            token: client.botToken,
            filePath: input.path,
            fileName: input.fileName,
            channelId: input.ref.channelId,
            threadTs: input.ref.threadTs,
          })

        const replyToSlack = (args: ReplyToolArgs) =>
          Effect.gen(function* () {
            const ref = yield* assertToolAccess(args.chatJid)
            const chunks = chunkSlackOutboundText(
              markdownToSlackMrkdwn(args.text || ""),
              readAccessState().chunkLimit,
            )
            const attachmentPath =
              args.attachmentPath && fs.existsSync(args.attachmentPath)
                ? args.attachmentPath
                : undefined
            if (chunks.length === 0 && !attachmentPath)
              return yield* Effect.fail(
                new Error("Slack reply requires text or an attachment"),
              )
            let firstTs: string | undefined
            for (const chunk of chunks) {
              const sent = yield* postMessage({ ref, text: chunk })
              firstTs ??= sent.ts
            }
            if (attachmentPath) {
              const fileId = yield* uploadAttachment({
                ref,
                path: attachmentPath,
                fileName: args.attachmentFileName,
              })
              firstTs ??= fileId
            }
            const messageId = firstTs ?? ""
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Sent Slack message ${messageId}`,
                },
              ],
              structuredContent: {
                messageId,
                chatJid: slackChatJid(client.botUserId, ref),
              },
            }
          })

        const reactToSlackMessage = (args: {
          chatJid: string
          messageId: string
          emoji: string
          action: "add" | "remove"
        }) =>
          Effect.gen(function* () {
            const ref = yield* assertToolAccess(args.chatJid)
            const name = slackEmojiName(args.emoji)
            yield* api.call(
              args.action === "add" ? "reactions.add" : "reactions.remove",
              {
                channel: ref.channelId,
                timestamp: slackMessageTs(args.messageId),
                name,
              },
              OkSchema,
            )
            return {
              content: [
                {
                  type: "text" as const,
                  text: `${args.action === "add" ? "Added" : "Removed"} reaction ${name}`,
                },
              ],
              structuredContent: { messageId: args.messageId, emoji: name },
            }
          })

        const editSlackMessage = (args: {
          chatJid: string
          messageId: string
          text: string
        }) =>
          Effect.gen(function* () {
            const ref = yield* assertToolAccess(args.chatJid)
            yield* api.call(
              "chat.update",
              {
                channel: ref.channelId,
                ts: slackMessageTs(args.messageId),
                text: markdownToSlackMrkdwn(args.text),
              },
              OkSchema,
            )
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Edited Slack message ${args.messageId}`,
                },
              ],
              structuredContent: { messageId: args.messageId },
            }
          })

        const downloadSlackAttachment = (args: {
          chatJid: string
          attachmentId: string
        }) =>
          Effect.gen(function* () {
            yield* assertToolAccess(args.chatJid)
            const { file } = yield* api.call(
              "files.info",
              { file: args.attachmentId },
              FileInfoSchema,
            )
            const url = file.url_private_download ?? file.url_private
            if (!url)
              return yield* Effect.fail(
                new Error(
                  `Slack file ${args.attachmentId} has no download URL`,
                ),
              )
            const bytes = yield* api.download(url)
            const fileName = buildSlackAttachmentStorageName({
              messageId: args.attachmentId,
              index: 0,
              fileName: file.name || `${file.id}.bin`,
              contentType: file.mimetype,
            })
            const outputPath = path.join(config.downloadDir, fileName)
            yield* Effect.sync(() => {
              fs.mkdirSync(path.dirname(outputPath), { recursive: true })
              fs.writeFileSync(outputPath, bytes)
            })
            return {
              content: [{ type: "text" as const, text: outputPath }],
              structuredContent: { path: outputPath, fileName },
            }
          })

        const fetchSlackMessages = (args: {
          chatJid: string
          limit?: number
        }) =>
          Effect.gen(function* () {
            const ref = yield* assertToolAccess(args.chatJid)
            const limit = args.limit || 20
            const history = ref.threadTs
              ? yield* api.call(
                  "conversations.replies",
                  { channel: ref.channelId, ts: ref.threadTs, limit },
                  HistorySchema,
                )
              : yield* api.call(
                  "conversations.history",
                  { channel: ref.channelId, limit },
                  HistorySchema,
                )
            const messages = yield* Effect.forEach(
              [...history.messages].sort(
                (left, right) =>
                  Number.parseFloat(left.ts) - Number.parseFloat(right.ts),
              ),
              (message) =>
                Effect.gen(function* () {
                  const senderId = message.user ?? message.bot_id ?? ""
                  return {
                    id: message.ts,
                    chatJid: slackChatJid(client.botUserId, ref),
                    senderId,
                    senderName: message.user
                      ? yield* client
                          .userName(message.user)
                          .pipe(Effect.orElseSucceed(() => senderId))
                      : senderId,
                    content: yield* plainText(message.text ?? ""),
                    timestamp: new Date(
                      Number.parseFloat(message.ts) * 1000,
                    ).toISOString(),
                    attachments: (message.files ?? []).map((file) => ({
                      id: file.id,
                      fileName: file.name || undefined,
                      contentType: file.mimetype || undefined,
                    })),
                  }
                }),
            )
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Fetched ${messages.length} Slack messages`,
                },
              ],
              structuredContent: { messages },
            }
          })

        const sendSlackDraftPreview = (draft: SlackOutboundDraft) => {
          const runId = slackOutboundRunId(draft.metadata) || draft.draftId
          if (disabledDraftRunIds.has(runId)) return Effect.void
          return state.runForDraftRunId(
            runId,
            Effect.gen(function* () {
              if (disabledDraftRunIds.has(runId)) return yield* Effect.void
              const ref = yield* assertToolAccess(draft.chatJid)
              const chatJid = slackChatJid(client.botUserId, ref)
              const previewText = chunkSlackOutboundText(
                markdownToSlackMrkdwn(draft.text),
                readAccessState().chunkLimit,
              )[0]
              if (!previewText) return yield* Effect.void
              const current = yield* state.getDraftPreview(runId)
              if (current) {
                if (current.chatJid !== chatJid)
                  return yield* Effect.fail(
                    new Error(
                      `Slack draft preview route changed from ${current.chatJid} to ${chatJid}`,
                    ),
                  )
                if (current.lastText === previewText) return yield* Effect.void
                yield* api.call(
                  "chat.update",
                  {
                    channel: current.channelId,
                    ts: current.messageId,
                    text: previewText,
                  },
                  OkSchema,
                )
                return yield* state.rememberDraftPreview({
                  ...current,
                  lastText: previewText,
                })
              }
              const sent = yield* postMessage({ ref, text: previewText })
              return yield* state.rememberDraftPreview({
                runId,
                draftId: draft.draftId,
                chatJid,
                channelId: sent.channel,
                messageId: sent.ts,
                lastText: previewText,
              })
            }).pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  disabledDraftRunIds.add(runId)
                  yield* state.forgetDraftPreview(runId)
                  yield* logSlack(
                    "warning",
                    `Slack draft streaming disabled for run ${runId}: ${caughtText(error)}`,
                  )
                }),
              ),
            ),
          )
        }

        const sendOrFinalizeSlackOutboundMessage = (
          message: SlackOutboundMessage,
        ) => {
          const runId = slackOutboundRunId(message.metadata)
          const effect = Effect.gen(function* () {
            if (runId) {
              const preview = yield* state.takeDraftPreview(runId)
              if (preview && message.text && !message.attachment) {
                const chunks = chunkSlackOutboundText(
                  markdownToSlackMrkdwn(message.text),
                  readAccessState().chunkLimit,
                )
                yield* api.call(
                  "chat.update",
                  {
                    channel: preview.channelId,
                    ts: preview.messageId,
                    text: chunks[0] ?? "",
                  },
                  OkSchema,
                )
                const ref = parseSlackChatJid(preview.chatJid)
                for (const chunk of chunks.slice(1))
                  yield* postMessage({ ref, text: chunk })
                disabledDraftRunIds.add(runId)
                return { platformMessageId: preview.messageId }
              }
            }
            const sent = yield* replyToSlack({
              chatJid: message.chatJid,
              text: message.text || undefined,
              attachmentPath: message.attachment?.path,
              attachmentMimeType: message.attachment?.mimeType || undefined,
              attachmentFileName: message.attachment?.fileName || undefined,
            })
            if (runId) disabledDraftRunIds.add(runId)
            return { platformMessageId: sent.structuredContent.messageId }
          })
          return runId ? state.runForDraftRunId(runId, effect) : effect
        }

        let typingUnavailable = false

        const setSlackTyping = (input: {
          readonly chatJid: string
          readonly isTyping: boolean
        }) =>
          Effect.gen(function* () {
            if (typingUnavailable) return
            const ref = parseSlackChatJid(input.chatJid)
            if (!ref.threadTs) return
            yield* api
              .call(
                "assistant.threads.setStatus",
                {
                  channel_id: ref.channelId,
                  thread_ts: ref.threadTs,
                  status: input.isTyping ? TYPING_STATUS : "",
                },
                OkSchema,
              )
              .pipe(
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    typingUnavailable = true
                    yield* logSlack(
                      "info",
                      `Slack typing status is unavailable for this app, so it is not shown: ${error.message}`,
                    )
                  }),
                ),
              )
          })

        return {
          bot: client,
          handleMessageEvent,
          handleBlockActions,
          sendQuestionToChannel,
          sendElicitationRequestToChannel,
          closePermissionMessages,
          replyToSlack,
          reactToSlackMessage,
          editSlackMessage,
          downloadSlackAttachment,
          fetchSlackMessages,
          sendSlackDraftPreview,
          sendOrFinalizeSlackOutboundMessage,
          setSlackTyping,
        }
      }

      const runtimes = new Map(
        slack.bots.map((bot) => [bot.botUserId, botRuntime(bot)] as const),
      )

      const runtimeForJid = (chatJid: string) =>
        Effect.try({
          try: () => parseSlackChatJid(chatJid),
          catch: (cause) => new Error(caughtText(cause)),
        }).pipe(
          Effect.flatMap((ref) => {
            const runtime = runtimes.get(ref.botUserId)
            return runtime === undefined
              ? Effect.fail(
                  new Error(`No Slack app here answers for ${chatJid}`),
                )
              : Effect.succeed(runtime)
          }),
        )

      const runtimeForSpace = (spaceSlug: string | undefined) => {
        const bot =
          spaceSlug === undefined || spaceSlug === ""
            ? slack.bots.length === 1
              ? slack.bots[0]
              : undefined
            : slack.bySpaceSlug(spaceSlug)
        const runtime =
          bot === undefined ? undefined : runtimes.get(bot.botUserId)
        return runtime === undefined
          ? Effect.fail(
              new Error(
                spaceSlug
                  ? `The Space ${spaceSlug} has no Slack app connected here.`
                  : "Name the Space whose Slack app to use.",
              ),
            )
          : Effect.succeed(runtime)
      }

      let started = false

      const runAndLog = <E>(label: string, effect: Effect.Effect<void, E>) => {
        void Effect.runPromise(effect).catch((error) => {
          void Effect.runPromise(
            logSlack("error", `${label}: ${caughtText(error)}`),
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
            logSlack("error", `${label}: ${caughtText(error)}`),
          )
          throw error
        }
      }

      const tools = [
        {
          name: "reply",
          description:
            "Send a Slack message into an allowed channel or thread.",
          inputSchema: {
            type: "object",
            properties: {
              chatJid: { type: "string" },
              text: { type: "string" },
            },
            required: ["chatJid", "text"],
            additionalProperties: false,
          },
        },
        {
          name: "react_to_message",
          description:
            "Add or remove the app's emoji reaction on a Slack message. The emoji is a Slack emoji name, such as thumbsup.",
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
          description: "Edit a Slack message the app sent.",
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
            "Download a file shared in Slack into local plugin storage.",
          inputSchema: {
            type: "object",
            properties: {
              chatJid: { type: "string" },
              attachmentId: { type: "string" },
            },
            required: ["chatJid", "attachmentId"],
            additionalProperties: false,
          },
        },
        {
          name: "fetch_messages",
          description:
            "Fetch recent Slack messages from an allowed channel or thread.",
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
      ]

      const botTools = new Map(
        slack.bots.map(
          (bot) =>
            [
              bot.botUserId,
              slackToolProvider(
                slackBotWorkspaceTools({
                  api: bot.api,
                  botToken: bot.botToken,
                }),
              ),
            ] as const,
        ),
      )
      const botToolDefinitions = [...botTools.values()][0]?.tools ?? []
      const botToolHandlers = Object.fromEntries(
        botToolDefinitions.map((definition) => [
          definition.name,
          async (
            args: Parameters<OuterToolHandler>[0],
            context: Parameters<OuterToolHandler>[1],
          ) => {
            const runtime = await Effect.runPromise(
              runtimeForSpace(context?.spaceSlug),
            )
            const handler = botTools.get(runtime.bot.botUserId)?.handlers[
              definition.name
            ]
            if (handler === undefined)
              throw new Error(`Slack tool ${definition.name} is unavailable.`)
            return await handler(args, context)
          },
        ]),
      )
      const onJid = <A, E>(
        chatJid: string,
        run: (runtime: ReturnType<typeof botRuntime>) => Effect.Effect<A, E>,
      ) => runtimeForJid(chatJid).pipe(Effect.flatMap(run))

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const timer of activeIntervals) clearInterval(timer)
          activeIntervals.clear()
        }),
      )

      return SlackServerApp.of({
        start: () =>
          Effect.gen(function* () {
            if (started) return
            started = true

            for (const bot of slack.bots)
              bot.onLog((level, data) => {
                runAndLog("Slack client log", logSlack(level, data))
              })

            appSocket.onInteractionRequest((request) => {
              const notification = Schema.decodeUnknownSync(
                slackInteractionRequestNotificationSchema,
              )({
                method: "notifications/outer/slack/interaction_request",
                params: request,
              })
              const params = notification.params
              if (params.kind === "question") {
                runAndLog(
                  "Slack question handler failed",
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
                "Slack elicitation request handler failed",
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
              const asked = pendingPermissions.has(resolution.requestId)
              const botUserId = permissionBots.get(resolution.requestId)
              const runtime =
                botUserId === undefined ? undefined : runtimes.get(botUserId)
              pendingPermissions.delete(resolution.requestId)
              pendingElicitations.delete(resolution.requestId)
              permissionBots.delete(resolution.requestId)
              runAndLog(
                "Slack interaction resolved cleanup failed",
                asked && runtime !== undefined
                  ? runtime.closePermissionMessages(
                      resolution.requestId,
                      "This was answered in Outer.",
                    )
                  : state.clearPermissionRequest(resolution.requestId),
              )
            })

            appSocket.onOutboundMessage((message) =>
              runAndLogPromise(
                `Slack outbound message handler failed for ${message.id} (${message.chatJid})`,
                onJid(message.chatJid, (runtime) =>
                  runtime.sendOrFinalizeSlackOutboundMessage(message),
                ),
              ),
            )

            appSocket.onTypingIndicator((typing) =>
              runAndLogPromise(
                `Slack typing handler failed for ${typing.id} (${typing.chatJid})`,
                onJid(typing.chatJid, (runtime) =>
                  runtime.setSlackTyping({
                    chatJid: typing.chatJid,
                    isTyping: typing.isTyping,
                  }),
                ),
              ),
            )

            appSocket.onOutboundDraft((draft) =>
              runAndLogPromise(
                `Slack draft handler failed for ${draft.id} (${draft.chatJid})`,
                onJid(draft.chatJid, (runtime) =>
                  runtime.sendSlackDraftPreview(draft),
                ),
              ),
            )

            yield* appSocket.serveTools({
              providerId: "slack",
              displayName: "Slack",
              tools: [...tools, ...botToolDefinitions],
              handlers: {
                ...botToolHandlers,
                reply: async (args) =>
                  await Effect.runPromise(
                    onJid(toolArgumentText(args.chatJid), (runtime) =>
                      runtime.replyToSlack({
                        chatJid: toolArgumentText(args.chatJid),
                        text: Predicate.isString(args.text)
                          ? args.text
                          : undefined,
                      }),
                    ),
                  ),
                react_to_message: async (args) =>
                  await Effect.runPromise(
                    onJid(toolArgumentText(args.chatJid), (runtime) =>
                      runtime.reactToSlackMessage({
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
                      runtime.editSlackMessage({
                        chatJid: toolArgumentText(args.chatJid),
                        messageId: toolArgumentText(args.messageId),
                        text: toolArgumentText(args.text),
                      }),
                    ),
                  ),
                download_attachment: async (args) =>
                  await Effect.runPromise(
                    onJid(toolArgumentText(args.chatJid), (runtime) =>
                      runtime.downloadSlackAttachment({
                        chatJid: toolArgumentText(args.chatJid),
                        attachmentId: toolArgumentText(args.attachmentId),
                      }),
                    ),
                  ),
                fetch_messages: async (args) =>
                  await Effect.runPromise(
                    onJid(toolArgumentText(args.chatJid), (runtime) =>
                      runtime.fetchSlackMessages({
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
              const bot = runtime.bot
              bot.onEvent((socketEvent) => {
                const event = decodeSlackMessageEvent(socketEvent.event)
                if (Option.isNone(event)) return
                runAndLog(
                  `Slack event handler failed for ${event.value.channel}:${event.value.ts}`,
                  state
                    .runForMessageId(
                      `${bot.botUserId}:${event.value.channel}:${event.value.ts}`,
                      runtime.handleMessageEvent({
                        teamId: socketEvent.teamId ?? bot.teamId,
                        event: event.value,
                      }),
                    )
                    .pipe(Effect.asVoid),
                )
              })
              bot.onInteractive((payload) => {
                const actions = decodeSlackBlockActions(payload)
                if (Option.isNone(actions)) return
                runAndLog(
                  "Slack interaction handler failed",
                  runtime.handleBlockActions(actions.value),
                )
              })
            }

            appSocket.onReceive(async (window) => {
              const bot = slack.bots.find(
                (candidate) => candidate.spaceId === window.spaceId,
              )
              if (bot === undefined)
                return {
                  outcome: "failed",
                  received: 0,
                  message: `No Slack app here answers for the Space ${window.spaceId}: its tokens are missing or Slack refused them.`,
                }
              return await bot.receive(window)
            })
            yield* appSocket.connectChannel()
          }),
      })
    }),
  )
}
