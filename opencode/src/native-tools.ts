import type { ToolAnnotations } from "@outer/gate/contracts/callable-admission"
import {
  HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  type HarnessToolCapabilityManifest,
  READ_ONLY_TOOL,
} from "@outer/services/processor"
import {
  OPENCODE_CODE_MODE_TOOL,
  OPENCODE_HARNESS_ID,
  OPENCODE_RUNTIME_PACK_ID,
} from "#opencode/config"
import { OPENCODE_PLACE_DESCRIPTION } from "#opencode/opencode-places"

const stringProperty = { type: "string" }
const numberProperty = { type: "number" }
const booleanProperty = { type: "boolean" }
const placeProperty = {
  type: "string",
  description: OPENCODE_PLACE_DESCRIPTION,
}

const COMMAND: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
}
const FILE_EDIT: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
}
const FILE_REPLACE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
}
const WEB_READ: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
}
const DELEGATES: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
}

export const openCodeHarnessToolManifest = (input: {
  readonly version: string
  readonly runtimePackDigest: string
}): HarnessToolCapabilityManifest => ({
  schemaVersion: HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  harnessId: OPENCODE_HARNESS_ID,
  harnessVersion: input.version,
  runtimePackId: OPENCODE_RUNTIME_PACK_ID,
  runtimePackVersion: input.version,
  runtimePackDigest: input.runtimePackDigest,
  tools: [
    {
      name: "shell",
      description: "Runs a shell command in the Task's place.",
      inputSchema: {
        type: "object",
        properties: {
          command: stringProperty,
          workdir: stringProperty,
          timeout: numberProperty,
          background: booleanProperty,
          place: placeProperty,
        },
        required: ["command"],
      },
      annotations: COMMAND,
    },
    {
      name: "read",
      description: "Reads a file or lists a directory.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          offset: numberProperty,
          limit: numberProperty,
          place: placeProperty,
        },
        required: ["path"],
      },
      annotations: READ_ONLY_TOOL,
    },
    {
      name: "glob",
      description: "Finds files by name pattern.",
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
    },
    {
      name: "grep",
      description: "Searches file contents.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: stringProperty,
          path: stringProperty,
          include: stringProperty,
          place: placeProperty,
        },
        required: ["pattern"],
      },
      annotations: READ_ONLY_TOOL,
    },
    {
      name: "patch",
      description: "Applies a patch that adds, updates or deletes files.",
      inputSchema: {
        type: "object",
        properties: {
          patchText: stringProperty,
          place: placeProperty,
        },
        required: ["patchText"],
      },
      annotations: FILE_EDIT,
      edits: { patch: "patchText" },
    },
    {
      name: "edit",
      description: "Replaces exact text in a file.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          oldString: stringProperty,
          newString: stringProperty,
          replaceAll: booleanProperty,
          place: placeProperty,
        },
        required: ["path", "oldString", "newString"],
      },
      annotations: FILE_EDIT,
      edits: { paths: ["filePath", "path"] },
    },
    {
      name: "write",
      description: "Writes a whole file.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          content: stringProperty,
          place: placeProperty,
        },
        required: ["path", "content"],
      },
      annotations: FILE_REPLACE,
      edits: { paths: ["filePath", "path"] },
    },
    {
      name: "webfetch",
      description: "Fetches a web page for the model.",
      inputSchema: {
        type: "object",
        properties: { url: stringProperty, format: stringProperty },
        required: ["url"],
      },
      annotations: WEB_READ,
      web: true,
    },
    {
      name: "websearch",
      description: "Searches the web for the model.",
      inputSchema: {
        type: "object",
        properties: { query: stringProperty },
        required: ["query"],
      },
      annotations: WEB_READ,
      web: true,
    },
    {
      name: "question",
      description: "Asks the person a question and waits for the answer.",
      inputSchema: {
        type: "object",
        properties: { questions: { type: "array" } },
        required: ["questions"],
      },
      annotations: READ_ONLY_TOOL,
    },
    {
      name: "skill",
      description: "Loads one of OpenCode's skills into the conversation.",
      inputSchema: {
        type: "object",
        properties: { id: stringProperty },
        required: ["id"],
      },
      annotations: READ_ONLY_TOOL,
    },
    {
      name: "subagent",
      description:
        "Runs one of OpenCode's agents in a child session; its tool calls pass the same checks.",
      inputSchema: {
        type: "object",
        properties: {
          agent: stringProperty,
          description: stringProperty,
          prompt: stringProperty,
        },
        required: ["agent", "description", "prompt"],
      },
      annotations: DELEGATES,
    },
    {
      name: OPENCODE_CODE_MODE_TOOL,
      description:
        "Runs a JavaScript program in OpenCode's code mode; each tool it calls passes the same checks as a direct call.",
      inputSchema: {
        type: "object",
        properties: { code: stringProperty },
        required: ["code"],
      },
      annotations: DELEGATES,
      codeMode: true,
    },
  ],
})
