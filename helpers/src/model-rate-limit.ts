import { Option, Predicate, Schema } from "effect"
const ErrorBodyFromStringSchema = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Json),
)
const ErrorFieldSchema = Schema.Record(Schema.String, Schema.Json)
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBodyFromStringSchema)
const decodeErrorField = Schema.decodeUnknownOption(ErrorFieldSchema)

export function usageLimitMarkedBody(input: {
  readonly headers: Headers
  readonly body: Uint8Array
  readonly resetsAt: string
}): Uint8Array | undefined {
  const encoding = input.headers.get("content-encoding")?.trim().toLowerCase()
  if (encoding !== undefined && encoding !== "" && encoding !== "identity")
    return undefined
  const body = decodeErrorBody(new TextDecoder().decode(input.body))
  if (Option.isNone(body)) return undefined
  const error = decodeErrorField(body.value.error)
  if (Option.isNone(error)) return undefined
  const message = Predicate.isString(error.value.message)
    ? `${error.value.message} `
    : ""
  return new TextEncoder().encode(
    JSON.stringify({
      ...body.value,
      error: {
        ...error.value,
        message: `${message}The plan's usage limit is reached (quota exceeded) until ${input.resetsAt}; Outer waits for the reset, so this request is not retried.`,
      },
    }),
  )
}

export async function markModelRateLimitResponse(
  response: Response,
): Promise<Response> {
  const resetsAt = response.headers.get("x-outer-usage-limit-resets-at")
  if (response.status !== 429 || resetsAt === null) return response
  const body = new Uint8Array(await response.arrayBuffer())
  const marked = usageLimitMarkedBody({
    headers: response.headers,
    body,
    resetsAt,
  })
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  return new Response(new Uint8Array(marked ?? body), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
