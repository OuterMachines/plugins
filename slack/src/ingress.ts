import type { TriggerSurfaceContribution } from "@outer/services/trigger"
import { Schema } from "effect"
import type { SlackInboundAttachmentPayload } from "#slack/attachments"
import {
  TRIGGER_SURFACE_SCHEMA_VERSION,
  TriggerDeliveredFileSchema,
  triggerDeliveredFilesJsonSchema,
} from "@outer/services/trigger"

const ReferenceSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
)
const SlackAttachmentSchema = Schema.Struct({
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

const SlackMessagePayloadSchema = Schema.Struct({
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
    teamId: ReferenceSchema,
    spaceId: ReferenceSchema,
    botUserId: ReferenceSchema,
    channelId: ReferenceSchema,
    threadTs: Schema.optional(ReferenceSchema),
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
    attachments: Schema.optional(Schema.Array(SlackAttachmentSchema)),
  }),
  reply: Schema.Struct({
    routeVersion: Schema.Literal(1),
    appChannelId: Schema.Literal("slack"),
    laneJid: ReferenceSchema,
    replyToMessageId: Schema.optional(ReferenceSchema),
    parentLaneJid: Schema.optional(ReferenceSchema),
    provider: Schema.optional(Schema.MutableJson),
  }),
})
type SlackMessagePayload = Schema.Schema.Type<typeof SlackMessagePayloadSchema>

const decodeSlackMessagePayload = Schema.decodeUnknownSync(
  SlackMessagePayloadSchema,
)

function slackIngressExchange(input: {
  readonly teamId: string
  readonly channelId: string
  readonly threadTs?: string
}): string {
  const channel = `slack:team:${input.teamId}:channel:${input.channelId}`
  return input.threadTs ? `${channel}:thread:${input.threadTs}` : channel
}

type SlackTurnActor = {
  id: string
  name?: string
}

type SlackTurnSourceFacts = {
  teamId: string
  spaceId: string
  botUserId: string
  channelId: string
  threadTs?: string
}

export function makeSlackMessagePayload(input: {
  readonly actorId: string
  readonly actorName?: string
  readonly teamId: string
  readonly spaceId: string
  readonly botUserId: string
  readonly channelId: string
  readonly threadTs?: string
  readonly kind: "direct" | "group" | "channel"
  readonly addressed: boolean
  readonly botHandle?: string
  readonly externalEventId: string
  readonly revisionId?: string
  readonly text: string
  readonly attachments?: ReadonlyArray<SlackInboundAttachmentPayload>
  readonly reply: {
    readonly routeVersion: 1
    readonly appChannelId: "slack"
    readonly laneJid: string
    readonly replyToMessageId?: string
    readonly parentLaneJid?: string
    readonly provider?: unknown
  }
}): SlackMessagePayload {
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
  const actor: SlackTurnActor = { id: input.actorId }
  if (input.actorName) actor.name = input.actorName
  const sourceFacts: SlackTurnSourceFacts = {
    teamId: input.teamId,
    spaceId: input.spaceId,
    botUserId: input.botUserId,
    channelId: input.channelId,
  }
  if (input.threadTs) sourceFacts.threadTs = input.threadTs
  return decodeSlackMessagePayload(
    {
      actor,
      conversation: {
        chatId: input.reply.laneJid,
        kind: input.kind,
        ...(input.threadTs ? { threadId: input.threadTs } : {}),
      },
      sourceFacts,
      subject: input.reply.laneJid,
      exchange: slackIngressExchange(sourceFacts),
      addressing,
      identity: {
        externalEventId: input.externalEventId,
        revisionId: input.revisionId ?? "original",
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

export const slackTriggerSurface = {
  schemaVersion: TRIGGER_SURFACE_SCHEMA_VERSION,
  sources: [
    {
      bundle: "slack",
      event: "message_turn",
      displayName: "Slack message",
      description:
        "A Slack message to a Space's Slack app: a mention in a channel, a reply in a thread the app is in, or a direct message. sourceFacts.spaceId names the Space whose app received it, and its subject is the Slack thread it came from, so a reply sent there lands in that thread.",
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
              teamId: ref,
              spaceId: ref,
              botUserId: ref,
              channelId: ref,
              threadTs: ref,
            },
            required: ["teamId", "spaceId", "botUserId", "channelId"],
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
                    sizeBytes: {
                      type: "integer",
                      minimum: 0,
                    },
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
              appChannelId: { ...ref, enum: ["slack"] },
              laneJid: ref,
              replyToMessageId: ref,
              parentLaneJid: ref,
              provider: {
                type: "object",
                properties: {
                  slack: {
                    type: "object",
                    properties: {
                      channelId: ref,
                      threadTs: ref,
                    },
                    required: ["channelId"],
                    additionalProperties: false,
                  },
                },
                required: ["slack"],
                additionalProperties: false,
              },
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
        linkedSetting: "ownUserIds",
        linkAction: "link_own_account",
      },
      identity: {
        namespace: "slack.message",
        externalEventId: {
          path: "identity.externalEventId",
          type: "string",
        },
        revisionId: { path: "identity.revisionId", type: "string" },
      },
      exchange: { path: "exchange", type: "string" },
      addressing: { mode: "always" },
      reply: "slack.reply",
      matchable: [
        {
          path: "sourceFacts.teamId",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
        },
        {
          path: "sourceFacts.spaceId",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
        },
        {
          path: "sourceFacts.channelId",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
        },
        {
          path: "sourceFacts.threadTs",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in", "exists"],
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
      delivery: [
        {
          mode: "webhook",
          upstream: "best_effort_pre_arrival",
        },
      ],
      causation: { mode: "none" },
      egress: ["slack.reply"],
      examples: [
        {
          name: "channel-mention",
          payload: slackMentionExample(),
          expected: {
            externalEventId: "C0100000001:1700000000.000100",
            revisionId: "original",
            subject: "sl:U0BOT00001:C0100000001:1700000000.000100",
            exchange:
              "slack:team:T0100000001:channel:C0100000001:thread:1700000000.000100",
            actorId: "U0100000001",
          },
        },
        {
          name: "direct-message",
          payload: slackDirectExample(),
          expected: {
            externalEventId: "D0100000001:1700000000.000200",
            revisionId: "original",
            subject: "sl:U0BOT00001:D0100000001",
            exchange: "slack:team:T0100000001:channel:D0100000001",
            actorId: "U0100000002",
          },
        },
      ],
    },
  ],
} as const satisfies TriggerSurfaceContribution

function slackMentionExample() {
  return {
    actor: { id: "U0100000001", name: "sam" },
    conversation: {
      chatId: "sl:U0BOT00001:C0100000001:1700000000.000100",
      kind: "group",
      threadId: "1700000000.000100",
    },
    sourceFacts: {
      teamId: "T0100000001",
      spaceId: "space-1",
      botUserId: "U0BOT00001",
      channelId: "C0100000001",
      threadTs: "1700000000.000100",
    },
    subject: "sl:U0BOT00001:C0100000001:1700000000.000100",
    exchange:
      "slack:team:T0100000001:channel:C0100000001:thread:1700000000.000100",
    identity: {
      externalEventId: "C0100000001:1700000000.000100",
      revisionId: "original",
    },
    addressing: {
      kind: "mention",
      matched: true,
      handle: "<@U0BOT00001>",
    },
    message: { text: "Example Slack mention" },
    reply: {
      routeVersion: 1,
      appChannelId: "slack",
      laneJid: "sl:U0BOT00001:C0100000001:1700000000.000100",
      replyToMessageId: "1700000000.000100",
      parentLaneJid: "sl:U0BOT00001:C0100000001",
      provider: {
        slack: {
          channelId: "C0100000001",
          threadTs: "1700000000.000100",
        },
      },
    },
  }
}

function slackDirectExample() {
  return {
    actor: { id: "U0100000002" },
    conversation: {
      chatId: "sl:U0BOT00001:D0100000001",
      kind: "direct",
    },
    sourceFacts: {
      teamId: "T0100000001",
      spaceId: "space-1",
      botUserId: "U0BOT00001",
      channelId: "D0100000001",
    },
    subject: "sl:U0BOT00001:D0100000001",
    exchange: "slack:team:T0100000001:channel:D0100000001",
    identity: {
      externalEventId: "D0100000001:1700000000.000200",
      revisionId: "original",
    },
    addressing: {
      kind: "direct",
      matched: true,
    },
    message: { text: "Example Slack direct message" },
    reply: {
      routeVersion: 1,
      appChannelId: "slack",
      laneJid: "sl:U0BOT00001:D0100000001",
      replyToMessageId: "1700000000.000200",
      provider: {
        slack: {
          channelId: "D0100000001",
        },
      },
    },
  }
}
