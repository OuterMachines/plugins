import {
  type ExecutorMcpConnection,
  type ExecutorMcpMessage,
  type ExecutorPorts,
  type ExecutorToolSpec,
  OUTER_MCP_SERVER_NAME,
  OUTER_MCP_TOOL_PREFIX,
} from "@outer/processor/executor"
import {
  createMcpExtension,
  type ExtensionFactory,
  type McpExposure,
  type McpTransportFactory,
} from "@earendil-works/pi-coding-agent"
import { Option, Predicate, Schema } from "effect"

const OUTER_TOOL_TIMEOUT_SECONDS = 86_400

export function piOuterToolName(name: string) {
  return `${OUTER_MCP_TOOL_PREFIX}${name}`.replaceAll(/[^A-Za-z0-9_]/gu, "_")
}

const JsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number])
const JsonRpcMessageSchema = Schema.Union([
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: JsonRpcIdSchema,
    method: Schema.String,
    params: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    method: Schema.String,
    params: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: JsonRpcIdSchema,
    result: Schema.Unknown,
  }),
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: JsonRpcIdSchema,
    error: Schema.Struct({
      code: Schema.Number,
      message: Schema.String,
      data: Schema.optional(Schema.Unknown),
    }),
  }),
])
const decodeJsonRpcMessage = Schema.decodeUnknownOption(JsonRpcMessageSchema)
const decodeJson = Schema.decodeUnknownOption(Schema.Json)

const ToolCallSchema = Schema.Struct({
  method: Schema.Literal("tools/call"),
  params: Schema.Struct({ name: Schema.String }),
})
const decodeToolCall = Schema.decodeUnknownOption(ToolCallSchema)
const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
const decodeJsonRecord = Schema.decodeUnknownOption(JsonRecordSchema)

const ListRequestSchema = Schema.Struct({
  id: JsonRpcIdSchema,
  method: Schema.Literal("tools/list"),
})
const decodeListRequest = Schema.decodeUnknownOption(ListRequestSchema)
const ListAnswerSchema = Schema.Struct({
  id: JsonRpcIdSchema,
  result: Schema.Struct({ tools: Schema.Array(Schema.Unknown) }),
})
const decodeListAnswer = Schema.decodeUnknownOption(ListAnswerSchema)

export function piOuterToolExposure(
  tool: ExecutorToolSpec,
  ownCodeMode: boolean,
): McpExposure {
  const exposure = tool.exposure ?? "direct"
  if (!ownCodeMode) return exposure === "code_mode" ? "hidden" : "direct"
  return exposure === "code_mode"
    ? "codemode"
    : exposure === "search"
      ? "deferred"
      : "direct"
}

function withCallId(
  message: ExecutorMcpMessage,
  take: (toolName: string) => string | undefined,
): ExecutorMcpMessage {
  const call = decodeToolCall(message)
  const record = decodeJsonRecord(message)
  if (Option.isNone(call) || Option.isNone(record)) return message
  const callId = take(call.value.params.name)
  const params = Option.getOrElse(
    decodeJsonRecord(record.value.params),
    (): Schema.Schema.Type<typeof JsonRecordSchema> => ({}),
  )
  return callId === undefined
    ? message
    : {
        ...record.value,
        params: {
          ...params,
          _meta: {
            ...Option.getOrElse(
              decodeJsonRecord(params._meta),
              (): Schema.Schema.Type<typeof JsonRecordSchema> => ({}),
            ),
            callId,
          },
        },
      }
}

type PiOuterMcp = {
  readonly extension: ExtensionFactory
  readonly observe: (toolName: string, toolCallId: string) => void
  readonly listed: Promise<void>
}

export function piOuterMcp(input: {
  readonly outerMcp: ExecutorPorts["outerMcp"]
  readonly exposures: ReadonlyMap<string, McpExposure>
  readonly logPath: string
}): PiOuterMcp {
  const pending = new Map<string, Array<string>>()
  const outerNames = new Map(
    [...input.exposures.keys()].map((name) => [piOuterToolName(name), name]),
  )
  let markListed: () => void = () => undefined
  const listed = new Promise<void>((resolve) => {
    markListed = resolve
  })
  const createTransport: McpTransportFactory = () => {
    const receivers = new Set<
      (message: Schema.Schema.Type<typeof JsonRpcMessageSchema>) => void
    >()
    const closers = new Set<() => void>()
    const lists = new Set<string | number>()
    let connection: ExecutorMcpConnection | undefined
    return {
      start: async () => {
        connection = input.outerMcp.connect((message) => {
          Option.map(decodeListAnswer(message), (answer) => {
            if (lists.delete(answer.id)) markListed()
          })
          Option.map(decodeJsonRpcMessage(message), (decoded) => {
            for (const receive of receivers) receive(decoded)
          })
        })
      },
      send: async (message) => {
        Option.map(decodeListRequest(message), (request) =>
          lists.add(request.id),
        )
        Option.map(decodeJson(message), (decoded) =>
          connection?.send(
            withCallId(decoded, (name) => pending.get(name)?.shift()),
          ),
        )
      },
      close: async () => {
        connection?.close()
        connection = undefined
        for (const close of closers) close()
      },
      onMessage: (receive) => {
        receivers.add(receive)
        return () => {
          receivers.delete(receive)
        }
      },
      onError: () => () => undefined,
      onClose: (close) => {
        closers.add(close)
        return () => {
          closers.delete(close)
        }
      },
    }
  }
  return {
    extension: createMcpExtension({
      loadConfig: () => ({
        servers: [
          {
            name: OUTER_MCP_SERVER_NAME,
            source: OUTER_MCP_SERVER_NAME,
            scope: "extension",
            config: {
              type: "http",
              url: `http://${OUTER_MCP_SERVER_NAME}.invalid/mcp`,
              headers: { Authorization: "Bearer in-process" },
              exposure: "hidden",
              toolExposure: Object.fromEntries(input.exposures),
              timeout: OUTER_TOOL_TIMEOUT_SECONDS,
            },
          },
        ],
        autoEnableCodemode: false,
        errors: [],
      }),
      createTransport,
      logPath: input.logPath,
    }),
    observe: (toolName, toolCallId) => {
      const name = outerNames.get(toolName)
      if (
        name === undefined ||
        !Predicate.isString(toolCallId) ||
        toolCallId.length === 0
      )
        return
      pending.set(name, [...(pending.get(name) ?? []), toolCallId])
    },
    listed,
  }
}
