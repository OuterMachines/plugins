import { Effect, Option, Schema } from "effect"

import type {
  TelegramBotLike,
  TelegramRawApiLike,
  TelegramRawMethod,
} from "#telegram/server/bot-types"
import { TELEGRAM_RICH_MESSAGE_MAX_CHARS } from "#telegram/telegram-rich-message-constants"

const NonEmptyTelegramString = Schema.String.check(
  Schema.makeFilter((value) =>
    value.trim().length > 0 ? true : "Telegram value must not be empty.",
  ),
)

const RichMarkdown = Schema.String.check(
  Schema.makeFilter((value) =>
    value.trim().length > 0 ? true : "Rich markdown must not be empty.",
  ),
  Schema.isMaxLength(TELEGRAM_RICH_MESSAGE_MAX_CHARS),
)

const PositiveInteger = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThan(0),
)

const TelegramReplyParameters = Schema.Struct({
  message_id: PositiveInteger,
})

const TelegramRichRouteOptions = Schema.Struct({
  message_thread_id: Schema.optional(PositiveInteger),
  reply_parameters: Schema.optional(TelegramReplyParameters),
})

const InputRichMessage = Schema.Struct({
  markdown: RichMarkdown,
})

const TelegramRichSendInputSchema = Schema.Struct({
  chatId: NonEmptyTelegramString,
  markdown: RichMarkdown,
  options: Schema.optional(TelegramRichRouteOptions).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
})
type TelegramRichSendInput = Schema.Schema.Type<
  typeof TelegramRichSendInputSchema
>

const TelegramRichDraftInputSchema = Schema.Struct({
  chatId: PositiveInteger,
  draftId: PositiveInteger,
  markdown: RichMarkdown,
  options: Schema.optional(
    Schema.Struct({
      message_thread_id: Schema.optional(PositiveInteger),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
})
type TelegramRichDraftInput = Schema.Schema.Type<
  typeof TelegramRichDraftInputSchema
>

const TelegramRichSendPayloadSchema = Schema.Struct({
  chat_id: NonEmptyTelegramString,
  rich_message: InputRichMessage,
  message_thread_id: Schema.optional(PositiveInteger),
  reply_parameters: Schema.optional(TelegramReplyParameters),
})

const TelegramRichDraftPayloadSchema = Schema.Struct({
  chat_id: PositiveInteger,
  draft_id: PositiveInteger,
  rich_message: InputRichMessage,
  message_thread_id: Schema.optional(PositiveInteger),
})

const TelegramRawMessageResult = Schema.Struct({
  message_id: PositiveInteger,
})
const TelegramRawWrappedMessageResult = Schema.Struct({
  result: TelegramRawMessageResult,
})

const TelegramRichSendResultSchema = Schema.Struct({
  messageId: PositiveInteger,
})
type TelegramRichSendResult = Schema.Schema.Type<
  typeof TelegramRichSendResultSchema
>

const TelegramRichDraftResultSchema = Schema.Struct({
  ok: Schema.Literal(true),
})
type TelegramRichDraftResult = Schema.Schema.Type<
  typeof TelegramRichDraftResultSchema
>

class TelegramRichMessageError extends Schema.TaggedError<TelegramRichMessageError>()(
  "TelegramRichMessageError",
  {
    method: Schema.Literals(["sendRichMessage", "sendRichMessageDraft"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Unknown),
  },
) {}

interface TelegramRichMessages {
  readonly sendMessage: (
    input: TelegramRichSendInput,
  ) => Effect.Effect<TelegramRichSendResult, TelegramRichMessageError>
  readonly sendDraft: (
    input: TelegramRichDraftInput,
  ) => Effect.Effect<TelegramRichDraftResult, TelegramRichMessageError>
}

function decodeRichSchema<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: unknown,
  method: "sendRichMessage" | "sendRichMessageDraft",
  message: string,
): Effect.Effect<S["Type"], TelegramRichMessageError> {
  return Effect.try({
    try: () => Schema.decodeUnknownSync(schema)(value),
    catch: (cause) =>
      new TelegramRichMessageError({
        method,
        message,
        cause,
      }),
  })
}

function requireRawMethod(
  raw: TelegramRawApiLike | undefined,
  method: "sendRichMessage" | "sendRichMessageDraft",
): Effect.Effect<TelegramRawMethod, TelegramRichMessageError> {
  const fn = raw?.[method]
  return fn === undefined
    ? Effect.fail(
        new TelegramRichMessageError({
          method,
          message: `Telegram Bot API method ${method} is unavailable.`,
        }),
      )
    : Effect.succeed(fn)
}

function decodeRichMessageId(
  result: unknown,
): Effect.Effect<number, TelegramRichMessageError> {
  const direct = Schema.decodeUnknownOption(TelegramRawMessageResult)(result)
  const wrapped = Schema.decodeUnknownOption(TelegramRawWrappedMessageResult)(
    result,
  )
  return Option.match(
    Option.orElse(
      Option.map(direct, (value) => value.message_id),
      () => Option.map(wrapped, (value) => value.result.message_id),
    ),
    {
      onNone: () =>
        Effect.fail(
          new TelegramRichMessageError({
            method: "sendRichMessage",
            message: "Telegram sendRichMessage returned an invalid result.",
            cause: result,
          }),
        ),
      onSome: Effect.succeed,
    },
  )
}

export function makeTelegramRichMessages(
  bot: TelegramBotLike,
): TelegramRichMessages {
  return {
    sendMessage: (input) =>
      Effect.gen(function* () {
        const decodedInput = yield* decodeRichSchema(
          TelegramRichSendInputSchema,
          input,
          "sendRichMessage",
          "Invalid Telegram rich message input.",
        )
        const payload = yield* decodeRichSchema(
          TelegramRichSendPayloadSchema,
          {
            chat_id: decodedInput.chatId,
            rich_message: {
              markdown: decodedInput.markdown,
            },
            ...decodedInput.options,
          },
          "sendRichMessage",
          "Invalid Telegram sendRichMessage payload.",
        )
        const sendRichMessage = yield* requireRawMethod(
          bot.api.raw,
          "sendRichMessage",
        )
        const rawResult = yield* Effect.tryPromise({
          try: () => sendRichMessage(payload),
          catch: (cause) =>
            new TelegramRichMessageError({
              method: "sendRichMessage",
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        })
        const messageId = yield* decodeRichMessageId(rawResult)
        return yield* decodeRichSchema(
          TelegramRichSendResultSchema,
          {
            messageId,
          },
          "sendRichMessage",
          "Invalid Telegram rich message result.",
        )
      }),
    sendDraft: (input) =>
      Effect.gen(function* () {
        const decodedInput = yield* decodeRichSchema(
          TelegramRichDraftInputSchema,
          input,
          "sendRichMessageDraft",
          "Invalid Telegram rich draft input.",
        )
        const payload = yield* decodeRichSchema(
          TelegramRichDraftPayloadSchema,
          {
            chat_id: decodedInput.chatId,
            draft_id: decodedInput.draftId,
            rich_message: {
              markdown: decodedInput.markdown,
            },
            ...decodedInput.options,
          },
          "sendRichMessageDraft",
          "Invalid Telegram sendRichMessageDraft payload.",
        )
        const sendRichMessageDraft = yield* requireRawMethod(
          bot.api.raw,
          "sendRichMessageDraft",
        )
        const ok = yield* Effect.tryPromise({
          try: () => sendRichMessageDraft(payload),
          catch: (cause) =>
            new TelegramRichMessageError({
              method: "sendRichMessageDraft",
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        })
        if (ok !== true) {
          return yield* Effect.fail(
            new TelegramRichMessageError({
              method: "sendRichMessageDraft",
              message:
                "Telegram sendRichMessageDraft returned a rejected result.",
              cause: ok,
            }),
          )
        }
        return { ok: true } as const
      }),
  }
}
