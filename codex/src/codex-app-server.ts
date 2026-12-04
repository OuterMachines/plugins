import type { ProcessorHarnessChild } from "@outer/processor/harness-runtime"
import { Data, Effect, Option, Schema } from "effect"
import {
  CODEX_VERSION_CEILING,
  classifyCodexVersion,
  codexProtocolMismatch,
  codexVersionUnsupported,
  type HarnessVersionUnsupported,
  isCodexProtocolErrorCode,
} from "#codex/version-policy"

type JsonValue = Schema.Schema.Type<typeof Schema.Json>
const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
type JsonRecord = Schema.Schema.Type<typeof JsonRecordSchema>

const JsonRpcIdSchema = Schema.Union([Schema.Number, Schema.String])
export type JsonRpcId = Schema.Schema.Type<typeof JsonRpcIdSchema>

const JsonRpcMessageSchema = Schema.Struct({
  id: Schema.optional(JsonRpcIdSchema),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Json),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(
    Schema.Struct({
      code: Schema.optional(Schema.Number),
      message: Schema.optional(Schema.String),
      data: Schema.optional(Schema.Json),
    }),
  ),
})
type JsonRpcMessage = Schema.Schema.Type<typeof JsonRpcMessageSchema>
const decodeJsonRpcMessageOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(JsonRpcMessageSchema),
)

function decodeJsonRpcLine(line: string): JsonRpcMessage | null {
  return Option.getOrNull(decodeJsonRpcMessageOption(line))
}

const CodexInitializeResponseSchema = Schema.Struct({
  userAgent: Schema.String,
  codexHome: Schema.optional(Schema.String),
})

const CODEX_USER_AGENT_VERSION = /^[^\s/]+\/(\S+)/u
const CLOSE_GRACE_MS = 2_000

class CodexRpcResponseError extends Data.TaggedError("CodexRpcResponseError")<{
  readonly method: string
  readonly code: number | undefined
  readonly message: string
}> {}

export class CodexAppServerError extends Data.TaggedError(
  "CodexAppServerError",
)<{
  readonly message: string
  readonly cause?: unknown
}> {}

export type CodexServerRequest = {
  readonly id: JsonRpcId
  readonly method: string
  readonly params: JsonValue | undefined
}

type CodexAppServerHandlers = {
  readonly onNotification: (
    method: string,
    params: JsonValue | undefined,
  ) => Promise<void> | void
  readonly onServerRequest: (request: CodexServerRequest) => Promise<JsonRecord>
  readonly onStderr: (text: string) => void
}

type PendingRequest = {
  readonly method: string
  readonly resolve: (value: JsonValue | undefined) => void
  readonly reject: (error: CodexRpcResponseError | CodexAppServerError) => void
}

export class CodexAppServerConnection {
  readonly #child: ProcessorHarnessChild
  readonly #handlers: CodexAppServerHandlers
  readonly #pending = new Map<JsonRpcId, PendingRequest>()
  readonly #exited: Promise<void>
  #buffer = ""
  #nextRequestId = 1
  #notificationChain: Promise<void> = Promise.resolve()
  #failure: CodexAppServerError | undefined
  #exitObserved = false

  constructor(child: ProcessorHarnessChild, handlers: CodexAppServerHandlers) {
    this.#child = child
    this.#handlers = handlers
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => this.#receive(chunk))
    child.stderr.on("data", (chunk: string) => handlers.onStderr(chunk))
    this.#exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.#exitObserved = true
        this.#fail(
          new CodexAppServerError({
            message: `Codex exited (${code ?? "null"}${signal ? `, ${signal}` : ""}).`,
          }),
        )
        resolve()
      })
    })
    child.on("error", (cause) =>
      this.#fail(
        new CodexAppServerError({
          message: cause.message || "Codex could not be started.",
          cause,
        }),
      ),
    )
  }

  get exited(): Promise<void> {
    return this.#exited
  }

  get alive(): boolean {
    return !this.#exitObserved && this.#failure === undefined
  }

  #fail(error: CodexAppServerError) {
    this.#failure ??= error
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
  }

  #receive(chunk: string) {
    const lines = `${this.#buffer}${chunk}`.split(/\r?\n/u)
    this.#buffer = lines.pop() ?? ""
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const message = decodeJsonRpcLine(trimmed)
      if (message) this.#dispatch(message)
    }
  }

  #dispatch(message: JsonRpcMessage) {
    const method = message.method?.trim()
    if (method && message.id !== undefined) {
      const request: CodexServerRequest = {
        id: message.id,
        method,
        params: message.params,
      }
      void this.#handlers
        .onServerRequest(request)
        .then(
          (result) => this.#write({ id: request.id, result }),
          (cause) =>
            this.#write({
              id: request.id,
              error: {
                code: -32_603,
                message:
                  cause instanceof Error && cause.message
                    ? cause.message
                    : "Outer could not answer the Codex request.",
              },
            }),
        )
        .catch((cause: CodexAppServerError) =>
          this.#handlers.onStderr(
            `Outer could not answer the Codex ${request.method} request: ${cause.message}`,
          ),
        )
      return
    }
    if (method) {
      const params = message.params
      this.#notificationChain = this.#notificationChain.then(() =>
        Promise.resolve(this.#handlers.onNotification(method, params)).catch(
          (cause: Error) =>
            this.#handlers.onStderr(
              `Outer could not project the Codex ${method} notification: ${cause.message}`,
            ),
        ),
      )
      return
    }
    if (message.id === undefined) return
    const pending = this.#pending.get(message.id)
    if (!pending) return
    this.#pending.delete(message.id)
    if (message.error) {
      pending.reject(
        new CodexRpcResponseError({
          method: pending.method,
          code: message.error.code,
          message:
            message.error.message?.trim() || `Codex refused ${pending.method}.`,
        }),
      )
      return
    }
    pending.resolve(message.result)
  }

  #write(message: JsonRecord): Promise<void> {
    if (this.#failure) return Promise.reject(this.#failure)
    return new Promise((resolve, reject) => {
      this.#child.stdin.write(`${JSON.stringify(message)}\n`, (cause) =>
        cause
          ? reject(
              new CodexAppServerError({
                message: "Outer could not write to Codex.",
                cause,
              }),
            )
          : resolve(),
      )
    })
  }

  request(
    method: string,
    params: JsonRecord,
  ): Effect.Effect<
    JsonValue | undefined,
    CodexRpcResponseError | CodexAppServerError
  > {
    return Effect.callback<
      JsonValue | undefined,
      CodexRpcResponseError | CodexAppServerError
    >((resume) => {
      if (this.#failure) {
        resume(Effect.fail(this.#failure))
        return
      }
      const id = this.#nextRequestId++
      this.#pending.set(id, {
        method,
        resolve: (value) => resume(Effect.succeed(value)),
        reject: (error) => resume(Effect.fail(error)),
      })
      this.#write({ id, method, params }).catch(
        (cause: CodexAppServerError) => {
          this.#pending.delete(id)
          resume(Effect.fail(cause))
        },
      )
    })
  }

  notificationsDrained(): Promise<void> {
    return this.#notificationChain
  }

  close(): Promise<void> {
    if (this.#exitObserved) return this.#exited
    this.#child.kill("SIGTERM")
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const abandoned = new Promise<void>((resolve) => {
      timers.push(
        setTimeout(() => this.#child.kill("SIGKILL"), CLOSE_GRACE_MS),
        setTimeout(resolve, CLOSE_GRACE_MS * 2),
      )
    })
    return Promise.race([this.#exited, abandoned]).finally(() => {
      for (const timer of timers) clearTimeout(timer)
    })
  }
}

export type CodexHandshake = {
  readonly observedVersion: string
  readonly codexHome: string | undefined
}

function observedCodexVersion(userAgent: string): string | null {
  return CODEX_USER_AGENT_VERSION.exec(userAgent.trim())?.[1] ?? null
}

export function codexHandshake(
  connection: CodexAppServerConnection,
  resolvedVersion: string,
  versionCeiling: string | null = CODEX_VERSION_CEILING,
): Effect.Effect<
  CodexHandshake,
  HarnessVersionUnsupported | CodexRpcResponseError | CodexAppServerError
> {
  return Effect.gen(function* () {
    const result = yield* connection
      .request("initialize", {
        clientInfo: { name: "outer", version: "0.10.0" },
        capabilities: { experimentalApi: true },
      })
      .pipe(
        Effect.catchTag(
          "CodexRpcResponseError",
          (
            error,
          ): Effect.Effect<
            never,
            HarnessVersionUnsupported | CodexRpcResponseError
          > =>
            isCodexProtocolErrorCode(error.code)
              ? Effect.fail(
                  codexProtocolMismatch({
                    observedVersion: resolvedVersion,
                    detail: error.message,
                  }),
                )
              : Effect.fail(error),
        ),
      )
    const response = yield* Schema.decodeUnknownEffect(
      CodexInitializeResponseSchema,
    )(result).pipe(
      Effect.mapError(() =>
        codexProtocolMismatch({
          observedVersion: resolvedVersion,
          detail: "Codex answered initialize without a user agent.",
        }),
      ),
    )
    const observedVersion = observedCodexVersion(response.userAgent)
    if (observedVersion === null)
      return yield* codexVersionUnsupported({
        reason: "unparseable",
        observedVersion: response.userAgent,
        ceiling: versionCeiling,
      })
    const unsupported = classifyCodexVersion(observedVersion, versionCeiling)
    if (unsupported !== null)
      return yield* codexVersionUnsupported({
        reason: unsupported,
        observedVersion,
        ceiling: versionCeiling,
      })
    if (observedVersion !== resolvedVersion.trim())
      return yield* codexProtocolMismatch({
        observedVersion,
        detail: `Codex reported ${observedVersion} but Outer admitted ${resolvedVersion}.`,
      })
    return { observedVersion, codexHome: response.codexHome }
  })
}
