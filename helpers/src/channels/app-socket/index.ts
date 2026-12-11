import {
  OuterApp,
  type OuterAppSocket,
  type OuterBoundaryValue,
  type OuterSocketChannelInboundInput,
  type OuterSocketChannelReceiver,
  type OuterSocketClosed,
  type OuterSocketOutboundDraft,
  type OuterSocketOutboundMessage,
  type OuterSocketOutboundTyping,
  type OuterToolDefinition,
  type OuterToolHandler,
} from "@outer/sdk"
import {
  MANAGED_CHANNEL_SENT_OUTBOUND_ENV,
  makeManagedChannelSentOutboundStore,
} from "@outer/plugin-helpers/channels/sent-outbound"
import * as BunServices from "@outer/utils/bun-services"
import { Effect, Option, Predicate, Schema } from "effect"

export type ManagedChannelInboundWindow = {
  readonly count: number
  readonly windowMs: number
}

export type ManagedChannelInboundLimits = {
  readonly perSender: ManagedChannelInboundWindow
  readonly perChat: ManagedChannelInboundWindow
  readonly breakerCooldownMs: number
  readonly backlogMs: number
}

export const DEFAULT_MANAGED_CHANNEL_INBOUND_LIMITS: ManagedChannelInboundLimits =
  {
    perSender: { count: 20, windowMs: 60_000 },
    perChat: { count: 60, windowMs: 60_000 },
    breakerCooldownMs: 300_000,
    backlogMs: 900_000,
  }

export type ManagedChannelInboundHold =
  | "repeat"
  | "backlog"
  | "sender_rate_limited"
  | "chat_breaker_open"

export type ManagedChannelInboundDecision =
  | { readonly kind: "admit"; readonly release: VoidFunction }
  | {
      readonly kind: "hold"
      readonly reason: ManagedChannelInboundHold
      readonly announce: boolean
    }

type Arrival = {
  readonly chat: string
  readonly sender: string
  readonly messageId: string
  readonly revisionId: string
  readonly sentAt: number
}

function recent(times: ReadonlyArray<number>, now: number, windowMs: number) {
  return times.filter((at) => now - at < windowMs)
}

function withoutOne(
  times: Map<string, Array<number>>,
  key: string,
  at: number,
) {
  const kept = times.get(key)
  if (kept === undefined) return
  const index = kept.lastIndexOf(at)
  if (index === -1) return
  times.set(key, kept.toSpliced(index, 1))
}

export function makeManagedChannelInboundGate(
  limits: ManagedChannelInboundLimits,
) {
  const senders = new Map<string, Array<number>>()
  const chats = new Map<string, Array<number>>()
  const openUntil = new Map<string, number>()
  const announcedSenders = new Set<string>()
  const seen = new Map<string, number>()
  const memoryMs = Math.max(
    limits.perSender.windowMs,
    limits.perChat.windowMs,
    limits.backlogMs,
  )

  const MAX_TRACKED_SEEN = 10_000
  const MAX_TRACKED_ENTITIES = 4_096
  const forget = (now: number) => {
    for (const [key, at] of seen) {
      if (now - at >= memoryMs) seen.delete(key)
      else break
    }
    while (seen.size > MAX_TRACKED_SEEN) {
      const oldest = seen.keys().next().value
      if (oldest === undefined) break
      seen.delete(oldest)
    }
    if (openUntil.size > 0) {
      for (const [chat, until] of openUntil)
        if (now >= until) openUntil.delete(chat)
    }
    if (chats.size > MAX_TRACKED_ENTITIES) {
      for (const [chat, times] of chats) {
        const kept = recent(times, now, limits.perChat.windowMs)
        if (kept.length === 0) chats.delete(chat)
        else chats.set(chat, kept)
      }
    }
    if (senders.size > MAX_TRACKED_ENTITIES) {
      for (const [senderKey, times] of senders) {
        const kept = recent(times, now, limits.perSender.windowMs)
        if (kept.length === 0) {
          senders.delete(senderKey)
          announcedSenders.delete(senderKey)
        } else {
          senders.set(senderKey, kept)
        }
      }
    }
  }

  return (arrival: Arrival, now: number): ManagedChannelInboundDecision => {
    forget(now)
    const identity = `${arrival.chat}\u0000${arrival.messageId}\u0000${arrival.revisionId}`
    if (seen.has(identity))
      return { kind: "hold", reason: "repeat", announce: false }
    if (
      Number.isFinite(arrival.sentAt) &&
      now - arrival.sentAt > limits.backlogMs
    )
      return { kind: "hold", reason: "backlog", announce: false }
    seen.set(identity, now)
    const open = openUntil.get(arrival.chat)
    if (open !== undefined && now < open)
      return { kind: "hold", reason: "chat_breaker_open", announce: false }
    if (open !== undefined) {
      openUntil.delete(arrival.chat)
      chats.delete(arrival.chat)
    }
    const chatTimes = [
      ...recent(chats.get(arrival.chat) ?? [], now, limits.perChat.windowMs),
      now,
    ]
    chats.set(arrival.chat, chatTimes)
    if (chatTimes.length > limits.perChat.count) {
      openUntil.set(arrival.chat, now + limits.breakerCooldownMs)
      return { kind: "hold", reason: "chat_breaker_open", announce: true }
    }
    const sender = `${arrival.chat}\u0000${arrival.sender}`
    const senderTimes = recent(
      senders.get(sender) ?? [],
      now,
      limits.perSender.windowMs,
    )
    if (senderTimes.length >= limits.perSender.count) {
      senders.set(sender, senderTimes)
      const announce = !announcedSenders.has(sender)
      announcedSenders.add(sender)
      return { kind: "hold", reason: "sender_rate_limited", announce }
    }
    announcedSenders.delete(sender)
    senders.set(sender, [...senderTimes, now])
    return {
      kind: "admit",
      release: () => {
        if (seen.get(identity) === now) seen.delete(identity)
        withoutOne(chats, arrival.chat, now)
        withoutOne(senders, sender, now)
      },
    }
  }
}

type AppSocketBoundaryValue = Schema.Schema.Type<typeof Schema.Unknown>

type ChannelRegistrationInput = Parameters<
  OuterAppSocket["channels"]["register"]
>[0]
type InteractionReplyInput = Parameters<
  OuterAppSocket["interactions"]["reply"]
>[0]
type InteractionResolvedInput = Parameters<
  OuterAppSocket["interactions"]["onResolved"]
>[0] extends (resolution: infer Resolution) => AppSocketBoundaryValue
  ? Resolution
  : never
type InteractionRequestInput = Parameters<
  OuterAppSocket["interactions"]["onRequest"]
>[0] extends (request: infer Request) => AppSocketBoundaryValue
  ? Request
  : never
export type ManagedChannelAppSocketSubmitResult = Awaited<
  ReturnType<OuterAppSocket["channels"]["submitInbound"]>
>
export type ManagedChannelOuterAppSocket = {
  readonly connection: Pick<OuterAppSocket["connection"], "id">
  readonly close: OuterAppSocket["close"]
  readonly channels: Pick<
    OuterAppSocket["channels"],
    | "register"
    | "onOutbound"
    | "onTyping"
    | "onDraft"
    | "ack"
    | "submitInbound"
    | "onReceive"
  >
  readonly interactions: Pick<
    OuterAppSocket["interactions"],
    "onRequest" | "onResolved" | "reply"
  >
  readonly tools: Pick<OuterAppSocket["tools"], "serve">
}
export type ManagedChannelOuterApp = {
  readonly credential: {
    readonly current: () => Promise<{ readonly token?: string } | null>
  }
  readonly pair: (
    options: Parameters<ReturnType<typeof OuterApp.make>["pair"]>[0],
  ) => Promise<AppSocketBoundaryValue>
  readonly connect: (options?: {
    readonly onClose?: (closed: OuterSocketClosed) => void
  }) => Promise<ManagedChannelOuterAppSocket>
  readonly dispose: () => Promise<void>
}
export type ManagedOuterAppFactory = (
  options: Parameters<typeof OuterApp.make>[0],
) => ManagedChannelOuterApp

export type ManagedChannelAppSocketInboundInput = Omit<
  OuterSocketChannelInboundInput,
  "channelId"
>
export type ManagedChannelOutboundDelivered = {
  readonly platformMessageId?: string
}
export type ManagedChannelAppSocketOutboundMessageHandler = (
  message: OuterSocketOutboundMessage,
) =>
  | Promise<ManagedChannelOutboundDelivered | void>
  | ManagedChannelOutboundDelivered
  | void
export type ManagedChannelAppSocketInteractionRequestHandler = (
  request: InteractionRequestInput,
) => Promise<void> | void
export type ManagedChannelAppSocketInteractionResolvedHandler = (
  resolution: InteractionResolvedInput,
) => Promise<void> | void
export type ManagedChannelAppSocketTypingIndicatorHandler = (
  typing: OuterSocketOutboundTyping,
) => Promise<void> | void
export type ManagedChannelAppSocketOutboundDraftHandler = (
  draft: OuterSocketOutboundDraft,
) => Promise<void> | void
export type ManagedChannelAppSocketToolProviderRegistration = {
  providerId: string
  displayName?: string
  tools: OuterToolDefinition[]
  handlers: Record<string, OuterToolHandler>
}
export function toolArgumentText(value: OuterBoundaryValue): string {
  if (Predicate.isString(value)) return value
  return value ? JSON.stringify(value) : ""
}
export type ManagedChannelAppSocketLogLevel = "info" | "warning" | "error"
export type ManagedChannelInboundHeld = {
  readonly held: ManagedChannelInboundHold
}
export interface ManagedChannelAppSocketServiceApi<SubmitResult = unknown> {
  readonly connectChannel: () => Effect.Effect<void, Error>
  readonly close: () => Effect.Effect<void>
  readonly submitInboundMessage: (
    input: ManagedChannelAppSocketInboundInput,
  ) => Effect.Effect<SubmitResult | ManagedChannelInboundHeld, Error>
  readonly onOutboundMessage: (
    handler: ManagedChannelAppSocketOutboundMessageHandler,
  ) => VoidFunction
  readonly onTypingIndicator: (
    handler: ManagedChannelAppSocketTypingIndicatorHandler,
  ) => VoidFunction
  readonly onOutboundDraft: (
    handler: ManagedChannelAppSocketOutboundDraftHandler,
  ) => VoidFunction
  readonly serveTools: (
    input: ManagedChannelAppSocketToolProviderRegistration,
  ) => Effect.Effect<void, Error>
  readonly replyToInteraction: (
    input: InteractionReplyInput,
  ) => Effect.Effect<void, Error>
  readonly onInteractionRequest: (
    handler: ManagedChannelAppSocketInteractionRequestHandler,
  ) => VoidFunction
  readonly onInteractionResolved: (
    handler: ManagedChannelAppSocketInteractionResolvedHandler,
  ) => VoidFunction
  readonly onReceive: (receiver: OuterSocketChannelReceiver) => VoidFunction
  readonly log: (
    level: ManagedChannelAppSocketLogLevel,
    data: string,
  ) => Effect.Effect<void>
}

export interface ManagedChannelAppSocketServiceConfig<SubmitResult = unknown> {
  readonly appId: string
  readonly appName: string
  readonly channel: ChannelRegistrationInput & { readonly channelId: string }
  readonly mapSubmitResult: (
    result: ManagedChannelAppSocketSubmitResult,
  ) => SubmitResult
  readonly makeApp?: ManagedOuterAppFactory | undefined
  readonly retryLogLabel?: string
  readonly logRetryableConnectError?: boolean
  readonly connectLogMessage?: (input: {
    readonly appId: string
    readonly gateway: string | undefined
    readonly credential: "present" | "missing"
    readonly connectionId: "present" | "missing"
  }) => string | null | undefined
  readonly pairing?: {
    readonly enabled?: boolean
    readonly code?: string
  }
  readonly log?: (level: ManagedChannelAppSocketLogLevel, data: string) => void
  readonly inboundLimits?: ManagedChannelInboundLimits | undefined
}

const CONNECT_RETRY_DELAY_MS = 1_000

const RECONNECT_BACKOFF_FIRST_MS = 1_000

const RECONNECT_BACKOFF_MOST_MS = 30_000

const CONNECTION_STEADY_MS = 30_000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause))
}

function causeChain(error: Error): string {
  const cause = error.cause
  return Predicate.isError(cause)
    ? `${error.message}: ${causeChain(cause)}`
    : error.message
}

function errorCauseCode(error: Error): string | null {
  const cause = error.cause
  if (
    !Predicate.isObject(cause) ||
    !("code" in cause) ||
    !Predicate.isString(cause.code)
  ) {
    return null
  }
  return cause.code
}

export function isRetryableManagedChannelAppSocketConnectError(
  error: Error,
): boolean {
  const causeCode = errorCauseCode(error)
  return (
    /closed before it was ready/i.test(error.message) ||
    /runtime_unavailable/.test(causeChain(error)) ||
    /fetch failed/i.test(error.message) ||
    causeCode === "ECONNREFUSED" ||
    causeCode === "ECONNRESET" ||
    causeCode === "EPIPE"
  )
}

const ShownRequestSchema = Schema.Struct({
  requestId: Schema.String,
  chatJid: Schema.optional(Schema.String),
})

function shownRequestKey(request: unknown) {
  const shown = Schema.decodeUnknownOption(ShownRequestSchema)(request)
  return shown._tag === "Some"
    ? `${shown.value.requestId}\u0000${shown.value.chatJid ?? ""}`
    : undefined
}

function presence(value: string | undefined): "present" | "missing" {
  return value?.trim() ? "present" : "missing"
}

function closedText(closed: OuterSocketClosed): string {
  const by = closed.closedBy === "this_end" ? "by this app" : "by Outer's end"
  const code = closed.code === null ? "no code" : `code ${closed.code}`
  const reason = closed.reason.length > 0 ? `, "${closed.reason}"` : ""
  const goaway =
    closed.goaway === null
      ? ""
      : `, after Outer said ${closed.goaway.code}: ${closed.goaway.message}`
  return `${by}, ${code}${reason}${goaway}`
}

function isManagedAppRuntime(): boolean {
  return process.env.OUTER_MANAGED_APP?.trim() === "1"
}

function defaultLog(level: ManagedChannelAppSocketLogLevel, data: string) {
  console[level === "warning" ? "warn" : level](data)
}

export function createManagedChannelAppSocketService<SubmitResult = unknown>(
  config: ManagedChannelAppSocketServiceConfig<SubmitResult>,
): ManagedChannelAppSocketServiceApi<SubmitResult> {
  const outboundHandlers =
    new Set<ManagedChannelAppSocketOutboundMessageHandler>()
  const typingHandlers =
    new Set<ManagedChannelAppSocketTypingIndicatorHandler>()
  const draftHandlers = new Set<ManagedChannelAppSocketOutboundDraftHandler>()
  const interactionRequestHandlers =
    new Set<ManagedChannelAppSocketInteractionRequestHandler>()
  const interactionResolvedHandlers =
    new Set<ManagedChannelAppSocketInteractionResolvedHandler>()
  const shownRequests = new Set<string>()
  let receiver: OuterSocketChannelReceiver | null = null
  const toolProviders = new Map<
    string,
    ManagedChannelAppSocketToolProviderRegistration
  >()
  const log = config.log ?? defaultLog
  const inboundGate = makeManagedChannelInboundGate(
    config.inboundLimits ?? DEFAULT_MANAGED_CHANNEL_INBOUND_LIMITS,
  )
  const sentOutbound = Effect.runPromise(
    makeManagedChannelSentOutboundStore(
      process.env[MANAGED_CHANNEL_SENT_OUTBOUND_ENV]?.trim() || undefined,
    ).pipe(Effect.provide(BunServices.layer)),
  )
  const deliveries = new Map<string, Promise<ManagedChannelOutboundDelivered>>()
  let outer: ManagedChannelOuterApp | null = null
  let socket: ManagedChannelOuterAppSocket | null = null
  let connectingPromise: Promise<void> | null = null
  let unsubscribeOutbound: VoidFunction | null = null
  let unsubscribeTyping: VoidFunction | null = null
  let unsubscribeDrafts: VoidFunction | null = null
  let unsubscribeInteractionRequests: VoidFunction | null = null
  let unsubscribeInteractionResolved: VoidFunction | null = null
  let closing = false
  const MAX_SHOWN_REQUESTS = 4_096
  let lastRetryableConnectMessage: string | null = null
  const shouldPairWhenMissingCredential = () =>
    config.pairing?.enabled ?? !isManagedAppRuntime()

  const sendToPlatform = async (
    message: OuterSocketOutboundMessage,
  ): Promise<ManagedChannelOutboundDelivered> => {
    const store = await sentOutbound
    const sent = await Effect.runPromise(store.sent(message.id))
    if (Option.isSome(sent)) {
      log(
        "info",
        `${config.retryLogLabel ?? config.appName} already sent message ${message.id} to its platform, so it is acknowledged again and not sent twice.`,
      )
      return sent.value
    }
    let platformMessageId: string | undefined
    for (const handler of outboundHandlers) {
      const delivered = await handler(message)
      platformMessageId ??= delivered?.platformMessageId
    }
    const delivered =
      platformMessageId === undefined ? {} : { platformMessageId }
    await Effect.runPromise(
      store
        .remember(message.id, delivered)
        .pipe(
          Effect.catch((cause) =>
            Effect.sync(() =>
              log(
                "warning",
                `${config.retryLogLabel ?? config.appName} sent message ${message.id} but could not record that it did, so it may be sent again if Outer offers it again after a restart: ${String(cause)}`,
              ),
            ),
          ),
        ),
    )
    return delivered
  }

  const deliverOutbound = (message: OuterSocketOutboundMessage) => {
    const running = deliveries.get(message.id)
    if (running !== undefined) return running
    const delivery = sendToPlatform(message).finally(() => {
      deliveries.delete(message.id)
    })
    deliveries.set(message.id, delivery)
    return delivery
  }

  const disposeOuter = async () => {
    await outer?.dispose()
    outer = null
  }

  const connectOnce = async () => {
    if (socket || closing) return
    const appId = process.env.OUTER_APP_ID?.trim() || config.appId
    const gateway = process.env.OUTER_GATEWAY_URL
    const makeApp: ManagedOuterAppFactory =
      config.makeApp ?? ((options) => OuterApp.make(options))
    const app = makeApp({
      app: {
        id: appId,
        name: config.appName,
      },
      gateway,
      scopes: [
        "channels.register",
        "channels.inbound.submit",
        "channels.outbound.subscribe",
        "interactions.reply",
        "tools.provide",
      ],
    })
    let connectedSocket: ManagedChannelOuterAppSocket | null = null
    try {
      if (!(await app.credential.current())?.token) {
        if (closing) return
        if (!shouldPairWhenMissingCredential()) {
          throw new Error("Managed Outer app is missing runtime credential")
        }
        const code =
          config.pairing?.code?.trim() || process.env.OUTER_PAIRING_CODE?.trim()
        if (!code)
          throw new Error(
            `${config.retryLogLabel ?? config.appName} needs a pairing code to connect: make one with Connect a device, Client, on a computer you're signed into, then set OUTER_PAIRING_CODE.`,
          )
        await app.pair({ code })
      }
      if (closing) return

      connectedSocket = await app.connect({
        onClose: (closed) => {
          if (socket === connectedSocket) void reconnectAfterClose(closed)
        },
      })
      if (closing) {
        connectedSocket.close()
        return
      }
      connectedSocket.channels.onReceive((window) =>
        receiver === null
          ? Promise.resolve({
              outcome: "failed" as const,
              received: 0,
              message: `${config.appName} is not ready to receive yet.`,
            })
          : receiver(window),
      )
      await connectedSocket.channels.register(config.channel)
      if (closing) {
        connectedSocket.close()
        return
      }
      const previousOuter = outer
      releaseSocket()
      outer = app
      socket = connectedSocket
      if (previousOuter && previousOuter !== app) {
        await previousOuter.dispose().catch(() => undefined)
      }
      shownRequests.clear()
      unsubscribeOutbound = connectedSocket.channels.onOutbound(
        async (message) => {
          const delivered = await deliverOutbound(message)
          await socket?.channels.ack(message.id, delivered.platformMessageId)
        },
      )
      unsubscribeTyping = connectedSocket.channels.onTyping(async (typing) => {
        for (const handler of typingHandlers) {
          await handler(typing)
        }
        await socket?.channels.ack(typing.id)
      })
      unsubscribeDrafts = connectedSocket.channels.onDraft(async (draft) => {
        for (const handler of draftHandlers) {
          await handler(draft)
        }
      })
      unsubscribeInteractionRequests = connectedSocket.interactions.onRequest(
        async (request) => {
          const key = shownRequestKey(request)
          if (key !== undefined && shownRequests.has(key)) return
          if (key !== undefined) {
            shownRequests.add(key)
            while (shownRequests.size > MAX_SHOWN_REQUESTS) {
              const oldest = shownRequests.values().next().value
              if (oldest === undefined) break
              shownRequests.delete(oldest)
            }
          }
          try {
            for (const handler of interactionRequestHandlers) {
              await handler(request)
            }
          } catch (cause) {
            if (key !== undefined) shownRequests.delete(key)
            throw cause
          }
        },
      )
      unsubscribeInteractionResolved = connectedSocket.interactions.onResolved(
        async (resolution) => {
          shownRequests.delete(
            `${resolution.requestId}\u0000${resolution.chatJid}`,
          )
          for (const handler of interactionResolvedHandlers) {
            await handler(resolution)
          }
        },
      )
      for (const provider of toolProviders.values()) {
        await connectedSocket.tools.serve(provider)
      }
      lastRetryableConnectMessage = null
      const credential = await app.credential.current()
      const connectLogMessage = config.connectLogMessage?.({
        appId,
        gateway,
        credential: credential?.token ? "present" : "missing",
        connectionId: presence(connectedSocket.connection.id),
      })
      if (connectLogMessage?.trim()) {
        log("info", connectLogMessage)
      }
    } catch (error) {
      if (socket === connectedSocket && connectedSocket !== null) {
        releaseSocket()
      }
      connectedSocket?.close()
      if (outer === app) outer = null
      await app.dispose().catch(() => undefined)
      throw error
    } finally {
      if (closing && outer !== app) {
        await app.dispose().catch(() => undefined)
      }
    }
  }

  const releaseSocket = () => {
    unsubscribeOutbound?.()
    unsubscribeOutbound = null
    unsubscribeTyping?.()
    unsubscribeTyping = null
    unsubscribeDrafts?.()
    unsubscribeDrafts = null
    unsubscribeInteractionRequests?.()
    unsubscribeInteractionRequests = null
    unsubscribeInteractionResolved?.()
    unsubscribeInteractionResolved = null
    socket = null
  }

  let connectedAt = 0
  let reconnectBackoffMs = 0
  const reconnectAfterClose = async (closed: OuterSocketClosed) => {
    if (closing) return
    releaseSocket()
    await disposeOuter()
    reconnectBackoffMs =
      Date.now() - connectedAt >= CONNECTION_STEADY_MS
        ? 0
        : Math.min(
            RECONNECT_BACKOFF_MOST_MS,
            reconnectBackoffMs === 0
              ? RECONNECT_BACKOFF_FIRST_MS
              : reconnectBackoffMs * 2,
          )
    log(
      "warning",
      `${config.retryLogLabel ?? config.appName} app socket closed (${closedText(closed)}); reconnecting${reconnectBackoffMs === 0 ? "" : ` in ${reconnectBackoffMs} ms`}.`,
    )
    if (reconnectBackoffMs > 0) await delay(reconnectBackoffMs)
    if (closing) return
    try {
      await connect()
    } catch (error) {
      log(
        "error",
        `${config.retryLogLabel ?? config.appName} app socket could not reconnect: ${causeChain(toError(error))}`,
      )
    }
  }

  const connect = async () => {
    if (socket || closing) return
    if (connectingPromise !== null) return connectingPromise
    const run = (async () => {
      while (true) {
        if (closing || socket) return
        try {
          await connectOnce()
          if (socket) connectedAt = Date.now()
          return
        } catch (error) {
          const normalizedError = toError(error)
          if (
            !isRetryableManagedChannelAppSocketConnectError(normalizedError)
          ) {
            throw normalizedError
          }
          if (
            config.logRetryableConnectError !== false &&
            lastRetryableConnectMessage !== normalizedError.message
          ) {
            lastRetryableConnectMessage = normalizedError.message
            log(
              "info",
              `${config.retryLogLabel ?? config.appName} app socket waiting for runtime readiness: ${normalizedError.message}`,
            )
          }
          await delay(CONNECT_RETRY_DELAY_MS)
        }
      }
    })().finally(() => {
      if (connectingPromise === run) connectingPromise = null
    })
    connectingPromise = run
    return run
  }

  return {
    connectChannel: () =>
      Effect.tryPromise({
        try: connect,
        catch: toError,
      }),
    close: () =>
      Effect.promise(async () => {
        closing = true
        const current = socket
        releaseSocket()
        current?.close()
        await disposeOuter()
      }),
    submitInboundMessage: (input) =>
      Effect.tryPromise({
        try: async (): Promise<SubmitResult | ManagedChannelInboundHeld> => {
          const decision = inboundGate(
            {
              chat: input.chatJid,
              sender: input.message.sender ?? "",
              messageId: input.message.id,
              revisionId: input.message.revisionId ?? "original",
              sentAt: Date.parse(input.message.timestamp),
            },
            Date.now(),
          )
          if (decision.kind === "hold") {
            if (decision.announce)
              log(
                "warning",
                decision.reason === "chat_breaker_open"
                  ? `${config.retryLogLabel ?? config.appName} chat ${input.chatJid} sent more than its inbound limit, so its messages are dropped until the breaker closes.`
                  : `${config.retryLogLabel ?? config.appName} sender ${input.message.sender ?? "unknown"} in chat ${input.chatJid} is over their inbound limit, so their messages are dropped until it passes.`,
              )
            return { held: decision.reason }
          }
          try {
            if (!socket) await connect()
            const connectedSocket = socket
            if (!connectedSocket) {
              throw new Error("Managed app socket did not connect")
            }
            const result = await connectedSocket.channels.submitInbound({
              channelId: config.channel.channelId,
              ...input,
            })
            return config.mapSubmitResult(result)
          } catch (error) {
            decision.release()
            throw error
          }
        },
        catch: toError,
      }),
    onOutboundMessage: (handler) => {
      outboundHandlers.add(handler)
      return () => {
        outboundHandlers.delete(handler)
      }
    },
    onTypingIndicator: (handler) => {
      typingHandlers.add(handler)
      return () => {
        typingHandlers.delete(handler)
      }
    },
    onOutboundDraft: (handler) => {
      draftHandlers.add(handler)
      return () => {
        draftHandlers.delete(handler)
      }
    },
    serveTools: (input) =>
      Effect.tryPromise({
        try: async () => {
          toolProviders.set(input.providerId, input)
          if (socket) {
            await socket.tools.serve(input)
          }
        },
        catch: toError,
      }).pipe(Effect.asVoid),
    replyToInteraction: (input) =>
      Effect.tryPromise({
        try: async () => {
          if (!socket) await connect()
          await socket?.interactions.reply(input)
        },
        catch: toError,
      }).pipe(Effect.asVoid),
    onInteractionRequest: (handler) => {
      interactionRequestHandlers.add(handler)
      return () => {
        interactionRequestHandlers.delete(handler)
      }
    },
    onInteractionResolved: (handler) => {
      interactionResolvedHandlers.add(handler)
      return () => {
        interactionResolvedHandlers.delete(handler)
      }
    },
    onReceive: (next) => {
      receiver = next
      return () => {
        if (receiver === next) receiver = null
      }
    },
    log: (level, data) =>
      Effect.sync(() => {
        log(level, data)
      }),
  }
}
