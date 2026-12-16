import {
  type BrowserCall,
  type BrowserRuntime,
  type BrowserTarget,
  createTaskBrowsers,
  type TaskEgress,
} from "#browser/browser"
import { BrowserToolError } from "#browser/page"
import { browserTools } from "#browser/tools"
import {
  TASK_FILE_MCP_METHOD,
  TaskFileAnswerSchema,
} from "@outer/gate/contracts/place-call"
import {
  PLACE_TASK_END_MCP_METHOD,
  PlaceTaskEndSchema,
} from "@outer/gate/contracts/place-server"
import {
  Deferred,
  Effect,
  Fiber,
  Option,
  Queue,
  Schema,
  Stdio,
  Stream,
} from "effect"

const decodeTaskFile = (answer: Schema.Json) =>
  Schema.decodeUnknownEffect(TaskFileAnswerSchema)(answer).pipe(
    Effect.mapError(
      () =>
        new BrowserToolError({
          message:
            "Outer answered the file's read in a shape this browser does not read.",
        }),
    ),
  )

const CALL_META_KEY = "outer/call"
const TASK_META_KEY = "outer/task"
const EGRESS_META_KEY = "outer/egress"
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
  _meta: Schema.optional(
    Schema.Struct({
      [CALL_META_KEY]: Schema.optional(Schema.NonEmptyString),
      [TASK_META_KEY]: Schema.optional(Schema.NonEmptyString),
      [EGRESS_META_KEY]: Schema.optional(
        Schema.Struct({
          proxy: Schema.NonEmptyString,
          authorityFile: Schema.optional(Schema.NonEmptyString),
          authority: Schema.optional(Schema.NonEmptyString),
        }),
      ),
    }),
  ),
})

type JsonObject = Schema.Schema.Type<typeof Schema.JsonObject>

export type BrowserHostAsk = (
  method: string,
  params: JsonObject,
) => Effect.Effect<Schema.Json, BrowserToolError>

type BrowserRuntimeSource = (
  ask: BrowserHostAsk,
  callId: string,
) => Effect.Effect<BrowserRuntime, BrowserToolError>

const toolsByName = new Map(
  browserTools.map((tool) => [tool.descriptor.name, tool] as const),
)
const listedTools = Schema.decodeUnknownSync(Schema.Json)(
  browserTools.map((tool) => tool.descriptor),
)

const failedResult = (name: string, message: string) => ({
  content: [{ type: "text", text: `${name} failed: ${message}` }],
  isError: true,
})

export function runBrowserServer(input: {
  readonly target: BrowserTarget
  readonly runtime: BrowserRuntimeSource
}) {
  return Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const browsers = createTaskBrowsers(input.target)
    yield* Effect.addFinalizer(() => browsers.dispose)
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

    const ask: BrowserHostAsk = (method, params) =>
      Effect.gen(function* () {
        nextHostRequest += 1
        const id = `outer-browser-host-${nextHostRequest}`
        const reply = yield* Deferred.make<Message>()
        pending.set(id, reply)
        send({ id, method, params })
        const answered = yield* Deferred.await(reply).pipe(
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        )
        if (answered.error !== undefined)
          return yield* new BrowserToolError({
            message: answered.error.message,
          })
        return answered.result ?? null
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
        const tool = toolsByName.get(name)
        if (tool === undefined)
          return send({
            id,
            result: failedResult(
              name,
              `This server has no tool named ${name}.`,
            ),
          })
        const meta = call.value._meta
        const callId = meta?.[CALL_META_KEY]
        const taskId = meta?.[TASK_META_KEY]
        if (callId === undefined || taskId === undefined)
          return send({
            id,
            result: failedResult(
              name,
              "The browser tools only run inside a Task.",
            ),
          })
        const egress: TaskEgress | undefined =
          meta?.[EGRESS_META_KEY] === undefined
            ? undefined
            : {
                proxy: meta[EGRESS_META_KEY].proxy,
                authorityFile: meta[EGRESS_META_KEY].authorityFile,
                authority: meta[EGRESS_META_KEY].authority,
              }
        const browserCall: BrowserCall = {
          taskId,
          egress,
          runtime: () => Effect.runPromise(input.runtime(ask, callId)),
          readTaskFile: (path) =>
            Effect.runPromise(
              ask(TASK_FILE_MCP_METHOD, { callId, path }).pipe(
                Effect.flatMap(decodeTaskFile),
                Effect.map((file) => Buffer.from(file.content, "base64")),
              ),
            ),
        }
        const result = yield* tool
          .run(browsers, browserCall, call.value.arguments ?? {})
          .pipe(
            Effect.map((answer) =>
              "content" in answer ? answer : { content: answer },
            ),
            Effect.catch((cause) =>
              Effect.succeed(failedResult(name, cause.message)),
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
        if (message.method === PLACE_TASK_END_MCP_METHOD) {
          const end = Schema.decodeUnknownOption(PlaceTaskEndSchema)(
            message.params,
          )
          if (Option.isNone(end)) {
            send({
              id,
              error: {
                code: -32602,
                message: "A Task's ending names its task.",
              },
            })
            return
          }
          const taskId = end.value.task
          const ended = browsers.tabsOf(taskId).length
          yield* browsers.closeTask(taskId).pipe(
            Effect.match({
              onSuccess: () => send({ id, result: { ended } }),
              onFailure: (error) =>
                send({ id, error: { code: -32603, message: error.message } }),
            }),
          )
          return
        }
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
                    name: "outer-browser",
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
