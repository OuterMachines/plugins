import {
  HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  type HarnessToolCapabilityManifest,
} from "@outer/services/processor"
import { CODEX_HARNESS_ID, CODEX_PINNED_VERSION } from "#codex/version-policy"
import { CODEX_CHATGPT_ROUTE_ID } from "#codex/harness-egress"

export const CODEX_WEB_SEARCH_TOOL = "web_search"
export const CODEX_PATCH_TOOL = "file_change"
export const CODEX_IMAGE_GENERATION_TOOL = "image_generation"
export const CODEX_APP_TOOL = "app"
export const CODEX_APPS_MCP_SERVER = "codex_apps"
export const CODEX_SUBAGENT_FEATURES = [
  "multi_agent",
  "multi_agent_v2",
] as const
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
      name: CODEX_PATCH_TOOL,
      description:
        "Apply a Codex Begin Patch block to Task-relative paths in the selected Place. Use Add File, Update File, Move to or Delete File. Pass place separately from the patch.",
      inputSchema: {
        type: "object",
        properties: { patch: { type: "string" }, place: { type: "string" } },
        additionalProperties: false,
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
      web: true,
      routes: [CODEX_CHATGPT_ROUTE_ID],
    },
    {
      name: CODEX_APP_TOOL,
      description:
        "List currently permitted ChatGPT app operations with an optional query, then call one by its returned operationId with arguments. IDs are scoped to this Task connection.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", maxLength: 256 },
          operationId: { type: "string" },
          arguments: { type: "object" },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      callHints: true,
      routes: [CODEX_CHATGPT_ROUTE_ID],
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
  ],
})

export const CODEX_TERMINAL_FEATURE = "unified_exec_tty"

export function codexToolThreadConfig(input: {
  readonly imageGeneration: boolean
  readonly webSearch: boolean
  readonly mcpServers: ReadonlyArray<string>
}) {
  return {
    "features.shell_tool": false,
    [`features.${CODEX_TERMINAL_FEATURE}`]: false,
    "features.view_image": false,
    "features.image_generation": input.imageGeneration,
    "tools.update_plan.enabled": false,
    "tools.experimental_request_user_input.enabled": false,
    "features.default_mode_request_user_input": false,
    web_search: input.webSearch ? "cached" : "disabled",
    "agents.enabled": false,
    "features.hooks": false,
    "features.standalone_web_search": input.webSearch,
    ...Object.fromEntries(
      [...CODEX_SUBAGENT_FEATURES, ...CODEX_REPLACED_TOOL_FEATURES].map(
        (feature) => [`features.${feature}`, false],
      ),
    ),
    mcp_servers: codexMcpServersOffTable(input.mcpServers),
  }
}

export function codexMcpServersOffTable(
  mcpServers: ReadonlyArray<string>,
): Record<string, { readonly enabled: false }> {
  return Object.fromEntries(
    mcpServers.map((name) => [name, { enabled: false } as const]),
  )
}
