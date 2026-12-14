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
import { Option, Schema } from "effect"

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

function programList(
  message: ExecutorMcpMessage,
  programs: ReadonlySet<string>,
): ExecutorMcpMessage {
  return Option.match(decodeToolListMessage(message), {
    onNone: () => message,
    onSome: (listed) => ({
      ...listed,
      result: {
        ...listed.result,
        tools: listed.result.tools
          .filter((tool) => programs.has(tool.name))
          .map((tool) => ({
            ...tool,
            _meta: { ...tool._meta, [CLAUDE_ALWAYS_LOAD_META]: true },
          })),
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

class OuterMcpBridge extends McpServer {
  private connection: ExecutorMcpConnection | undefined
  private readonly outerMcp: ExecutorPorts["outerMcp"]
  private readonly correlation: ClaudeToolUseCorrelation
  private readonly programs: ReadonlySet<string>

  constructor(
    outerMcp: ExecutorPorts["outerMcp"],
    correlation: ClaudeToolUseCorrelation,
    programs: ReadonlySet<string>,
  ) {
    super({ name: OUTER_MCP_SERVER_NAME, version: "1" })
    this.outerMcp = outerMcp
    this.correlation = correlation
    this.programs = programs
  }

  override async connect(transport: Transport): Promise<void> {
    this.connection?.close()
    let order: Promise<void> = Promise.resolve()
    const connection = this.outerMcp.connect((message) => {
      order = order
        .then(() =>
          transport.send(
            JSONRPCMessageSchema.parse(programList(message, this.programs)),
          ),
        )
        .catch(() => undefined)
    })
    this.connection = connection
    transport.onmessage = (message) =>
      Option.map(decodeMcpMessage(message), (decoded) => {
        const call = decodeToolCallMessage(decoded)
        if (Option.isSome(call) && !this.programs.has(call.value.params.name)) {
          if ("id" in message)
            void transport
              .send(
                JSONRPCMessageSchema.parse({
                  jsonrpc: "2.0",
                  id: message.id,
                  error: {
                    code: -32601,
                    message: "This Task cannot call that tool.",
                  },
                }),
              )
              .catch(() => undefined)
          return
        }
        connection.send(withCallId(decoded, this.correlation))
      })
    transport.onclose = () => connection.close()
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
  programs: ReadonlySet<string>,
): McpServer {
  return new OuterMcpBridge(outerMcp, correlation, programs)
}
