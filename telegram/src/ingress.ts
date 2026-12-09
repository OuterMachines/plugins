import type { TriggerSurfaceContribution } from "@outer/services/trigger"
import { Schema } from "effect"
import {
  TRIGGER_SURFACE_SCHEMA_VERSION,
  TriggerDeliveredFileSchema,
  triggerDeliveredFilesJsonSchema,
} from "@outer/services/trigger"

const EXAMPLE_BOT_ID = "7000000001"

const ReferenceSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
)

const TelegramMessagePayloadSchema = Schema.Struct({
  actor: Schema.Struct({
    id: ReferenceSchema,
    name: Schema.optional(ReferenceSchema),
  }),
  conversation: Schema.Struct({
    chatId: ReferenceSchema,
    kind: Schema.Literals(["direct", "group", "channel"]),
    threadId: Schema.optional(ReferenceSchema),
  }),
  sourceFacts: Schema.Struct({
    spaceId: ReferenceSchema,
    botId: ReferenceSchema,
    chatId: ReferenceSchema,
    threadId: Schema.optional(ReferenceSchema),
  }),
  subject: ReferenceSchema,
  exchange: ReferenceSchema,
  identity: Schema.Struct({
    externalEventId: ReferenceSchema,
    revisionId: ReferenceSchema,
  }),
  addressing: Schema.Struct({
    kind: Schema.Literals(["always", "direct", "mention"]),
    matched: Schema.Literal(true),
    handle: Schema.optional(ReferenceSchema),
  }),
  message: Schema.Struct({
    text: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(32_768),
    ),
    files: Schema.optional(Schema.Array(TriggerDeliveredFileSchema)),
  }),
  reply: Schema.Struct({
    routeVersion: Schema.Literal(1),
    appChannelId: Schema.Literal("telegram"),
    laneJid: ReferenceSchema,
    replyToMessageId: Schema.optional(ReferenceSchema),
    parentLaneJid: Schema.optional(ReferenceSchema),
  }),
})
type TelegramMessagePayload = Schema.Schema.Type<
  typeof TelegramMessagePayloadSchema
>

const decodeTelegramMessagePayload = Schema.decodeUnknownSync(
  TelegramMessagePayloadSchema,
)

function telegramIngressExchange(input: {
  readonly chatId: string
  readonly threadId?: string
}): string {
  return input.threadId
    ? `telegram:${input.chatId}:thread:${input.threadId}`
    : `telegram:${input.chatId}`
}

export function telegramExternalEventId(input: {
  readonly botId: string
  readonly chatId: string
  readonly messageId: string
}): string {
  return `${input.botId}:${input.chatId}:${input.messageId}`
}

export function makeTelegramMessagePayload(input: {
  readonly actorId: string
  readonly actorName?: string
  readonly spaceId: string
  readonly botId: string
  readonly chatId: string
  readonly kind: "direct" | "group" | "channel"
  readonly threadId?: string
  readonly addressed: boolean
  readonly botHandle?: string
  readonly externalEventId: string
  readonly revisionId?: string
  readonly text: string
  readonly reply: {
    readonly routeVersion: 1
    readonly appChannelId: "telegram"
    readonly laneJid: string
    readonly replyToMessageId?: string
    readonly parentLaneJid?: string
  }
}): TelegramMessagePayload {
  const addressing =
    input.kind === "direct"
      ? ({ kind: "direct", matched: true } as const)
      : input.addressed
        ? ({
            kind: "mention",
            matched: true,
            ...(input.botHandle ? { handle: input.botHandle } : {}),
          } as const)
        : ({ kind: "always", matched: true } as const)
  return decodeTelegramMessagePayload(
    {
      actor: {
        id: input.actorId,
        ...(input.actorName ? { name: input.actorName } : {}),
      },
      conversation: {
        chatId: input.reply.laneJid,
        kind: input.kind,
        ...(input.threadId ? { threadId: input.threadId } : {}),
      },
      sourceFacts: {
        spaceId: input.spaceId,
        botId: input.botId,
        chatId: input.chatId,
        ...(input.threadId ? { threadId: input.threadId } : {}),
      },
      subject: input.reply.laneJid,
      exchange: telegramIngressExchange({
        chatId: input.chatId,
        ...(input.threadId ? { threadId: input.threadId } : {}),
      }),
      addressing,
      identity: {
        externalEventId: input.externalEventId,
        revisionId: input.revisionId ?? "original",
      },
      message: { text: input.text },
      reply: input.reply,
    },
    { onExcessProperty: "error" },
  )
}

const ref = {
  type: "string" as const,
  minLength: 1,
  maxLength: 512,
}
const text = {
  type: "string" as const,
  minLength: 1,
  maxLength: 32_768,
}

export const telegramTriggerSurface = {
  schemaVersion: TRIGGER_SURFACE_SCHEMA_VERSION,
  sources: [
    {
      bundle: "telegram",
      event: "message_turn",
      displayName: "Telegram message",
      description:
        "A Telegram message to a Space's Telegram bot: a direct message, or a message in a group or forum topic the bot is in. sourceFacts.spaceId names the Space whose bot received it, and its subject is the chat or topic it came from, so a reply sent there lands in that chat or topic.",
      shape: "turn",
      payloadSchema: {
        type: "object",
        properties: {
          actor: {
            type: "object",
            properties: {
              id: ref,
              name: ref,
            },
            required: ["id"],
            additionalProperties: false,
          },
          conversation: {
            type: "object",
            properties: {
              chatId: ref,
              kind: {
                type: "string",
                enum: ["direct", "group", "channel"],
                maxLength: 7,
              },
              threadId: ref,
            },
            required: ["chatId", "kind"],
            additionalProperties: false,
          },
          sourceFacts: {
            type: "object",
            properties: {
              spaceId: ref,
              botId: ref,
              chatId: ref,
              threadId: ref,
            },
            required: ["spaceId", "botId", "chatId"],
            additionalProperties: false,
          },
          subject: ref,
          exchange: ref,
          identity: {
            type: "object",
            properties: {
              externalEventId: ref,
              revisionId: ref,
            },
            required: ["externalEventId", "revisionId"],
            additionalProperties: false,
          },
          addressing: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["always", "direct", "mention"],
                maxLength: 7,
              },
              matched: { type: "boolean", enum: [true] },
              handle: ref,
            },
            required: ["kind", "matched"],
            additionalProperties: false,
          },
          message: {
            type: "object",
            properties: { text, files: triggerDeliveredFilesJsonSchema },
            required: ["text"],
            additionalProperties: false,
          },
          reply: {
            type: "object",
            properties: {
              routeVersion: {
                type: "integer",
                enum: [1],
                minimum: 1,
                maximum: 1,
              },
              appChannelId: { ...ref, enum: ["telegram"] },
              laneJid: ref,
              replyToMessageId: ref,
              parentLaneJid: ref,
            },
            required: ["routeVersion", "appChannelId", "laneJid"],
            additionalProperties: false,
          },
        },
        required: [
          "actor",
          "conversation",
          "sourceFacts",
          "subject",
          "exchange",
          "identity",
          "addressing",
          "message",
          "reply",
        ],
        additionalProperties: false,
      },
      payloadLimits: {
        maxInlineBytes: 32_768,
        maxBytes: 32_768,
      },
      subject: { path: "subject", type: "string" },
      files: { path: "message.files" },
      actor: {
        id: { path: "actor.id", type: "string" },
        name: { path: "actor.name", type: "string" },
        linkedSetting: "ownUserIds",
        linkAction: "link_own_account",
      },
      identity: {
        namespace: "telegram.message",
        externalEventId: {
          path: "identity.externalEventId",
          type: "string",
        },
        revisionId: { path: "identity.revisionId", type: "string" },
      },
      exchange: { path: "exchange", type: "string" },
      addressing: { mode: "always" },
      reply: "telegram.reply",
      matchable: [
        {
          path: "conversation.chatId",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
        },
        {
          path: "conversation.threadId",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in", "exists"],
        },
        {
          path: "sourceFacts.spaceId",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
        },
        {
          path: "addressing.kind",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
          enum: ["always", "direct", "mention"],
        },
      ],
      subscriptionSchema: {
        type: "object",
        properties: {
          chatIds: {
            type: "array",
            items: ref,
            minItems: 1,
            maxItems: 1_024,
          },
        },
        required: ["chatIds"],
        additionalProperties: false,
      },
      delivery: [
        {
          mode: "webhook",
          upstream: "best_effort_pre_arrival",
        },
      ],
      causation: { mode: "none" },
      egress: ["telegram.reply"],
      examples: [
        {
          name: "direct-message",
          payload: telegramExample({
            actorId: "telegram-user-1",
            chatId: "1001",
            kind: "direct",
            messageId: "2001",
            addressing: "direct",
          }),
          expected: {
            externalEventId: "7000000001:1001:2001",
            revisionId: "original",
            subject: "tg:7000000001:1001",
            exchange: "telegram:1001",
            actorId: "telegram-user-1",
          },
        },
        {
          name: "forum-topic",
          payload: telegramExample({
            actorId: "telegram-user-2",
            chatId: "-1002",
            kind: "group",
            messageId: "2002",
            addressing: "mention",
            threadId: "42",
          }),
          expected: {
            externalEventId: "7000000001:-1002:2002",
            revisionId: "original",
            subject: "tg:7000000001:-1002:topic:42",
            exchange: "telegram:-1002:thread:42",
            actorId: "telegram-user-2",
          },
        },
      ],
    },
  ],
} as const satisfies TriggerSurfaceContribution

function telegramExample(input: {
  readonly actorId: string
  readonly chatId: string
  readonly kind: "direct" | "group"
  readonly messageId: string
  readonly addressing: "direct" | "mention"
  readonly threadId?: string
}) {
  const parentLaneJid = `tg:${EXAMPLE_BOT_ID}:${input.chatId}`
  const laneJid = input.threadId
    ? `${parentLaneJid}:topic:${input.threadId}`
    : parentLaneJid
  return {
    actor: { id: input.actorId },
    conversation: {
      chatId: laneJid,
      kind: input.kind,
      ...(input.threadId ? { threadId: input.threadId } : {}),
    },
    sourceFacts: {
      spaceId: "space-1",
      botId: EXAMPLE_BOT_ID,
      chatId: input.chatId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
    },
    subject: laneJid,
    exchange: telegramIngressExchange({
      chatId: input.chatId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
    }),
    identity: {
      externalEventId: telegramExternalEventId({
        botId: EXAMPLE_BOT_ID,
        chatId: input.chatId,
        messageId: input.messageId,
      }),
      revisionId: "original",
    },
    addressing: {
      kind: input.addressing,
      matched: true,
      ...(input.addressing === "mention"
        ? { handle: "@outer_example_bot" }
        : {}),
    },
    message: { text: "Example Telegram message" },
    reply: {
      routeVersion: 1,
      appChannelId: "telegram",
      laneJid,
      replyToMessageId: input.messageId,
      ...(input.threadId ? { parentLaneJid } : {}),
    },
  }
}
