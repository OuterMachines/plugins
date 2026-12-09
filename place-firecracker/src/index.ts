import { FIRECRACKER_FOLDER_SLOTS } from "@outermachines/visor/firecracker/folder-disk-layout"
import {
  createFirecrackerPlaceLayer,
  resolveFirecrackerProviderState,
} from "#firecracker/privileged-provider-bridge"
import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  PLACE_DRIVER_PROTOCOL_ID,
  PLACE_DRIVER_PROTOCOL_VERSION,
  vmBaseToolsVmSetup,
} from "@outer/services/place"
import {
  FIRECRACKER_PROFILE_ID,
  firecrackerPlaceDeclaration,
} from "#firecracker/provider-service"
import { FIRECRACKER_CELLS_RUNNING_CODE } from "@outermachines/visor/firecracker/running-cells"
import { PlaceProtocol } from "@outer/services/protocols"
import {
  FIRECRACKER_DRIVER_FINGERPRINT,
  FIRECRACKER_PROVIDER_ID,
} from "#firecracker/driver"

const firecrackerPlace = Provider.make({
  id: FIRECRACKER_PROVIDER_ID,
  scope: "user",
  displayName: "Firecracker Hypervisor",
  description: "Spawns Firecracker VMs on Linux computers with KVM.",
  enabledByDefault: true,
  spaceImport: false,
  resolveState: resolveFirecrackerProviderState,
  createRuntimeLayer: createFirecrackerPlaceLayer,
  capabilities: [
    {
      type: "place",
      providerId: FIRECRACKER_PROVIDER_ID,
      trust: "verified_host_extension",
      validatorFingerprint: FIRECRACKER_DRIVER_FINGERPRINT,
      displayName: "Firecracker Hypervisor",
      serviceId: FIRECRACKER_PROVIDER_ID,
      description: "Spawns the Firecracker VMs that Tasks run in.",
      protocol: PlaceProtocol.ref,
    },
  ],
})

export {
  CellSlicePlanner,
  CellSlicePlannerLive,
  CellSlicePlanSchema,
  makeCellSlicePlan,
} from "@outermachines/visor/firecracker/cell-slice"
export {
  CellCustodian,
  CellCustodianAllocationRequestSchema,
  CellCustodianError,
  CellCustodianHost,
  CellCustodianHostError,
  CellCustodianHostErrorCodeSchema,
  CellCustodianLive,
  CellCustodianReceiptSchema,
  CellCustodianReferenceSchema,
  makeCellCustodian,
} from "@outermachines/visor/firecracker/cell-custodian"
export type {
  CellCustodianAllocationRequest,
  CellCustodianApi,
  CellCustodianBoundaryValue,
  CellCustodianHostApi,
  CellCustodianHostApiSocketHandle,
  CellCustodianHostArgument,
  CellCustodianHostBlockDeviceHandle,
  CellCustodianHostCgroupHandle,
  CellCustodianHostErrorCode,
  CellCustodianHostExecutableHandle,
  CellCustodianHostJailRootHandle,
  CellCustodianHostNetworkNamespaceHandle,
  CellCustodianHostPreflightRequest,
  CellCustodianHostProcessHandle,
  CellCustodianHostSpawnRequest,
  CellCustodianHostSpawnResult,
  CellCustodianReceipt,
  CellCustodianReference,
} from "@outermachines/visor/firecracker/cell-custodian"
export {
  decodeFirecrackerCellOperation,
  FirecrackerCellAdmissionSchema,
  FirecrackerCellBrokerOperationSchema,
  requireFirecrackerCellAdmission,
} from "@outermachines/visor/firecracker/cell-contract"
export {
  FIRECRACKER_DRIVER_FINGERPRINT,
  FIRECRACKER_PROVIDER_ID,
} from "#firecracker/driver"
export {
  decodeFirecrackerRuntimePackBinding,
  FIRECRACKER_RUNTIME_PACK_ID,
  FirecrackerRuntimePackAvailabilitySchema,
  FirecrackerRuntimePackBindingSchema,
  FirecrackerRuntimePackError,
  requireFirecrackerRuntimePackSupply,
} from "#firecracker/runtime-pack"
export type {
  FirecrackerRuntimePackAvailability,
  FirecrackerRuntimePackBinding,
} from "#firecracker/runtime-pack"
export { requireExactPinnedArtifacts } from "@outermachines/visor/firecracker/artifact-pack"
export {
  decideFirecrackerEligibility,
  decodeFirecrackerHostFacts,
  FIRECRACKER_MINIMUM_KERNEL,
  FIRECRACKER_REQUIRED_CGROUP_CONTROLLERS,
  FirecrackerEligibilityError,
  FirecrackerEligibilitySchema,
  FirecrackerHostFactsError,
  FirecrackerHostFactsSchema,
  FirecrackerHostProbe,
  mapProcessArchitecture,
  mapProcessPlatform,
  parseKernelVersion,
  requireFirecrackerEligibility,
} from "@outermachines/visor/firecracker/host-eligibility"
export type {
  FirecrackerEligibility,
  FirecrackerEligibilityRefusal,
  FirecrackerHostFacts,
  FirecrackerHostProbeApi,
} from "@outermachines/visor/firecracker/host-eligibility"
export {
  LINUX_HOST_FACTS_DEFAULT_ROOTS,
  LinuxHostFactsConfigSchema,
  LinuxHostProbeLive,
  makeLinuxHostProbe,
} from "@outermachines/visor/firecracker/linux-host-facts"
export type { LinuxHostFactsConfig } from "@outermachines/visor/firecracker/linux-host-facts"
export {
  FIRECRACKER_STATE_FLIP_DEADLINE_MAX_MS,
  FirecrackerCompatibilityIdentitySchema,
} from "@outermachines/visor/firecracker/boot-compatibility"
export type { FirecrackerCompatibilityIdentity } from "@outermachines/visor/firecracker/boot-compatibility"
export {
  FIRECRACKER_EGRESS_HARD_DENY,
  FIRECRACKER_EGRESS_PROXY_PORTS,
  FIRECRACKER_GUEST_NETWORK,
  FIRECRACKER_NETWORK_SLOT_MAX,
  FirecrackerEgressPolicySnapshotSchema,
  FirecrackerEgressPolicyUpdateSchema,
  FirecrackerEgressRouteError,
  FirecrackerEgressRoutePlanSchema,
  FirecrackerNetworkSlotSchema,
  planFirecrackerEgressRoute,
  planFirecrackerNetworkSlot,
  tightenFirecrackerEgressRoute,
} from "@outermachines/visor/firecracker/egress-route"
export type {
  FirecrackerEgressPolicySnapshot,
  FirecrackerEgressPolicyUpdate,
  FirecrackerEgressRoutePlan,
  FirecrackerNetworkSlot,
} from "@outermachines/visor/firecracker/egress-route"
export {
  encodeLinuxCellRef,
  LINUX_CGROUP_FILES,
  LINUX_CGROUP_SUBTREE_CONTROLLERS,
  LINUX_JAIL_LAYOUT,
  LINUX_RUNTIME_ARTIFACT_FILES,
  LinuxCellCustodianHostConfigSchema,
  LinuxCellCustodianHostError,
  LinuxCellCustodianHostLive,
  LinuxHostKernel,
  LinuxHostProcessError,
  makeLinuxCellCustodianHost,
} from "@outermachines/visor/firecracker/linux-host-adapter"
export type {
  LinuxCellCustodianHostConfig,
  LinuxHostKernelApi,
  LinuxHostProcessHandle,
  LinuxHostSpawnRequest,
} from "@outermachines/visor/firecracker/linux-host-adapter"
export {
  decodeFirecrackerProviderSpec,
  FIRECRACKER_PROVIDER_SPEC,
  firecrackerProviderSpec,
  FirecrackerProviderSpecSchema,
} from "#firecracker/provider-spec"
export type { FirecrackerProviderSpec } from "#firecracker/provider-spec"

export default definePlugin({
  id: FIRECRACKER_PROVIDER_ID,
  name: "Firecracker Hypervisor",
  description: "Spawns Firecracker VMs for Tasks on Linux computers with KVM.",
  tags: ["execution", "firecracker", "kvm", "microvm"],
  image: "./assets/firecracker.svg",
  enabledByDefault: false,
  vmSetup: vmBaseToolsVmSetup,
  providers: [firecrackerPlace],
  placeDrivers: [
    {
      providerId: FIRECRACKER_PROVIDER_ID,
      validatorFingerprint: FIRECRACKER_DRIVER_FINGERPRINT,
      module: "dist/place-driver.mjs",
      exportName: "firecrackerPlaceDriver",
      protocol: {
        id: PLACE_DRIVER_PROTOCOL_ID,
        version: PLACE_DRIVER_PROTOCOL_VERSION,
        range: "^1.1.0",
      },
      guestPlatform: "linux",
      runtimeTarget: {
        platform: "linux",
        architecture: "host",
        compatibilityTier: "native",
      },
      accepts: {
        profileIds: [FIRECRACKER_PROFILE_ID],
        requirement: "kernel_local",
      },
      execEgress: "brokered",
      vmSetup: { setupEgress: "package-cache" },
      spares: true,
      samples: true,
      folderDisks: { slots: FIRECRACKER_FOLDER_SLOTS },
      places: [
        {
          place: firecrackerPlaceDeclaration("x86_64"),
          administrator: {
            command: "firecracker",
            module: "dist/administrator.mjs",
            exportName: "firecrackerAdministrator",
            busyRefusal: FIRECRACKER_CELLS_RUNNING_CODE,
          },
          installedPart: true,
          readinessChanges: true,
        },
      ],
    },
  ],
  computerSetup: {
    summary:
      "Installs Firecracker and its broker on this computer as root, so Spaces can run their Tasks in Firecracker VMs here.",
    newComputers: "asked",
    bytes: 4_000_000_000,
    linux: {},
  },
})
