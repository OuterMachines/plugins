import { runtimePackNpmPins } from "#simulator/agent-device-pins"
import {
  type RuntimePackProvisionTarget,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
  validateRuntimePackProvision,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"

export const SIMULATOR_PLUGIN_ID = "simulator"
export const SIMULATOR_SERVER_ID = "simulator"
export const AGENT_DEVICE_PACK_ID = "simulator.agent-device"
export const AGENT_DEVICE_ENTRYPOINT = "agent-device"

const macTargets: ReadonlyArray<RuntimePackProvisionTarget> = [
  { platform: "darwin", architecture: "arm64", compatibilityTier: "native" },
  { platform: "darwin", architecture: "x64", compatibilityTier: "native" },
]

function managedTarget(target: RuntimePackProvisionTarget) {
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
        name: AGENT_DEVICE_ENTRYPOINT,
        path: "bin/agent-device.mjs",
        kind: "module" as const,
      },
    ],
    totalBytes: pinned.totalBytes,
  }
}

export const agentDevicePackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: AGENT_DEVICE_PACK_ID,
    version: runtimePackNpmPins.version,
    provider: { providerId: SIMULATOR_PLUGIN_ID },
    managedTargets: macTargets.map(managedTarget),
    ambientWitnesses: [],
    manualRemediation: {
      responsibleParty: "user",
      summary: "Outer downloads agent-device to drive your iOS simulators.",
      instructions: `Allow Outer to download agent-device ${runtimePackNpmPins.version} from npm for this Mac, then recheck Runtime Pack convergence. Driving a simulator also needs Xcode.`,
      documentationUrl: "https://github.com/callstackincubator/agent-device",
    },
    dependencies: [],
    revoked: false,
  }),
)

export const agentDeviceRuntimePack = {
  packId: AGENT_DEVICE_PACK_ID,
  versionRange: `^${runtimePackNpmPins.version}`,
  entrypoint: AGENT_DEVICE_ENTRYPOINT,
}
