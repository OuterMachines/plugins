import { IMAGE_MCP_METHOD } from "@outer/gate/contracts/images"
import { ManagedMcpServerToolSchema } from "@outer/gate/contracts/mcp"
import { resizeImage, resizeImageDescriptor } from "#images/resize"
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
import {
  generateImage,
  generateImageDescriptor,
  type ImageHostCall,
} from "#images/tool"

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

type JsonObject = Schema.Schema.Type<typeof Schema.JsonObject>

const listedTools = Schema.decodeUnknownSync(Schema.Json)([
  generateImageDescriptor,
  Schema.decodeUnknownSync(ManagedMcpServerToolSchema)(resizeImageDescriptor),
])

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

const failedResult = (name: string, message: string) => ({
  content: [{ type: "text", text: `${name} failed: ${message}` }],
  isError: true,
})

export function runImageServer() {
  return Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const services = yield* Effect.context<Path.Path | FileSystem.FileSystem>()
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

    const hostFor =
      (callId: string): ImageHostCall =>
      (input) =>
        Effect.gen(function* () {
          nextHostRequest += 1
          const id = `outer-image-host-${nextHostRequest}`
          const reply = yield* Deferred.make<Message>()
          pending.set(id, reply)
          send({
            id,
            method: IMAGE_MCP_METHOD,
            params: { callId, ...input },
          })
          const answered = yield* Deferred.await(reply).pipe(
            Effect.ensuring(Effect.sync(() => pending.delete(id))),
          )
          if (answered.error !== undefined)
            return yield* Effect.fail(new Error(answered.error.message))
          return answered.result
        })

    const answerCall = (id: JsonRpcId, params: unknown) =>
      Effect.gen(function* () {
        const call = Schema.decodeUnknownOption(CallToolParamsSchema)(params)
        if (Option.isNone(call))
          return send({
            id,
            error: { code: -32602, message: "Invalid tool call." },
          })
        const name = call.value.name
        if (
          name !== generateImageDescriptor.name &&
          name !== resizeImageDescriptor.name
        )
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
              "Images are made only for a Task's tool call.",
            ),
          })
        const args = call.value.arguments ?? {}
        const result = yield* Effect.gen(function* () {
          if (name === resizeImageDescriptor.name)
            return yield* resizeImage(callId, args)
          const text = yield* generateImage(hostFor(callId), args)
          return { content: [{ type: "text", text }] }
        }).pipe(
          Effect.provide(services),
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
                  serverInfo: {
                    name: "outer-images",
                    version: SERVER_VERSION,
                  },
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
