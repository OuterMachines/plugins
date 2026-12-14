import { ExecutorRefusal } from "@outer/processor/executor"
import type {
  ProcessorHarnessChild,
  ProcessorHarnessPlaceholderSlots,
  ProcessorHarnessRuntimePacks,
} from "@outer/processor/harness-runtime"
import { Deferred, Effect, Option, Schema, Scope } from "effect"

type Json = Schema.Schema.Type<typeof Schema.Json>

const LISTENING = /^server listening on (http:\/\/\S+)$/u
const PASSWORD = /^server password (\S+)$/u
export const START_DEADLINE_MS = 60_000
const STOP_GRACE_MS = 5_000
const STDERR_TAIL_BYTES = 4_000
const SERVER_ENDED_NOTICE = "1 second"
const OPENCODE_SERVER_ENDED = "opencode_server_ended"

export type OpenCodeServer = {
  readonly url: string
  readonly authorization: string
  readonly directory: string
  readonly exited: Promise<void>
  readonly stderrTail: () => string
}

const EventEnvelopeSchema = Schema.Struct({
  type: Schema.String,
  data: Schema.optional(Schema.Json),
})
export type OpenCodeEvent = Schema.Schema.Type<typeof EventEnvelopeSchema>
const decodeEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(EventEnvelopeSchema),
)

function stopChild(child: ProcessorHarnessChild, exited: Promise<void>) {
  return Effect.promise(async () => {
    if (child.exitCode !== null) return
    child.kill("SIGTERM")
    const stopped = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) =>
        setTimeout(() => resolve(false), STOP_GRACE_MS),
      ),
    ])
    if (!stopped) child.kill("SIGKILL")
  })
}

export function startOpenCodeServer(input: {
  readonly harness: {
    readonly runtimePacks: Pick<ProcessorHarnessRuntimePacks, "spawn">
  }
  readonly grantRef: string
  readonly cwd: string
  readonly location: string
  readonly env: Readonly<Record<string, string>>
  readonly placeholderSlots?: ProcessorHarnessPlaceholderSlots | undefined
  readonly port?: number
}): Effect.Effect<OpenCodeServer, ExecutorRefusal, Scope.Scope> {
  return Effect.gen(function* () {
    let stderr = ""
    let resolveExit: () => void = () => undefined
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          input.harness.runtimePacks.spawn({
            grantRef: input.grantRef,
            args: [
              "serve",
              "--hostname",
              "127.0.0.1",
              "--port",
              String(input.port ?? 0),
            ],
            cwd: input.cwd,
            env: input.env,
            ...(input.placeholderSlots === undefined
              ? {}
              : { placeholderSlots: input.placeholderSlots }),
          }),
        catch: () =>
          new ExecutorRefusal({
            code: "opencode_start_failed",
            message: "Outer could not start OpenCode.",
          }),
      }),
      (spawned) => stopChild(spawned, exited),
    )
    child.once("exit", resolveExit)
    child.once("error", resolveExit)
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_BYTES)
    })
    const ready = yield* Deferred.make<
      { readonly url: string; readonly password: string },
      ExecutorRefusal
    >()
    let url: string | undefined
    let password: string | undefined
    let buffered = ""
    child.stdout.on("data", (chunk: Buffer | string) => {
      buffered += chunk.toString()
      const lines = buffered.split("\n")
      buffered = lines.pop() ?? ""
      for (const line of lines) {
        url ??= LISTENING.exec(line.trim())?.[1]
        password ??= PASSWORD.exec(line.trim())?.[1]
      }
      if (url !== undefined && password !== undefined)
        Deferred.doneUnsafe(ready, Effect.succeed({ url, password }))
    })
    void exited.then(() =>
      Deferred.doneUnsafe(
        ready,
        Effect.fail(
          new ExecutorRefusal({
            code: OPENCODE_SERVER_ENDED,
            message: `OpenCode stopped before its server was ready: ${stderr.trim() || "it gave no reason"}.`,
          }),
        ),
      ),
    )
    const started = yield* Deferred.await(ready).pipe(
      Effect.timeoutOrElse({
        duration: START_DEADLINE_MS,
        orElse: () =>
          Effect.fail(
            new ExecutorRefusal({
              code: "opencode_start_failed",
              message:
                "OpenCode's server did not become ready within a minute.",
            }),
          ),
      }),
    )
    const address = yield* Effect.try(() => new URL(started.url)).pipe(
      Effect.mapError(
        () =>
          new ExecutorRefusal({
            code: "opencode_start_failed",
            message: "OpenCode reported an invalid local server address.",
          }),
      ),
    )
    if (
      address.protocol !== "http:" ||
      address.hostname !== "127.0.0.1" ||
      address.username ||
      address.password ||
      (input.port !== undefined && Number(address.port) !== input.port)
    )
      return yield* new ExecutorRefusal({
        code: "opencode_start_failed",
        message: "OpenCode did not bind its admitted local server address.",
      })
    return {
      url: started.url.replace(/\/+$/u, ""),
      authorization: `Basic ${Buffer.from(`opencode:${started.password}`).toString("base64")}`,
      directory: input.location,
      exited,
      stderrTail: () => stderr.trim(),
    }
  })
}

export function whileOpenCodeRuns<A, E, R>(
  server: OpenCodeServer,
  starting: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ExecutorRefusal, R> {
  const ended = Effect.promise(() => server.exited).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Effect.fail(
          new ExecutorRefusal({
            code: OPENCODE_SERVER_ENDED,
            message: `OpenCode exited while it was starting${server.stderrTail() ? `: ${server.stderrTail()}` : "."}`,
          }),
        ),
      ),
    ),
  )
  return starting.pipe(
    Effect.catch((error) =>
      ended.pipe(
        Effect.timeoutOrElse({
          duration: SERVER_ENDED_NOTICE,
          orElse: () => Effect.fail(error),
        }),
      ),
    ),
    Effect.raceFirst(ended),
  )
}

export function startOpenCodeAgainIfItEnds<A, E, R>(
  opening: Effect.Effect<A, E, R>,
  log: (message: string) => Effect.Effect<void>,
): Effect.Effect<A, E, R> {
  const ended = (error: E) =>
    error instanceof ExecutorRefusal && error.code === OPENCODE_SERVER_ENDED
  return opening.pipe(
    Effect.tapError((error) =>
      ended(error) && error instanceof ExecutorRefusal
        ? log(`${error.message} Outer starts it once more.`)
        : Effect.void,
    ),
    Effect.retry({ times: 1, while: ended }),
  )
}

function headers(server: OpenCodeServer) {
  return {
    authorization: server.authorization,
    "content-type": "application/json",
    "x-opencode-directory": encodeURIComponent(server.directory),
  }
}

async function boundedOpenCodeResponse(response: Response, maxBytes: number) {
  if (response.body === null) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ""
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return text + decoder.decode()
      bytes += chunk.value.byteLength
      if (bytes > maxBytes)
        throw new Error("OpenCode's response exceeds its capture limit.")
      text += decoder.decode(chunk.value, { stream: true })
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}

export function openCodeRequest(
  server: OpenCodeServer,
  method: "GET" | "POST" | "DELETE" | "PATCH" | "PUT",
  path: string,
  body?: Json,
  signal?: AbortSignal,
  maxBytes?: number,
): Effect.Effect<Json, ExecutorRefusal> {
  return Effect.tryPromise({
    try: async () => {
      const init: RequestInit = {
        method,
        headers: headers(server),
        signal: signal ?? null,
      }
      if (body !== undefined) init.body = JSON.stringify(body)
      const response = await fetch(`${server.url}${path}`, init)
      const text = await (maxBytes === undefined
        ? response.text()
        : boundedOpenCodeResponse(response, maxBytes))
      if (!response.ok)
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 500)}`)
      return text
    },
    catch: (cause) =>
      new ExecutorRefusal({
        code: "opencode_server_failed",
        message: `OpenCode's server refused ${method} ${path.split("?")[0]}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  }).pipe(
    Effect.map((text) =>
      text.trim() === ""
        ? null
        : Option.getOrElse(
            Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(
              text,
            ),
            (): Json => text,
          ),
    ),
  )
}

export function subscribeOpenCodeEvents(
  server: OpenCodeServer,
  onEvent: (event: OpenCodeEvent) => void,
  onLost: (message: string) => void,
): Effect.Effect<void, ExecutorRefusal, Scope.Scope> {
  return Effect.gen(function* () {
    const controller = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
    const connected = yield* Deferred.make<void, ExecutorRefusal>()
    const pump = async () => {
      const response = await fetch(`${server.url}/api/event`, {
        headers: headers(server),
        signal: controller.signal,
      })
      if (!response.ok || response.body === null)
        throw new Error(`HTTP ${response.status}`)
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffered = ""
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) {
          if (!controller.signal.aborted)
            onLost("OpenCode closed its event stream before the turn finished.")
          return
        }
        buffered += decoder.decode(chunk.value, { stream: true })
        const frames = buffered.split("\n\n")
        buffered = frames.pop() ?? ""
        for (const frame of frames) {
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n")
          if (!data) continue
          const event = decodeEvent(data)
          if (Option.isNone(event)) continue
          if (event.value.type === "server.connected")
            Deferred.doneUnsafe(connected, Effect.void)
          onEvent(event.value)
        }
      }
    }
    void pump().catch((cause) => {
      if (controller.signal.aborted) return
      onLost(
        `Outer lost OpenCode's event stream: ${cause instanceof Error ? cause.message : String(cause)}`,
      )
      Deferred.doneUnsafe(
        connected,
        Effect.fail(
          new ExecutorRefusal({
            code: "opencode_server_failed",
            message: `Outer lost OpenCode's event stream: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
        ),
      )
    })
    yield* Deferred.await(connected).pipe(
      Effect.timeoutOrElse({
        duration: START_DEADLINE_MS,
        orElse: () =>
          Effect.fail(
            new ExecutorRefusal({
              code: "opencode_server_failed",
              message: "OpenCode's event stream did not open within a minute.",
            }),
          ),
      }),
    )
  })
}
