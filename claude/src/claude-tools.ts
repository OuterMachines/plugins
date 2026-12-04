import {
  type ExecutorMcpConnection,
  type ExecutorMcpMessage,
  type ExecutorPorts,
  OUTER_MCP_SERVER_NAME,
  OUTER_MCP_TOOL_PREFIX,
} from "@outer/processor/executor"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js"
import type { ClaudeToolResult } from "#outer-plugin-claude/claude-places"
import { Option, Schema } from "effect"

type ClaudeStandIns = {
  readonly tools: () => Promise<
    ReadonlyArray<{
      readonly name: string
      readonly defer: boolean
      readonly description: string
      readonly inputSchema: Readonly<Record<string, Schema.Json>>
    }>
  >
  readonly handles: (name: string) => boolean
  readonly call: (
    name: string,
    input: Schema.Json,
    toolCallId: string,
    signal: AbortSignal,
  ) => Promise<ClaudeToolResult>
}

const StandInCallSchema = Schema.Struct({
  id: Schema.Union([Schema.String, Schema.Number]),
  method: Schema.Literal("tools/call"),
  params: Schema.Struct({
    name: Schema.String,
    arguments: Schema.optional(Schema.Json),
    _meta: Schema.optional(
      Schema.StructWithRest(
        Schema.Struct({
          "claudecode/toolUseId": Schema.optional(Schema.NonEmptyString),
        }),
        [Schema.Record(Schema.String, Schema.Json)],
      ),
    ),
  }),
})
const decodeStandInCall = Schema.decodeUnknownOption(StandInCallSchema)

const CancelledSchema = Schema.Struct({
  method: Schema.Literal("notifications/cancelled"),
  params: Schema.Struct({
    requestId: Schema.Union([Schema.String, Schema.Number]),
  }),
})
const decodeCancelled = Schema.decodeUnknownOption(CancelledSchema)

const ToolListRequestSchema = Schema.Struct({
  id: Schema.Union([Schema.String, Schema.Number]),
  method: Schema.Literal("tools/list"),
})
const decodeToolListRequest = Schema.decodeUnknownOption(ToolListRequestSchema)
const READ_ONLY_STAND_INS = new Set(["Read", "Glob", "Grep"])

type ListedStandIn = {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, Schema.Json>>
  annotations?: { readonly readOnlyHint: true }
  _meta?: { readonly [CLAUDE_ALWAYS_LOAD_META]: true }
}

const ToolCallMessageSchema = Schema.StructWithRest(
  Schema.Struct({
    method: Schema.Literal("tools/call"),
    params: Schema.StructWithRest(
      Schema.Struct({
        name: Schema.String,
        _meta: Schema.optional(
          Schema.StructWithRest(
            Schema.Struct({
              "claudecode/toolUseId": Schema.optional(Schema.NonEmptyString),
            }),
            [Schema.Record(Schema.String, Schema.Json)],
          ),
        ),
      }),
      [Schema.Record(Schema.String, Schema.Json)],
    ),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)
const decodeToolCallMessage = Schema.decodeUnknownOption(ToolCallMessageSchema)
const decodeMcpMessage = Schema.decodeUnknownOption(Schema.Json)

export const CLAUDE_TOOL_SEARCH_TOOL = "ToolSearch"
const CLAUDE_ALWAYS_LOAD_META = "anthropic/alwaysLoad"

const ListedToolSchema = Schema.StructWithRest(
  Schema.Struct({
    name: Schema.String,
    _meta: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)
const ToolListMessageSchema = Schema.StructWithRest(
  Schema.Struct({
    result: Schema.StructWithRest(
      Schema.Struct({ tools: Schema.Array(ListedToolSchema) }),
      [Schema.Record(Schema.String, Schema.Json)],
    ),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)
const decodeToolListMessage = Schema.decodeUnknownOption(ToolListMessageSchema)

function withLoadingMarks(
  message: ExecutorMcpMessage,
  deferred: ReadonlySet<string>,
): ExecutorMcpMessage {
  return Option.match(decodeToolListMessage(message), {
    onNone: () => message,
    onSome: (listed) => ({
      ...listed,
      result: {
        ...listed.result,
        tools: listed.result.tools.map((tool) =>
          deferred.has(tool.name)
            ? tool
            : {
                ...tool,
                _meta: { ...tool._meta, [CLAUDE_ALWAYS_LOAD_META]: true },
              },
        ),
      },
    }),
  })
}

export function claudeTranscriptToolName(name: string): string {
  return name.startsWith(OUTER_MCP_TOOL_PREFIX)
    ? name.slice(OUTER_MCP_TOOL_PREFIX.length)
    : name
}

export interface ClaudeToolUseCorrelation {
  observe(toolName: string, toolUseId: string): void
  take(toolName: string): string | undefined
}

export function makeClaudeToolUseCorrelation(): ClaudeToolUseCorrelation {
  const pending = new Map<string, string[]>()
  return {
    observe(toolName, toolUseId) {
      const queue = pending.get(toolName) ?? []
      queue.push(toolUseId)
      pending.set(toolName, queue)
    },
    take(toolName) {
      return pending.get(toolName)?.shift()
    },
  }
}

function withCallId(
  message: ExecutorMcpMessage,
  correlation: ClaudeToolUseCorrelation,
): ExecutorMcpMessage {
  return Option.match(decodeToolCallMessage(message), {
    onNone: () => message,
    onSome: (call) => {
      const callId =
        call.params._meta?.["claudecode/toolUseId"] ??
        correlation.take(call.params.name)
      return callId === undefined
        ? message
        : {
            ...call,
            params: { ...call.params, _meta: { ...call.params._meta, callId } },
          }
    },
  })
}

async function withStandIns(
  message: ExecutorMcpMessage,
  standIns: ClaudeStandIns | undefined,
  listing: ReadonlySet<string>,
): Promise<ExecutorMcpMessage> {
  if (standIns === undefined) return message
  const listed = decodeToolListMessage(message)
  if (Option.isNone(listed)) return message
  const id = Schema.decodeUnknownOption(
    Schema.Struct({ id: Schema.Union([Schema.String, Schema.Number]) }),
  )(message)
  if (Option.isNone(id) || !listing.has(String(id.value.id))) return message
  const added = await standIns.tools()
  return {
    ...listed.value,
    result: {
      ...listed.value.result,
      tools: [
        ...listed.value.result.tools,
        ...added.map((tool) => {
          const listed: ListedStandIn = {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          }
          if (READ_ONLY_STAND_INS.has(tool.name))
            listed.annotations = { readOnlyHint: true }
          if (!tool.defer) listed._meta = { [CLAUDE_ALWAYS_LOAD_META]: true }
          return listed
        }),
      ],
    },
  }
}

class OuterMcpBridge extends McpServer {
  private connection: ExecutorMcpConnection | undefined
  private readonly outerMcp: ExecutorPorts["outerMcp"]
  private readonly correlation: ClaudeToolUseCorrelation
  private readonly deferred: ReadonlySet<string>
  private readonly standIns: ClaudeStandIns | undefined

  constructor(
    outerMcp: ExecutorPorts["outerMcp"],
    correlation: ClaudeToolUseCorrelation,
    deferred: ReadonlySet<string>,
    standIns: ClaudeStandIns | undefined,
  ) {
    super({ name: OUTER_MCP_SERVER_NAME, version: "1" })
    this.outerMcp = outerMcp
    this.correlation = correlation
    this.deferred = deferred
    this.standIns = standIns
  }

  override async connect(transport: Transport): Promise<void> {
    this.connection?.close()
    const standIns = this.standIns
    const listing = new Set<string>()
    const running = new Map<string, AbortController>()
    let order: Promise<void> = Promise.resolve()
    const deliver = (message: ExecutorMcpMessage) => {
      order = order
        .then(async () => {
          const marked = withLoadingMarks(message, this.deferred)
          const shown = await withStandIns(marked, standIns, listing).catch(
            () => marked,
          )
          await transport.send(JSONRPCMessageSchema.parse(shown))
        })
        .catch(() => undefined)
    }
    const connection = this.outerMcp.connect(deliver)
    this.connection = connection
    transport.onmessage = (message) =>
      Option.map(decodeMcpMessage(message), (decoded) => {
        const listed = decodeToolListRequest(decoded)
        if (Option.isSome(listed)) listing.add(String(listed.value.id))
        const cancelled = decodeCancelled(decoded)
        const stopped = Option.isSome(cancelled)
          ? running.get(String(cancelled.value.params.requestId))
          : undefined
        if (stopped !== undefined) {
          stopped.abort("Claude Code cancelled the call.")
          return
        }
        const standIn = decodeStandInCall(decoded)
        if (
          standIns !== undefined &&
          Option.isSome(standIn) &&
          standIns.handles(standIn.value.params.name)
        ) {
          const call = standIn.value
          const toolCallId =
            call.params._meta?.["claudecode/toolUseId"] ??
            this.correlation.take(call.params.name) ??
            `${call.params.name}:${String(call.id)}`
          const requestId = String(call.id)
          const controller = new AbortController()
          running.set(requestId, controller)
          void standIns
            .call(
              call.params.name,
              call.params.arguments ?? {},
              toolCallId,
              controller.signal,
            )
            .finally(() => {
              if (running.get(requestId) === controller)
                running.delete(requestId)
            })
            .catch(
              (cause: Error): ClaudeToolResult => ({
                content: [
                  {
                    type: "text",
                    text: `${call.params.name} did not run: ${cause.message}`,
                  },
                ],
                isError: true,
              }),
            )
            .then((result) =>
              controller.signal.aborted
                ? undefined
                : transport.send(
                    JSONRPCMessageSchema.parse({
                      jsonrpc: "2.0",
                      id: call.id,
                      result,
                    }),
                  ),
            )
            .catch(() => undefined)
          return
        }
        connection.send(withCallId(decoded, this.correlation))
      })
    transport.onclose = () => {
      for (const controller of running.values())
        controller.abort("Claude Code's connection to Outer's tools closed.")
      running.clear()
      connection.close()
    }
    await transport.start()
  }

  override async close(): Promise<void> {
    this.connection?.close()
    this.connection = undefined
  }
}

export function makeOuterMcpBridge(
  outerMcp: ExecutorPorts["outerMcp"],
  correlation: ClaudeToolUseCorrelation,
  deferred: ReadonlySet<string>,
  standIns?: ClaudeStandIns,
): McpServer {
  return new OuterMcpBridge(outerMcp, correlation, deferred, standIns)
}

export function claudeDeferredTools(
  tools: ReadonlyArray<{ readonly name: string; readonly exposure?: string }>,
): ReadonlySet<string> {
  return new Set(
    tools.filter((tool) => tool.exposure === "search").map((tool) => tool.name),
  )
}
