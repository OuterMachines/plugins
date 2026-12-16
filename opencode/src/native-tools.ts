import type { ToolAnnotations } from "@outer/gate/contracts/callable-admission"
import {
  HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  type HarnessToolCapabilityManifest,
  READ_ONLY_TOOL,
} from "@outer/services/processor"
import { OPENCODE_HARNESS_ID, OPENCODE_RUNTIME_PACK_ID } from "#opencode/config"
import { OPENCODE_PLACE_DESCRIPTION } from "#opencode/opencode-places"

const stringProperty = { type: "string" }
const numberProperty = { type: "number" }
const booleanProperty = { type: "boolean" }
const placeProperty = {
  type: "string",
  description: OPENCODE_PLACE_DESCRIPTION,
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
      name: "read",
      description: "Reads a file or lists a directory.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          file_path: stringProperty,
          offset: numberProperty,
          limit: numberProperty,
          place: placeProperty,
        },
        required: ["path"],
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["filePath", "path", "file_path"] },
    },
    {
      name: "glob",
      description: "Finds files by name pattern.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: stringProperty,
          path: stringProperty,
          hidden: booleanProperty,
          limit: numberProperty,
          place: placeProperty,
        },
        required: ["pattern"],
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["path"] },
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
          caseSensitive: booleanProperty,
          literal: booleanProperty,
          limit: numberProperty,
          place: placeProperty,
        },
        required: ["pattern"],
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["path"] },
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
          file_path: stringProperty,
          oldString: stringProperty,
          newString: stringProperty,
          replaceAll: booleanProperty,
          place: placeProperty,
        },
        required: ["path", "oldString", "newString"],
      },
      annotations: FILE_EDIT,
      edits: { paths: ["filePath", "path", "file_path"] },
    },
    {
      name: "write",
      description: "Writes a whole file.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          file_path: stringProperty,
          content: stringProperty,
          place: placeProperty,
        },
        required: ["path", "content"],
      },
      annotations: FILE_REPLACE,
      edits: { paths: ["filePath", "path", "file_path"] },
    },
  ],
})
