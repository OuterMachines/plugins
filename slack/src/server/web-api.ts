import { Data, Effect, Predicate, Schema } from "effect"

const MAX_RATE_LIMIT_RETRIES = 3
const DEFAULT_RETRY_AFTER_SECONDS = 1
const SLACK_API_TIMEOUT_MS = 30_000
const SLACK_DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024

function isTrustedSlackFileUrl(url: string, apiUrl: string): boolean {
  if (!URL.canParse(url)) return false
  const parsed = new URL(url)
  if (URL.canParse(apiUrl)) {
    const apiParsed = new URL(apiUrl)
    if (parsed.origin === apiParsed.origin) return true
  }
  if (parsed.protocol !== "https:") return false
  const host = parsed.hostname.toLowerCase()
  return (
    host === "files.slack.com" ||
    host === "files.slack-gov.com" ||
    host.endsWith(".slack.com") ||
    host.endsWith(".slack-gov.com")
  )
}

export class SlackApiError extends Data.TaggedError("SlackApiError")<{
  readonly method: string
  readonly code: string
  readonly message: string
}> {}

const SlackResponseSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
})
const decodeSlackResponse = Schema.decodeUnknownOption(SlackResponseSchema)

type SlackApiParams = Readonly<Record<string, Schema.Json | undefined>>

function formBody(params: SlackApiParams): URLSearchParams {
  const body = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue
    body.set(key, Predicate.isString(value) ? value : JSON.stringify(value))
  }
  return body
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function toError(method: string, cause: unknown): SlackApiError {
  return new SlackApiError({
    method,
    code: "request_failed",
    message: Predicate.isError(cause) ? cause.message : String(cause),
  })
}

export function makeSlackWebApi(input: {
  readonly apiUrl: string
  readonly botToken: string
}) {
  const request = async (
    method: string,
    params: SlackApiParams,
    token: string,
  ): Promise<Schema.Json> => {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(`${input.apiUrl}${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: formBody(params),
        signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
      })
      if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const retryAfter = Number(response.headers.get("retry-after"))
        await delay(
          (Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter
            : DEFAULT_RETRY_AFTER_SECONDS) * 1000,
        )
        continue
      }
      const body = Schema.decodeUnknownSync(Schema.Json)(await response.json())
      const decoded = decodeSlackResponse(body)
      if (decoded._tag === "None")
        throw new SlackApiError({
          method,
          code: `http_${response.status}`,
          message: `Slack ${method} answered ${response.status} without a Slack response.`,
        })
      if (!decoded.value.ok)
        throw new SlackApiError({
          method,
          code: decoded.value.error ?? "unknown_error",
          message: `Slack ${method} failed: ${decoded.value.error ?? "unknown_error"}`,
        })
      return body
    }
  }

  const call = <S extends Schema.Decoder<unknown>>(
    method: string,
    params: SlackApiParams,
    schema: S,
    token: string = input.botToken,
  ): Effect.Effect<S["Type"], SlackApiError> =>
    Effect.tryPromise({
      try: () => request(method, params, token),
      catch: (cause) =>
        cause instanceof SlackApiError ? cause : toError(method, cause),
    }).pipe(
      Effect.flatMap((body) =>
        Schema.decodeUnknownEffect(schema)(body).pipe(
          Effect.mapError(
            (cause) =>
              new SlackApiError({
                method,
                code: "unexpected_response",
                message: `Slack ${method} answered in an unexpected shape: ${cause.message}`,
              }),
          ),
        ),
      ),
    )

  const download = (url: string): Effect.Effect<Uint8Array, SlackApiError> =>
    Effect.tryPromise({
      try: async () => {
        if (!isTrustedSlackFileUrl(url, input.apiUrl)) {
          throw new SlackApiError({
            method: "files.download",
            code: "untrusted_url",
            message: "Refusing to download Slack file from an untrusted URL.",
          })
        }
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${input.botToken}` },
          redirect: "manual",
          signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
        })
        if (!response.ok)
          throw new SlackApiError({
            method: "files.download",
            code: `http_${response.status}`,
            message: `Slack file download answered ${response.status}.`,
          })
        const contentLength = Number(response.headers.get("content-length"))
        if (
          Number.isFinite(contentLength) &&
          contentLength > SLACK_DOWNLOAD_MAX_BYTES
        ) {
          throw new SlackApiError({
            method: "files.download",
            code: "file_too_large",
            message: "Slack file exceeds the 64 MiB download limit.",
          })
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
            if (total > SLACK_DOWNLOAD_MAX_BYTES) {
              await reader.cancel()
              throw new SlackApiError({
                method: "files.download",
                code: "file_too_large",
                message: "Slack file exceeds the 64 MiB download limit.",
              })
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
        cause instanceof SlackApiError
          ? cause
          : toError("files.download", cause),
    })

  const upload = (target: {
    readonly url: string
    readonly bytes: Uint8Array<ArrayBuffer>
  }): Effect.Effect<void, SlackApiError> =>
    Effect.tryPromise({
      try: async () => {
        const response = await fetch(target.url, {
          method: "POST",
          body: new Blob([target.bytes]),
          signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
        })
        if (!response.ok)
          throw new SlackApiError({
            method: "files.upload",
            code: `http_${response.status}`,
            message: `Slack file upload answered ${response.status}.`,
          })
      },
      catch: (cause) =>
        cause instanceof SlackApiError ? cause : toError("files.upload", cause),
    })

  return { call, download, upload }
}

export type SlackWebApi = ReturnType<typeof makeSlackWebApi>
