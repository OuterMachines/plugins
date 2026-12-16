import { runtimePackNpmPins } from "#outer-plugin-claude/runtime-pack-pins"
import {
  CLAUDE_CODE_RUNTIME_PACK_ID,
  claudeCodeRuntimePackProvision,
} from "#outer-plugin-claude/runtime-pack-provision"
import type { ToolAnnotations } from "@outer/gate/contracts/callable-admission"
import {
  HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  type HarnessToolCapabilityManifest,
  READ_ONLY_TOOL,
} from "@outer/services/processor"
import { runtimePackProvisionFingerprint } from "@outer/services/runtime-executable"

export const CLAUDE_CODE_HARNESS_ID = "claude-code"
export const CLAUDE_CODE_SUBAGENT_TOOL = "Agent"
export const CLAUDE_HELPER_HANDBACK_TOOL = "SubagentHandback"
const CLAUDE_COMMAND_TOOL = "Bash"
export { CLAUDE_CODE_RUNTIME_PACK_ID }
export const CLAUDE_CODE_RUNTIME_PACK_ENTRYPOINT = "claude"
export const CLAUDE_AGENT_SDK_VERSION = runtimePackNpmPins.version

const CLAUDE_CODE_RUNTIME_PACK_DIGEST = runtimePackProvisionFingerprint(
  claudeCodeRuntimePackProvision,
)

const stringProperty = { type: "string" }
const integerProperty = { type: "integer" }
const booleanProperty = { type: "boolean" }
const placeProperty = {
  type: "string",
  description:
    "Use an authorized Place ID from tools.places.list(). Omit this field for the current workspace.",
}

const WORLD_READ: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
}
const FILE_REPLACE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
}
const FILE_EDIT: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
}
const HELPER: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
}
const COMMAND: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
}

export const claudeCodeHarnessToolManifest = {
  schemaVersion: HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  harnessId: CLAUDE_CODE_HARNESS_ID,
  harnessVersion: CLAUDE_AGENT_SDK_VERSION,
  runtimePackId: CLAUDE_CODE_RUNTIME_PACK_ID,
  runtimePackVersion: CLAUDE_AGENT_SDK_VERSION,
  runtimePackDigest: CLAUDE_CODE_RUNTIME_PACK_DIGEST,
  tools: [
    {
      name: "Read",
      description: "Reads a file from the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          file_path: stringProperty,
          path: stringProperty,
          offset: integerProperty,
          limit: integerProperty,
          pages: stringProperty,
          place: placeProperty,
        },
        required: ["file_path"],
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["file_path", "path"] },
    },
    {
      name: "Glob",
      description: "Finds workspace files by glob pattern.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: stringProperty,
          path: stringProperty,
          place: placeProperty,
        },
        required: ["pattern"],
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["path"] },
    },
    {
      name: "Grep",
      description: "Searches workspace file contents.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: stringProperty,
          path: stringProperty,
          glob: stringProperty,
          output_mode: {
            type: "string",
            enum: ["content", "files_with_matches", "count"],
          },
          place: placeProperty,
        },
        required: ["pattern"],
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["path"] },
    },
    {
      name: "TodoWrite",
      description: "Maintains the session task list.",
      inputSchema: {
        type: "object",
        properties: { todos: { type: "array" } },
        required: ["todos"],
      },
      annotations: READ_ONLY_TOOL,
    },
    {
      name: "Write",
      description: "Writes a file in the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          file_path: stringProperty,
          path: stringProperty,
          content: stringProperty,
          place: placeProperty,
        },
        required: ["file_path", "content"],
      },
      annotations: FILE_REPLACE,
      edits: { paths: ["file_path", "path"] },
    },
    {
      name: "Edit",
      description: "Replaces text in a workspace file.",
      inputSchema: {
        type: "object",
        properties: {
          file_path: stringProperty,
          path: stringProperty,
          old_string: stringProperty,
          new_string: stringProperty,
          replace_all: booleanProperty,
          place: placeProperty,
        },
        required: ["file_path", "old_string", "new_string"],
      },
      annotations: FILE_EDIT,
      edits: { paths: ["file_path", "path"] },
    },
    {
      name: "NotebookEdit",
      description: "Edits a Jupyter notebook cell in the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          notebook_path: stringProperty,
          cell_id: stringProperty,
          new_source: stringProperty,
          place: placeProperty,
        },
        required: ["notebook_path", "new_source"],
      },
      annotations: FILE_EDIT,
      edits: { paths: ["notebook_path"] },
    },
    {
      name: CLAUDE_COMMAND_TOOL,
      description: "Runs a shell command in the Invocation cell.",
      inputSchema: {
        type: "object",
        properties: {
          command: stringProperty,
          timeout: integerProperty,
          description: stringProperty,
          place: placeProperty,
        },
        required: ["command"],
      },
      annotations: COMMAND,
    },
    {
      name: "TaskStop",
      description: "Stops a background command it started.",
      inputSchema: {
        type: "object",
        properties: { task_id: stringProperty },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: CLAUDE_CODE_SUBAGENT_TOOL,
      description:
        "Starts Claude's own helper agent on this machine and files; each of its tool calls is checked like Claude's own.",
      inputSchema: {
        type: "object",
        properties: {
          description: stringProperty,
          prompt: stringProperty,
          subagent_type: stringProperty,
        },
        required: ["description", "prompt"],
      },
      annotations: HELPER,
    },
    {
      name: "WebFetch",
      description: "Fetches a URL from the public web.",
      inputSchema: {
        type: "object",
        properties: { url: stringProperty, prompt: stringProperty },
        required: ["url", "prompt"],
      },
      annotations: WORLD_READ,
      web: true,
    },
    {
      name: "WebSearch",
      description: "Searches the public web.",
      inputSchema: {
        type: "object",
        properties: { query: stringProperty },
        required: ["query"],
      },
      annotations: WORLD_READ,
      web: true,
    },
  ],
} as const satisfies HarnessToolCapabilityManifest
