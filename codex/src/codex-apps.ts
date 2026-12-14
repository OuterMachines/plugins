import type { CodexAppServerConnection } from "#codex/codex-app-server"
import {
  CODEX_APPS_MCP_SERVER,
  CODEX_APP_TOOL,
  codexMcpServersOffTable,
} from "#codex/native-tools"
import { asRecord, trimmedString } from "#codex/codex-transcript"
import {
  McpToolAnnotationHintsSchema,
  mcpToolAnnotations,
} from "@outer/gate/contracts/callable-admission"
import {
  type ExecutorPorts,
  type ExecutorToolCall,
  type ExecutorToolResult,
  workspaceRefusal,
} from "@outer/processor/executor"
import { canonicalJsonBytes } from "@outer/utils/canonical-json"
import { Effect, Option, Schema, Scope } from "effect"

const AppTool = Schema.Struct({
  name: Schema.NonEmptyString,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  inputSchema: Schema.Json,
  outputSchema: Schema.optional(Schema.NullOr(Schema.Json)),
  annotations: Schema.optional(Schema.NullOr(McpToolAnnotationHintsSchema)),
  _meta: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        connector_id: Schema.optional(Schema.String),
        connector_name: Schema.optional(Schema.String),
        connector_display_name: Schema.optional(Schema.String),
      }),
    ),
  ),
})
type AppTool = typeof AppTool.Type
type CodexAppResult = {
  content: ReadonlyArray<Schema.Json>
  structuredContent?: Schema.Json
  isError?: true
}

const decodeStatus = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        tools: Schema.Record(Schema.String, Schema.Json),
        toolsError: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
    nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
  }),
)
const decodeTool = Schema.decodeUnknownOption(AppTool)
const decodeInput = Schema.decodeUnknownOption(
  Schema.Struct({
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
    operationId: Schema.optional(Schema.NonEmptyString),
    arguments: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  }),
)

export interface CodexAppHost {
  readonly scopeId: string
  readonly connection: CodexAppServerConnection
  readonly thread: (signal: AbortSignal) => Promise<string>
}

export function codexAppsSession(input: {
  readonly connection: CodexAppServerConnection
  readonly cwd: string
  readonly config: Readonly<Record<string, Schema.Json>>
  readonly scope: Scope.Scope
}) {
  return Effect.gen(function* () {
    const { connection, config } = input
    const open = yield* Effect.cached(
      Effect.gen(function* () {
        const response = yield* connection.request("thread/start", {
          cwd: input.cwd,
          ephemeral: true,
          environments: [],
          experimentalRawEvents: false,
          config: {
            ...config,
            web_search: "disabled",
            "features.image_generation": false,
            "features.hooks": false,
            "features.apps": true,
            "apps._default.default_tools_approval_mode": "approve",
            mcp_servers: codexMcpServersOffTable(
              Object.keys(asRecord(config.mcp_servers)).filter(
                (key) => key !== CODEX_APPS_MCP_SERVER,
              ),
            ),
          },
        })
        const threadId = trimmedString(asRecord(asRecord(response).thread).id)
        if (!threadId)
          return yield* Effect.fail(
            new Error(
              "Codex could not open the selected ChatGPT app connection.",
            ),
          )
        yield* Scope.addFinalizer(
          input.scope,
          connection
            .request("thread/unsubscribe", { threadId })
            .pipe(Effect.ignore),
        )
        return threadId
      }),
    )
    return {
      scopeId: crypto.randomUUID(),
      connection,
      thread: (signal) => Effect.runPromise(open, { signal }),
    } satisfies CodexAppHost
  })
}

async function authorizedApps(
  host: CodexAppHost,
  threadId: string,
  signal: AbortSignal,
) {
  const available = new Map<string, AppTool>()
  const ambiguous = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 16; page++) {
    const status = decodeStatus(
      await Effect.runPromise(
        host.connection.request("mcpServerStatus/list", {
          threadId,
          serverName: CODEX_APPS_MCP_SERVER,
          detail: "toolsAndAuthOnly",
          ...(cursor ? { cursor } : {}),
        }),
        { signal },
      ),
    )
    for (const server of status.data) {
      if (server.name !== CODEX_APPS_MCP_SERVER) continue
      if (server.toolsError) throw new Error("ChatGPT app discovery failed.")
      for (const raw of Object.values(server.tools)) {
        const tool = decodeTool(raw)
        if (Option.isNone(tool) || !tool.value._meta?.connector_id) continue
        if (available.has(tool.value.name)) ambiguous.add(tool.value.name)
        available.set(tool.value.name, tool.value)
      }
    }
    cursor = status.nextCursor ?? undefined
    if (!cursor) break
  }
  if (cursor) throw new Error("The ChatGPT app list was incomplete.")
  for (const key of ambiguous) available.delete(key)
  return available
}

async function operationId(host: CodexAppHost, tool: AppTool) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    canonicalJsonBytes([host.scopeId, tool]),
  )
  return Buffer.from(digest).toString("hex")
}

function connector(tool: AppTool) {
  return (
    tool._meta?.connector_display_name ??
    tool._meta?.connector_name ??
    tool._meta?.connector_id
  )
}

async function listApps(
  host: CodexAppHost,
  query: string,
  signal: AbortSignal,
) {
  const thread = await host.thread(signal)
  const catalog = await authorizedApps(host, thread, signal)
  const operations: Schema.Json[] = []
  let truncated = false
  let size = 0
  for (const tool of catalog.values()) {
    if (
      ![tool.name, connector(tool), tool.description]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase())
    )
      continue
    const operation = {
      operationId: await operationId(host, tool),
      app: connector(tool) ?? "",
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema,
    }
    size += JSON.stringify(operation).length
    if (operations.length >= 20 || size > 48_000) {
      truncated = true
      break
    }
    operations.push(operation)
  }
  return {
    content: [
      { type: "text", text: JSON.stringify({ operations, truncated }) },
    ],
  }
}

async function lookup(host: CodexAppHost, id: string, signal: AbortSignal) {
  const threadId = await host.thread(signal)
  const catalog = await authorizedApps(host, threadId, signal)
  for (const tool of catalog.values())
    if ((await operationId(host, tool)) === id) return { tool, threadId }
  return undefined
}

export async function codexAppCall(
  host: CodexAppHost,
  ports: ExecutorPorts,
  call: ExecutorToolCall,
): Promise<ExecutorToolResult> {
  const decoded = decodeInput(call.arguments, { onExcessProperty: "error" })
  if (Option.isNone(decoded))
    return workspaceRefusal(
      "Use an app query or a listed operationId and arguments.",
    )
  const { operationId: id, query, arguments: args } = decoded.value
  const { signal, toolCallId } = call
  if (id === undefined ? args !== undefined : query !== undefined)
    return workspaceRefusal("List app operations before calling one.")
  const selected = id ? await lookup(host, id, signal) : undefined
  if (id && !selected)
    return workspaceRefusal(
      "This app operation is no longer available. List the current operations again.",
    )
  const approval = await ports.authorizeNativeTool({
    toolName: CODEX_APP_TOOL,
    toolCallId,
    returnsChangedResult: true,
    arguments: selected
      ? {
          app: selected.tool._meta?.connector_id ?? "",
          tool: selected.tool.name,
          arguments: args ?? {},
        }
      : { app: "ChatGPT", tool: "list", arguments: { query: query ?? "" } },
    annotations: selected
      ? mcpToolAnnotations(selected.tool.annotations ?? undefined)
      : mcpToolAnnotations({ readOnlyHint: true, openWorldHint: false }),
  })
  if (approval.decision !== "allow") return workspaceRefusal(approval.message)
  let result: ExecutorToolResult
  if (selected && id) {
    const live = await lookup(host, id, signal)
    if (!live || live.threadId !== selected.threadId)
      result = workspaceRefusal(
        "The selected ChatGPT operation changed during approval.",
      )
    else {
      signal.throwIfAborted()
      const reply = await Effect.runPromise(
        host.connection.request("mcpServer/tool/call", {
          threadId: live.threadId,
          server: CODEX_APPS_MCP_SERVER,
          tool: live.tool.name,
          arguments: args ?? {},
        }),
        { signal },
      ).catch(() => {
        throw new Error(
          `ChatGPT operation ${toolCallId} was not confirmed. Check its outcome before retrying.`,
        )
      })
      const value = asRecord(reply)
      if (!Array.isArray(value.content))
        throw new Error(
          `ChatGPT operation ${toolCallId} returned an unreadable result. Check its outcome before retrying.`,
        )
      const response: CodexAppResult = { content: value.content }
      if (value.structuredContent !== undefined)
        response.structuredContent = value.structuredContent
      if (value.isError === true) response.isError = true
      result = response
    }
  } else result = await listApps(host, query ?? "", signal)
  await ports.recordNativeToolResult({ toolCallId })
  const hooked = await ports.hookNativeToolResult({ toolCallId, result })
  if (hooked.kind === "failed")
    return workspaceRefusal(
      "An app result hook failed. Check the operation before retrying.",
    )
  return hooked.kind === "changed" ? hooked.result : result
}
