import {
  OPENCODE_PLUGIN_ID,
  OPENCODE_RUNTIME_PACK_ENTRYPOINT,
  OPENCODE_RUNTIME_PACK_ID,
} from "#opencode/config"
import { runtimePackNpmPins } from "#opencode/runtime-pack-pins"
import {
  type RuntimePackProvisionTarget,
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"

export const OPENCODE_CLI_PACKAGE_NAME = runtimePackNpmPins.packageName
export const OPENCODE_PINNED_VERSION = runtimePackNpmPins.version
export const OPENCODE_EXECUTABLE_PATH = "bin/opencode"

type OpenCodePlatform = keyof typeof runtimePackNpmPins.platforms

const openCodeRuntimePackTargets: ReadonlyArray<{
  readonly target: RuntimePackProvisionTarget
  readonly platform: OpenCodePlatform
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
  readonly platform: OpenCodePlatform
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
        name: OPENCODE_RUNTIME_PACK_ENTRYPOINT,
        path: OPENCODE_EXECUTABLE_PATH,
        kind: "executable" as const,
      },
    ],
    totalBytes: pinned.totalBytes,
  }
}

export const openCodeRuntimePackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: OPENCODE_RUNTIME_PACK_ID,
    version: runtimePackNpmPins.version,
    provider: { providerId: OPENCODE_PLUGIN_ID },
    managedTargets: openCodeRuntimePackTargets.map(managedTarget),
    ambientWitnesses: [],
    manualRemediation: {
      responsibleParty: "user",
      summary: "Outer downloads the OpenCode release this plugin pins.",
      instructions: `Allow Outer to download OpenCode ${runtimePackNpmPins.version} for this computer, then recheck Runtime Pack convergence. Outer never runs a separately installed OpenCode.`,
      documentationUrl: "https://opencode.ai",
    },
    dependencies: [],
    revoked: false,
  }),
)
