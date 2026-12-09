import type { TriggerSurfaceContribution } from "@outer/services/trigger"
import {
  TRIGGER_SURFACE_SCHEMA_VERSION,
  TriggerDeliveredFileSchema,
  triggerDeliveredFilesJsonSchema,
} from "@outer/services/trigger"
import { Schema } from "effect"

const ReferenceSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
)
const LinqAttachmentSchema = Schema.Struct({
  id: ReferenceSchema,
  kind: Schema.Literals(["audio", "image", "video", "document"]),
  placeholder: ReferenceSchema,
  fileName: Schema.optional(ReferenceSchema),
  contentType: Schema.optional(ReferenceSchema),
  sizeBytes: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ),
  path: Schema.optional(ReferenceSchema),
})
export type LinqAttachment = Schema.Schema.Type<typeof LinqAttachmentSchema>

const LinqMessagePayloadSchema = Schema.Struct({
  actor: Schema.Struct({ id: ReferenceSchema }),
  conversation: Schema.Struct({
    chatId: ReferenceSchema,
    kind: Schema.Literal("direct"),
  }),
  sourceFacts: Schema.Struct({
    spaceId: ReferenceSchema,
    line: ReferenceSchema,
    chatId: ReferenceSchema,
  }),
  subject: ReferenceSchema,
  exchange: ReferenceSchema,
  addressing: Schema.Struct({
    kind: Schema.Literal("direct"),
    matched: Schema.Literal(true),
  }),
  identity: Schema.Struct({
    externalEventId: ReferenceSchema,
    revisionId: ReferenceSchema,
  }),
  message: Schema.Struct({
    text: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(32_768),
    ),
    attachments: Schema.optional(Schema.Array(LinqAttachmentSchema)),
    files: Schema.optional(Schema.Array(TriggerDeliveredFileSchema)),
  }),
  reply: Schema.Struct({
    routeVersion: Schema.Literal(1),
    appChannelId: Schema.Literal("linq"),
    laneJid: ReferenceSchema,
    replyToMessageId: Schema.optional(ReferenceSchema),
  }),
})
type LinqMessagePayload = Schema.Schema.Type<typeof LinqMessagePayloadSchema>

const decodeLinqMessagePayload = Schema.decodeUnknownSync(
  LinqMessagePayloadSchema,
)

function linqExchange(line: string, chatId: string): string {
  return `linq:line:${line}:chat:${chatId}`
}

export function makeLinqMessagePayload(input: {
  readonly sender: string
  readonly spaceId: string
  readonly line: string
  readonly chatId: string
  readonly laneJid: string
  readonly externalEventId: string
  readonly messageId: string
  readonly text: string
  readonly attachments: ReadonlyArray<LinqAttachment>
}): LinqMessagePayload {
  return decodeLinqMessagePayload(
    {
      actor: { id: input.sender },
      conversation: { chatId: input.laneJid, kind: "direct" },
      sourceFacts: {
        spaceId: input.spaceId,
        line: input.line,
        chatId: input.chatId,
      },
      subject: input.laneJid,
      exchange: linqExchange(input.line, input.chatId),
      addressing: { kind: "direct", matched: true },
      identity: {
        externalEventId: input.externalEventId,
        revisionId: "original",
      },
      message: {
        text: input.text,
        ...(input.attachments.length > 0
          ? { attachments: input.attachments }
          : {}),
      },
      reply: {
        routeVersion: 1,
        appChannelId: "linq",
        laneJid: input.laneJid,
        replyToMessageId: input.messageId,
      },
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

export const linqTriggerSurface = {
  schemaVersion: TRIGGER_SURFACE_SCHEMA_VERSION,
  sources: [
    {
      bundle: "linq",
      event: "message_turn",
      displayName: "Text message",
      description:
        "A text from your own phone to the Linq number of an account a Space uses. sourceFacts.spaceId names that Space, and its subject is the text conversation, so a reply sent there arrives as a text.",
      shape: "turn",
      payloadSchema: {
        type: "object",
        properties: {
          actor: {
            type: "object",
            properties: { id: ref },
            required: ["id"],
            additionalProperties: false,
          },
          conversation: {
            type: "object",
            properties: {
              chatId: ref,
              kind: { type: "string", enum: ["direct"], maxLength: 6 },
            },
            required: ["chatId", "kind"],
            additionalProperties: false,
          },
          sourceFacts: {
            type: "object",
            properties: { spaceId: ref, line: ref, chatId: ref },
            required: ["spaceId", "line", "chatId"],
            additionalProperties: false,
          },
          subject: ref,
          exchange: ref,
          identity: {
            type: "object",
            properties: { externalEventId: ref, revisionId: ref },
            required: ["externalEventId", "revisionId"],
            additionalProperties: false,
          },
          addressing: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["direct"], maxLength: 6 },
              matched: { type: "boolean", enum: [true] },
            },
            required: ["kind", "matched"],
            additionalProperties: false,
          },
          message: {
            type: "object",
            properties: {
              text,
              attachments: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: ref,
                    kind: {
                      type: "string",
                      enum: ["audio", "image", "video", "document"],
                      maxLength: 8,
                    },
                    placeholder: ref,
                    fileName: ref,
                    contentType: ref,
                    sizeBytes: { type: "integer", minimum: 0 },
                    path: ref,
                  },
                  required: ["id", "kind", "placeholder"],
                  additionalProperties: false,
                },
                maxItems: 64,
              },
              files: triggerDeliveredFilesJsonSchema,
            },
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
              appChannelId: { ...ref, enum: ["linq"] },
              laneJid: ref,
              replyToMessageId: ref,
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
      payloadLimits: { maxInlineBytes: 32_768, maxBytes: 65_536 },
      subject: { path: "subject", type: "string" },
      files: { path: "message.files" },
      actor: {
        id: { path: "actor.id", type: "string" },
        linkedAccount: true,
      },
      identity: {
        namespace: "linq.message",
        externalEventId: {
          path: "identity.externalEventId",
          type: "string",
        },
        revisionId: { path: "identity.revisionId", type: "string" },
      },
      exchange: { path: "exchange", type: "string" },
      addressing: { mode: "always" },
      reply: "linq.reply",
      matchable: [
        {
          path: "sourceFacts.spaceId",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
        },
        {
          path: "sourceFacts.line",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
        },
        {
          path: "actor.id",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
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
      forwarding: "until_accepted",
      delivery: [{ mode: "webhook", upstream: "best_effort_pre_arrival" }],
      causation: { mode: "none" },
      egress: ["linq.reply"],
      examples: [
        {
          name: "text",
          payload: linqTextExample("msg_0001", "Can you find me a dentist?"),
          expected: {
            externalEventId: "space-1:msg_0001",
            revisionId: "original",
            subject: "lq:space-1:account_1:chat_0001",
            exchange: "linq:line:+15550102000:chat:chat_0001",
            actorId: "+14155550123",
          },
        },
        {
          name: "follow-up",
          payload: linqTextExample("msg_0002", "Somewhere open Saturday."),
          expected: {
            externalEventId: "space-1:msg_0002",
            revisionId: "original",
            subject: "lq:space-1:account_1:chat_0001",
            exchange: "linq:line:+15550102000:chat:chat_0001",
            actorId: "+14155550123",
          },
        },
      ],
    },
  ],
} as const satisfies TriggerSurfaceContribution

function linqTextExample(messageId: string, body: string) {
  return {
    actor: { id: "+14155550123" },
    conversation: { chatId: "lq:space-1:account_1:chat_0001", kind: "direct" },
    sourceFacts: {
      spaceId: "space-1",
      line: "+15550102000",
      chatId: "chat_0001",
    },
    subject: "lq:space-1:account_1:chat_0001",
    exchange: "linq:line:+15550102000:chat:chat_0001",
    identity: {
      externalEventId: `space-1:${messageId}`,
      revisionId: "original",
    },
    addressing: { kind: "direct", matched: true },
    message: { text: body },
    reply: {
      routeVersion: 1,
      appChannelId: "linq",
      laneJid: "lq:space-1:account_1:chat_0001",
      replyToMessageId: messageId,
    },
  }
}
