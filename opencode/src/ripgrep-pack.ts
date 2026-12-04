import {
  OPENCODE_PLUGIN_ID,
  OPENCODE_RIPGREP_ENTRYPOINT,
  OPENCODE_RIPGREP_PACK_ID,
} from "#opencode/config"
import { runtimePackNpmPins as ripgrepPackNpmPins } from "#opencode/ripgrep-pack-pins"
import {
  type RuntimePackProvisionTarget,
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"

export const OPENCODE_RIPGREP_PACKAGE_NAME = ripgrepPackNpmPins.packageName
export const OPENCODE_RIPGREP_VERSION = ripgrepPackNpmPins.version
export const OPENCODE_RIPGREP_PATH = "bin/rg"

type RipgrepPlatform = keyof typeof ripgrepPackNpmPins.platforms

const ripgrepPackTargets: ReadonlyArray<{
  readonly target: RuntimePackProvisionTarget
  readonly platform: RipgrepPlatform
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
    platform: "linux-arm64",
  },
  {
    target: {
      platform: "linux",
      architecture: "x64",
      compatibilityTier: "musl",
    },
    platform: "linux-x64",
  },
]

export const openCodeRipgrepPin = (platform: RipgrepPlatform) => {
  const pinned = ripgrepPackNpmPins.platforms[platform]
  return {
    packageName: pinned.packageName,
    ripgrepSha256:
      pinned.files
        .find((file) => file.path === OPENCODE_RIPGREP_PATH)
        ?.sha256.slice("sha256:".length) ?? "",
  }
}

function managedTarget(input: {
  readonly target: RuntimePackProvisionTarget
  readonly platform: RipgrepPlatform
}) {
  const pinned = ripgrepPackNpmPins.platforms[input.platform]
  return {
    target: input.target,
    source: {
      kind: "npm-package" as const,
      packageName: pinned.packageName,
      version: ripgrepPackNpmPins.version,
      integrity: pinned.integrity,
      tarballSha256: pinned.tarballSha256,
      bytes: pinned.bytes,
    },
    files: pinned.files,
    entrypoints: [
      {
        name: OPENCODE_RIPGREP_ENTRYPOINT,
        path: OPENCODE_RIPGREP_PATH,
        kind: "executable" as const,
      },
    ],
    totalBytes: pinned.totalBytes,
  }
}

export const openCodeRipgrepPackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: OPENCODE_RIPGREP_PACK_ID,
    version: ripgrepPackNpmPins.version,
    provider: { providerId: OPENCODE_PLUGIN_ID },
    managedTargets: ripgrepPackTargets.map(managedTarget),
    ambientWitnesses: [],
    manualRemediation: {
      responsibleParty: "user",
      summary:
        "Outer downloads the ripgrep build that OpenCode's file search runs.",
      instructions: `Allow Outer to download ripgrep from the npm package ${ripgrepPackNpmPins.packageName}-<platform> ${ripgrepPackNpmPins.version} for this computer, then recheck Runtime Pack convergence.`,
      documentationUrl: "https://github.com/BurntSushi/ripgrep",
    },
    dependencies: [],
    revoked: false,
  }),
)
