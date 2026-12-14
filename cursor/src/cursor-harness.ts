import { runtimePackNpmPins } from "#cursor/runtime-pack-pins"
import type { ToolAnnotations } from "@outer/gate/contracts/callable-admission"
import {
  HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  type HarnessToolCapabilityManifest,
  READ_ONLY_TOOL,
} from "@outer/services/processor"
import {
  runtimePackProvisionFingerprint,
  type RuntimePackProvisionTarget,
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"

export const CURSOR_PLUGIN_ID = "cursor"
export const CURSOR_PROCESSOR_ID = "cursor"
export const CURSOR_HARNESS_ID = "cursor-agent"
export const CURSOR_SDK_VERSION = runtimePackNpmPins.version
export const CURSOR_DEFAULT_PROCESSOR_MODEL_ID = "cursor-default"
export const CURSOR_SDK_DEFAULT_MODEL_ID = "default"
export const CURSOR_RUNTIME_PACK_ID = "cursor.sdk-platform"
export const CURSOR_RIPGREP_ENTRYPOINT = "rg"
export const CURSOR_SDK_PACK_ID = "cursor.sdk"
export const CURSOR_SDK_ENTRYPOINT = "sdk"
const CURSOR_SDK_MODULE_PATH = "dist/bundled/index.js"

type CursorSdkPlatform = keyof typeof runtimePackNpmPins.platforms

const cursorSdkPlatformTargets: ReadonlyArray<{
  readonly target: RuntimePackProvisionTarget
  readonly platform: CursorSdkPlatform
}> = [
  {
    target: {
      platform: "darwin",
      architecture: "arm64",
      compatibilityTier: "native",
    },
    platform: "darwin-arm64",
  },
  {
    target: {
      platform: "darwin",
      architecture: "x64",
      compatibilityTier: "native",
    },
    platform: "darwin-x64",
  },
  {
    target: {
      platform: "darwin",
      architecture: "x64",
      compatibilityTier: "baseline",
    },
    platform: "darwin-x64",
  },
  {
    target: {
      platform: "linux",
      architecture: "arm64",
      compatibilityTier: "native",
    },
    platform: "linux-arm64",
  },
  {
    target: {
      platform: "linux",
      architecture: "x64",
      compatibilityTier: "native",
    },
    platform: "linux-x64",
  },
  {
    target: {
      platform: "linux",
      architecture: "x64",
      compatibilityTier: "baseline",
    },
    platform: "linux-x64",
  },
]

function managedTarget(input: {
  readonly target: RuntimePackProvisionTarget
  readonly platform: CursorSdkPlatform
}) {
  const pinned = runtimePackNpmPins.platforms[input.platform]
  return {
    target: input.target,
    source: {
      kind: "npm-package" as const,
      packageName: pinned.packageName,
      version: runtimePackNpmPins.version,
      integrity: pinned.integrity,
      tarballSha256: pinned.tarballSha256,
      bytes: pinned.bytes,
    },
    files: pinned.files,
    entrypoints: [
      {
        name: CURSOR_RIPGREP_ENTRYPOINT,
        path: "bin/rg",
        kind: "executable" as const,
      },
    ],
    totalBytes: pinned.totalBytes,
  }
}

export const cursorRuntimePackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: CURSOR_RUNTIME_PACK_ID,
    version: runtimePackNpmPins.version,
    provider: { providerId: CURSOR_PLUGIN_ID },
    managedTargets: cursorSdkPlatformTargets.map(managedTarget),
    ambientWitnesses: [],
    manualRemediation: {
      responsibleParty: "user",
      summary:
        "Outer downloads the search tool that ships with the Cursor SDK.",
      instructions: `Allow Outer to download the Cursor SDK ${runtimePackNpmPins.version} platform package for this computer, then recheck Runtime Pack convergence. Outer never runs a separately installed Cursor.`,
      documentationUrl: "https://cursor.com/docs/sdk",
    },
    dependencies: [],
    revoked: false,
  }),
)

function sdkTarget(target: RuntimePackProvisionTarget) {
  const pinned = runtimePackNpmPins.package
  return {
    target,
    source: {
      kind: "npm-package" as const,
      packageName: pinned.packageName,
      version: runtimePackNpmPins.version,
      integrity: pinned.integrity,
      tarballSha256: pinned.tarballSha256,
      bytes: pinned.bytes,
    },
    files: pinned.files,
    entrypoints: [
      {
        name: CURSOR_SDK_ENTRYPOINT,
        path: CURSOR_SDK_MODULE_PATH,
        kind: "module" as const,
      },
    ],
    totalBytes: pinned.totalBytes,
  }
}

export const cursorSdkPackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: CURSOR_SDK_PACK_ID,
    version: runtimePackNpmPins.version,
    provider: { providerId: CURSOR_PLUGIN_ID },
    managedTargets: cursorSdkPlatformTargets.map((entry) =>
      sdkTarget(entry.target),
    ),
    ambientWitnesses: [],
    manualRemediation: {
      responsibleParty: "user",
      summary: "Outer downloads the Cursor SDK on this computer.",
      instructions: `Allow Outer to download the Cursor SDK ${runtimePackNpmPins.version} from npm for this computer, then recheck Runtime Pack convergence. Outer does not ship the Cursor SDK and never runs a separately installed Cursor.`,
      documentationUrl: "https://cursor.com/docs/sdk",
    },
    dependencies: [],
    revoked: false,
  }),
)

const stringProperty = { type: "string" }
const integerProperty = { type: "integer" }

export const CURSOR_WORKSPACE_METHODS = {
  read: "read",
  ls: "ls",
  glob: "glob",
  grep: "grep",
  edit: "edit",
  write: "write",
  delete: "delete",
} as const

const FILE_EDIT: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
}
export const cursorHarnessToolManifest = {
  schemaVersion: HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  harnessId: CURSOR_HARNESS_ID,
  harnessVersion: CURSOR_SDK_VERSION,
  runtimePackId: CURSOR_RUNTIME_PACK_ID,
  runtimePackVersion: CURSOR_SDK_VERSION,
  runtimePackDigest: runtimePackProvisionFingerprint(
    cursorRuntimePackProvision,
  ),
  tools: [
    {
      name: "read",
      description: "Reads a file from the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          place: stringProperty,
          offset: integerProperty,
          limit: integerProperty,
        },
        required: ["path"],
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["path"] },
    },
    {
      name: "ls",
      description: "Lists a workspace directory.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          place: stringProperty,
          limit: integerProperty,
        },
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["path"] },
    },
    {
      name: "glob",
      description: "Finds workspace files by glob pattern.",
      inputSchema: {
        type: "object",
        properties: {
          globPattern: stringProperty,
          targetDirectory: stringProperty,
          place: stringProperty,
          limit: integerProperty,
        },
        required: ["globPattern"],
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["targetDirectory"] },
    },
    {
      name: "grep",
      description: "Searches workspace file contents.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: stringProperty,
          path: stringProperty,
          place: stringProperty,
          glob: stringProperty,
          caseInsensitive: { type: "boolean" },
          limit: integerProperty,
        },
        required: ["pattern"],
      },
      annotations: READ_ONLY_TOOL,
      reads: { paths: ["path"] },
    },
    {
      name: "write",
      description: "Creates or replaces a text file.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          place: stringProperty,
          content: stringProperty,
        },
        required: ["path", "content"],
      },
      annotations: { ...FILE_EDIT, idempotentHint: true },
      edits: { paths: ["path"] },
    },
    {
      name: "edit",
      description:
        "Replaces exact text in an existing file. Set replaceAll for repeated matches.",
      inputSchema: {
        type: "object",
        properties: {
          path: stringProperty,
          place: stringProperty,
          oldString: stringProperty,
          newString: stringProperty,
          replaceAll: { type: "boolean" },
        },
        required: ["path", "oldString", "newString"],
      },
      annotations: FILE_EDIT,
      edits: { paths: ["path"] },
    },
    {
      name: "delete",
      description: "Deletes one file.",
      inputSchema: {
        type: "object",
        properties: { path: stringProperty, place: stringProperty },
        required: ["path"],
      },
      annotations: FILE_EDIT,
      edits: { paths: ["path"] },
    },
  ],
} as const satisfies HarnessToolCapabilityManifest
