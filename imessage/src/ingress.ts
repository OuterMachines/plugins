import type { TriggerSurfaceContribution } from "@outer/services/trigger"
import { Schema } from "effect"
import {
  TRIGGER_SURFACE_SCHEMA_VERSION,
  TriggerDeliveredFileSchema,
  triggerDeliveredFilesJsonSchema,
} from "@outer/services/trigger"

const ReferenceSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
)
const IMessageAttachmentSchema = Schema.Struct({
  id: ReferenceSchema,
  kind: Schema.Literals([
    "audio",
    "image",
    "video",
    "document",
    "sticker",
    "location",
    "contact",
    "other",
  ]),
  placeholder: ReferenceSchema,
  contentType: Schema.optional(ReferenceSchema),
  fileName: Schema.optional(ReferenceSchema),
  sizeBytes: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ),
  path: Schema.optional(ReferenceSchema),
})

const IMessageMessagePayloadSchema = Schema.Struct({
  actor: Schema.Struct({
    id: ReferenceSchema,
    name: Schema.optional(ReferenceSchema),
  }),
  conversation: Schema.Struct({
    chatId: ReferenceSchema,
    kind: Schema.Literals(["direct", "group", "channel"]),
  }),
  sourceFacts: Schema.Struct({
    chatGuid: ReferenceSchema,
    service: ReferenceSchema,
    deliveryMode: Schema.Literals(["self", "approved_dm", "group"]),
    mentioned: Schema.Boolean,
    spaceId: Schema.optional(ReferenceSchema),
  }),
  subject: ReferenceSchema,
  exchange: ReferenceSchema,
  addressing: Schema.Struct({
    kind: Schema.Literals(["always", "direct", "mention"]),
    matched: Schema.Literal(true),
    handle: Schema.optional(ReferenceSchema),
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
    files: Schema.optional(Schema.Array(TriggerDeliveredFileSchema)),
    attachments: Schema.optional(Schema.Array(IMessageAttachmentSchema)),
  }),
  reply: Schema.Struct({
    routeVersion: Schema.Literal(1),
    appChannelId: Schema.Literal("imessage"),
    laneJid: ReferenceSchema,
    replyToMessageId: Schema.optional(ReferenceSchema),
    parentLaneJid: Schema.optional(ReferenceSchema),
    provider: Schema.optional(Schema.MutableJson),
  }),
})
type IMessageMessagePayload = Schema.Schema.Type<
  typeof IMessageMessagePayloadSchema
>

const decodeIMessageMessagePayload = Schema.decodeUnknownSync(
  IMessageMessagePayloadSchema,
)

export function makeIMessageMessagePayload(input: {
  readonly actorId: string
  readonly chatGuid: string
  readonly service: string
  readonly deliveryMode: "self" | "approved_dm" | "group"
  readonly kind: "direct" | "group" | "channel"
  readonly mentioned: boolean
  readonly mentionHandle?: string
  readonly externalEventId: string
  readonly text: string
  readonly spaceId?: string | undefined
  readonly attachments?: ReadonlyArray<{
    readonly id: string
    readonly kind:
      | "audio"
      | "image"
      | "video"
      | "document"
      | "sticker"
      | "location"
      | "contact"
      | "other"
    readonly placeholder: string
    readonly contentType?: string
    readonly fileName?: string
    readonly sizeBytes?: number
    readonly path?: string
  }>
  readonly reply: {
    readonly routeVersion: 1
    readonly appChannelId: "imessage"
    readonly laneJid: string
    readonly replyToMessageId?: string
    readonly parentLaneJid?: string
    readonly provider?: unknown
  }
}): IMessageMessagePayload {
  const addressing =
    input.kind === "direct"
      ? ({ kind: "direct", matched: true } as const)
      : input.mentioned
        ? ({
            kind: "mention",
            matched: true,
            ...(input.mentionHandle ? { handle: input.mentionHandle } : {}),
          } as const)
        : ({ kind: "always", matched: true } as const)
  return decodeIMessageMessagePayload(
    {
      actor: { id: input.actorId, name: input.actorId },
      conversation: {
        chatId: input.reply.laneJid,
        kind: input.kind,
      },
      sourceFacts: {
        chatGuid: input.chatGuid,
        service: input.service,
        deliveryMode: input.deliveryMode,
        mentioned: input.mentioned,
        ...(input.spaceId === undefined ? {} : { spaceId: input.spaceId }),
      },
      subject: input.reply.laneJid,
      exchange: `imessage:${input.chatGuid}`,
      addressing,
      identity: {
        externalEventId: input.externalEventId,
        revisionId: "original",
      },
      message: {
        text: input.text,
        ...(input.attachments && input.attachments.length > 0
          ? { attachments: input.attachments }
          : {}),
      },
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
const attachmentSchema = {
  type: "object" as const,
  properties: {
    kind: {
      type: "string" as const,
      enum: [
        "audio",
        "image",
        "video",
        "document",
        "sticker",
        "location",
        "contact",
        "other",
      ],
      maxLength: 8,
    },
    id: ref,
    placeholder: ref,
    contentType: ref,
    fileName: ref,
    sizeBytes: { type: "integer" as const, minimum: 0 },
    path: ref,
  },
  required: ["id", "kind", "placeholder"],
  additionalProperties: false,
} as const
const providerSchema = {
  type: "object" as const,
  properties: {
    imessage: {
      type: "object" as const,
      properties: { chatGuid: ref },
      required: ["chatGuid"],
      additionalProperties: false,
    },
  },
  required: ["imessage"],
  additionalProperties: false,
} as const

export const iMessageTriggerSurface = {
  schemaVersion: TRIGGER_SURFACE_SCHEMA_VERSION,
  sources: [
    {
      bundle: "imessage",
      event: "message_turn",
      displayName: "iMessage message",
      description:
        "An authenticated Messages database turn observed by one exact local connection.",
      shape: "turn",
      payloadSchema: {
        type: "object",
        properties: {
          actor: {
            type: "object",
            properties: { id: ref, name: ref },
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
              chatGuid: ref,
              service: ref,
              deliveryMode: {
                type: "string",
                enum: ["self", "approved_dm", "group"],
                maxLength: 11,
              },
              mentioned: { type: "boolean" },
              spaceId: ref,
            },
            required: ["chatGuid", "service", "deliveryMode", "mentioned"],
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
            properties: {
              text,
              attachments: {
                type: "array",
                items: attachmentSchema,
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
              appChannelId: { ...ref, enum: ["imessage"] },
              laneJid: ref,
              replyToMessageId: ref,
              parentLaneJid: ref,
              provider: providerSchema,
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
        name: { path: "actor.name", type: "string" },
        linkedSetting: "ownHandles",
        linkAction: "link_own_handle",
        idNormalization: { lowercase: true, stripPrefix: "[a-z]:" },
      },
      identity: {
        namespace: "imessage.message",
        externalEventId: {
          path: "identity.externalEventId",
          type: "string",
        },
        revisionId: { path: "identity.revisionId", type: "string" },
      },
      exchange: { path: "exchange", type: "string" },
      addressing: { mode: "always" },
      reply: "imessage.reply",
      matchable: [
        {
          path: "sourceFacts.chatGuid",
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
        {
          path: "sourceFacts.deliveryMode",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
          enum: ["self", "approved_dm", "group"],
        },
        {
          path: "sourceFacts.spaceId",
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
      delivery: [
        {
          mode: "poll",
          operation: "imessage.poll",
          cursorSchema: {
            type: "object",
            properties: {
              rowId: { type: "integer", minimum: 0 },
            },
            required: ["rowId"],
            additionalProperties: false,
          },
          cadence: {
            minIntervalSeconds: 1,
            defaultIntervalSeconds: 1,
            maxIntervalSeconds: 60,
          },
          upstream: "cursor_atomic_with_arrivals",
        },
      ],
      causation: { mode: "none" },
      egress: ["imessage.reply"],
      examples: [
        iMessageExample("group-example", "group"),
        iMessageExample("dm-example", "approved_dm"),
      ],
    },
  ],
} as const satisfies TriggerSurfaceContribution

function iMessageExample(
  messageId: string,
  deliveryMode: "group" | "approved_dm",
) {
  const direct = deliveryMode === "approved_dm"
  const chatGuid = direct ? "iMessage;+;dm1" : "iMessage;+;group1"
  return {
    name: messageId,
    payload: {
      actor: { id: direct ? "+15551234567" : "+15557654321" },
      conversation: {
        chatId: `imessage:${chatGuid}`,
        kind: direct ? "direct" : "group",
      },
      sourceFacts: {
        chatGuid,
        service: "iMessage",
        deliveryMode,
        mentioned: !direct,
      },
      subject: `imessage:${chatGuid}`,
      exchange: `imessage:${chatGuid}`,
      identity: { externalEventId: messageId, revisionId: "original" },
      addressing: {
        kind: direct ? "direct" : "mention",
        matched: true,
        ...(direct ? {} : { handle: "Outer" }),
      },
      message: { text: "Example iMessage" },
      reply: {
        routeVersion: 1,
        appChannelId: "imessage",
        laneJid: `imessage:${chatGuid}`,
        replyToMessageId: messageId,
        provider: { imessage: { chatGuid } },
      },
    },
    expected: {
      externalEventId: messageId,
      revisionId: "original",
      subject: `imessage:${chatGuid}`,
      exchange: `imessage:${chatGuid}`,
      actorId: direct ? "+15551234567" : "+15557654321",
    },
  } as const
}
