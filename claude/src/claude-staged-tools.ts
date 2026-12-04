import type { ProcessorHarnessChild } from "@outer/processor/harness-runtime"
import { Data, Effect, Option, Schema } from "effect"

const STAGED_PROTOCOL_VERSION = "2025-06-18"

export class ClaudeStagedFailure extends Data.TaggedError(
  "ClaudeStagedFailure",
)<{ readonly message: string }> {}

const ReplySchema = Schema.Struct({
  id: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(
    Schema.Struct({ message: Schema.optional(Schema.String) }),
  ),
})
const decodeReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(ReplySchema),
)

type Waiting = {
  readonly resolve: (result: Schema.Json) => void
  readonly reject: (failure: ClaudeStagedFailure) => void
}

type Started = {
  readonly child: ProcessorHarnessChild
  readonly waiting: Map<number, Waiting>
  ready: Promise<void>
  next: number
}

export type ClaudeStagedServer = {
  readonly call: (
    name: string,
    args: Readonly<Record<string, Schema.Json>>,
  ) => Effect.Effect<Schema.Json, ClaudeStagedFailure>
  readonly close: () => void
}

export function makeClaudeStagedServer(input: {
  readonly spawn: () => ProcessorHarnessChild
}): ClaudeStagedServer {
  let current: Started | undefined

  const send = (
    started: Started,
    message: Readonly<Record<string, Schema.Json>>,
  ) => {
    started.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  const request = (
    started: Started,
    method: string,
    params: Readonly<Record<string, Schema.Json>>,
  ) =>
    new Promise<Schema.Json>((resolve, reject) => {
      const id = started.next
      started.next += 1
      started.waiting.set(id, { resolve, reject })
      send(started, { jsonrpc: "2.0", id, method, params })
    })

  const start = (): Started => {
    const child = input.spawn()
    const waiting = new Map<number, Waiting>()
    let buffered = ""
    const ended = (message: string) => {
      if (current?.child === child) current = undefined
      for (const pending of waiting.values())
        pending.reject(new ClaudeStagedFailure({ message }))
      waiting.clear()
    }
    child.stdout.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8")
      let line = buffered.indexOf("\n")
      while (line >= 0) {
        const text = buffered.slice(0, line)
        buffered = buffered.slice(line + 1)
        line = buffered.indexOf("\n")
        const reply = Option.getOrUndefined(decodeReply(text))
        if (reply === undefined || typeof reply.id !== "number") continue
        const pending = waiting.get(reply.id)
        if (pending === undefined) continue
        waiting.delete(reply.id)
        if (reply.error !== undefined)
          pending.reject(
            new ClaudeStagedFailure({
              message:
                reply.error.message ?? "Claude's file tools answered an error.",
            }),
          )
        else pending.resolve(reply.result ?? null)
      }
    })
    child.stderr.on("data", () => undefined)
    child.on("exit", (code) =>
      ended(
        `Claude's file tools on this computer ended (${String(code ?? "no exit code")}).`,
      ),
    )
    child.on("error", (error) => ended(error.message))
    const started: Started = {
      child,
      waiting,
      next: 1,
      ready: Promise.resolve(),
    }
    started.ready = request(started, "initialize", {
      protocolVersion: STAGED_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "outer-claude-staged", version: "1" },
    }).then(() =>
      send(started, { jsonrpc: "2.0", method: "notifications/initialized" }),
    )
    return started
  }

  const call = (name: string, args: Readonly<Record<string, Schema.Json>>) =>
    Effect.tryPromise({
      try: async () => {
        current ??= start()
        const started = current
        await started.ready
        return await request(started, "tools/call", {
          name,
          arguments: args,
        })
      },
      catch: (cause) =>
        cause instanceof ClaudeStagedFailure
          ? cause
          : new ClaudeStagedFailure({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
    })

  return {
    call,
    close: () => {
      current?.child.kill("SIGTERM")
      current = undefined
    },
  }
}
