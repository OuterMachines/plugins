import { Data, Effect, Option, Predicate, Schema } from "effect"
import type { LinqAddresses } from "#linq/addresses"

class LinqApiError extends Data.TaggedError("LinqApiError")<{
  readonly operation: string
  readonly status: number | null
  readonly message: string
}> {}

export const LinqPartSchema = Schema.Struct({
  type: Schema.String,
  value: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  filename: Schema.optional(Schema.String),
  mime_type: Schema.optional(Schema.String),
  size_bytes: Schema.optional(Schema.Number),
})
export type LinqPart = Schema.Schema.Type<typeof LinqPartSchema>

const PhoneNumbersSchema = Schema.Struct({
  phone_numbers: Schema.Array(Schema.Struct({ phone_number: Schema.String })),
})

const SubscriptionSchema = Schema.Struct({
  id: Schema.String,
  target_url: Schema.String,
  signing_secret: Schema.optional(Schema.String),
})
export type LinqSubscription = Schema.Schema.Type<typeof SubscriptionSchema>

const SubscriptionsSchema = Schema.Struct({
  subscriptions: Schema.Array(SubscriptionSchema),
})

const ChatsSchema = Schema.Struct({
  chats: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      updated_at: Schema.optional(Schema.String),
      is_group: Schema.optional(Schema.Boolean),
    }),
  ),
  next_cursor: Schema.optional(Schema.NullOr(Schema.String)),
})

const MessageSchema = Schema.Struct({
  id: Schema.String,
  created_at: Schema.String,
  is_from_me: Schema.Boolean,
  from_handle: Schema.optional(
    Schema.NullOr(Schema.Struct({ handle: Schema.String })),
  ),
  parts: Schema.Array(LinqPartSchema),
  reply_to: Schema.optional(
    Schema.NullOr(Schema.Struct({ message_id: Schema.String })),
  ),
})

const MessagesSchema = Schema.Struct({
  messages: Schema.Array(MessageSchema),
})

const SentSchema = Schema.Struct({
  message: Schema.Struct({ id: Schema.String }),
})

const AttachmentSchema = Schema.Struct({
  attachment_id: Schema.String,
  upload_url: Schema.String,
  required_headers: Schema.Record(Schema.String, Schema.String),
})

export type LinqOutboundPart =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "media"; readonly attachment_id: string }

type LinqRequestBody =
  | string
  | number
  | boolean
  | ReadonlyArray<LinqRequestBody>
  | { readonly [key: string]: LinqRequestBody }

const ErrorBodySchema = Schema.Struct({
  error: Schema.Union([
    Schema.String,
    Schema.Struct({ message: Schema.String }),
  ]),
})

const RETRIES = 3
const LONGEST_RETRY_MS = 30_000
const REQUEST_DEADLINE_MS = 30_000
const FILE_DEADLINE_MS = 120_000

export type LinqReaction =
  | "love"
  | "like"
  | "dislike"
  | "laugh"
  | "emphasize"
  | "question"

function retryAfterMs(response: Response): number {
  const header = Number(response.headers.get("retry-after") ?? "")
  return Number.isFinite(header) && header > 0
    ? Math.min(header * 1000, LONGEST_RETRY_MS)
    : 1000
}

function unreachedText(
  operation: string,
  cause: unknown,
  deadlineMs: number,
): string {
  if (Predicate.isError(cause) && cause.name === "TimeoutError")
    return `Linq did not answer ${operation} within ${deadlineMs / 1000} seconds.`
  return Predicate.isError(cause) ? cause.message : "Linq could not be reached."
}

function errorText(status: number, body: string): string {
  return Option.match(
    Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBodySchema))(body),
    {
      onNone: () => `Linq answered ${status}.`,
      onSome: ({ error }) =>
        Predicate.isString(error) ? error : error.message,
    },
  )
}

export function makeLinqApi(input: {
  readonly addresses: LinqAddresses
  readonly key: string
}) {
  const v3 = `${input.addresses.api}/v3`

  const send = (
    operation: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    body?: LinqRequestBody,
  ): Effect.Effect<string, LinqApiError> =>
    Effect.gen(function* () {
      for (let attempt = 1; ; attempt += 1) {
        const response = yield* Effect.tryPromise({
          try: () =>
            fetch(url, {
              method,
              headers: {
                accept: "application/json",
                authorization: `Bearer ${input.key}`,
                ...(body === undefined
                  ? {}
                  : { "content-type": "application/json" }),
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              signal: AbortSignal.timeout(REQUEST_DEADLINE_MS),
            }),
          catch: (cause) =>
            new LinqApiError({
              operation,
              status: null,
              message: unreachedText(operation, cause, REQUEST_DEADLINE_MS),
            }),
        })
        const text = yield* Effect.tryPromise({
          try: () => response.text(),
          catch: (cause) =>
            new LinqApiError({
              operation,
              status: response.status,
              message: unreachedText(operation, cause, REQUEST_DEADLINE_MS),
            }),
        })
        if (response.status === 429 && attempt < RETRIES) {
          yield* Effect.sleep(retryAfterMs(response))
          continue
        }
        if (response.status >= 200 && response.status < 300) return text
        return yield* Effect.fail(
          new LinqApiError({
            operation,
            status: response.status,
            message: errorText(response.status, text),
          }),
        )
      }
    })

  const read = <S extends Schema.Top & { readonly DecodingServices: never }>(
    operation: string,
    schema: S,
    method: "GET" | "POST" | "PUT",
    url: string,
    body?: LinqRequestBody,
  ) =>
    send(operation, method, url, body).pipe(
      Effect.flatMap((text) =>
        Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
          Effect.mapError(
            () =>
              new LinqApiError({
                operation,
                status: null,
                message: `Linq's answer to ${operation} was not what Outer reads.`,
              }),
          ),
        ),
      ),
    )

  return {
    line: () =>
      read(
        "phone_numbers",
        PhoneNumbersSchema,
        "GET",
        `${v3}/phone_numbers`,
      ).pipe(
        Effect.map(({ phone_numbers }) => phone_numbers[0]?.phone_number),
        Effect.flatMap((line) =>
          line === undefined
            ? Effect.fail(
                new LinqApiError({
                  operation: "phone_numbers",
                  status: null,
                  message: "This Linq account has no number.",
                }),
              )
            : Effect.succeed(line),
        ),
      ),
    subscriptions: () =>
      read(
        "webhook-subscriptions",
        SubscriptionsSchema,
        "GET",
        `${v3}/webhook-subscriptions`,
      ).pipe(Effect.map(({ subscriptions }) => subscriptions)),
    subscribe: (target: { readonly url: string; readonly line: string }) =>
      read(
        "webhook-subscriptions.create",
        SubscriptionSchema,
        "POST",
        `${v3}/webhook-subscriptions`,
        {
          target_url: target.url,
          subscribed_events: ["message.received"],
          phone_numbers: [target.line],
        },
      ),
    retarget: (id: string, url: string) =>
      send(
        "webhook-subscriptions.update",
        "PUT",
        `${v3}/webhook-subscriptions/${encodeURIComponent(id)}`,
        { target_url: url },
      ).pipe(Effect.asVoid),
    unsubscribe: (id: string) =>
      send(
        "webhook-subscriptions.delete",
        "DELETE",
        `${v3}/webhook-subscriptions/${encodeURIComponent(id)}`,
      ).pipe(Effect.asVoid),
    chats: (line: string) =>
      read(
        "chats",
        ChatsSchema,
        "GET",
        `${v3}/chats?from=${encodeURIComponent(line)}&limit=100`,
      ).pipe(Effect.map(({ chats }) => chats)),
    messages: (chatId: string) =>
      read(
        "chats.messages",
        MessagesSchema,
        "GET",
        `${v3}/chats/${encodeURIComponent(chatId)}/messages?limit=50`,
      ).pipe(Effect.map(({ messages }) => messages)),
    message: (input: {
      readonly chatId: string
      readonly parts: ReadonlyArray<LinqOutboundPart>
      readonly idempotencyKey: string
      readonly replyTo?: string | undefined
    }) =>
      read(
        "chats.messages.send",
        SentSchema,
        "POST",
        `${v3}/chats/${encodeURIComponent(input.chatId)}/messages`,
        {
          message: {
            parts: input.parts,
            idempotency_key: input.idempotencyKey,
            ...(input.replyTo === undefined
              ? {}
              : { reply_to: { message_id: input.replyTo } }),
          },
        },
      ).pipe(Effect.map(({ message }) => message.id)),
    attach: (input: {
      readonly filename: string
      readonly contentType: string
      readonly bytes: Uint8Array<ArrayBuffer>
    }) =>
      read(
        "attachments.create",
        AttachmentSchema,
        "POST",
        `${v3}/attachments`,
        {
          filename: input.filename,
          content_type: input.contentType,
          size_bytes: input.bytes.byteLength,
        },
      ).pipe(
        Effect.flatMap((created) =>
          Effect.tryPromise({
            try: async () => {
              const response = await fetch(created.upload_url, {
                method: "PUT",
                headers: created.required_headers,
                body: input.bytes,
                signal: AbortSignal.timeout(FILE_DEADLINE_MS),
              })
              if (!response.ok)
                throw new Error(
                  `Linq's upload answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
                )
              return created.attachment_id
            },
            catch: (cause) =>
              new LinqApiError({
                operation: "attachments.upload",
                status: null,
                message: unreachedText(
                  "attachments.upload",
                  cause,
                  FILE_DEADLINE_MS,
                ),
              }),
          }),
        ),
      ),
    react: (
      messageId: string,
      type: LinqReaction,
      operation: "add" | "remove",
    ) =>
      send(
        "messages.reactions",
        "POST",
        `${v3}/messages/${encodeURIComponent(messageId)}/reactions`,
        { operation, type },
      ).pipe(Effect.asVoid),
    typing: (chatId: string, on: boolean) =>
      send(
        "chats.typing",
        on ? "POST" : "DELETE",
        `${v3}/chats/${encodeURIComponent(chatId)}/typing`,
      ).pipe(Effect.asVoid),
    read: (chatId: string) =>
      send(
        "chats.read",
        "POST",
        `${v3}/chats/${encodeURIComponent(chatId)}/read`,
      ).pipe(Effect.asVoid),
    download: (url: string) =>
      Effect.tryPromise({
        try: async () => {
          if (!URL.canParse(url)) throw new Error("Linq's file URL is invalid.")
          const parsed = new URL(url)
          const allowedLocalOrigins = new Set(
            [
              input.addresses.api,
              input.addresses.backend,
              input.addresses.relay,
            ]
              .filter((candidate) => URL.canParse(candidate))
              .map((candidate) => new URL(candidate).origin),
          )
          if (
            parsed.protocol !== "https:" &&
            !allowedLocalOrigins.has(parsed.origin)
          ) {
            throw new Error("Linq's file URL must use HTTPS.")
          }
          const response = await fetch(url, {
            redirect: "manual",
            signal: AbortSignal.timeout(FILE_DEADLINE_MS),
          })
          if (!response.ok)
            throw new Error(`Linq's file answered ${response.status}.`)
          const maxBytes = 64 * 1024 * 1024
          const contentLength = Number(response.headers.get("content-length"))
          if (Number.isFinite(contentLength) && contentLength > maxBytes) {
            throw new Error("Linq's file exceeds the 64 MiB limit.")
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
              if (total > maxBytes) {
                await reader.cancel()
                throw new Error("Linq's file exceeds the 64 MiB limit.")
              }
              chunks.push(value)
            }
          } finally {
            reader.releaseLock()
          }
          const bytes = new Uint8Array(total)
          let offset = 0
          for (const chunk of chunks) {
            bytes.set(chunk, offset)
            offset += chunk.byteLength
          }
          return bytes
        },
        catch: (cause) =>
          new LinqApiError({
            operation: "media",
            status: null,
            message: unreachedText("media", cause, FILE_DEADLINE_MS),
          }),
      }),
  }
}

export type LinqApi = ReturnType<typeof makeLinqApi>
