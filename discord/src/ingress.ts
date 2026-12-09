import type { TriggerSurfaceContribution } from "@outer/services/trigger"
import { Schema } from "effect"
import type { DiscordInboundAttachmentPayload } from "#discord/attachments"
import {
  TRIGGER_SURFACE_SCHEMA_VERSION,
  TriggerDeliveredFileSchema,
  triggerDeliveredFilesJsonSchema,
} from "@outer/services/trigger"

const ReferenceSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
)
const DiscordAttachmentSchema = Schema.Struct({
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

const DiscordMessagePayloadSchema = Schema.Struct({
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
    botUserId: ReferenceSchema,
    guildId: Schema.optional(ReferenceSchema),
    channelId: ReferenceSchema,
    threadId: Schema.optional(ReferenceSchema),
    parentChannelId: Schema.optional(ReferenceSchema),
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
    attachments: Schema.optional(Schema.Array(DiscordAttachmentSchema)),
  }),
  reply: Schema.Struct({
    routeVersion: Schema.Literal(1),
    appChannelId: Schema.Literal("discord"),
    laneJid: ReferenceSchema,
    replyToMessageId: Schema.optional(ReferenceSchema),
    parentLaneJid: Schema.optional(ReferenceSchema),
    provider: Schema.optional(Schema.MutableJson),
  }),
})
type DiscordMessagePayload = Schema.Schema.Type<
  typeof DiscordMessagePayloadSchema
>

const decodeDiscordMessagePayload = Schema.decodeUnknownSync(
  DiscordMessagePayloadSchema,
)

function discordIngressExchange(input: {
  readonly guildId?: string
  readonly channelId: string
  readonly threadId?: string
}): string {
  const owner = input.guildId ? `guild:${input.guildId}` : "dm"
  return input.threadId
    ? `discord:${owner}:channel:${input.channelId}:thread:${input.threadId}`
    : `discord:${owner}:channel:${input.channelId}`
}

type DiscordTurnActor = {
  id: string
  name?: string
}

type DiscordTurnSourceFacts = {
  spaceId: string
  botUserId: string
  guildId?: string
  channelId: string
  threadId?: string
  parentChannelId?: string
}

type DiscordExchangeScope = {
  guildId?: string
  channelId: string
  threadId?: string
}

export function makeDiscordMessagePayload(input: {
  readonly actorId: string
  readonly actorName?: string
  readonly spaceId: string
  readonly botUserId: string
  readonly guildId?: string
  readonly channelId: string
  readonly threadId?: string
  readonly parentChannelId?: string
  readonly kind: "direct" | "group" | "channel"
  readonly addressed: boolean
  readonly botHandle?: string
  readonly externalEventId: string
  readonly revisionId?: string
  readonly text: string
  readonly attachments?: ReadonlyArray<DiscordInboundAttachmentPayload>
  readonly reply: {
    readonly routeVersion: 1
    readonly appChannelId: "discord"
    readonly laneJid: string
    readonly replyToMessageId?: string
    readonly parentLaneJid?: string
    readonly provider?: unknown
  }
}): DiscordMessagePayload {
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
  const actor: DiscordTurnActor = { id: input.actorId }
  if (input.actorName) actor.name = input.actorName
  const sourceFacts: DiscordTurnSourceFacts = {
    spaceId: input.spaceId,
    botUserId: input.botUserId,
    channelId: input.channelId,
  }
  if (input.guildId) sourceFacts.guildId = input.guildId
  if (input.threadId) sourceFacts.threadId = input.threadId
  if (input.parentChannelId) sourceFacts.parentChannelId = input.parentChannelId
  const exchangeScope: DiscordExchangeScope = {
    channelId: input.parentChannelId ?? input.channelId,
  }
  if (input.guildId) exchangeScope.guildId = input.guildId
  if (input.threadId) exchangeScope.threadId = input.threadId
  return decodeDiscordMessagePayload(
    {
      actor,
      conversation: {
        chatId: input.reply.laneJid,
        kind: input.kind,
        ...(input.threadId ? { threadId: input.threadId } : {}),
      },
      sourceFacts,
      subject: input.reply.laneJid,
      exchange: discordIngressExchange(exchangeScope),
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

export const discordTriggerSurface = {
  schemaVersion: TRIGGER_SURFACE_SCHEMA_VERSION,
  sources: [
    {
      bundle: "discord",
      event: "message_turn",
      displayName: "Discord message",
      description:
        "A Discord message to a Space's Discord bot: a mention or a reply to the bot in a server channel, a message in a thread the bot is in, or a direct message. sourceFacts.spaceId names the Space whose bot received it, and its subject is the Discord channel or thread it came from, so a reply sent there lands there.",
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
              spaceId: ref,
              botUserId: ref,
              guildId: ref,
              channelId: ref,
              threadId: ref,
              parentChannelId: ref,
            },
            required: ["spaceId", "botUserId", "channelId"],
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
              appChannelId: { ...ref, enum: ["discord"] },
              laneJid: ref,
              replyToMessageId: ref,
              parentLaneJid: ref,
              provider: {
                type: "object",
                properties: {
                  discord: {
                    type: "object",
                    properties: {
                      channelId: ref,
                      threadId: ref,
                      parentChannelId: ref,
                    },
                    required: ["channelId"],
                    additionalProperties: false,
                  },
                },
                required: ["discord"],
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
        namespace: "discord.message",
        externalEventId: {
          path: "identity.externalEventId",
          type: "string",
        },
        revisionId: { path: "identity.revisionId", type: "string" },
      },
      exchange: { path: "exchange", type: "string" },
      addressing: { mode: "always" },
      reply: "discord.reply",
      matchable: [
        {
          path: "sourceFacts.spaceId",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
        },
        {
          path: "sourceFacts.guildId",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in", "exists"],
        },
        {
          path: "sourceFacts.channelId",
          type: "string",
          cardinality: "one",
          operators: ["eq", "in"],
        },
        {
          path: "sourceFacts.threadId",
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
      egress: ["discord.reply"],
      examples: [
        {
          name: "guild-thread",
          payload: discordExample(),
          expected: {
            externalEventId: "message-1",
            revisionId: "original",
            subject: "dc:bot-1:thread-1",
            exchange: "discord:guild:guild-1:channel:channel-1:thread:thread-1",
            actorId: "user-1",
          },
        },
        {
          name: "direct-message",
          payload: discordDirectExample(),
          expected: {
            externalEventId: "message-2",
            revisionId: "original",
            subject: "dc:bot-1:dm-1",
            exchange: "discord:dm:channel:dm-1",
            actorId: "user-2",
          },
        },
      ],
    },
  ],
} as const satisfies TriggerSurfaceContribution

function discordExample() {
  return {
    actor: { id: "user-1" },
    conversation: {
      chatId: "dc:bot-1:thread-1",
      kind: "group",
      threadId: "thread-1",
    },
    sourceFacts: {
      spaceId: "space-1",
      botUserId: "bot-1",
      guildId: "guild-1",
      channelId: "thread-1",
      threadId: "thread-1",
      parentChannelId: "channel-1",
    },
    subject: "dc:bot-1:thread-1",
    exchange: "discord:guild:guild-1:channel:channel-1:thread:thread-1",
    identity: { externalEventId: "message-1", revisionId: "original" },
    addressing: {
      kind: "mention",
      matched: true,
      handle: "<@bot-1>",
    },
    message: { text: "Example Discord message" },
    reply: {
      routeVersion: 1,
      appChannelId: "discord",
      laneJid: "dc:bot-1:thread-1",
      replyToMessageId: "message-1",
      parentLaneJid: "dc:bot-1:channel-1",
      provider: {
        discord: {
          channelId: "thread-1",
          threadId: "thread-1",
          parentChannelId: "channel-1",
        },
      },
    },
  }
}

function discordDirectExample() {
  return {
    actor: {
      id: "user-2",
    },
    conversation: {
      chatId: "dc:bot-1:dm-1",
      kind: "direct",
    },
    sourceFacts: {
      spaceId: "space-1",
      botUserId: "bot-1",
      channelId: "dm-1",
    },
    subject: "dc:bot-1:dm-1",
    exchange: "discord:dm:channel:dm-1",
    identity: { externalEventId: "message-2", revisionId: "original" },
    addressing: {
      kind: "direct",
      matched: true,
    },
    message: { text: "Example Discord direct message" },
    reply: {
      routeVersion: 1,
      appChannelId: "discord",
      laneJid: "dc:bot-1:dm-1",
      replyToMessageId: "message-2",
      provider: {
        discord: {
          channelId: "dm-1",
        },
      },
    },
  }
}
