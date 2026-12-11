import type { ToolAnnotations } from "@outer/gate/contracts/callable-admission"
import {
  HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  type HarnessToolCapabilityManifest,
  READ_ONLY_TOOL,
} from "@outer/services/processor"

export const PI_CODING_AGENT_ADAPTER_ID = "pi-coding-agent" as const
export const PI_CODING_AGENT_VERSION = "1.9.1" as const
const PI_CODING_AGENT_PACKAGE = "@earendil-works/pi-coding-agent"
const PI_CODING_AGENT_PACKAGE_INTEGRITY =
  "sha512-IAzHs+gTRro5W8vYKXeiP2MX6XgfjcTdTO/bflQQRRdlYz5j3cQHAS1wpJne1/kBCOyTxnGMxqmk5DpQHZkmLw=="

export const PI_CODEMODE_TOOL = "codemode"

const stringProperty = { type: "string" }
const numberProperty = { type: "number" }
export const PI_PLACE_PROPERTY = {
  type: "string",
  description:
    "Id of the place to act in, as the places tool lists them; leave it out to act in the Task's place in use",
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
const SCRIPT: ToolAnnotations = {
  readOnlyHint: false,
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

export const piHarnessToolManifest = {
  schemaVersion: HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  harnessId: PI_CODING_AGENT_ADAPTER_ID,
  harnessVersion: PI_CODING_AGENT_VERSION,
  runtimePackId: PI_CODING_AGENT_PACKAGE,
  runtimePackVersion: PI_CODING_AGENT_VERSION,
  runtimePackDigest: PI_CODING_AGENT_PACKAGE_INTEGRITY,
  tools: [
    {
      name: "read",
      description: "Reads a file from the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          offset: numberProperty,
          limit: numberProperty,
          place: PI_PLACE_PROPERTY,
        },
        required: ["path"],
      },
      annotations: READ_ONLY_TOOL,
    },
    {
      name: "bash",
      description:
        "Runs a shell command in the Task's place in use, or in the place it names.",
      inputSchema: {
        type: "object",
        properties: {
          command: stringProperty,
          timeout: numberProperty,
          place: PI_PLACE_PROPERTY,
        },
        required: ["command"],
      },
      annotations: COMMAND,
    },
    {
      name: "edit",
      description: "Replaces exact text in a workspace file.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: { oldText: stringProperty, newText: stringProperty },
              required: ["oldText", "newText"],
            },
          },
          place: PI_PLACE_PROPERTY,
        },
        required: ["path", "edits"],
      },
      annotations: FILE_EDIT,
      edits: { paths: ["path"] },
    },
    {
      name: "write",
      description: "Writes a file in the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          content: stringProperty,
          place: PI_PLACE_PROPERTY,
        },
        required: ["path", "content"],
      },
      annotations: FILE_REPLACE,
      edits: { paths: ["path"] },
    },
    {
      name: PI_CODEMODE_TOOL,
      description:
        "Runs a JavaScript program that calls Pi's tools and Outer's tools; each call goes through the same checks as a direct one.",
      inputSchema: {
        type: "object",
        properties: { code: stringProperty },
        required: ["code"],
      },
      annotations: SCRIPT,
      codeMode: true,
    },
  ],
} as const satisfies HarnessToolCapabilityManifest

export const PI_NATIVE_TOOL_NAMES: ReadonlyArray<string> =
  piHarnessToolManifest.tools.map((tool) => tool.name)
