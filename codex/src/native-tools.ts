import {
  type ExecutorMcpEndpoint,
  type ExecutorPromptPart,
  type ExecutorToolSpec,
  OUTER_DEFERRED_MCP_SERVER_NAME,
  OUTER_DEFERRED_MCP_TOOL_PREFIX,
  OUTER_MCP_SERVER_NAME,
  OUTER_MCP_TOOL_PREFIX,
} from "@outer/processor/executor"
import {
  HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  type HarnessToolCapabilityManifest,
  READ_ONLY_TOOL,
} from "@outer/services/processor"
import { CODEX_HARNESS_ID, CODEX_PINNED_VERSION } from "#codex/version-policy"
import { CODEX_CHATGPT_ROUTE_ID } from "#codex/harness-egress"

export const CODEX_WEB_SEARCH_TOOL = "web_search"
export const CODEX_COMMAND_TOOL = "command_execution"
export const CODEX_PATCH_TOOL = "file_change"
const CODEX_PLAN_TOOL = "update_plan"
const CODEX_IMAGE_TOOL = "view_image"
export const CODEX_IMAGE_GENERATION_TOOL = "image_generation"
export const CODEX_IMAGE_GENERATION_HOOK_TOOL = "image_genimagegen"
export const CODEX_APP_TOOL = "app"
export const CODEX_APPS_MCP_SERVER = "codex_apps"
export const CODEX_APPS_HOOK_TOOL_PREFIX = `mcp__${CODEX_APPS_MCP_SERVER}__`

export const CODEX_TOOL_SEARCH_TOOL = "tool_search"

export const CODEX_SUBAGENT_TOOL = "spawn_agent"
export const CODEX_SUBAGENT_FEATURES = [
  "multi_agent",
  "multi_agent_v2",
] as const
const CODEX_SUBAGENT_TOOL_NAMES = [
  "spawn_agent",
  "send_input",
  "resume_agent",
  "wait_agent",
  "close_agent",
  "send_message",
  "followup_task",
  "interrupt_agent",
  "list_agents",
]
const CODEX_SUBAGENT_NAMESPACES = ["", "collaboration", "multi_agent_v1"]
export const CODEX_SUBAGENT_HOOK_TOOLS: ReadonlyArray<string> =
  CODEX_SUBAGENT_NAMESPACES.flatMap((namespace) =>
    CODEX_SUBAGENT_TOOL_NAMES.map((name) => `${namespace}${name}`),
  )

export const CODEX_REPLACED_TOOL_FEATURES = [
  "goals",
  "apps",
  "plugins",
  "tool_suggest",
  "browser_use",
  "computer_use",
  "sleep_tool",
  "request_permissions_tool",
  "token_budget",
  "send_message_to_user_async",
  "current_time_reminder",
  "deferred_executor",
] as const

const mcpServerProperty = { type: "string" }

export const codexHarnessToolManifest = (
  runtimePackDigest: string,
): HarnessToolCapabilityManifest => ({
  schemaVersion: HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  harnessId: CODEX_HARNESS_ID,
  harnessVersion: CODEX_PINNED_VERSION,
  runtimePackId: "openai.codex",
  runtimePackVersion: CODEX_PINNED_VERSION,
  runtimePackDigest,
  tools: [
    {
      name: CODEX_COMMAND_TOOL,
      description: "Runs a command in the Task's place.",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    {
      name: CODEX_PATCH_TOOL,
      description: "Applies a patch in the Task's place.",
      inputSchema: {
        type: "object",
        properties: { patch: { type: "string" } },
        required: ["patch"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      edits: { patch: "patch" },
    },
    {
      name: CODEX_PLAN_TOOL,
      description: "Keeps Codex's own plan for the turn.",
      inputSchema: {
        type: "object",
        properties: { plan: { type: "array" } },
        required: ["plan"],
      },
      annotations: READ_ONLY_TOOL,
    },
    {
      name: CODEX_IMAGE_TOOL,
      description: "Shows the model an image file from the place.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      annotations: READ_ONLY_TOOL,
    },
    {
      name: CODEX_IMAGE_GENERATION_TOOL,
      description:
        "Generates or edits an image with OpenAI's image model through the Task's model connection.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          transparent_background: { type: "boolean" },
          referenced_image_paths: { type: "array", items: { type: "string" } },
          num_last_images_to_include: { type: "integer" },
        },
        required: ["prompt"],
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      image: true,
      routes: [CODEX_CHATGPT_ROUTE_ID],
    },
    {
      name: CODEX_APP_TOOL,
      description:
        "Calls a tool of an app connected to the agent's ChatGPT sign-in.",
      inputSchema: {
        type: "object",
        properties: {
          app: { type: "string" },
          tool: { type: "string" },
          arguments: { type: "object" },
        },
        required: ["tool"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      callHints: true,
    },
    {
      name: CODEX_WEB_SEARCH_TOOL,
      description: "Searches the web for the model.",
      inputSchema: { type: "object", properties: {} },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      web: true,
    },
    {
      name: CODEX_SUBAGENT_TOOL,
      description:
        "Starts Codex's own helper agents on this machine and files; each of their tool calls is checked like Codex's own.",
      inputSchema: {
        type: "object",
        properties: { message: { type: "string" } },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    {
      name: "list_mcp_resources",
      description: "Lists the resources of the thread's MCP servers.",
      inputSchema: {
        type: "object",
        properties: { server: mcpServerProperty },
      },
      annotations: READ_ONLY_TOOL,
    },
    {
      name: "list_mcp_resource_templates",
      description: "Lists the resource templates of the thread's MCP servers.",
      inputSchema: {
        type: "object",
        properties: { server: mcpServerProperty },
      },
      annotations: READ_ONLY_TOOL,
    },
    {
      name: "read_mcp_resource",
      description: "Reads one resource from one of the thread's MCP servers.",
      inputSchema: {
        type: "object",
        properties: { server: mcpServerProperty, uri: { type: "string" } },
        required: ["server", "uri"],
      },
      annotations: READ_ONLY_TOOL,
    },
  ],
})

export const CODEX_PERMISSION_MCP_SERVER = "outer_permissions"
export const CODEX_TERMINAL_FEATURE = "unified_exec_tty"

export type CodexPermissionServer = {
  readonly url: string
  readonly tool_timeout_sec: number
}

const CODEX_OUTER_TOOL_TIMEOUT_SECONDS = 86_400
const CODEX_OUTER_STARTUP_TIMEOUT_SECONDS = 30
const CODEX_OUTER_SCHEMA_MAX_BYTES = 1_048_576

export function codexDefersOuterTool(tool: Pick<ExecutorToolSpec, "exposure">) {
  return (tool.exposure ?? "direct") !== "direct"
}

export function codexOuterToolSpelling(tools: ReadonlyArray<ExecutorToolSpec>) {
  const deferred = new Set(
    tools.filter(codexDefersOuterTool).map((tool) => tool.name),
  )
  return (name: string) =>
    `${deferred.has(name) ? OUTER_DEFERRED_MCP_TOOL_PREFIX : OUTER_MCP_TOOL_PREFIX}${name}`.replace(
      /[^A-Za-z0-9_]/gu,
      "_",
    )
}

export function codexDeferredToolsInstruction(
  tools: ReadonlyArray<ExecutorToolSpec>,
): ReadonlyArray<ExecutorPromptPart> {
  const spelled = codexOuterToolSpelling(tools)
  const deferred = tools.filter(codexDefersOuterTool)
  const ruled = deferred.filter(
    (tool) =>
      spelled(tool.name) === `${OUTER_DEFERRED_MCP_TOOL_PREFIX}${tool.name}`,
  )
  const example = ruled.reduce<ExecutorToolSpec | undefined>(
    (shortest, tool) =>
      shortest === undefined || tool.name.length < shortest.name.length
        ? tool
        : shortest,
    undefined,
  )
  if (example === undefined) return []
  const otherwise = deferred.filter((tool) => !ruled.includes(tool))
  return [
    {
      id: "codex.deferred_tools",
      text: [
        `Outer's other tools come from its MCP server "${OUTER_DEFERRED_MCP_SERVER_NAME}", which exec does not declare: find one with tools.tool_search inside exec, which gives its arguments, and call it with ${OUTER_DEFERRED_MCP_TOOL_PREFIX} before the name these instructions use: ${example.name} is ${spelled(example.name)}.`,
        ...(otherwise.length === 0
          ? []
          : [
              `These are named otherwise: ${otherwise.map((tool) => `${tool.name} is ${spelled(tool.name)}`).join(", ")}.`,
            ]),
      ].join(" "),
      change: "told",
      list: {
        added: "Tools you can now also find:",
        removed: "Tools you can no longer find:",
        entries: deferred.map((tool) => ({
          id: spelled(tool.name),
          text: spelled(tool.name),
        })),
      },
    },
  ]
}

function codexOuterServer(endpoint: ExecutorMcpEndpoint, deferred: boolean) {
  return {
    url: endpoint.url,
    http_headers: { ...endpoint.headers },
    required: true,
    startup_timeout_sec: CODEX_OUTER_STARTUP_TIMEOUT_SECONDS,
    tool_timeout_sec: CODEX_OUTER_TOOL_TIMEOUT_SECONDS,
    default_tools_approval_mode: "approve",
    omit_tools_from: deferred ? [] : ["deferred"],
    tool_input_schema_max_bytes: CODEX_OUTER_SCHEMA_MAX_BYTES,
  }
}

export function codexToolThreadConfig(input: {
  readonly nativeTools: ReadonlyArray<string>
  readonly apps: boolean
  readonly offersTools: boolean
  readonly mcpServers: ReadonlyArray<string>
  readonly permissionServer: CodexPermissionServer
  readonly outerServer: ExecutorMcpEndpoint | undefined
  readonly outerDeferredServer: ExecutorMcpEndpoint | undefined
}) {
  const on = (tool: string) => input.nativeTools.includes(tool)
  return {
    "features.shell_tool": on(CODEX_COMMAND_TOOL),
    [`features.${CODEX_TERMINAL_FEATURE}`]: false,
    "features.view_image": on(CODEX_IMAGE_TOOL),
    "features.image_generation": on(CODEX_IMAGE_GENERATION_TOOL),
    "tools.update_plan.enabled": on(CODEX_PLAN_TOOL),
    "tools.experimental_request_user_input.enabled": false,
    "features.default_mode_request_user_input": false,
    web_search: on(CODEX_WEB_SEARCH_TOOL) ? "cached" : "disabled",
    "agents.enabled": on(CODEX_SUBAGENT_TOOL),
    ...Object.fromEntries(
      CODEX_SUBAGENT_FEATURES.map((feature) => [
        `features.${feature}`,
        on(CODEX_SUBAGENT_TOOL),
      ]),
    ),
    ...Object.fromEntries(
      CODEX_REPLACED_TOOL_FEATURES.map((feature) => [
        `features.${feature}`,
        input.apps && feature === "apps",
      ]),
    ),
    ...(input.apps
      ? { "apps._default.default_tools_approval_mode": "approve" }
      : {}),
    mcp_servers: {
      ...codexMcpServersOffTable(
        input.mcpServers.filter(
          (name) =>
            name !== CODEX_PERMISSION_MCP_SERVER &&
            name !== OUTER_MCP_SERVER_NAME &&
            name !== OUTER_DEFERRED_MCP_SERVER_NAME &&
            !(input.apps && name === CODEX_APPS_MCP_SERVER),
        ),
      ),
      [CODEX_PERMISSION_MCP_SERVER]: input.offersTools
        ? input.permissionServer
        : { ...input.permissionServer, enabled: false },
      ...codexOuterServers(input.outerServer, input.outerDeferredServer),
    },
  }
}

function codexOuterServers(
  direct: ExecutorMcpEndpoint | undefined,
  deferred: ExecutorMcpEndpoint | undefined,
) {
  const servers: Record<string, ReturnType<typeof codexOuterServer>> = {}
  if (direct !== undefined)
    servers[OUTER_MCP_SERVER_NAME] = codexOuterServer(direct, false)
  if (deferred !== undefined)
    servers[OUTER_DEFERRED_MCP_SERVER_NAME] = codexOuterServer(deferred, true)
  return servers
}

export function codexMcpServersOffTable(
  mcpServers: ReadonlyArray<string>,
): Record<string, { readonly enabled: false }> {
  return Object.fromEntries(
    mcpServers.map((name) => [name, { enabled: false } as const]),
  )
}
