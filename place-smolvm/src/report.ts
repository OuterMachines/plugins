import { RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY } from "@outer/gate/contracts/runtime-pack-supply-target"
import { EXECUTION_EXEC_EGRESS_DEVICE } from "@outer/gate/contracts/execution-host"
import {
  DISPOSABLE_JOB_BROKER,
  type PlaceCapabilityReport,
  type PlaceDriverOpening,
} from "@outer/services/place"
import { sha256Digest } from "@outermachines/visor/shared/crypto"
import { Clock, Effect, Schema } from "effect"
import {
  providerId,
  profileId,
  fingerprint,
  declaration,
  unavailable,
} from "#smolvm/identity"

export const image =
  "ubuntu@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391"
export const version = "1.41.1"
export const memoryMiB = 2048
export const diskGiB = 8
export const cpus = 2
export const digest = (value: string) =>
  sha256Digest(new TextEncoder().encode(value)).pipe(
    Effect.mapError((cause) =>
      unavailable("Cannot fingerprint the SmolVM environment.", cause),
    ),
  )

export const inspection = (
  opening: PlaceDriverOpening,
  arch: "arm64" | "x64",
) =>
  Effect.gen(function* () {
    const providerFingerprint = yield* digest(
      [providerId, opening.artifactFingerprint, version, image].join("/"),
    )
    const profileFingerprint = yield* digest(
      [providerFingerprint, profileId, arch, cpus, memoryMiB, diskGiB].join(
        "/",
      ),
    )
    const capacity = {
      cpuMillis: cpus * 1000,
      memoryBytes: memoryMiB * 1024 ** 2,
      storageBytes: diskGiB * 1024 ** 3,
    }
    const report: PlaceCapabilityReport = {
      provider: {
        providerId,
        providerFingerprint,
        locus: { computer: { computerId: opening.computerId } },
      },
      trust: "verified_host_extension",
      validatorFingerprint: fingerprint,
      supportedCustodies: ["validator_constructed"],
      profiles: [
        {
          profileId,
          profileFingerprint,
          place: declaration(arch),
          confinementClass: "vm_confined",
          claims: {
            filesystem: "profile_enforced",
            network: { direct: "denied", hostCalls: "brokered" },
            process: "vm_isolated",
            resources: "kernel_enforced",
            transport: "local_authenticated",
          },
          enforcementMechanisms: ["virtual_machine"],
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
          runtimePackGuestSupply: {
            guestTarget: {
              platform: "linux",
              architecture: arch,
              compatibilityTier: "native",
            },
            delivery: RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY,
          },
          placeCapabilities: {
            guestOperatingSystem: "linux",
            guestArchitecture: arch === "arm64" ? "aarch64" : "x86_64",
            maximumAttemptCapacity: capacity,
            defaultAttemptCapacity: capacity,
            brokers: [
              "credential:host_substitution",
              DISPOSABLE_JOB_BROKER,
              "egress:enforced",
              "host_control:declarative",
            ],
            tools: [],
            devices: [EXECUTION_EXEC_EGRESS_DEVICE],
          },
        },
      ],
      reportedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
    }
    return yield* Schema.decodeUnknownEffect(Schema.Json)(report).pipe(
      Effect.mapError((cause) =>
        unavailable("Cannot encode SmolVM capabilities.", cause),
      ),
    )
  })
