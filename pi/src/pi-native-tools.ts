import type { ToolAnnotations } from "@outer/gate/contracts/callable-admission"
import {
  HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  type HarnessToolCapabilityManifest,
  READ_ONLY_TOOL,
} from "@outer/services/processor"

export const PI_CODING_AGENT_ADAPTER_ID = "pi-coding-agent" as const
export const PI_CODING_AGENT_VERSION = "1.10.0" as const
const PI_CODING_AGENT_PACKAGE = "@earendil-works/pi-coding-agent"
const PI_CODING_AGENT_PACKAGE_INTEGRITY =
  "sha512-9300XHCA+1ZeRH8QeDhA2JVKhDhRAtyUZ5/goIzDMy0dfmNH+K4/wtLZczrSy10KyULW3c2a6E8XLmHqr6rArg=="

const stringProperty = { type: "string" }
const numberProperty = { type: "number" }
export const PI_PLACE_PROPERTY = {
  type: "string",
  description: "Optional Place id. Defaults to the Task's active Place.",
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
          file_path: stringProperty,
          offset: numberProperty,
          limit: numberProperty,
          place: PI_PLACE_PROPERTY,
        },
        required: ["path"],
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["path", "file_path"] },
    },
    {
      name: "bash",
      description:
        "Runs a shell command in the Place named on the call or selected for this Attempt.",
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
          file_path: stringProperty,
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
      edits: { paths: ["path", "file_path"] },
    },
    {
      name: "write",
      description: "Writes a file in the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          file_path: stringProperty,
          content: stringProperty,
          place: PI_PLACE_PROPERTY,
        },
        required: ["path", "content"],
      },
      annotations: FILE_REPLACE,
      edits: { paths: ["path", "file_path"] },
    },
  ],
} as const satisfies HarnessToolCapabilityManifest
