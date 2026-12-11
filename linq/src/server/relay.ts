import { Effect, Option, Predicate, Schema } from "effect"
import type { LinqAddresses } from "#linq/addresses"
import type { LinqApi, LinqSubscription } from "#linq/server/linq-api"

const CONNECT_TIMEOUT_MS = 10_000
const PING_EVERY_MS = 15_000
const QUIET_AFTER_MS = 45_000
const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const SIGNATURE_TOLERANCE_SECONDS = 300
const WEBHOOK_VERSION = "2026-02-03"

const InitSchema = Schema.Struct({ connectionId: Schema.String })
const FrameSchema = Schema.Struct({
  payload: Schema.String,
  headers: Schema.Struct({
    "webhook-id": Schema.String,
    "webhook-timestamp": Schema.String,
    "webhook-signature": Schema.String,
  }),
})

const decodeInit = Schema.decodeUnknownOption(Schema.fromJsonString(InitSchema))
const decodeFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(FrameSchema),
)

type RelayLog = (level: "info" | "warning" | "error", text: string) => void

export type LinqRelay = {
  readonly reconnect: () => void
  readonly stop: () => Promise<void>
}

type PingableSocket = WebSocket & {
  readonly ping: () => void
  readonly terminate: () => void
}

function pingable(socket: WebSocket): socket is PingableSocket {
  return (
    Predicate.hasProperty(socket, "ping") &&
    Predicate.isFunction(socket.ping) &&
    Predicate.hasProperty(socket, "terminate") &&
    Predicate.isFunction(socket.terminate)
  )
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function secretBytes(secret: string): Uint8Array<ArrayBuffer> {
  const raw = secret.startsWith("whsec_") ? secret.slice(6) : secret
  const decoded = Buffer.from(raw, /[-_]/u.test(raw) ? "base64url" : "base64")
  const bytes = new Uint8Array(new ArrayBuffer(decoded.byteLength))
  bytes.set(decoded)
  return bytes
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index += 1)
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0)
  return difference === 0
}

async function signed(input: {
  readonly secret: string
  readonly id: string
  readonly timestamp: string
  readonly payload: string
  readonly signatures: string
}): Promise<boolean> {
  const age = Math.abs(Date.now() / 1000 - Number(input.timestamp))
  if (!/^\d+$/u.test(input.timestamp) || age > SIGNATURE_TOLERANCE_SECONDS)
    return false
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes(input.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const expected = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(
        `${input.id}.${input.timestamp}.${input.payload}`,
      ),
    ),
  )
  return input.signatures
    .split(" ")
    .some(
      (signature) =>
        signature.startsWith("v1,") &&
        sameBytes(
          new Uint8Array(Buffer.from(signature.slice(3), "base64")),
          expected,
        ),
    )
}

function relayTarget(input: {
  readonly addresses: LinqAddresses
  readonly connectionId: string
  readonly tag: string
}): string {
  const target = new URL(
    `${input.addresses.relay}/relay/${encodeURIComponent(input.connectionId)}`,
  )
  target.searchParams.set("format", "signed")
  target.searchParams.set("version", WEBHOOK_VERSION)
  target.searchParams.set("outer", input.tag)
  return target.toString()
}

function ownedBy(subscription: LinqSubscription, tag: string): boolean {
  return (
    URL.canParse(subscription.target_url) &&
    new URL(subscription.target_url).searchParams.get("outer") === tag
  )
}

export function startLinqRelay(input: {
  readonly api: LinqApi
  readonly addresses: LinqAddresses
  readonly key: string
  readonly line: string
  readonly tag: string
  readonly onEvent: (payload: string) => void
  readonly onConnected: (again: boolean) => void
  readonly log: RelayLog
}): LinqRelay {
  let closing = false
  let socket: WebSocket | null = null
  let connecting: WebSocket | null = null
  let subscription: { readonly id: string; readonly secret: string } | null =
    null

  const subscribe = async (connectionId: string) => {
    const url = relayTarget({
      addresses: input.addresses,
      connectionId,
      tag: input.tag,
    })
    if (subscription !== null) {
      const moved = await Effect.runPromise(
        input.api.retarget(subscription.id, url).pipe(Effect.result),
      )
      if (moved._tag === "Success") return
      input.log(
        "warning",
        `Linq webhook ${subscription.id} could not be pointed at the new relay connection: ${moved.failure.message}`,
      )
      subscription = null
    }
    const listed = await Effect.runPromise(input.api.subscriptions())
    for (const stale of listed.filter((entry) => ownedBy(entry, input.tag)))
      await Effect.runPromise(
        input.api.unsubscribe(stale.id).pipe(Effect.ignore),
      )
    const made = await Effect.runPromise(
      input.api.subscribe({ url, line: input.line }),
    )
    if (made.signing_secret === undefined)
      throw new Error("Linq made the webhook without a signing secret.")
    subscription = { id: made.id, secret: made.signing_secret }
  }

  const deliver = async (raw: string) => {
    const frame = decodeFrame(raw)
    const secret = subscription?.secret
    if (Option.isNone(frame) || secret === undefined) return
    const valid = await signed({
      secret,
      id: frame.value.headers["webhook-id"],
      timestamp: frame.value.headers["webhook-timestamp"],
      signatures: frame.value.headers["webhook-signature"],
      payload: frame.value.payload,
    })
    if (!valid) {
      input.log("warning", "Linq relay sent an event without a valid signature")
      return
    }
    input.onEvent(frame.value.payload)
  }

  const openOnce = () =>
    new Promise<WebSocket>((resolve, reject) => {
      if (closing) {
        reject(new Error("Linq relay is stopping."))
        return
      }
      const url = new URL(input.addresses.relaySocket)
      url.searchParams.set("token", input.key)
      const next = new WebSocket(url.toString())
      connecting = next
      let gotInit = false
      let settled = false
      let closed = false
      let closeError: Error | null = null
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
        if (gotInit) return
        next.close()
        finishReject(new Error("Linq's relay did not answer in time."))
      }, CONNECT_TIMEOUT_MS)
      next.addEventListener("open", () => {
        if (closing || closed) {
          next.close()
          return
        }
        next.send(JSON.stringify({ action: "init" }))
      })
      next.addEventListener("message", (message) => {
        const data = Predicate.isString(message.data)
          ? message.data
          : new TextDecoder().decode(message.data)
        if (gotInit) {
          void deliver(data)
          return
        }
        const init = decodeInit(data)
        if (Option.isNone(init)) return
        gotInit = true
        clearTimeout(timer)
        subscribe(init.value.connectionId).then(
          () => {
            if (closing || closed || next.readyState !== WebSocket.OPEN) {
              next.close()
              if (closing && subscription !== null) {
                const held = subscription
                subscription = null
                void Effect.runPromise(
                  input.api.unsubscribe(held.id).pipe(Effect.ignore),
                )
              }
              finishReject(
                closeError ??
                  new Error(
                    "Linq's relay closed while registering its webhook subscription.",
                  ),
              )
              return
            }
            finishResolve()
          },
          (cause: unknown) => {
            next.close()
            finishReject(cause)
          },
        )
      })
      next.addEventListener("close", (event) => {
        closed = true
        clearTimeout(timer)
        closeError = new Error(
          event.code === 4001
            ? "Linq's relay refused the API key."
            : "Linq's relay closed before it named the connection.",
        )
        if (!settled) finishReject(closeError)
      })
    })

  const watchQuiet = (opened: WebSocket) => {
    if (!pingable(opened)) return () => undefined
    let heardAt = Date.now()
    let answersPings = false
    const heard = () => {
      heardAt = Date.now()
    }
    opened.addEventListener("message", heard)
    opened.addEventListener("ping", heard)
    opened.addEventListener("pong", () => {
      answersPings = true
      heard()
    })
    const check = () => {
      if (opened.readyState !== WebSocket.OPEN) return
      const quietMs = Date.now() - heardAt
      if (answersPings && quietMs > QUIET_AFTER_MS) {
        input.log(
          "warning",
          `Linq relay for ${input.line} answered nothing for ${Math.round(quietMs / 1000)} seconds, so it connects again`,
        )
        opened.terminate()
        return
      }
      opened.ping()
    }
    check()
    const timer = setInterval(check, PING_EVERY_MS)
    return () => clearInterval(timer)
  }

  const run = async () => {
    for (let attempt = 0; ; attempt += 1) {
      if (closing) return
      try {
        const opened = await openOnce()
        if (closing || opened.readyState !== WebSocket.OPEN) {
          opened.close()
          if (closing) return
          continue
        }
        socket = opened
        input.log("info", `Linq relay connected for ${input.line}`)
        input.onConnected(attempt > 0)
        attempt = 0
        const stopWatching = watchQuiet(opened)
        if (opened.readyState === WebSocket.OPEN) {
          await new Promise<void>((resolve) => {
            if (opened.readyState !== WebSocket.OPEN) {
              resolve()
              return
            }
            opened.addEventListener("close", () => resolve(), { once: true })
          })
        }
        stopWatching()
        socket = null
        if (closing) return
        input.log("info", `Linq relay disconnected for ${input.line}`)
      } catch (cause) {
        input.log(
          "warning",
          `Linq relay connection failed for ${input.line}: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
        )
      }
      await delay(
        Math.min(
          RECONNECT_BASE_DELAY_MS * 2 ** Math.min(attempt, 5),
          RECONNECT_MAX_DELAY_MS,
        ),
      )
    }
  }

  void run()

  return {
    reconnect: () => {
      if (socket === null) return
      if (pingable(socket)) socket.terminate()
      else socket.close()
    },
    stop: async () => {
      closing = true
      connecting?.close()
      connecting = null
      socket?.close()
      socket = null
      const held = subscription
      subscription = null
      if (held !== null)
        await Effect.runPromise(
          input.api.unsubscribe(held.id).pipe(Effect.ignore),
        )
    },
  }
}
