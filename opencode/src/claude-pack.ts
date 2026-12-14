import {
  OPENCODE_CLAUDE_ENTRYPOINT,
  OPENCODE_CLAUDE_PACK_ID,
  OPENCODE_PLUGIN_ID,
} from "#opencode/config"
import { runtimePackNpmPins as claudePackNpmPins } from "#opencode/claude-pack-pins"
import {
  type RuntimePackProvisionTarget,
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"

export const OPENCODE_CLAUDE_PACKAGE_NAME = claudePackNpmPins.packageName
export const OPENCODE_CLAUDE_VERSION = claudePackNpmPins.version
export const OPENCODE_CLAUDE_PATH = "claude"

type ClaudePlatform = keyof typeof claudePackNpmPins.platforms

const claudePackTargets: ReadonlyArray<{
  readonly target: RuntimePackProvisionTarget
  readonly platform: ClaudePlatform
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
  {
    target: {
      platform: "linux",
      architecture: "arm64",
      compatibilityTier: "musl",
    },
    platform: "linux-arm64-musl",
  },
  {
    target: {
      platform: "linux",
      architecture: "x64",
      compatibilityTier: "musl",
    },
    platform: "linux-x64-musl",
  },
]

export const openCodeClaudePin = (platform: ClaudePlatform) => {
  const pinned = claudePackNpmPins.platforms[platform]
  return {
    packageName: pinned.packageName,
    claudeSha256:
      pinned.files
        .find((file) => file.path === OPENCODE_CLAUDE_PATH)
        ?.sha256.slice("sha256:".length) ?? "",
  }
}

function managedTarget(input: {
  readonly target: RuntimePackProvisionTarget
  readonly platform: ClaudePlatform
}) {
  const pinned = claudePackNpmPins.platforms[input.platform]
  return {
    target: input.target,
    source: {
      kind: "npm-package" as const,
      packageName: pinned.packageName,
      version: claudePackNpmPins.version,
      integrity: pinned.integrity,
      tarballSha256: pinned.tarballSha256,
      bytes: pinned.bytes,
    },
    files: pinned.files,
    entrypoints: [
      {
        name: OPENCODE_CLAUDE_ENTRYPOINT,
        path: OPENCODE_CLAUDE_PATH,
        kind: "executable" as const,
      },
    ],
    totalBytes: pinned.totalBytes,
  }
}

export const openCodeClaudePackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: OPENCODE_CLAUDE_PACK_ID,
    version: claudePackNpmPins.version,
    provider: { providerId: OPENCODE_PLUGIN_ID },
    managedTargets: claudePackTargets.map(managedTarget),
    ambientWitnesses: [],
    manualRemediation: {
      responsibleParty: "user",
      summary:
        "Outer downloads the Claude Code build that OpenCode's Claude Agent provider runs.",
      instructions: `Allow Outer to download Claude Code from the npm package ${claudePackNpmPins.packageName}-<platform> ${claudePackNpmPins.version} for this computer, then recheck Runtime Pack convergence.`,
      documentationUrl:
        "https://docs.anthropic.com/en/docs/claude-code/sdk/sdk-overview",
    },
    dependencies: [],
    revoked: false,
  }),
)
