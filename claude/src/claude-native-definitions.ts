import type {
  ProcessorHarnessLocalEndpoint,
  ProcessorHarnessLocalHandler,
} from "@outer/processor/harness-runtime"
import type {
  Options,
  Query,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk/core"
import { Data, Deferred, Duration, Effect, Option, Schema } from "effect"

const CAPTURE_WITHIN = Duration.seconds(60)
const TOOL_SEARCH = "ToolSearch"

class ClaudeNativeDefinitionsFailure extends Data.TaggedError(
  "ClaudeNativeDefinitionsFailure",
)<{
  readonly message: string
}> {}

export type ClaudeNativeDefinition = {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, Schema.Json>>
  readonly deferred: boolean
}

const SentToolSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  input_schema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  defer_loading: Schema.optional(Schema.Boolean),
})
const SentRequestSchema = Schema.Struct({
  model: Schema.optional(Schema.String),
  stream: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Array(Schema.Json)),
})
const decodeSentRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(SentRequestSchema),
)
const decodeSentTool = Schema.decodeUnknownOption(SentToolSchema)

type SentTool = Schema.Schema.Type<typeof SentToolSchema>

function sentTools(tools: ReadonlyArray<Schema.Json>) {
  return tools.flatMap((tool) =>
    Option.match(decodeSentTool(tool), {
      onNone: (): ReadonlyArray<SentTool> => [],
      onSome: (decoded) => [decoded],
    }),
  )
}

function stopReply() {
  return new Response(
    JSON.stringify({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "Outer read this session's tool definitions and stops here.",
      },
    }),
    { status: 400, headers: { "content-type": "application/json" } },
  )
}

function toolSearchReply(model: string, names: ReadonlyArray<string>) {
  const events: ReadonlyArray<readonly [string, unknown]> = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_outer_definitions",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "toolu_outer_definitions",
          name: TOOL_SEARCH,
          input: {},
        },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify({ query: `select:${names.join(",")}` }),
        },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ]
  return new Response(
    events
      .map(
        ([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      )
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
}

type ClaudeNativeDefinitionsInput = {
  readonly key: string
  readonly wanted: ReadonlyArray<string>
  readonly serveLocalHttp: (
    handler: ProcessorHarnessLocalHandler,
  ) => Promise<ProcessorHarnessLocalEndpoint>
  readonly query: (params: {
    readonly prompt: AsyncIterable<SDKUserMessage>
    readonly options: Options
  }) => Pick<Query, "close"> & AsyncIterable<unknown>
  readonly options: (baseUrl: string) => Options
}

function captureNativeDefinitions(input: ClaudeNativeDefinitionsInput) {
  return Effect.gen(function* () {
    const captured = yield* Deferred.make<
      ReadonlyArray<ClaudeNativeDefinition>,
      ClaudeNativeDefinitionsFailure
    >()
    const found = new Map<string, ClaudeNativeDefinition>()
    const settle = () =>
      Deferred.doneUnsafe(
        captured,
        Effect.succeed(
          input.wanted.flatMap((name) => {
            const definition = found.get(name)
            return definition === undefined ? [] : [definition]
          }),
        ),
      )
    let asked = false
    const handler: ProcessorHarnessLocalHandler = async (request) => {
      const url = new URL(request.url)
      if (request.method !== "POST" || !url.pathname.endsWith("/v1/messages"))
        return stopReply()
      const sent = decodeSentRequest(await request.text())
      if (Option.isNone(sent) || sent.value.tools === undefined)
        return stopReply()
      const tools = sentTools(sent.value.tools)
      for (const tool of tools)
        if (input.wanted.includes(tool.name) && !found.has(tool.name))
          found.set(tool.name, {
            name: tool.name,
            description: tool.description ?? "",
            inputSchema: tool.input_schema ?? {},
            deferred: asked && tool.defer_loading === true,
          })
      const missing = input.wanted.filter((name) => !found.has(name))
      if (
        !asked &&
        missing.length > 0 &&
        tools.some((tool) => tool.name === TOOL_SEARCH)
      ) {
        asked = true
        return toolSearchReply(sent.value.model ?? "", missing)
      }
      settle()
      return stopReply()
    }
    const endpoint = yield* Effect.tryPromise({
      try: () => input.serveLocalHttp(handler),
      catch: (cause) =>
        new ClaudeNativeDefinitionsFailure({
          message: `Claude Code's own tool definitions could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    })
    const prompt: AsyncIterable<SDKUserMessage> = {
      async *[Symbol.asyncIterator]() {
        yield {
          type: "user",
          message: { role: "user", content: "." },
          parent_tool_use_id: null,
        }
        await Effect.runPromise(Deferred.await(captured).pipe(Effect.ignore))
      },
    }
    const session = yield* Effect.try({
      try: () =>
        input.query({ prompt, options: input.options(endpoint.baseUrl) }),
      catch: (cause) =>
        new ClaudeNativeDefinitionsFailure({
          message: `Claude Code did not start to show its tool definitions: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    }).pipe(
      Effect.onError(() =>
        Effect.promise(() => endpoint.close()).pipe(Effect.ignore),
      ),
    )
    const drained = Effect.promise(async () => {
      try {
        for await (const _frame of session)
          if (Deferred.isDoneUnsafe(captured)) break
      } catch {
        return
      }
    }).pipe(
      Effect.andThen(
        Deferred.fail(
          captured,
          new ClaudeNativeDefinitionsFailure({
            message:
              "Claude Code ended before it sent its tool definitions to the model.",
          }),
        ),
      ),
    )
    yield* Effect.forkDetach(drained)
    return yield* Deferred.await(captured).pipe(
      Effect.timeoutOrElse({
        duration: CAPTURE_WITHIN,
        orElse: () =>
          Effect.fail(
            new ClaudeNativeDefinitionsFailure({
              message:
                "Claude Code did not send its tool definitions to the model in time.",
            }),
          ),
      }),
      Effect.ensuring(
        Effect.promise(async () => {
          session.close()
          await endpoint.close()
        }),
      ),
    )
  })
}

const known = new Map<string, Promise<ReadonlyArray<ClaudeNativeDefinition>>>()

export function claudeNativeDefinitions(
  input: ClaudeNativeDefinitionsInput,
): Promise<ReadonlyArray<ClaudeNativeDefinition>> {
  const held = known.get(input.key)
  if (held !== undefined) return held
  const reading = Effect.runPromise(captureNativeDefinitions(input))
  known.set(input.key, reading)
  reading.catch(() => {
    if (known.get(input.key) === reading) known.delete(input.key)
  })
  return reading
}
