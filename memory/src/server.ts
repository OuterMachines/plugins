import type { PluginDataCall } from "@outer/authoring/plugin-data"
import {
  PLUGIN_DATA_MCP_METHOD,
  PluginDataResultSchema,
} from "@outer/gate/contracts/plugin-data"
import {
  Deferred,
  Effect,
  Fiber,
  type FileSystem,
  Option,
  type Path,
  Queue,
  Schema,
  Stdio,
  Stream,
} from "effect"
import { memoryTools } from "#memory/tools"

const CALL_META_KEY = "outer/call"
const SERVER_VERSION = "0.10.0"

const JsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number])
type JsonRpcId = Schema.Schema.Type<typeof JsonRpcIdSchema>

const MessageSchema = Schema.Struct({
  id: Schema.optional(JsonRpcIdSchema),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.JsonObject),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
})
type Message = Schema.Schema.Type<typeof MessageSchema>

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(MessageSchema),
)

const CallToolParamsSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.JsonObject),
  _meta: Schema.optional(Schema.JsonObject),
})

const decodeResult = Schema.decodeUnknownEffect(PluginDataResultSchema)

type JsonObject = Schema.Schema.Type<typeof Schema.JsonObject>

const toolsByName = new Map(
  memoryTools.map((tool) => [tool.descriptor.name, tool] as const),
)
const listedTools = Schema.decodeUnknownSync(Schema.Json)(
  memoryTools.map((tool) => tool.descriptor),
)

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

const failedResult = (name: string, message: string) => ({
  content: [{ type: "text", text: `${name} failed: ${message}` }],
  isError: true,
})

export function runMemoryServer() {
  return Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    const output = yield* Queue.unbounded<string>()
    yield* Stream.fromQueue(output).pipe(
      Stream.map((line) => `${line}\n`),
      Stream.run(stdio.stdout()),
      Effect.forkScoped,
    )
    const send = (message: JsonObject) =>
      Queue.offerUnsafe(output, JSON.stringify({ jsonrpc: "2.0", ...message }))
    const pending = new Map<string, Deferred.Deferred<Message>>()
    const running = new Map<string, Fiber.Fiber<unknown, unknown>>()
    let nextHostRequest = 0

    const dataFor =
      (callId: string, signal: AbortSignal): PluginDataCall =>
      (operation, input) =>
        Effect.runPromise(
          Effect.gen(function* () {
            nextHostRequest += 1
            const id = `outer-memory-host-${nextHostRequest}`
            const reply = yield* Deferred.make<Message>()
            pending.set(id, reply)
            send({
              id,
              method: PLUGIN_DATA_MCP_METHOD,
              params: { callId, operation, input },
            })
            const answered = yield* Deferred.await(reply).pipe(
              Effect.timeoutOrElse({
                duration: "60 seconds",
                orElse: () =>
                  Effect.fail(
                    new Error("Timed out waiting for Gateway plugin data."),
                  ),
              }),
              Effect.ensuring(Effect.sync(() => pending.delete(id))),
            )
            if (answered.error !== undefined)
              return yield* Effect.fail(new Error(answered.error.message))
            return (yield* decodeResult(answered.result)).value
          }),
          { signal },
        )

    const answerCall = (id: JsonRpcId, params: unknown) =>
      Effect.gen(function* () {
        const call = Schema.decodeUnknownOption(CallToolParamsSchema)(params)
        if (Option.isNone(call))
          return send({
            id,
            error: { code: -32602, message: "Invalid tool call." },
          })
        const name = call.value.name
        const tool = toolsByName.get(name)
        if (tool === undefined)
          return send({
            id,
            result: failedResult(
              name,
              `This server has no tool named ${name}.`,
            ),
          })
        const callId = call.value._meta?.[CALL_META_KEY]
        if (typeof callId !== "string" || callId.length === 0)
          return send({
            id,
            result: failedResult(
              name,
              "Memory is reachable only from a Task's tool call.",
            ),
          })
        const abortController = new AbortController()
        const result = yield* tool
          .run(
            dataFor(callId, abortController.signal),
            call.value.arguments ?? {},
          )
          .pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                abortController.abort()
              }),
            ),
            Effect.provide(services),
            Effect.map((text) => ({ content: [{ type: "text", text }] })),
            Effect.catch((cause) =>
              Effect.succeed(failedResult(name, messageOf(cause))),
            ),
          )
        return send({
          id,
          result: Schema.decodeUnknownSync(Schema.Json)(result),
        })
      })

    const handleLine = (line: string) =>
      Effect.gen(function* () {
        const decoded = decodeMessage(line)
        if (Option.isNone(decoded)) return
        const message = decoded.value
        if (message.method === undefined) {
          if (message.id === undefined) return
          const waiting = pending.get(String(message.id))
          if (waiting !== undefined) yield* Deferred.succeed(waiting, message)
          return
        }
        if (message.method === "notifications/cancelled") {
          const requestId = Schema.decodeUnknownOption(JsonRpcIdSchema)(
            message.params?.requestId,
          )
          const fiber = Option.isSome(requestId)
            ? running.get(String(requestId.value))
            : undefined
          if (fiber !== undefined) yield* Fiber.interrupt(fiber)
          return
        }
        if (message.id === undefined) return
        const id = message.id
        if (message.method === "tools/call") {
          const key = String(id)
          const fiber = yield* answerCall(id, message.params).pipe(
            Effect.ensuring(Effect.sync(() => running.delete(key))),
            Effect.forkScoped,
          )
          running.set(key, fiber)
          return
        }
        send(
          message.method === "initialize"
            ? {
                id,
                result: {
                  protocolVersion:
                    typeof message.params?.protocolVersion === "string"
                      ? message.params.protocolVersion
                      : "2025-06-18",
                  capabilities: { tools: {} },
                  serverInfo: { name: "outer-memory", version: SERVER_VERSION },
                },
              }
            : message.method === "ping"
              ? { id, result: {} }
              : message.method === "tools/list"
                ? { id, result: { tools: listedTools } }
                : { id, error: { code: -32601, message: "Method not found" } },
        )
      })

    yield* stdio.stdin.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter((line) => line.trim().length > 0),
      Stream.runForEach(handleLine),
      Effect.ignore,
    )
  })
}
