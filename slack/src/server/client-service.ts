import {
  Effect,
  Context as EffectContext,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect"
import type {
  OuterSocketChannelReceiveEnd,
  OuterSocketChannelReceiveWindow,
} from "@outer/sdk/apps"
import { type SlackBotConfig, SlackServerConfig } from "#slack/server/config"
import {
  makeSlackWebApi,
  SlackApiError,
  type SlackWebApi,
} from "#slack/server/web-api"

const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const NAME_CACHE_TTL_MS = 10 * 60 * 1000

const AuthTestSchema = Schema.Struct({
  user_id: Schema.String,
  team_id: Schema.String,
  bot_id: Schema.optional(Schema.String),
})

const ConnectionsOpenSchema = Schema.Struct({ url: Schema.String })

const BotsInfoSchema = Schema.Struct({
  bot: Schema.Struct({ app_id: Schema.optional(Schema.String) }),
})

const HelloSchema = Schema.Struct({
  type: Schema.Literal("hello"),
  connection_info: Schema.optional(
    Schema.Struct({ app_id: Schema.optional(Schema.String) }),
  ),
})
const decodeHello = Schema.decodeUnknownOption(
  Schema.fromJsonString(HelloSchema),
)

const UsersInfoSchema = Schema.Struct({
  user: Schema.Struct({
    id: Schema.String,
    name: Schema.optional(Schema.String),
    real_name: Schema.optional(Schema.String),
    profile: Schema.optional(
      Schema.Struct({ display_name: Schema.optional(Schema.String) }),
    ),
  }),
})

const ConversationsInfoSchema = Schema.Struct({
  channel: Schema.Struct({
    id: Schema.String,
    name: Schema.optional(Schema.String),
    is_im: Schema.optional(Schema.Boolean),
    is_mpim: Schema.optional(Schema.Boolean),
    is_private: Schema.optional(Schema.Boolean),
    user: Schema.optional(Schema.String),
  }),
})
export type SlackConversationInfo = Schema.Schema.Type<
  typeof ConversationsInfoSchema
>["channel"]

const SocketEnvelopeSchema = Schema.Struct({
  type: Schema.String,
  envelope_id: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Json),
  reason: Schema.optional(Schema.String),
})
const decodeSocketEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(SocketEnvelopeSchema),
)

const EventsApiPayloadSchema = Schema.Struct({
  type: Schema.Literal("event_callback"),
  team_id: Schema.optional(Schema.String),
  event_id: Schema.optional(Schema.String),
  event: Schema.Unknown,
})
const decodeEventsApiPayload = Schema.decodeUnknownOption(
  EventsApiPayloadSchema,
)

export type SlackSocketEvent = {
  readonly teamId: string | undefined
  readonly eventId: string | undefined
  readonly event: unknown
}

type SocketHandler<A> = (value: A) => void

function helloAppId(data: string): Option.Option<string | undefined> {
  return Option.map(decodeHello(data), (hello) => hello.connection_info?.app_id)
}

const MAX_NAME_CACHE_ENTRIES = 512

function cached<A>(
  entries: Map<string, { readonly value: A; readonly at: number }>,
  key: string,
  load: Effect.Effect<A, SlackApiError>,
): Effect.Effect<A, SlackApiError> {
  return Effect.gen(function* () {
    const now = Date.now()
    const held = entries.get(key)
    if (held && now - held.at < NAME_CACHE_TTL_MS) return held.value
    const value = yield* load
    entries.set(key, { value, at: Date.now() })
    if (entries.size > MAX_NAME_CACHE_ENTRIES) {
      const cutoff = Date.now() - NAME_CACHE_TTL_MS
      for (const [k, v] of entries) {
        if (v.at <= cutoff) entries.delete(k)
      }
      while (entries.size > MAX_NAME_CACHE_ENTRIES) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
    }
    return value
  })
}

export interface SlackBot {
  readonly spaceId: string
  readonly spaceSlug: string
  readonly spaceName: string
  readonly botToken: string
  readonly api: SlackWebApi
  readonly botUserId: string
  readonly teamId: string
  readonly onEvent: (handler: SocketHandler<SlackSocketEvent>) => void
  readonly onInteractive: (handler: SocketHandler<Schema.Json>) => void
  readonly receive: (
    window: OuterSocketChannelReceiveWindow,
  ) => Promise<OuterSocketChannelReceiveEnd>
  readonly userName: (userId: string) => Effect.Effect<string, SlackApiError>
  readonly conversation: (
    channelId: string,
  ) => Effect.Effect<SlackConversationInfo, SlackApiError>
  readonly onLog: (
    handler: (level: "info" | "warning" | "error", data: string) => void,
  ) => void
}

interface SlackClientServiceApi {
  readonly bots: ReadonlyArray<SlackBot>
  readonly byUserId: (botUserId: string) => SlackBot | undefined
  readonly bySpaceSlug: (spaceSlug: string) => SlackBot | undefined
}

function makeSlackBot(config: SlackBotConfig) {
  return Effect.gen(function* () {
    const api = makeSlackWebApi({
      apiUrl: config.apiUrl,
      botToken: config.botToken,
    })
    const identity = yield* api.call("auth.test", {}, AuthTestSchema)
    if (identity.bot_id === undefined)
      return yield* Effect.fail(
        new SlackApiError({
          method: "auth.test",
          code: "not_a_bot_token",
          message:
            "The Bot Token is a person's token, not the app's bot token, so the bot would take that person's messages for its own and ignore them. Paste the Bot User OAuth Token (xoxb-…) from the app's OAuth & Permissions page.",
        }),
      )
    const botAppId = yield* api
      .call("bots.info", { bot: identity.bot_id }, BotsInfoSchema)
      .pipe(
        Effect.map(({ bot }) => bot.app_id),
        Effect.orElseSucceed(() => undefined),
      )
    const eventHandlers = new Set<SocketHandler<SlackSocketEvent>>()
    const interactiveHandlers = new Set<SocketHandler<Schema.Json>>()
    const logHandlers = new Set<
      (level: "info" | "warning" | "error", data: string) => void
    >()
    const userNames = new Map<string, { value: string; at: number }>()
    const conversations = new Map<
      string,
      { value: SlackConversationInfo; at: number }
    >()
    let socket: WebSocket | null = null
    let connecting: WebSocket | null = null
    let cancelDelay: (() => void) | null = null
    let closing = false
    let receivedInWindow = 0
    let receiving: {
      readonly stop: () => void
      readonly done: Promise<OuterSocketChannelReceiveEnd>
    } | null = null

    const log = (level: "info" | "warning" | "error", data: string) => {
      for (const handler of logHandlers) handler(level, data)
    }

    const dispatch = (raw: string, current: WebSocket) => {
      const envelope = decodeSocketEnvelope(raw)
      if (envelope._tag === "None") return
      const { type, envelope_id: envelopeId, payload } = envelope.value
      if (envelopeId) current.send(JSON.stringify({ envelope_id: envelopeId }))
      if (type === "disconnect") {
        log("info", `Slack asked to reconnect: ${envelope.value.reason ?? ""}`)
        current.close()
        return
      }
      if (type === "events_api") {
        const decoded = decodeEventsApiPayload(payload)
        if (decoded._tag === "None") return
        const event: SlackSocketEvent = {
          teamId: decoded.value.team_id,
          eventId: decoded.value.event_id,
          event: decoded.value.event,
        }
        receivedInWindow += 1
        for (const handler of eventHandlers) handler(event)
        return
      }
      if (type === "interactive" && payload !== undefined)
        for (const handler of interactiveHandlers) handler(payload)
    }

    const openOnce = async (stopped: () => boolean): Promise<WebSocket> => {
      const opened = await Effect.runPromise(
        api.call(
          "apps.connections.open",
          {},
          ConnectionsOpenSchema,
          config.appToken,
        ),
      )
      if (stopped()) throw new Error("Slack receive window stopped")
      return await new Promise<WebSocket>((resolve, reject) => {
        const next = new WebSocket(opened.url)
        connecting = next
        let ready = false
        let settled = false
        const finishReject = (cause: unknown) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (connecting === next) connecting = null
          reject(cause)
        }
        const finishResolve = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (connecting === next) connecting = null
          resolve(next)
        }
        const timer = setTimeout(() => {
          next.close()
          finishReject(new Error("Slack socket timed out before hello"))
        }, 15_000)
        next.addEventListener("message", (message) => {
          const data = Predicate.isString(message.data)
            ? message.data
            : new TextDecoder().decode(message.data)
          const hello = ready ? Option.none() : helloAppId(data)
          if (Option.isSome(hello)) {
            ready = true
            const socketAppId = hello.value
            if (
              botAppId !== undefined &&
              socketAppId !== undefined &&
              socketAppId !== botAppId
            ) {
              next.close()
              finishReject(
                new SlackApiError({
                  method: "apps.connections.open",
                  code: "app_mismatch",
                  message: `The App Token belongs to the Slack app ${socketAppId} but the Bot Token to ${botAppId}, so Slack sends this bot's messages to an app no one is listening for. Use the Bot Token and an App Token of the same Slack app.`,
                }),
              )
              return
            }
            if (stopped() || next.readyState !== WebSocket.OPEN) {
              next.close()
              finishReject(new Error("Slack socket closed before ready"))
              return
            }
            finishResolve()
            return
          }
          dispatch(data, next)
        })
        next.addEventListener("close", () => {
          if (!ready)
            finishReject(new Error("Slack socket closed before hello"))
        })
        next.addEventListener("error", () => {
          if (!ready)
            finishReject(new Error("Slack socket failed before hello"))
        })
      })
    }

    const abortableDelay = (ms: number, stopped: () => boolean) =>
      new Promise<void>((resolve) => {
        if (stopped()) {
          resolve()
          return
        }
        const done = () => {
          clearTimeout(timer)
          if (cancelDelay === done) cancelDelay = null
          resolve()
        }
        const timer = setTimeout(done, ms)
        cancelDelay = done
      })

    const receiveUntilStopped = async (
      window: OuterSocketChannelReceiveWindow,
      stopped: () => boolean,
    ): Promise<OuterSocketChannelReceiveEnd> => {
      receivedInWindow = 0
      for (let attempt = 0; !stopped(); attempt += 1) {
        try {
          const current = await openOnce(stopped)
          if (stopped() || current.readyState !== WebSocket.OPEN) {
            current.close()
            if (stopped()) break
            continue
          }
          socket = current
          attempt = 0
          log("info", "Slack socket connected")
          await new Promise<void>((resolve) => {
            if (current.readyState !== WebSocket.OPEN) {
              resolve()
              return
            }
            current.addEventListener("close", () => resolve(), { once: true })
          })
          socket = null
        } catch (cause) {
          if (cause instanceof SlackApiError && cause.code === "app_mismatch")
            return {
              outcome: "failed",
              received: receivedInWindow,
              message: cause.message,
            }
          log(
            "warning",
            `Slack socket could not connect: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
          )
        }
        if (stopped()) break
        await abortableDelay(
          Math.min(
            RECONNECT_BASE_DELAY_MS * 2 ** attempt,
            RECONNECT_MAX_DELAY_MS,
          ),
          stopped,
        )
      }
      return {
        outcome: window.signal.aborted ? "stopped" : "elapsed",
        received: receivedInWindow,
      }
    }

    const receive = async (
      window: OuterSocketChannelReceiveWindow,
    ): Promise<OuterSocketChannelReceiveEnd> => {
      if (receiving !== null) {
        receiving.stop()
        await receiving.done.catch(() => undefined)
      }
      let ended = false
      const stop = () => {
        ended = true
        connecting?.close()
        connecting = null
        socket?.close()
        cancelDelay?.()
      }
      const timer = setTimeout(stop, window.windowMs)
      window.signal.addEventListener("abort", stop, { once: true })
      const done = receiveUntilStopped(
        window,
        () => ended || closing || window.signal.aborted,
      )
      const current = { stop, done }
      receiving = current
      try {
        return await done
      } finally {
        clearTimeout(timer)
        window.signal.removeEventListener("abort", stop)
        if (receiving === current) receiving = null
      }
    }

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closing = true
        connecting?.close()
        connecting = null
        socket?.close()
        cancelDelay?.()
        socket = null
      }),
    )

    const bot: SlackBot = {
      spaceId: config.spaceId,
      spaceSlug: config.spaceSlug,
      spaceName: config.spaceName,
      botToken: config.botToken,
      api,
      botUserId: identity.user_id,
      teamId: identity.team_id,
      onEvent: (handler) => {
        eventHandlers.add(handler)
      },
      onInteractive: (handler) => {
        interactiveHandlers.add(handler)
      },
      onLog: (handler) => {
        logHandlers.add(handler)
      },
      receive,
      userName: (userId) =>
        cached(
          userNames,
          userId,
          api
            .call("users.info", { user: userId }, UsersInfoSchema)
            .pipe(
              Effect.map(
                ({ user }) =>
                  user.profile?.display_name?.trim() ||
                  user.real_name?.trim() ||
                  user.name?.trim() ||
                  user.id,
              ),
            ),
        ),
      conversation: (channelId) =>
        cached(
          conversations,
          channelId,
          api
            .call(
              "conversations.info",
              { channel: channelId },
              ConversationsInfoSchema,
            )
            .pipe(Effect.map(({ channel }) => channel)),
        ),
    }
    return bot
  })
}

export class SlackClientService extends EffectContext.Service<
  SlackClientService,
  SlackClientServiceApi
>()("@outer/plugin-slack/SlackClientService") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* SlackServerConfig
      const bots: Array<SlackBot> = []
      for (const botConfig of config.bots) {
        const made = yield* makeSlackBot(botConfig).pipe(Effect.result)
        if (made._tag === "Success") bots.push(made.success)
        else
          process.stderr.write(
            `Slack bot for Space ${botConfig.spaceSlug} did not start: ${made.failure.message}\n`,
          )
      }
      return SlackClientService.of({
        bots,
        byUserId: (botUserId) =>
          bots.find((bot) => bot.botUserId === botUserId),
        bySpaceSlug: (spaceSlug) =>
          bots.find((bot) => bot.spaceSlug === spaceSlug),
      })
    }),
  )
}
