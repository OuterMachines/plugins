import {
  SMOLVM_CLOUD_PROFILE_ID,
  SMOLVM_CLOUD_PROVIDER_ID,
  SMOLVM_CLOUD_FINGERPRINT,
  SMOLVM_CLOUD_PLACE_SIZES,
  SMOLVM_CLOUD_DEFAULT_RESOURCES,
  smolvmCloudPlaceDeclaration,
} from "#smolvm-cloud/identity"
import { EXECUTION_EXEC_EGRESS_DEVICE } from "@outer/gate/contracts/execution-host"
import type { ExecutionSurfaceRuntimePackGuestSupply } from "@outer/gate/contracts/execution-surface-placement"
import { RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY } from "@outer/gate/contracts/runtime-pack-supply-target"
import {
  DISPOSABLE_JOB_BROKER,
  PlaceCapabilityReportSchema,
  type PlaceCapabilityReport,
  type PlaceProfile,
} from "@outer/services/place"
import { canonicalJson } from "@outer/utils/canonical-json"
import * as Crypto from "@outer/utils/crypto"
import { Clock, Effect, Schema } from "effect"
import * as Hex from "effect/encoding/Hex"

const DIGEST_BYTES_ENCODER = new TextEncoder()

const digestJson = (value: Schema.Json) =>
  Crypto.Crypto.use((crypto) =>
    crypto.digest("SHA-256", DIGEST_BYTES_ENCODER.encode(canonicalJson(value))),
  ).pipe(Effect.map((bytes) => `sha256:${Hex.encode(bytes)}`))

export const smolvmCloudProfileAndProvider = (input: {
  readonly computerId: string
  readonly architecture: "arm64" | "x64"
}) =>
  Effect.gen(function* () {
    const providerFingerprint = yield* digestJson({
      providerId: SMOLVM_CLOUD_PROVIDER_ID,
      implementation: "smolvm-cloud.v1",
      driverFingerprint: SMOLVM_CLOUD_FINGERPRINT,
    })
    const provider: PlaceCapabilityReport["provider"] = {
      providerId: SMOLVM_CLOUD_PROVIDER_ID,
      providerFingerprint,
      locus: { computer: { computerId: input.computerId } },
    }
    const claims = {
      filesystem: "profile_enforced" as const,
      network: { direct: "denied" as const, hostCalls: "brokered" as const },
      process: "vm_isolated" as const,
      resources: "kernel_enforced" as const,
      transport: "local_authenticated" as const,
    }
    const place = smolvmCloudPlaceDeclaration(input.architecture)
    const placeCapabilities = {
      guestOperatingSystem: "linux",
      guestArchitecture: input.architecture === "arm64" ? "aarch64" : "x86_64",
      maximumAttemptCapacity: {
        cpuMillis: SMOLVM_CLOUD_PLACE_SIZES.cpuCount.maximum * 1_000,
        memoryBytes: SMOLVM_CLOUD_PLACE_SIZES.memoryBytes.maximum,
        storageBytes: 68_719_476_736,
      },
      defaultAttemptCapacity: {
        cpuMillis: SMOLVM_CLOUD_DEFAULT_RESOURCES.cpus * 1_000,
        memoryBytes: SMOLVM_CLOUD_DEFAULT_RESOURCES.memoryMb * 1_048_576,
        storageBytes: SMOLVM_CLOUD_DEFAULT_RESOURCES.diskGb * 1_073_741_824,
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
        platform: "linux",
        architecture: input.architecture,
        compatibilityTier: "native",
      },
      delivery: RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY,
    }
    const profileFingerprint = yield* digestJson({
      provider,
      profileId: SMOLVM_CLOUD_PROFILE_ID,
      place,
      claims,
      placeCapabilities,
      runtimePackGuestSupply,
    })
    const profile: PlaceProfile = {
      placeCapabilities,
      placeSizes: SMOLVM_CLOUD_PLACE_SIZES,
      profileId: SMOLVM_CLOUD_PROFILE_ID,
      profileFingerprint,
      confinementClass: "vm_confined",
      claims,
      place,
      enforcementMechanisms: ["linux_namespace", "virtual_machine"],
      brokerSupport: {
        credential: "host_substitution",
        egress: "enforced",
        hostControl: "declarative",
      },
      environmentProjectionClasses: ["isolated_cell"],
      recoverySupport: "cleanup_only",
      validatorRequirement: {
        kind: "kernel_local",
        independentFromProvider: true,
      },
      supportedWorkspaceKinds: ["packet_only", "virtual_snapshot"],
      supportedWorkspaceIsolationOwners: ["place_owned"],
      runtimePackSupplyBoundary: "place_guest",
      runtimePackGuestSupply,
    }
    return { provider, profile }
  })

export const smolvmCloudCapabilityReport = (input: {
  readonly computerId: string
  readonly architecture: "arm64" | "x64"
}) =>
  Effect.gen(function* () {
    const { provider, profile } = yield* smolvmCloudProfileAndProvider(input)
    const reportedAtMillis = yield* Clock.currentTimeMillis
    const report: PlaceCapabilityReport = {
      provider,
      trust: "verified_host_extension",
      validatorFingerprint: SMOLVM_CLOUD_FINGERPRINT,
      supportedCustodies: ["validator_constructed"],
      profiles: [profile],
      reportedAt: new Date(reportedAtMillis).toISOString(),
    }
    return yield* Schema.decodeUnknownEffect(PlaceCapabilityReportSchema)(
      report,
    )
  })
