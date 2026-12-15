import { OPENAI_OAUTH_JWT_PLACEHOLDER } from "@outer/plugin-helpers/model-endpoint"
import { markModelRateLimitResponse } from "@outer/plugin-helpers/model-rate-limit"
import {
  OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
  beginAuthorizedModelTransportTurn,
  createAuthorizedModelTransportFetch,
  createAuthorizedModelTransportWebSocket,
  ProcessorModelTransportError,
  type ProcessorModelTransportRuntime,
} from "@outer/processor"
import { Schema } from "effect"

const isTransportError = Schema.is(ProcessorModelTransportError)

export function beginPiModelTransportTurn(
  transport: ProcessorModelTransportRuntime,
): number {
  return beginAuthorizedModelTransportTurn(transport, "pi-model-turn")
}

export function createPiModelTransportFetch(
  transport: ProcessorModelTransportRuntime,
  refusedForGood?: (error: ProcessorModelTransportError) => void,
) {
  const fetch = createAuthorizedModelTransportFetch(transport)
  const routed = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const headers = new Headers(request.headers)
    if (
      headers.get("authorization") === `Bearer ${OPENAI_OAUTH_JWT_PLACEHOLDER}`
    )
      headers.set(
        "authorization",
        `Bearer ${OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER}`,
      )
    const response = await fetch(new Request(request, { headers })).catch(
      (cause: unknown) => {
        if (isTransportError(cause) && !cause.retryable) refusedForGood?.(cause)
        throw cause
      },
    )
    return markModelRateLimitResponse(response)
  }
  return Object.assign(routed, { preconnect: fetch.preconnect })
}
export function createPiModelTransportWebSocket(
  transport: ProcessorModelTransportRuntime,
) {
  return createAuthorizedModelTransportWebSocket({
    ...transport,
    open: (input, onEvent, options) =>
      transport.open(
        {
          ...input,
          headers: Object.fromEntries(
            Object.entries(input.headers ?? {}).map(([name, value]) => [
              name,
              name.toLowerCase() === "authorization" &&
              value === `Bearer ${OPENAI_OAUTH_JWT_PLACEHOLDER}`
                ? `Bearer ${OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER}`
                : value,
            ]),
          ),
        },
        onEvent,
        options,
      ),
  })
}
