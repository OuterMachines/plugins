import type {
  ProcessorHarnessModelEndpointAdapter,
  ProcessorHarnessModelEndpointFailure,
} from "@outer/processor/harness-runtime"
import { Code, ConnectError } from "@connectrpc/connect"
import {
  createEndStreamSerialization,
  endStreamFlag,
} from "@connectrpc/connect/protocol-connect"
import { encodeEnvelope } from "@connectrpc/connect/protocol"
import { Effect, Result } from "effect"

const errorClasses = {
  authentication: {
    status: 401,
    code: Code.Unauthenticated,
    name: "unauthenticated",
  },
  permission: {
    status: 403,
    code: Code.PermissionDenied,
    name: "permission_denied",
  },
  not_found: { status: 404, code: Code.NotFound, name: "not_found" },
  method_not_allowed: {
    status: 405,
    code: Code.Unimplemented,
    name: "unimplemented",
  },
  invalid_request: {
    status: 400,
    code: Code.InvalidArgument,
    name: "invalid_argument",
  },
  too_large: {
    status: 413,
    code: Code.ResourceExhausted,
    name: "resource_exhausted",
  },
  quota: {
    status: 429,
    code: Code.ResourceExhausted,
    name: "resource_exhausted",
  },
  rate_limit: {
    status: 429,
    code: Code.ResourceExhausted,
    name: "resource_exhausted",
  },
  unsupported: { status: 501, code: Code.Unimplemented, name: "unimplemented" },
  unavailable: { status: 503, code: Code.Unavailable, name: "unavailable" },
} as const

function connectBody(
  response: Response,
  failure: (cause: unknown) => ProcessorHarnessModelEndpointFailure,
) {
  if (response.body === null) return null
  const source = response.body.getReader()
  const connect =
    response.headers.get("content-type")?.startsWith("application/connect+") ===
    true
  const header = new Uint8Array(5)
  let headerBytes = 0
  let remaining = 0
  const observe = (bytes: Uint8Array) => {
    for (let offset = 0; offset < bytes.length; ) {
      if (remaining > 0) {
        const consumed = Math.min(remaining, bytes.length - offset)
        remaining -= consumed
        offset += consumed
      } else {
        header[headerBytes++] = bytes[offset++] ?? 0
        if (headerBytes === 5) {
          remaining = new DataView(header.buffer).getUint32(1)
          headerBytes = 0
        }
      }
    }
  }
  return new ReadableStream<Uint8Array>(
    {
      pull: (controller) =>
        Effect.gen(function* () {
          const next = yield* Effect.result(
            Effect.tryPromise({ try: () => source.read(), catch: failure }),
          )
          if (Result.isSuccess(next)) {
            if (next.success.done) controller.close()
            else {
              observe(next.success.value)
              controller.enqueue(next.success.value)
            }
            return
          }
          const error = next.failure
          if (connect && headerBytes === 0 && remaining === 0) {
            controller.enqueue(
              encodeEnvelope(
                endStreamFlag,
                createEndStreamSerialization(undefined).serialize({
                  metadata: new Headers(),
                  error: new ConnectError(
                    error.message,
                    errorClasses[error.kind].code,
                  ),
                }),
              ),
            )
            controller.close()
          } else
            controller.error(
              new ConnectError(error.message, errorClasses[error.kind].code),
            )
          yield* Effect.tryPromise(() => source.cancel()).pipe(Effect.ignore)
        }).pipe(Effect.runPromise),
      cancel: (reason) => source.cancel(reason),
    },
    { highWaterMark: 0 },
  )
}

export const cursorModelEndpointAdapter: ProcessorHarnessModelEndpointAdapter =
  {
    id: "cursor.agent.connect",
    version: "1",
    errorResponse: (failure) =>
      Response.json(
        { code: errorClasses[failure.kind].name, message: failure.message },
        {
          status: errorClasses[failure.kind].status,
          headers: {
            "cache-control": "no-store",
            "x-outer-model-transport-error": failure.code,
          },
        },
      ),
    response: async (response, failure) =>
      new Response(connectBody(response, failure), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      }),
  }
