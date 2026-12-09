import http from "node:http"
import type { Duplex } from "node:stream"
import { Cause, Effect, Queue, Schema, Stream } from "effect"
import { PrivateNetworkError } from "@outer/services/private-network"

const failed = () =>
  new PrivateNetworkError({
    code: "transport",
    message:
      "The tailnet connector did not complete its private transport operation.",
  })

export const localApi = (socketPath: string) => {
  const request = (method: string, path: string, body?: string) =>
    Effect.callback<string, PrivateNetworkError>((resume) => {
      const request = http.request({
        socketPath,
        method,
        path,
        headers: {
          host: "local-tailscaled.sock",
          "content-type": "application/json",
        },
        agent: false,
        timeout: 10_000,
      })
      request.once("error", () => resume(Effect.fail(failed())))
      request.once("timeout", () => request.destroy())
      request.once("response", (response) => {
        if ((response.statusCode ?? 500) >= 300) {
          response.resume()
          resume(Effect.fail(failed()))
          return
        }
        const chunks: Array<Buffer> = []
        let bytes = 0
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.byteLength
          if (bytes > 1_048_576) {
            response.destroy()
            resume(Effect.fail(failed()))
          } else chunks.push(chunk)
        })
        response.once("error", () => resume(Effect.fail(failed())))
        response.once("end", () =>
          resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))),
        )
      })
      request.end(body)
      return Effect.sync(() => request.destroy())
    })

  const chunks = (path: string) =>
    Stream.callback<Uint8Array, PrivateNetworkError>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const request = http.request({
            socketPath,
            method: "GET",
            path,
            headers: { host: "local-tailscaled.sock" },
            agent: false,
          })
          request.once("error", () =>
            Queue.failCauseUnsafe(queue, Cause.fail(failed())),
          )
          request.once("response", (response) => {
            if ((response.statusCode ?? 500) >= 300) {
              response.resume()
              Queue.failCauseUnsafe(queue, Cause.fail(failed()))
              return
            }
            response.on("data", (chunk: Buffer) =>
              Queue.offerUnsafe(queue, chunk),
            )
            response.once("error", () =>
              Queue.failCauseUnsafe(queue, Cause.fail(failed())),
            )
            response.once("end", () => Queue.endUnsafe(queue))
          })
          request.end()
          return request
        }),
        (request) => Effect.sync(() => request.destroy()),
      ),
    )

  return {
    request,
    lines: <S extends Schema.Top & { readonly DecodingServices: never }>(
      path: string,
      schema: S,
    ) =>
      chunks(path).pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.filter((line) => line.length > 0),
        Stream.mapEffect((line) =>
          Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(line).pipe(
            Effect.mapError(failed),
          ),
        ),
      ),
    json: <S extends Schema.Top & { readonly DecodingServices: never }>(
      path: string,
      schema: S,
    ) =>
      request("GET", path).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(schema)),
        ),
        Effect.mapError(failed),
      ),
    dial: (address: string, port: number) =>
      Effect.callback<Duplex, PrivateNetworkError>((resume) => {
        const request = http.request({
          socketPath,
          method: "POST",
          path: "/localapi/v0/dial",
          headers: {
            host: "local-tailscaled.sock",
            connection: "upgrade",
            upgrade: "ts-dial",
            "dial-host": address,
            "dial-port": String(port),
            "dial-network": "tcp",
          },
          timeout: 10_000,
          agent: false,
        })
        request.once("error", () => resume(Effect.fail(failed())))
        request.once("timeout", () => request.destroy())
        request.once("response", (response) => {
          response.resume()
          resume(Effect.fail(failed()))
        })
        request.once("upgrade", (response, socket, head) => {
          if (
            response.statusCode !== 101 ||
            response.headers.upgrade !== "ts-dial"
          ) {
            socket.destroy()
            resume(Effect.fail(failed()))
            return
          }
          socket.setTimeout(0)
          if (head.byteLength > 0) socket.unshift(head)
          resume(Effect.succeed(socket))
        })
        request.end()
        return Effect.sync(() => request.destroy())
      }),
  }
}
