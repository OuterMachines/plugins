import type {
  Conversation,
  ScriptedModelAdapterFactory,
  ScriptedStep,
} from "@outermachines/flauxde/server"
import { Code, ConnectError } from "@connectrpc/connect"
import { encodeEnvelope } from "@connectrpc/connect/protocol"
import {
  createEndStreamSerialization,
  endStreamFlag,
} from "@connectrpc/connect/protocol-connect"
import { Deferred, Effect, Option, Schema, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { loadCursorScriptedWire } from "#cursor/scripted-wire"
import * as BunServices from "@outer/utils/bun-services"

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const CONVERSATION_TOO_LONG =
  "Your conversation is too long. Please try starting a new conversation or shortening your message."
const CURSOR_SUMMARIZE_REQUEST = "/compress"
const RunSchema = Schema.Struct({
  runRequest: Schema.Struct({
    conversationState: Schema.optional(JsonObject),
    conversationId: Schema.optional(Schema.String),
    action: Schema.optional(
      Schema.Struct({
        summarizeAction: Schema.optional(Schema.Struct({})),
        userMessageAction: Schema.optional(
          Schema.Struct({
            userMessage: Schema.optional(
              Schema.Struct({
                text: Schema.optional(Schema.String),
                selectedContext: Schema.optional(
                  Schema.Struct({
                    selectedImages: Schema.optional(
                      Schema.Array(
                        Schema.Struct({
                          data: Schema.optional(Schema.String),
                          mimeType: Schema.optional(Schema.String),
                        }),
                      ),
                    ),
                  }),
                ),
              }),
            ),
          }),
        ),
      }),
    ),
    requestedModel: Schema.optional(
      Schema.Struct({ modelId: Schema.optional(Schema.String) }),
    ),
  }),
})
const ExecSchema = Schema.Struct({
  execClientMessage: Schema.Struct({ id: Schema.Number }),
})
const ExecFailureSchema = Schema.Struct({
  execClientControlMessage: Schema.Struct({
    throw: Schema.Struct({ id: Schema.Number, error: Schema.String }),
  }),
})
const decodeExecFailure = Schema.decodeUnknownOption(ExecFailureSchema)
const decodeRun = Schema.decodeUnknownOption(RunSchema)
const decodeExec = Schema.decodeUnknownOption(ExecSchema)
const text = (value: Schema.Json | undefined) =>
  typeof value === "string" ? value : ""
const object = (value: Schema.Json | undefined) =>
  Schema.is(JsonObject)(value) ? value : {}
const nativeToolDeclarations: ReadonlyArray<{
  readonly name: string
  readonly schema: Schema.Json
}> = [
  {
    name: "write",
    schema: {
      type: "object",
      properties: { path: { type: "string" }, fileText: { type: "string" } },
      required: ["path", "fileText"],
    },
  },
  {
    name: "read",
    schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "grep",
    schema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        outputMode: { type: "string" },
      },
      required: ["pattern"],
    },
  },
]
const nativeTools = nativeToolDeclarations.map((tool) => ({
  ...tool,
  freeform: false,
  deferred: false,
}))

type CursorExecArgs = {
  readonly field: "writeArgs" | "readArgs" | "grepArgs" | "mcpArgs"
  readonly value: Schema.JsonObject
}

function execArgs(
  step: Extract<ScriptedStep, { kind: "tool_call" }>,
  tools: ReadonlyArray<Schema.JsonObject>,
): CursorExecArgs {
  const args = object(step.input)
  if (step.name === "write")
    return {
      field: "writeArgs",
      value: {
        path: text(args.path),
        fileText: text(args.fileText ?? args.content),
        toolCallId: step.id,
      },
    }
  if (step.name === "read")
    return {
      field: "readArgs",
      value: { path: text(args.path), toolCallId: step.id },
    }
  if (step.name === "grep")
    return {
      field: "grepArgs",
      value: {
        pattern: text(args.pattern),
        path: text(args.path),
        glob: text(args.glob),
        outputMode: text(args.outputMode) || "content",
        toolCallId: step.id,
      },
    }
  const tool = tools.find(
    (candidate) =>
      text(candidate.name) === step.name ||
      text(candidate.toolName) === step.name,
  )
  return {
    field: "mcpArgs",
    value: {
      name: text(tool?.name) || step.name,
      args,
      toolCallId: step.id,
      providerIdentifier: text(tool?.providerIdentifier),
      toolName: text(tool?.toolName) || step.name,
      serverIdentifier: text(tool?.serverIdentifier),
    },
  }
}

function toolCall(
  step: Extract<ScriptedStep, { kind: "tool_call" }>,
  args: Schema.JsonObject,
  returned?: Schema.Json,
): Schema.JsonObject {
  const result = object(object(returned).execClientMessage)
  if (step.name === "write") {
    const input = args
    const write = object(result.writeResult)
    const success = object(write.success)
    return {
      editToolCall: {
        args: { path: text(input.path), streamContent: text(input.fileText) },
        ...(returned === undefined
          ? {}
          : {
              result:
                write.success === undefined
                  ? { error: { error: JSON.stringify(write) } }
                  : {
                      success: {
                        path: text(input.path),
                        afterFullFileContent:
                          text(success.fileContentAfterWrite) ||
                          text(input.fileText),
                      },
                    },
            }),
      },
    }
  }
  if (step.name === "read") {
    const input = args
    const read = object(result.readResult)
    const success = object(read.success)
    return {
      readToolCall: {
        args: { path: text(input.path) },
        ...(returned === undefined
          ? {}
          : {
              result:
                read.success === undefined
                  ? { error: { errorMessage: JSON.stringify(read) } }
                  : {
                      success: {
                        path: text(success.path) || text(input.path),
                        content: text(success.content),
                        totalLines: Number(success.totalLines ?? 0),
                        fileSize: Number(success.fileSize ?? 0),
                      },
                    },
            }),
      },
    }
  }
  if (step.name === "grep")
    return {
      grepToolCall: {
        args,
        ...(returned === undefined ? {} : { result: result.grepResult ?? {} }),
      },
    }
  return {
    mcpToolCall: {
      args,
      ...(returned === undefined ? {} : { result: result.mcpResult ?? {} }),
    },
  }
}

const RequestContextToolsSchema = Schema.Struct({
  execClientMessage: Schema.Struct({
    requestContextResult: Schema.Struct({
      success: Schema.Struct({
        requestContext: Schema.Struct({
          tools: Schema.optional(Schema.Array(JsonObject)),
        }),
      }),
    }),
  }),
})
const decodeRequestContextTools = Schema.decodeUnknownOption(
  RequestContextToolsSchema,
)

const toolSchema = (tool: Schema.JsonObject): Schema.Json => {
  if (typeof tool.inputSchemaJson !== "string")
    return tool.inputSchema ?? tool.parameters ?? {}
  return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(
    tool.inputSchemaJson,
  )
}

const SCRIPTED_ACCESS_TOKEN = "scripted-cursor-access"

export const cursorScriptedModelAdapter: ScriptedModelAdapterFactory = {
  id: "cursor.agent",
  open: (control) =>
    Effect.gen(function* () {
      const wire = yield* loadCursorScriptedWire
      const runs = new Map<
        string,
        Deferred.Deferred<typeof RunSchema.Type, Error>
      >()
      const results = new Map<string, Deferred.Deferred<Schema.Json, Error>>()
      const conversations = new Map<string, Conversation>()
      const waiting = <A>(
        entries: Map<string, Deferred.Deferred<A, Error>>,
        id: string,
      ) =>
        Effect.gen(function* () {
          const present = entries.get(id)
          if (present !== undefined) return present
          if (entries.size >= 128)
            return yield* Effect.fail(
              new Error("Cursor scripted pending request limit reached."),
            )
          const gate = yield* Deferred.make<A, Error>()
          entries.set(id, gate)
          return gate
        })
      let sequence = 0
      const handle = (request: HttpServerRequest.HttpServerRequest) =>
        Effect.gen(function* () {
          const path = new URL(request.url, "http://scripted").pathname
          if (path === "/auth/exchange_user_api_key")
            return HttpServerResponse.jsonUnsafe({
              accessToken: SCRIPTED_ACCESS_TOKEN,
            })
          if (path === "/v1/models")
            return HttpServerResponse.jsonUnsafe({
              items: [
                { id: "default", displayName: "Scripted Cursor" },
                {
                  id: "grok-4.7",
                  displayName: "Scripted Cursor on a named model",
                },
              ],
            })
          if (request.method !== "POST")
            return HttpServerResponse.empty({ status: 405 })
          const bytes = new Uint8Array(
            yield* request.arrayBuffer.pipe(
              Effect.provideService(
                HttpServerRequest.MaxBodySize,
                BigInt(1_048_576),
              ),
            ),
          )
          if (path === "/aiserver.v1.BidiService/BidiAppend") {
            const append = yield* Effect.try(() => wire.append(bytes))
            const run = decodeRun(append.message)
            if (Option.isSome(run))
              yield* Deferred.succeed(
                yield* waiting(runs, append.requestId),
                run.value,
              )
            const failure = decodeExecFailure(append.message)
            if (Option.isSome(failure)) {
              const thrown = failure.value.execClientControlMessage.throw
              const gate = results.get(`${append.requestId}:${thrown.id}`)
              if (gate !== undefined)
                yield* Deferred.fail(
                  gate,
                  new Error(thrown.error.slice(0, 1024)),
                )
            }
            const result = decodeExec(append.message)
            if (Option.isSome(result)) {
              const gate = results.get(
                `${append.requestId}:${result.value.execClientMessage.id}`,
              )
              if (gate !== undefined)
                yield* Deferred.succeed(gate, append.message)
            }
            return HttpServerResponse.uint8Array(wire.response(path, {}), {
              contentType: "application/proto",
            })
          }
          if (path !== "/agent.v1.AgentService/RunSSE") {
            yield* Effect.try(() => wire.request(path, bytes))
            const value: Schema.Json = path.endsWith("/GetUsableModels")
              ? {
                  models: [
                    { modelId: "default", displayName: "Scripted Cursor" },
                    {
                      modelId: "grok-4.7",
                      displayName: "Scripted Cursor on a named model",
                    },
                  ],
                }
              : {}
            return HttpServerResponse.uint8Array(wire.response(path, value), {
              contentType: "application/proto",
            })
          }
          if (
            request.headers["authorization"] !==
            `Bearer ${SCRIPTED_ACCESS_TOKEN}`
          )
            return HttpServerResponse.empty({ status: 401 })
          const allowed = request.headers["x-cursor-agent-allowed-tools"]
            ?.split(",")
            .map((name) => name.trim())
            .filter((name) => name.length > 0)
          const native =
            allowed === undefined
              ? nativeTools
              : allowed
                  .filter((name) => name !== "mcp_tool_call")
                  .map((name) => {
                    const declared = nativeTools.find(
                      (tool) =>
                        (tool.name === "write" ? "edit" : tool.name) +
                          "_tool_call" ===
                        name,
                    )
                    return (
                      declared ?? {
                        name,
                        schema: {},
                        freeform: false,
                        deferred: false,
                      }
                    )
                  })
          const requestId = yield* wire.streamRequestId(bytes)
          const run = yield* Deferred.await(
            yield* waiting(runs, requestId),
          ).pipe(
            Effect.timeout("20 seconds"),
            Effect.ensuring(Effect.sync(() => runs.delete(requestId))),
          )
          const contextId = ++sequence
          const contextKey = `${requestId}:${contextId}`
          const contextGate = yield* waiting(results, contextKey)
          let tools: ReadonlyArray<Schema.JsonObject> = []
          const conversationId = run.runRequest.conversationId ?? requestId
          let conversation: Conversation = {
            messages: [
              ...(conversations.get(conversationId)?.messages ?? []),
              {
                role: "user",
                parts: [
                  {
                    kind: "text",
                    text:
                      run.runRequest.action?.summarizeAction === undefined
                        ? (run.runRequest.action?.userMessageAction?.userMessage
                            ?.text ?? "")
                        : CURSOR_SUMMARIZE_REQUEST,
                  },
                  ...(
                    run.runRequest.action?.userMessageAction?.userMessage
                      ?.selectedContext?.selectedImages ?? []
                  ).flatMap((image) =>
                    image.data === undefined || image.mimeType === undefined
                      ? []
                      : [
                          {
                            kind: "image" as const,
                            mediaType: image.mimeType,
                            dataBase64: image.data,
                          },
                        ],
                  ),
                ],
              },
            ],
            tools: native,
          }
          const end = (error?: ConnectError, metadata = new Headers()) =>
            encodeEnvelope(
              endStreamFlag,
              createEndStreamSerialization(undefined).serialize({
                metadata,
                ...(error === undefined ? {} : { error }),
              }),
            )
          const compressing =
            run.runRequest.action?.summarizeAction !== undefined
          const committed = (held: Conversation) => {
            conversations.set(conversationId, held)
            if (conversations.size > 128) {
              const oldest = conversations.keys().next().value
              if (oldest !== undefined) conversations.delete(oldest)
            }
          }
          const checkpointOf = (
            held: Conversation,
            pendingToolCalls: Array<string> = [],
          ) =>
            wire.frame({
              conversationCheckpointUpdate: {
                ...run.runRequest.conversationState,
                ...(pendingToolCalls.length === 0 ? {} : { pendingToolCalls }),
                tokenDetails: {
                  usedTokens: held.messages.length,
                  maxTokens: 200_000,
                },
              },
            })
          const stream = (depth: number): Stream.Stream<Uint8Array, Error> =>
            Stream.unwrap(
              Effect.gen(function* () {
                if (depth >= 128)
                  return Stream.make(
                    end(
                      new ConnectError(
                        "Scripted Cursor turn limit reached.",
                        Code.ResourceExhausted,
                      ),
                    ),
                  )
                const planned = yield* control.plan(request, {
                  api: "cursor-agent",
                  conversation,
                  model: run.runRequest.requestedModel?.modelId,
                  stream: true,
                  maxOutputTokens: null,
                  callPrefix: "cursor_call_",
                  cachePrompt: {
                    tools,
                    system: [],
                    messages: conversation.messages,
                    coverage: "cursor-history",
                    conversationId,
                  },
                })
                if (planned.providerFailure === "context_too_long") {
                  const refused = new ConnectError(
                    CONVERSATION_TOO_LONG,
                    Code.InvalidArgument,
                  )
                  refused.details.push({
                    type: wire.errorDetailsType(),
                    value: wire.conversationTooLong(CONVERSATION_TOO_LONG),
                  })
                  return Stream.make(
                    end(
                      refused,
                      new Headers({
                        "x-cursor-inference-request-error-type":
                          "CONVERSATION_TOO_LONG",
                      }),
                    ),
                  )
                }
                if (planned.providerFailure !== null)
                  return Stream.make(
                    end(
                      new ConnectError(
                        "The scripted Cursor route cannot yet answer as Cursor's service does when it fails a reply inside its stream.",
                        Code.Unimplemented,
                      ),
                    ),
                  )
                if (
                  planned.failure !== null ||
                  planned.rateLimited ||
                  planned.resetsAt !== undefined
                )
                  return Stream.make(
                    end(
                      new ConnectError(
                        planned.failure ?? "Scripted rate limit.",
                        planned.failure !== null
                          ? Code.InvalidArgument
                          : Code.ResourceExhausted,
                      ),
                    ),
                  )
                const parts: Array<Stream.Stream<Uint8Array, Error>> = []
                const pendingToolCalls = planned.steps.flatMap((step) =>
                  step.kind === "tool_call"
                    ? [
                        JSON.stringify({
                          role: "assistant",
                          content: [
                            {
                              type: "tool-call",
                              toolCallId: step.id,
                              toolName: step.name,
                            },
                          ],
                        }),
                      ]
                    : [],
                )
                let hasTools = false
                for (const step of planned.steps) {
                  if (step.kind === "text") {
                    parts.push(
                      compressing
                        ? Stream.make(
                            wire.frame({
                              interactionUpdate: { summaryStarted: {} },
                            }),
                            wire.frame({
                              interactionUpdate: {
                                summary: { summary: step.text },
                              },
                            }),
                            wire.frame({
                              interactionUpdate: { summaryCompleted: {} },
                            }),
                          )
                        : Stream.make(
                            wire.frame({
                              interactionUpdate: {
                                textDelta: { text: step.text },
                              },
                            }),
                          ),
                    )
                    continue
                  }
                  const namesPendingToolCalls = !hasTools
                  hasTools = true
                  const id = ++sequence
                  const key = `${requestId}:${id}`
                  const gate = yield* waiting(results, key)
                  const args = execArgs(step, tools)
                  parts.push(
                    Stream.suspend(() =>
                      Stream.make(
                        wire.frame({
                          interactionUpdate: {
                            toolCallStarted: {
                              callId: step.id,
                              toolCall: toolCall(step, args.value),
                            },
                          },
                        }),
                        ...(namesPendingToolCalls
                          ? [checkpointOf(conversation, pendingToolCalls)]
                          : []),
                        wire.frame({
                          execServerMessage: {
                            id,
                            execId: step.id,
                            [args.field]: args.value,
                          },
                        }),
                      ),
                    ),
                  )
                  parts.push(
                    Stream.fromEffect(
                      Deferred.await(gate).pipe(
                        Effect.timeout("60 seconds"),
                        Effect.tap((result) =>
                          Effect.sync(() => {
                            conversation = {
                              ...conversation,
                              messages: [
                                ...conversation.messages,
                                {
                                  role: "assistant",
                                  parts: [
                                    {
                                      kind: "tool_call",
                                      id: step.id,
                                      name: step.name,
                                    },
                                  ],
                                },
                                {
                                  role: "user",
                                  parts: [
                                    {
                                      kind: "tool_result",
                                      id: step.id,
                                      text: JSON.stringify(result),
                                    },
                                  ],
                                },
                              ],
                            }
                          }),
                        ),
                        Effect.map((result) =>
                          wire.frame({
                            interactionUpdate: {
                              toolCallCompleted: {
                                callId: step.id,
                                toolCall: toolCall(step, args.value, result),
                              },
                            },
                          }),
                        ),
                        Effect.ensuring(Effect.sync(() => results.delete(key))),
                      ),
                    ),
                  )
                }
                parts.push(
                  hasTools
                    ? Stream.fromEffect(
                        Effect.sync(() => {
                          committed(conversation)
                          return checkpointOf(conversation)
                        }),
                      ).pipe(
                        Stream.concat(Stream.suspend(() => stream(depth + 1))),
                      )
                    : Stream.fromEffect(
                        Effect.sync(() => {
                          const said = planned.steps.filter(
                            (step) => step.kind === "text",
                          )
                          committed({
                            ...conversation,
                            messages: compressing
                              ? [{ role: "user", parts: said }]
                              : [
                                  ...conversation.messages,
                                  { role: "assistant", parts: said },
                                ],
                          })
                          return wire.frame({
                            interactionUpdate: {
                              turnEnded:
                                planned.usage === null
                                  ? { inputTokens: "12", outputTokens: "4" }
                                  : {
                                      inputTokens: String(planned.usage.input),
                                      outputTokens: String(
                                        planned.usage.output,
                                      ),
                                      cacheReadTokens: String(
                                        planned.usage.cacheRead ?? 0,
                                      ),
                                      cacheWriteTokens: String(
                                        planned.usage.cacheWrite ?? 0,
                                      ),
                                    },
                            },
                          })
                        }),
                      ).pipe(
                        Stream.concat(
                          Stream.suspend(() =>
                            Stream.make(
                              checkpointOf(
                                conversations.get(conversationId) ??
                                  conversation,
                              ),
                              end(),
                            ),
                          ),
                        ),
                      ),
                )
                return Stream.fromIterable(parts).pipe(Stream.flatten())
              }),
            )
          const withContext = Stream.make(
            wire.frame({
              execServerMessage: {
                id: contextId,
                execId: `request-context-${contextId}`,
                requestContextArgs: {},
              },
            }),
          ).pipe(
            Stream.concat(
              Stream.unwrap(
                Deferred.await(contextGate).pipe(
                  Effect.timeout("30 seconds"),
                  Effect.ensuring(
                    Effect.sync(() => results.delete(contextKey)),
                  ),
                  Effect.map((answered) => {
                    const offered = Option.match(
                      decodeRequestContextTools(answered),
                      {
                        onNone: () => [],
                        onSome: (context) =>
                          context.execClientMessage.requestContextResult.success
                            .requestContext.tools ?? [],
                      },
                    )
                    tools =
                      allowed === undefined || allowed.includes("mcp_tool_call")
                        ? offered
                        : []
                    conversation = {
                      ...conversation,
                      tools: [
                        ...native,
                        ...tools.map((tool) => ({
                          name: text(tool.toolName) || text(tool.name),
                          schema: toolSchema(tool),
                          freeform: false,
                          deferred: false,
                        })),
                      ],
                    }
                    return stream(0)
                  }),
                ),
              ),
            ),
          )
          return HttpServerResponse.stream(
            withContext.pipe(
              Stream.catch((error) =>
                Stream.make(
                  end(new ConnectError(error.message, Code.Internal)),
                ),
              ),
            ),
            {
              contentType: "application/connect+proto",
              headers: { "connect-protocol-version": "1" },
            },
          )
        })
      return {
        supports: (path: string) =>
          path === "/auth/exchange_user_api_key" ||
          path === "/v1/models" ||
          wire.supports(path),
        handle,
      }
    }).pipe(Effect.provide(BunServices.layer)),
}
