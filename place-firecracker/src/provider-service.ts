import {
  declarePlaceFolders,
  type PlaceDeclaration,
} from "@outer/gate/contracts/place"
import { RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY } from "@outer/gate/contracts/runtime-pack-supply-target"
import { EXECUTION_EXEC_EGRESS_DEVICE } from "@outer/gate/contracts/execution-host"
import {
  SPACE_VM_DISK_MAXIMUM_BYTES,
  type PlaceSizeRange,
} from "@outer/gate/contracts/place-requirements"
import type { ExecutionSurfaceRuntimePackGuestSupply } from "@outer/gate/contracts/execution-surface-placement"
import {
  DISPOSABLE_JOB_BROKER,
  type PlaceCapabilityReport,
  type PlaceProfile,
} from "@outer/services/place"
import { sha256Digest } from "@outermachines/visor/shared/crypto"
import { strictBoundaryDecodeOptions } from "@outermachines/visor/firecracker/schema-boundary"
import { type FirecrackerHostProbeApi } from "@outermachines/visor/firecracker/host-eligibility"
import {
  canonicalJsonText,
  FIRECRACKER_CELL_RESOURCES,
  FIRECRACKER_VM_SIZES,
  FirecrackerVmError,
  requireFirecrackerEligibleHost,
  type FirecrackerVmsConfig,
} from "@outermachines/visor/firecracker/vms"
import { Clock, Effect, Schema } from "effect"
import {
  FIRECRACKER_DRIVER_FINGERPRINT,
  FIRECRACKER_PROVIDER_ID,
} from "#firecracker/driver"
import { FIRECRACKER_GUEST_AGENT_DISK } from "#firecracker/guest-recipe"
import { pinnedVisorKernel } from "@outermachines/visor/shared/kernel-pins"
import { FIRECRACKER_PROVIDER_SPEC } from "#firecracker/provider-spec"
import {
  FirecrackerRuntimePackAvailabilitySchema,
  requireFirecrackerRuntimePackSupply,
} from "#firecracker/runtime-pack"

const firecrackerPlaceFolders = declarePlaceFolders({
  supports: ["copied_in"],
  starting: "copied_in",
})

export const firecrackerPlaceDeclaration = (
  architecture: "aarch64" | "x86_64",
): PlaceDeclaration => ({
  placeId: "firecracker",
  displayName: "Firecracker VM",
  unbound: false,
  power: "none",
  target: architecture === "aarch64" ? "linux-arm64-glibc" : "linux-x64-glibc",
  sharesInstance: false,
  warmMinutes: 10,
  cannot: [],
  folders: firecrackerPlaceFolders,
  defaultPermission: "full_access",
})

export const FIRECRACKER_PROFILE_ID = "firecracker:vm-confined:v1"

const FIRECRACKER_PLACE_SIZES: PlaceSizeRange = FIRECRACKER_VM_SIZES

const ComputerIdSchema = Schema.String.check(
  Schema.isPattern(/^computer_[a-z0-9][a-z0-9_-]{5,95}$/u),
)

const FirecrackerCallerSchema = Schema.Struct({
  computerId: ComputerIdSchema,
  runtimePackAvailability: FirecrackerRuntimePackAvailabilitySchema,
})

type FirecrackerCaller = Schema.Schema.Type<typeof FirecrackerCallerSchema>

const unavailable = (message: string, cause?: unknown) =>
  new FirecrackerVmError(
    cause === undefined
      ? { code: "provider_unavailable", message, retryable: true }
      : { code: "provider_unavailable", message, retryable: true, cause },
  )

const digestJson = (value: Schema.Json) =>
  sha256Digest(new TextEncoder().encode(canonicalJsonText(value))).pipe(
    Effect.orDie,
  )

const makeProviderIdentity = (
  vms: FirecrackerVmsConfig,
  caller: FirecrackerCaller,
) =>
  Effect.gen(function* () {
    const architecture = vms.artifactPack.architecture
    const providerFingerprint = yield* digestJson({
      providerId: FIRECRACKER_PROVIDER_ID,
      implementation: "firecracker-broker.v1",
      driverFingerprint: FIRECRACKER_DRIVER_FINGERPRINT,
      specVersion: FIRECRACKER_PROVIDER_SPEC.schemaVersion,
    })
    const provider: PlaceCapabilityReport["provider"] = {
      providerId: FIRECRACKER_PROVIDER_ID,
      providerFingerprint,
      locus: { computer: { computerId: caller.computerId } },
    }
    const claims = {
      filesystem: "profile_enforced" as const,
      network: { direct: "denied" as const, hostCalls: "brokered" as const },
      process: "vm_isolated" as const,
      resources: "kernel_enforced" as const,
      transport: "local_authenticated" as const,
    }
    const assurance = {
      place: firecrackerPlaceDeclaration(architecture),
      enforcementMechanisms: [
        "linux_namespace" as const,
        "virtual_machine" as const,
      ],
      brokerSupport: {
        credential: "host_substitution" as const,
        egress: "enforced" as const,
        hostControl: "declarative" as const,
      },
      environmentProjectionClasses: ["isolated_cell" as const],
      recoverySupport: "cleanup_only" as const,
      validatorRequirement: {
        kind: "kernel_local" as const,
        independentFromProvider: true as const,
      },
    }
    const placeCapabilities = {
      guestOperatingSystem: "linux",
      guestArchitecture: architecture,
      maximumAttemptCapacity: {
        cpuMillis: FIRECRACKER_PLACE_SIZES.cpuCount.maximum * 1_000,
        memoryBytes: FIRECRACKER_PLACE_SIZES.memoryBytes.maximum,
        storageBytes: SPACE_VM_DISK_MAXIMUM_BYTES,
      },
      defaultAttemptCapacity: {
        cpuMillis: FIRECRACKER_CELL_RESOURCES.cpuMillis,
        memoryBytes: FIRECRACKER_CELL_RESOURCES.memoryBytes,
        storageBytes: FIRECRACKER_CELL_RESOURCES.diskBytes,
      },
      brokers: [
        "credential:host_substitution",
        DISPOSABLE_JOB_BROKER,
        "egress:enforced",
        "host_control:declarative",
      ],
      tools: [],
      devices: [EXECUTION_EXEC_EGRESS_DEVICE],
    }
    const runtimePackGuestSupply: ExecutionSurfaceRuntimePackGuestSupply = {
      guestTarget: {
        platform: "linux" as const,
        architecture:
          architecture === "aarch64" ? ("arm64" as const) : ("x64" as const),
        compatibilityTier: "native" as const,
      },
      delivery: RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY,
    }
    const profileFingerprint = yield* digestJson({
      runtimePackGuestSupply,
      provider: {
        providerId: provider.providerId,
        providerFingerprint: provider.providerFingerprint,
      },
      placeCapabilities,
      profileId: FIRECRACKER_PROFILE_ID,
      claims,
      assurance,
      runtimePack: {
        packId: vms.artifactPack.packId,
        version: vms.artifactPack.version,
        architecture,
        contentAddress: vms.artifactPack.contentAddress,
      },
    })
    const profile: PlaceProfile = {
      placeCapabilities,
      placeSizes: FIRECRACKER_PLACE_SIZES,
      profileId: FIRECRACKER_PROFILE_ID,
      profileFingerprint,
      confinementClass: "vm_confined",
      claims,
      ...assurance,
      supportedWorkspaceKinds: ["packet_only", "virtual_snapshot"],
      supportedWorkspaceIsolationOwners: ["place_owned"],
      runtimePackAvailability: [caller.runtimePackAvailability],
      runtimePackSupplyBoundary: "place_guest",
      runtimePackGuestSupply,
    }
    return { provider, profile }
  })

export const requireFirecrackerGuestInit = (vms: FirecrackerVmsConfig) => {
  const image = vms.managedImage
  const disk = image.attachedAgentDisk
  const kernel = pinnedVisorKernel({
    hypervisor: "firecracker",
    architecture: image.platform === "linux/arm64" ? "arm64" : "x64",
  })
  if (
    kernel === undefined ||
    image.kernel.sha256 !== kernel.sha256 ||
    image.kernel.bytes !== kernel.bytes
  )
    return Effect.fail(
      new FirecrackerVmError({
        code: "validation_failed",
        message: `Managed guest image does not boot visor's pinned ${kernel?.target ?? "Firecracker"} kernel ${kernel?.sha256 ?? ""}.`,
        retryable: false,
      }),
    )
  return disk.format === FIRECRACKER_GUEST_AGENT_DISK.format &&
    disk.agentPath === FIRECRACKER_GUEST_AGENT_DISK.agentPath &&
    disk.runtimeFolder === FIRECRACKER_GUEST_AGENT_DISK.runtimeFolder &&
    disk.label === FIRECRACKER_GUEST_AGENT_DISK.label
    ? Effect.void
    : Effect.fail(
        new FirecrackerVmError({
          code: "validation_failed",
          message:
            "Managed guest image does not start visor-init with Outer's attached exec server.",
          retryable: false,
        }),
      )
}

export const firecrackerCapabilityReport = (input: {
  readonly vms: FirecrackerVmsConfig
  readonly caller: Schema.Json
  readonly probe: FirecrackerHostProbeApi
}): Effect.Effect<Schema.Json, FirecrackerVmError> =>
  Effect.gen(function* () {
    const caller = yield* Schema.decodeUnknownEffect(
      FirecrackerCallerSchema,
      strictBoundaryDecodeOptions,
    )(input.caller).pipe(
      Effect.mapError((error) =>
        unavailable("Firecracker broker configuration is unreadable.", error),
      ),
    )
    yield* requireFirecrackerGuestInit(input.vms)
    yield* requireFirecrackerEligibleHost(input.vms, input.probe)
    yield* requireFirecrackerRuntimePackSupply({
      binding: input.vms.artifactPack,
      availability: caller.runtimePackAvailability,
    }).pipe(Effect.mapError((error) => unavailable(error.message, error)))
    const identity = yield* makeProviderIdentity(input.vms, caller)
    const reportedAtMillis = yield* Clock.currentTimeMillis
    const report: PlaceCapabilityReport = {
      provider: identity.provider,
      trust: "verified_host_extension",
      validatorFingerprint: FIRECRACKER_DRIVER_FINGERPRINT,
      supportedCustodies: ["validator_constructed"],
      profiles: [identity.profile],
      reportedAt: new Date(reportedAtMillis).toISOString(),
    }
    return yield* Schema.decodeUnknownEffect(Schema.Json)(report).pipe(
      Effect.mapError((error) =>
        unavailable("Firecracker capability report is not JSON.", error),
      ),
    )
  })
