import {
  makeSmolCloudClient,
  type SmolCloudClientConfig,
} from "#smolvm-cloud/api"
import { unavailable } from "#smolvm-cloud/identity"
import type { PlaceError } from "@outer/services/place"
import * as Crypto from "@outer/utils/crypto"
import { Effect, FileSystem, Path, Predicate } from "effect"
import * as Hex from "effect/encoding/Hex"
import * as net from "node:net"

const MAX_UNIX_SOCKET_PATH_BYTES = 92
const MAX_PENDING_BYTES = 4 * 1_048_576

export type MachineTunnelHandle = {
  readonly socketPath: string
  readonly close: Effect.Effect<void>
}

function toWebSocketBaseUrl(httpBaseUrl: string): string {
  const normalized = httpBaseUrl.replace(/\/+$/u, "")
  if (normalized.startsWith("https://"))
    return `wss://${normalized.slice("https://".length)}`
  if (normalized.startsWith("http://"))
    return `ws://${normalized.slice("http://".length)}`
  return normalized
}

type HeaderWebSocketConstructor = new (
  url: string,
  options: { readonly headers: Readonly<Record<string, string>> },
) => WebSocket

const takesHeaderOptions = (
  constructor: unknown,
): constructor is HeaderWebSocketConstructor =>
  Predicate.isFunction(constructor)

async function openUpstreamWebSocket(input: {
  readonly machineId: string
  readonly port: number
  readonly config: SmolCloudClientConfig
}): Promise<WebSocket> {
  const wsBase = toWebSocketBaseUrl(input.config.baseUrl)
  const basePath = `/v1/machines/${encodeURIComponent(input.machineId)}/tunnel/${String(input.port)}`
  const connect = (url: string, headers?: Readonly<Record<string, string>>) =>
    new Promise<WebSocket>((resolve, reject) => {
      const SocketConstructor = WebSocket
      const ws =
        headers !== undefined && takesHeaderOptions(SocketConstructor)
          ? new SocketConstructor(url, { headers })
          : new WebSocket(url)
      ws.binaryType = "arraybuffer"
      const onOpen = () => {
        ws.removeEventListener("open", onOpen)
        ws.removeEventListener("error", onError)
        ws.removeEventListener("close", onClose)
        resolve(ws)
      }
      const onError = () => {
        ws.removeEventListener("open", onOpen)
        ws.removeEventListener("error", onError)
        ws.removeEventListener("close", onClose)
        reject(new Error("WebSocket tunnel upgrade failed"))
      }
      const onClose = () => {
        ws.removeEventListener("open", onOpen)
        ws.removeEventListener("error", onError)
        ws.removeEventListener("close", onClose)
        reject(new Error("WebSocket tunnel closed during handshake"))
      }
      ws.addEventListener("open", onOpen)
      ws.addEventListener("error", onError)
      ws.addEventListener("close", onClose)
    })

  try {
    return await connect(`${wsBase}${basePath}`, {
      authorization: `Bearer ${input.config.apiKey}`,
    })
  } catch {
    const ticket = await Effect.runPromise(
      makeSmolCloudClient(input.config).createWsTicket(),
    )
    return await connect(
      `${wsBase}${basePath}?ws_ticket=${encodeURIComponent(ticket.ticket)}`,
    )
  }
}

export const openMachineTunnel = (input: {
  readonly machineId: string
  readonly port: number
  readonly socketDir: string
  readonly getConfig: Effect.Effect<SmolCloudClientConfig, PlaceError>
}): Effect.Effect<
  MachineTunnelHandle,
  PlaceError,
  FileSystem.FileSystem | Path.Path | Crypto.Crypto
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const crypto = yield* Crypto.Crypto
    const random = yield* crypto.randomBytes(8)
    const token = Hex.encode(random)
    const preferredPath = path.join(input.socketDir, `smc-${token}.sock`)
    const useShortFallback =
      Buffer.byteLength(preferredPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES
    const runDir = useShortFallback
      ? path.join("/tmp", `smc-${token}`)
      : input.socketDir
    yield* fs.makeDirectory(runDir, { recursive: true, mode: 0o700 })
    const socketPath = path.join(
      runDir,
      useShortFallback ? "t.sock" : `smc-${token}.sock`,
    )
    yield* fs.remove(socketPath, { force: true })

    const activeSockets = new Set<net.Socket>()
    const activeWebSockets = new Set<WebSocket>()
    let closed = false

    const server = net.createServer((clientSocket) => {
      if (closed) {
        clientSocket.destroy()
        return
      }
      activeSockets.add(clientSocket)
      let upstream: WebSocket | undefined
      let bufferedBytes = 0
      const pending: Array<Buffer> = []
      let pausedForHandshake = false

      const cleanup = () => {
        activeSockets.delete(clientSocket)
        if (!clientSocket.destroyed) clientSocket.destroy()
        if (upstream !== undefined) {
          activeWebSockets.delete(upstream)
          try {
            if (
              upstream.readyState === WebSocket.OPEN ||
              upstream.readyState === WebSocket.CONNECTING
            )
              upstream.close()
          } catch {
            upstream = undefined
          }
        }
      }

      clientSocket.on("data", (chunk: Buffer) => {
        if (upstream !== undefined && upstream.readyState === WebSocket.OPEN) {
          upstream.send(Uint8Array.from(chunk))
          return
        }
        bufferedBytes += chunk.byteLength
        if (bufferedBytes > MAX_PENDING_BYTES) {
          cleanup()
          return
        }
        pending.push(chunk)
        if (!pausedForHandshake) {
          pausedForHandshake = true
          clientSocket.pause()
        }
      })
      clientSocket.on("error", cleanup)
      clientSocket.on("close", cleanup)

      void Effect.runPromise(input.getConfig)
        .then((config) =>
          openUpstreamWebSocket({
            machineId: input.machineId,
            port: input.port,
            config,
          }),
        )
        .then((ws) => {
          if (closed || clientSocket.destroyed) {
            ws.close()
            return
          }
          upstream = ws
          activeWebSockets.add(ws)
          for (const chunk of pending) ws.send(Uint8Array.from(chunk))
          pending.length = 0
          bufferedBytes = 0
          if (pausedForHandshake) {
            pausedForHandshake = false
            clientSocket.resume()
          }
          ws.addEventListener("message", (event) => {
            if (clientSocket.destroyed) return
            const data = event.data
            if (data instanceof ArrayBuffer) {
              clientSocket.write(Buffer.from(data))
              return
            }
            if (typeof data === "string") {
              clientSocket.write(Buffer.from(data))
              return
            }
            if (ArrayBuffer.isView(data)) {
              clientSocket.write(
                Buffer.from(data.buffer, data.byteOffset, data.byteLength),
              )
            }
          })
          ws.addEventListener("close", () => {
            if (!clientSocket.destroyed) clientSocket.end()
            cleanup()
          })
          ws.addEventListener("error", cleanup)
        })
        .catch(() => {
          cleanup()
        })
    })

    yield* Effect.callback<void, PlaceError>((resume) => {
      const onError = (error: Error) => {
        resume(
          Effect.fail(
            unavailable(
              `Could not bind local tunnel socket ${socketPath}: ${error.message}`,
              error,
            ),
          ),
        )
      }
      server.once("error", onError)
      server.listen(socketPath, () => {
        server.off("error", onError)
        resume(Effect.void)
      })
    })
    yield* fs.chmod(socketPath, 0o600).pipe(Effect.ignore)

    const close = Effect.gen(function* () {
      closed = true
      for (const ws of activeWebSockets) {
        try {
          ws.close()
        } catch {
          activeWebSockets.delete(ws)
        }
      }
      activeWebSockets.clear()
      for (const socket of activeSockets) socket.destroy()
      activeSockets.clear()
      yield* Effect.callback<void>((resume) => {
        if (!server.listening) return resume(Effect.void)
        server.close(() => {
          resume(Effect.void)
        })
      }).pipe(Effect.timeoutOption("2 seconds"))
      if (useShortFallback) {
        yield* fs
          .remove(runDir, { recursive: true, force: true })
          .pipe(Effect.ignore)
      } else {
        yield* fs.remove(socketPath, { force: true }).pipe(Effect.ignore)
      }
    })

    return { socketPath, close }
  }).pipe(
    Effect.mapError((error) =>
      "code" in error && error._tag === "PlaceError"
        ? error
        : unavailable(
            `Could not prepare local tunnel socket: ${error instanceof Error ? error.message : String(error)}`,
            error,
          ),
    ),
  )
