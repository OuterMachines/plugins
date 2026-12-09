import { runtimePackNpmPins } from "#outer-plugin-claude/runtime-pack-pins"
import {
  type RuntimePackProvisionTarget,
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"
export const CLAUDE_CODE_RUNTIME_PACK_ID = "anthropic.claude-code"

type ClaudeAgentSdkPlatform = keyof typeof runtimePackNpmPins.platforms

const claudeAgentSdkRuntimePackTargets: ReadonlyArray<{
  readonly target: RuntimePackProvisionTarget
  readonly platform: ClaudeAgentSdkPlatform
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

function managedTarget(input: {
  readonly target: RuntimePackProvisionTarget
  readonly platform: ClaudeAgentSdkPlatform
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
      { name: "claude", path: "claude", kind: "executable" as const },
    ],
    totalBytes: pinned.totalBytes,
  }
}

export const claudeCodeRuntimePackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: CLAUDE_CODE_RUNTIME_PACK_ID,
    version: runtimePackNpmPins.version,
    provider: { providerId: "claude" },
    managedTargets: claudeAgentSdkRuntimePackTargets.map(managedTarget),
    ambientWitnesses: [],
    manualRemediation: {
      responsibleParty: "user",
      summary:
        "Outer downloads the Claude runtime that ships with its Claude Agent SDK.",
      instructions: `Allow Outer to download the Claude Agent SDK ${runtimePackNpmPins.version} runtime for this computer, then recheck Runtime Pack convergence. Outer never runs a separately installed Claude Code.`,
      documentationUrl:
        "https://docs.anthropic.com/en/docs/claude-code/sdk/sdk-overview",
    },
    dependencies: [],
    revoked: false,
  }),
)
