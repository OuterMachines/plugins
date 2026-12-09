import type { CodexAppServerConnection } from "#codex/codex-app-server"
import {
  CODEX_APPS_HOOK_TOOL_PREFIX,
  CODEX_APPS_MCP_SERVER,
} from "#codex/native-tools"
import {
  McpToolAnnotationHintsSchema,
  mcpToolAnnotations,
  type ToolAnnotations,
} from "@outer/gate/contracts/callable-admission"
import { Effect, Option, Schema } from "effect"

const CodexAppToolSchema = Schema.Struct({
  name: Schema.String,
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
type CodexAppTool = Schema.Schema.Type<typeof CodexAppToolSchema>

const CodexAppsStatusSchema = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      tools: Schema.Record(Schema.String, CodexAppToolSchema),
    }),
  ),
})

export type CodexAppCall = {
  readonly app: string | undefined
  readonly tool: string
  readonly annotations: ToolAnnotations | undefined
}

function sanitized(name: string) {
  const slug = name
    .trim()
    .replace(/[^A-Za-z0-9]/gu, "-")
    .toLowerCase()
    .replace(/^-+|-+$/gu, "")
  return (slug.length === 0 ? "app" : slug).replaceAll("-", "_")
}

function connectorName(tool: CodexAppTool) {
  const name = tool._meta?.connector_name ?? tool._meta?.connector_display_name
  return name === undefined || name.trim().length === 0 ? undefined : name
}

function codexAppHookToolName(tool: CodexAppTool) {
  const app = connectorName(tool)
  const raw = sanitized(tool.name)
  const prefixes = [app, tool._meta?.connector_id].flatMap((value) =>
    value === undefined || value.trim().length === 0 ? [] : [sanitized(value)],
  )
  const stripped =
    prefixes
      .map((prefix) => (raw.startsWith(prefix) ? raw.slice(prefix.length) : ""))
      .find((rest) => rest.length > 0) ?? raw
  const namespace = (
    app === undefined
      ? CODEX_APPS_MCP_SERVER
      : `${CODEX_APPS_MCP_SERVER}__${sanitized(app)}`
  ).replace(/_+$/u, "")
  return `mcp__${namespace}__${stripped.replace(/^_+/u, "")}`
}

export function isCodexAppHookTool(toolName: string) {
  return toolName.startsWith(CODEX_APPS_HOOK_TOOL_PREFIX)
}

export function codexAppCall(
  connection: Pick<CodexAppServerConnection, "request">,
  threadId: string | undefined,
  hookToolName: string,
) {
  return connection
    .request("mcpServerStatus/list", {
      serverName: CODEX_APPS_MCP_SERVER,
      detail: "toolsAndAuthOnly",
      ...(threadId === undefined ? {} : { threadId }),
    })
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(CodexAppsStatusSchema)),
      Effect.map((status) =>
        status.data
          .filter((server) => server.name === CODEX_APPS_MCP_SERVER)
          .flatMap((server) => Object.values(server.tools))
          .find((tool) => codexAppHookToolName(tool) === hookToolName),
      ),
      Effect.option,
      Effect.map(Option.flatMap(Option.fromNullishOr)),
      Effect.map(
        (found): CodexAppCall =>
          Option.match(found, {
            onNone: () => ({
              app: undefined,
              tool: hookToolName,
              annotations: undefined,
            }),
            onSome: (tool) => ({
              app: connectorName(tool),
              tool: tool.name,
              annotations: mcpToolAnnotations(tool.annotations ?? undefined),
            }),
          }),
      ),
    )
}
