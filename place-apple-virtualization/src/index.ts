import {
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ID,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION_RANGE,
} from "#apple-virtualization/runtime-pack"
import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  PLACE_DRIVER_PROTOCOL_ID,
  PLACE_DRIVER_PROTOCOL_VERSION,
  vmBaseToolsVmSetup,
} from "@outer/services/place"
import { PlaceProtocol } from "@outer/services/protocols"
import {
  APPLE_VIRTUALIZATION_DRIVER_FINGERPRINT,
  APPLE_VIRTUALIZATION_PROVIDER_ID,
} from "#apple-virtualization/driver"
import { appleVirtualizationLinuxGuestProfile } from "@outermachines/visor/apple/guest-profiles"
import { appleVirtualizationLinuxPlace } from "#apple-virtualization/capability-report"
import { APPLE_VIRTUALIZATION_GUEST_RUNTIME_TARGET as GUEST_RUNTIME_TARGET } from "#apple-virtualization/guest-runtime-packs"
import {
  createAppleVirtualizationPlaceLayer,
  resolveAppleVirtualizationProviderState,
} from "#apple-virtualization/provider"

const appleVirtualizationPlace = Provider.make({
  id: APPLE_VIRTUALIZATION_PROVIDER_ID,
  scope: "user",
  displayName: "Apple Linux VM",
  description: "Runs Linux places on eligible Apple-silicon hosts.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [
    {
      type: "place",
      providerId: APPLE_VIRTUALIZATION_PROVIDER_ID,
      trust: "verified_host_extension",
      validatorFingerprint: APPLE_VIRTUALIZATION_DRIVER_FINGERPRINT,
      displayName: "Apple Linux VM",
      serviceId: APPLE_VIRTUALIZATION_PROVIDER_ID,
      description: "Runs Tasks in Linux VMs on this Mac.",
      protocol: PlaceProtocol.ref,
    },
  ],
  resolveState: resolveAppleVirtualizationProviderState,
  createRuntimeLayer: createAppleVirtualizationPlaceLayer,
})

export * from "#apple-virtualization/provider"
export {
  APPLE_VIRTUALIZATION_DRIVER_FINGERPRINT,
  APPLE_VIRTUALIZATION_PROVIDER_ID,
} from "#apple-virtualization/driver"
export {
  ExecFencePlanner,
  ExecFencePlannerLive,
  planExecFenceInstall,
  requireExecResponseEpoch,
} from "#apple-virtualization/exec-server"
export * from "@outermachines/visor/apple/broker-client"
export * from "#apple-virtualization/capability-report"
export * from "@outermachines/visor/apple/digest"
export * from "@outermachines/visor/apple/vm-lifecycle"
export * from "@outermachines/visor/apple/guest-profiles"
export * from "@outermachines/visor/apple/helper-attestation"
export * from "@outermachines/visor/apple/helper-observation"
export * from "@outermachines/visor/apple/protocol"
export * from "@outermachines/visor/apple/host-probe"
export * from "@outermachines/visor/apple/template"
export { APPLE_VIRTUALIZATION_GUEST_RUNTIME_TARGET } from "#apple-virtualization/guest-runtime-packs"

export default definePlugin({
  id: APPLE_VIRTUALIZATION_PROVIDER_ID,
  name: "Apple Linux VM",
  description:
    "Runs Linux VMs on this Mac with Apple's Virtualization framework, so Spaces can run their Tasks in them.",
  tags: ["apple-silicon", "execution", "virtualization", "vm"],
  image: "./assets/apple.png",
  enabledByDefault: false,
  vmSetup: vmBaseToolsVmSetup,
  computerSetup: {
    summary:
      "Keeps the Linux VM template on this Mac, so Spaces can run their Tasks in VMs here.",
    newComputers: "asked",
    bytes: 9_000_000_000,
    mac: { processors: ["arm64"] },
  },
  runtimePacks: [
    {
      packId: APPLE_VIRTUALIZATION_RUNTIME_PACK_ID,
      versionRange: APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION_RANGE,
      entrypoint: APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
    },
  ],
  providers: [appleVirtualizationPlace],
  placeDrivers: [
    {
      providerId: APPLE_VIRTUALIZATION_PROVIDER_ID,
      validatorFingerprint: APPLE_VIRTUALIZATION_DRIVER_FINGERPRINT,
      module: "dist/place-driver.mjs",
      exportName: "appleVirtualizationLinuxPlaceDriver",
      protocol: {
        id: PLACE_DRIVER_PROTOCOL_ID,
        version: PLACE_DRIVER_PROTOCOL_VERSION,
        range: `^${PLACE_DRIVER_PROTOCOL_VERSION}`,
      },
      guestPlatform: "linux",
      runtimeTarget: GUEST_RUNTIME_TARGET,
      accepts: {
        profileIds: [appleVirtualizationLinuxGuestProfile.profileId],
        requirement: "kernel_local",
      },
      execEgress: "brokered",
      vmSetup: { setupEgress: "brokered" },
      spares: true,
      places: [
        { place: appleVirtualizationLinuxPlace, readinessChanges: true },
      ],
    },
  ],
})
