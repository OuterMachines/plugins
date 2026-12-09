import { markModelRateLimitResponse } from "@outer/plugin-helpers/model-rate-limit"
import type {
  ProcessorHarnessModelEndpointAdapter,
  ProcessorHarnessModelEndpointFailure,
  ProcessorHarnessModelEndpointFailureKind,
} from "@outer/processor/harness-runtime"
import { OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER } from "@outer/processor/model-transport"

type EndpointProtocol = "anthropic" | "openai"
const ERROR_CODE_HEADER = "x-outer-model-transport-error"
type VendorErrorProjection = {
  readonly status: number
  readonly type: string
  readonly code: string
}
export const OPENAI_OAUTH_JWT_PLACEHOLDER =
  "eyJhbGciOiJub25lIn0.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYXN0ZXItbW9kZWwtdHJhbnNwb3J0LWFjY291bnQudjEifX0.YXN0ZXI"

type VendorErrorClass = {
  readonly status: number
  readonly type: string
  readonly code?: string
}

function vendorErrorClass(
  status: number,
  type: string,
  code?: string,
): VendorErrorClass {
  return code === undefined ? { status, type } : { status, type, code }
}

const ANTHROPIC_ERROR_CLASSES = {
  authentication: vendorErrorClass(401, "authentication_error"),
  permission: vendorErrorClass(403, "permission_error"),
  not_found: vendorErrorClass(404, "not_found_error"),
  method_not_allowed: vendorErrorClass(405, "invalid_request_error"),
  invalid_request: vendorErrorClass(400, "invalid_request_error"),
  too_large: vendorErrorClass(413, "request_too_large"),
  quota: vendorErrorClass(400, "invalid_request_error"),
  rate_limit: vendorErrorClass(429, "rate_limit_error"),
  unsupported: vendorErrorClass(501, "invalid_request_error"),
  unavailable: vendorErrorClass(503, "api_error"),
} satisfies Readonly<
  Record<ProcessorHarnessModelEndpointFailureKind, VendorErrorClass>
>

const OPENAI_ERROR_CLASSES = {
  authentication: vendorErrorClass(
    401,
    "invalid_request_error",
    "invalid_api_key",
  ),
  permission: vendorErrorClass(403, "invalid_request_error"),
  not_found: vendorErrorClass(404, "invalid_request_error"),
  method_not_allowed: vendorErrorClass(405, "invalid_request_error"),
  invalid_request: vendorErrorClass(400, "invalid_request_error"),
  too_large: vendorErrorClass(
    413,
    "invalid_request_error",
    "request_too_large",
  ),
  quota: vendorErrorClass(429, "insufficient_quota", "insufficient_quota"),
  rate_limit: vendorErrorClass(429, "requests", "rate_limit_exceeded"),
  unsupported: vendorErrorClass(501, "invalid_request_error"),
  unavailable: vendorErrorClass(503, "server_error"),
} satisfies Readonly<
  Record<ProcessorHarnessModelEndpointFailureKind, VendorErrorClass>
>

function vendorProjection(
  vendor: EndpointProtocol,
  failure: ProcessorHarnessModelEndpointFailure,
): VendorErrorProjection {
  const errorClass = (
    vendor === "anthropic" ? ANTHROPIC_ERROR_CLASSES : OPENAI_ERROR_CLASSES
  )[failure.kind]
  return {
    status: errorClass.status,
    type: errorClass.type,
    code: errorClass.code ?? failure.code,
  }
}

export function vendorErrorResponse(
  vendor: EndpointProtocol,
  failure: ProcessorHarnessModelEndpointFailure,
): Response {
  const projection = vendorProjection(vendor, failure)
  const body =
    vendor === "anthropic"
      ? {
          type: "error",
          error: { type: projection.type, message: failure.message },
        }
      : {
          error: {
            message: failure.message,
            type: projection.type,
            param: null,
            code: projection.code,
          },
        }
  return Response.json(body, {
    status: projection.status,
    headers: {
      "cache-control": "no-store",
      [ERROR_CODE_HEADER]: failure.code,
    },
  })
}

function vendorStreamErrorEvent(
  vendor: EndpointProtocol,
  failure: ProcessorHarnessModelEndpointFailure,
): Uint8Array {
  const projection = vendorProjection(vendor, failure)
  const data =
    vendor === "anthropic"
      ? {
          type: "error",
          error: { type: projection.type, message: failure.message },
        }
      : {
          type: "error",
          code: projection.code,
          message: failure.message,
          param: null,
        }
  return new TextEncoder().encode(
    `event: error\ndata: ${JSON.stringify(data)}\n\n`,
  )
}

function endsAtEventBoundary(tail: Uint8Array, forwardedBytes: number) {
  if (forwardedBytes === 0) return true
  const text = new TextDecoder().decode(tail)
  return (
    text.endsWith("\n\n") || text.endsWith("\r\n\r\n") || text.endsWith("\r\r")
  )
}

function nextTail(tail: Uint8Array, chunk: Uint8Array): Uint8Array {
  const combined = new Uint8Array(tail.byteLength + chunk.byteLength)
  combined.set(tail)
  combined.set(chunk, tail.byteLength)
  return combined.slice(Math.max(0, combined.byteLength - 4))
}

function afterPendingResponseFlush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function isEventStream(headers: Headers): boolean {
  return (
    headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ===
    "text/event-stream"
  )
}

function resetConnection(
  controller: ReadableStreamDefaultController<Uint8Array>,
) {
  controller.error()
}

function forwardedResponseBody(
  response: Response,
  vendor: EndpointProtocol,
  failureFromCause: (cause: unknown) => ProcessorHarnessModelEndpointFailure,
): ReadableStream<Uint8Array> | null {
  const source = response.body
  if (!source) return null
  const reader = source.getReader()
  const eventStream = isEventStream(response.headers)
  let tail: Uint8Array = new Uint8Array(0)
  let forwardedBytes = 0
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = await reader.read()
          if (chunk.done) {
            controller.close()
            return
          }
          forwardedBytes += chunk.value.byteLength
          tail = nextTail(tail, chunk.value)
          controller.enqueue(chunk.value)
        } catch (cause) {
          if (eventStream && endsAtEventBoundary(tail, forwardedBytes)) {
            controller.enqueue(
              vendorStreamErrorEvent(vendor, failureFromCause(cause)),
            )
            controller.close()
            return
          }
          await afterPendingResponseFlush()
          resetConnection(controller)
        }
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
}

function openAiHeaders(headers: Headers) {
  const result = new Headers(headers)
  const value = result.get("authorization")
  if (value === `Bearer ${OPENAI_OAUTH_JWT_PLACEHOLDER}`)
    result.set(
      "authorization",
      `Bearer ${OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER}`,
    )
  return result
}

function openAiLocalResponse(request: Request) {
  if (new URL(request.url).pathname !== "/oauth/token") return undefined
  if (request.method !== "POST")
    return vendorErrorResponse("openai", {
      kind: "method_not_allowed",
      code: "model_endpoint_method_not_allowed",
      message: "The local token endpoint accepts only POST.",
    })
  return Response.json(
    {
      access_token: OPENAI_OAUTH_JWT_PLACEHOLDER,
      id_token: OPENAI_OAUTH_JWT_PLACEHOLDER,
      refresh_token: OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
    },
    { headers: { "cache-control": "no-store" } },
  )
}

export const anthropicModelEndpointAdapter: ProcessorHarnessModelEndpointAdapter =
  {
    id: "anthropic.messages.http",
    version: "1",
    errorResponse: (failure) => vendorErrorResponse("anthropic", failure),
    response: (response, failure) =>
      projectedResponse(response, "anthropic", failure),
  }

export const openAiModelEndpointAdapter: ProcessorHarnessModelEndpointAdapter =
  {
    id: "openai.responses.http",
    version: "1",
    errorResponse: (failure) => vendorErrorResponse("openai", failure),
    response: (response, failure) =>
      projectedResponse(response, "openai", failure),
    requestHeaders: openAiHeaders,
    localResponse: openAiLocalResponse,
  }

async function projectedResponse(
  response: Response,
  protocol: EndpointProtocol,
  failure: (cause: unknown) => ProcessorHarnessModelEndpointFailure,
) {
  const marked = await markModelRateLimitResponse(response)
  return new Response(forwardedResponseBody(marked, protocol, failure), {
    status: marked.status,
    statusText: marked.statusText,
    headers: marked.headers,
  })
}
