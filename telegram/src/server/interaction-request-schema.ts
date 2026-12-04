import { Schema } from "effect"

const nonEmptyTrimmedStringSchema = Schema.Trim.check(Schema.isMinLength(1))

const interactionPresentationSchema = Schema.Struct({
  title: Schema.optional(Schema.String),
  message: Schema.String,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: nonEmptyTrimmedStringSchema,
        label: nonEmptyTrimmedStringSchema,
        description: Schema.optional(Schema.String),
        style: Schema.optional(
          Schema.Literals(["primary", "secondary", "danger"]),
        ),
      }),
    ),
  ),
})

const elicitationPayloadSchema = Schema.Struct({
  serverId: nonEmptyTrimmedStringSchema,
  serverName: Schema.optional(nonEmptyTrimmedStringSchema),
  question: Schema.optional(Schema.Unknown),
  meta: Schema.optional(Schema.Unknown),
})

export const telegramInteractionRequestNotificationSchema = Schema.Struct({
  method: Schema.Literal("notifications/outer/telegram/interaction_request"),
  params: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("question"),
      requestId: nonEmptyTrimmedStringSchema,
      chatJid: nonEmptyTrimmedStringSchema,
      presentation: interactionPresentationSchema,
    }),
    Schema.Struct({
      kind: Schema.Literal("elicitation"),
      requestId: nonEmptyTrimmedStringSchema,
      chatJid: nonEmptyTrimmedStringSchema,
      presentation: interactionPresentationSchema,
      payload: elicitationPayloadSchema,
      runId: Schema.optional(nonEmptyTrimmedStringSchema),
      threadId: Schema.optional(nonEmptyTrimmedStringSchema),
      sessionId: Schema.optional(Schema.Never),
      createdAt: Schema.optional(nonEmptyTrimmedStringSchema),
    }),
  ]),
})
