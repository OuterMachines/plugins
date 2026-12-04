import {
  declarePlaceFolders,
  type PlaceStart,
  type PlaceDeclaration,
} from "@outer/gate/contracts/place"
import {
  MANAGED_GUEST_IMAGE_BYTES,
  MANAGED_GUEST_SETUP_BOOT_ARGUMENT,
  ManagedGuestImageManifestSchema,
} from "#firecracker/managed-guest-image"
import { bindFirecrackerManagedImage } from "#firecracker/managed-image-runtime"
import { planExecFenceInstall } from "@outer/exec-server/fence"
import {
  PlacePositiveIntegerSchema,
  PlaceRefSchema,
  PlaceSha256Schema,
} from "@outer/place-kernel/primitives"
import {
  environmentDigestOf,
  placeError,
  type PlaceCapabilityReport,
  type PlaceError,
  type PlaceProfile,
  type PlaceProviderApi,
} from "@outer/services/place"
import { Clock, Effect, Predicate, Schema } from "effect"
import {
  FIRECRACKER_OUTER_DRIVE_JAIL_PATH,
  planFirecrackerBoot,
  planFirecrackerRestore,
} from "#firecracker/boot-plan"
import { type FirecrackerCellAdmission } from "#firecracker/cell-contract"
import {
  CellCustodian,
  type FirecrackerBaseDisk,
  type CellCustodianAllocationRequest,
  type CellCustodianApi,
  type CellCustodianError,
  type CellCustodianReference,
  FIRECRACKER_CELL_CUSTODIAN_SCHEMA_VERSION,
} from "#firecracker/cell-custodian"
import {
  cellMemoryCeilingBytes,
  makeCellSlicePlan,
} from "#firecracker/cell-slice"
import {
  FIRECRACKER_DRIVER_FINGERPRINT,
  FIRECRACKER_PROVIDER_ID,
} from "#firecracker/driver"
import {
  planFirecrackerEgressRoute,
  planFirecrackerNetworkSlot,
  type FirecrackerEgressPolicySnapshot,
} from "#firecracker/egress-route"
import {
  FirecrackerHostBroker,
  type FirecrackerCellTarget,
  type FirecrackerHostBrokerApi,
  type FirecrackerJsonValue,
} from "#firecracker/host-broker"
import {
  decideFirecrackerEligibility,
  FirecrackerHostProbe,
  type FirecrackerHostProbeApi,
} from "#firecracker/host-eligibility"
import {
  executeFirecrackerBootPlan,
  executeFirecrackerRestorePlan,
  type FirecrackerPlanExecutionError,
} from "#firecracker/plan-executor"
import { FIRECRACKER_PROVIDER_SPEC } from "#firecracker/provider-spec"
import { RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY } from "@outer/gate/contracts/runtime-pack-supply-target"
import { EXECUTION_EXEC_EGRESS_DEVICE } from "@outer/gate/contracts/execution-host"
import {
  placeSizeWithinRange,
  SPACE_VM_DISK_DEFAULT_BYTES,
  SPACE_VM_DISK_MAXIMUM_BYTES,
  type PlaceSize,
  type PlaceSizeRange,
} from "@outer/gate/contracts/place-requirements"
import type { ExecutionSurfaceRuntimePackGuestSupply } from "@outer/gate/contracts/execution-surface-placement"
import {
  FirecrackerRuntimePackAvailabilitySchema,
  FirecrackerRuntimePackBindingSchema,
  requireFirecrackerRuntimePackSupply,
} from "#firecracker/runtime-pack"
import { strictBoundaryDecodeOptions } from "#firecracker/schema-boundary"
import {
  FIRECRACKER_STATE_FLIP_DEADLINE_MAX_MS,
  FirecrackerRateLimiterPatchSchema,
  type FirecrackerCompatibilityIdentity,
  FIRECRACKER_COMPATIBILITY_IDENTITY_SCHEMA_VERSION,
} from "#firecracker/boot-compatibility"
import {
  EXEC_COMMAND_PROTOCOL_VERSION,
  EXEC_FENCE_PROTOCOL_VERSION,
} from "@outer/place-kernel/exec-server-host-protocol"
import * as Crypto from "@outer/utils/crypto"
import * as Hex from "effect/encoding/Hex"

export const FIRECRACKER_PROVIDER_CONFIG_SCHEMA_VERSION =
  "outer.firecracker-provider-config.v1" as const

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
const FIRECRACKER_MEBIBYTE_BYTES = 1_048_576
export const FIRECRACKER_RETAINED_PLACE_LIMIT = 1024
export const FIRECRACKER_ACTIVE_CELL_LIMIT = 8
const FIRECRACKER_CPU_PERIOD_MICROS = 100_000

const JailPathSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2_048),
  Schema.isPattern(/^\//u),
)

const ComputerIdSchema = Schema.String.check(
  Schema.isPattern(/^computer_[a-z0-9][a-z0-9_-]{5,95}$/u),
)

export const FirecrackerProviderConfigSchema = Schema.Struct({
  schemaVersion: Schema.Literal(FIRECRACKER_PROVIDER_CONFIG_SCHEMA_VERSION),
  computerId: ComputerIdSchema,
  managedImage: ManagedGuestImageManifestSchema,
  runtimePack: FirecrackerRuntimePackBindingSchema,
  runtimePackAvailability: FirecrackerRuntimePackAvailabilitySchema,
  host: Schema.Struct({
    cpuTemplate: Schema.NullOr(PlaceRefSchema),
    cpuModelFingerprint: PlaceSha256Schema,
    smt: Schema.Literal(false),
  }),
  jailer: Schema.Struct({
    uidBase: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000)),
    gidBase: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000)),
  }),
  vsockGuestCid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(3)),
  cleanupTimeoutMs: PlacePositiveIntegerSchema,
  stateFlipDeadlineMs: PlacePositiveIntegerSchema.check(
    Schema.isLessThanOrEqualTo(FIRECRACKER_STATE_FLIP_DEADLINE_MAX_MS),
  ),
  rateLimiterPatches: Schema.Array(FirecrackerRateLimiterPatchSchema),
  jailPaths: Schema.Struct({
    guestKernel: JailPathSchema,
    privateDisk: JailPathSchema,
    vsock: JailPathSchema,
  }),
})

type FirecrackerProviderConfig = Schema.Schema.Type<
  typeof FirecrackerProviderConfigSchema
>

type MachineRestore = {
  readonly disk: FirecrackerBaseDisk
  readonly snapshotPath: string
  readonly memoryPath: string
  readonly leaseId: string
  readonly epoch: number
  readonly tokenHash: string
}

class FirecrackerProviderConfigError extends Schema.TaggedError<FirecrackerProviderConfigError>()(
  "FirecrackerProviderConfigError",
  {
    code: Schema.Literal("schema_refused"),
    message: Schema.String,
  },
) {}

type ProviderRef = PlaceCapabilityReport["provider"]

type ProviderBoundaryValue = Schema.Schema.Type<typeof Schema.Unknown>

const textEncoder = new TextEncoder()

const digestText = (text: string) =>
  Effect.flatMap(Crypto.Crypto, (crypto) =>
    crypto.digest("SHA-256", textEncoder.encode(text)).pipe(
      Effect.map((bytes) => `sha256:${Hex.encode(bytes)}`),
      Effect.orDie,
    ),
  )

const sortedKeysReplacer = (
  _key: string,
  value: FirecrackerJsonValue,
): FirecrackerJsonValue => {
  if (Array.isArray(value) || !Predicate.isObject(value)) return value
  const sorted: Record<string, FirecrackerJsonValue> = {}
  for (const key of Object.keys(value).sort()) {
    const entry = value[key]
    if (Schema.is(Schema.Json)(entry)) sorted[key] = entry
  }
  return sorted
}

const digestJson = (value: FirecrackerJsonValue) =>
  digestText(JSON.stringify(value, sortedKeysReplacer))

const providerUnavailable = (message: string, cause?: ProviderBoundaryValue) =>
  placeError({
    code: "provider_unavailable",
    message,
    retryable: true,
    cause,
  })

const validationFailed = (message: string, cause?: ProviderBoundaryValue) =>
  placeError({ code: "validation_failed", message, cause })

const admissionRefused = (message: string) =>
  placeError({ code: "admission_refused", message })

const launchFailed = (message: string, cause?: ProviderBoundaryValue) =>
  placeError({ code: "launch_failed", message, cause })

const custodianLaunchError = (error: CellCustodianError) => {
  switch (error.code) {
    case "retention_capacity_exhausted":
    case "capacity_exhausted":
      return placeError({
        code: "resource_exhausted",
        message: error.message,
        retryable: true,
        cause: error,
      })
    case "kvm_unavailable":
    case "jailer_unavailable":
    case "privilege_unavailable":
      return providerUnavailable(error.message, error)
    case "schema_refused":
      return validationFailed(error.message, error)
    default:
      return launchFailed(error.message, error)
  }
}

const planExecutionError = (error: FirecrackerPlanExecutionError) =>
  launchFailed(
    `Firecracker ${error.plan} plan failed at ${error.step}: ${error.message}`,
    error,
  )

export const firecrackerMemoryReservationBytes = (bytes: number) =>
  Math.max(1, Math.ceil(bytes / FIRECRACKER_MEBIBYTE_BYTES)) *
  FIRECRACKER_MEBIBYTE_BYTES

const decodeConfig = Schema.decodeUnknownEffect(
  FirecrackerProviderConfigSchema,
  strictBoundaryDecodeOptions,
)

const makeProviderIdentity = (config: FirecrackerProviderConfig) =>
  Effect.gen(function* () {
    const providerFingerprint = yield* digestJson({
      providerId: FIRECRACKER_PROVIDER_ID,
      implementation: "firecracker-broker.v1",
      driverFingerprint: FIRECRACKER_DRIVER_FINGERPRINT,
      specVersion: FIRECRACKER_PROVIDER_SPEC.schemaVersion,
    })
    const provider: ProviderRef = {
      providerId: FIRECRACKER_PROVIDER_ID,
      providerFingerprint,
      locus: { computer: { computerId: config.computerId } },
    }
    const claims = {
      filesystem: "profile_enforced" as const,
      network: { direct: "denied" as const, hostCalls: "brokered" as const },
      process: "vm_isolated" as const,
      resources: "kernel_enforced" as const,
      transport: "local_authenticated" as const,
    }
    const assurance = {
      place: firecrackerPlaceDeclaration(config.runtimePack.architecture),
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
      guestArchitecture: config.runtimePack.architecture,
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
          config.runtimePack.architecture === "aarch64"
            ? ("arm64" as const)
            : ("x64" as const),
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
        packId: config.runtimePack.packId,
        version: config.runtimePack.version,
        architecture: config.runtimePack.architecture,
        contentAddress: config.runtimePack.contentAddress,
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
      runtimePackAvailability: [config.runtimePackAvailability],
      runtimePackSupplyBoundary: "place_guest",
      runtimePackGuestSupply,
    }
    return { provider, profile }
  })

export const firecrackerMachineIdentity = (input: {
  readonly config: FirecrackerProviderConfig
  readonly ownerPrincipalRef: string
  readonly setupDigest: string | null
  readonly runtimeSha256: string
  readonly execServerSha256: string
  readonly resources: CellResources
}) =>
  firecrackerPlaceDigest({
    compatibility: compatibilityIdentity(input.config),
    config: input.config,
    setupDigest: input.setupDigest,
    execServerSha256: input.execServerSha256,
  }).pipe(
    Effect.map((environmentDigest) => ({
      ownerPrincipalRef: input.ownerPrincipalRef,
      environmentDigest,
      runtimeSha256: input.runtimeSha256,
      vcpuCount: Math.max(1, Math.ceil(input.resources.cpuMillis / 1_000)),
      memoryBytes: firecrackerMemoryReservationBytes(
        input.resources.memoryBytes,
      ),
      diskBytes: input.resources.diskBytes,
    })),
  )

const firecrackerPlaceDigest = (input: {
  readonly compatibility: FirecrackerCompatibilityIdentity
  readonly config: FirecrackerProviderConfig
  readonly setupDigest: string | null
  readonly execServerSha256: string
}) =>
  environmentDigestOf({
    firecracker: input.compatibility.firecracker.digest,
    jailer: input.config.runtimePack.artifacts.jailer.digest,
    kernel: input.compatibility.guestKernelDigest,
    rootfs: input.compatibility.rootfsDigest,
    execServer: input.execServerSha256,
    setup: input.setupDigest,
  })

const compatibilityIdentity = (
  config: FirecrackerProviderConfig,
): FirecrackerCompatibilityIdentity => ({
  schemaVersion: FIRECRACKER_COMPATIBILITY_IDENTITY_SCHEMA_VERSION,
  providerId: "place-firecracker",
  architecture: config.runtimePack.architecture,
  firecracker: {
    version: config.runtimePack.artifacts.firecracker.version,
    digest: config.runtimePack.artifacts.firecracker.digest,
  },
  guestKernelDigest: config.runtimePack.artifacts.guestKernel.digest,
  rootfsDigest: config.runtimePack.artifacts.rootfs.digest,
  execServer: {
    protocolVersion: EXEC_COMMAND_PROTOCOL_VERSION,
  },
  cpuTemplate: config.host.cpuTemplate,
  cpuModelFingerprint: config.host.cpuModelFingerprint,
  smt: config.host.smt,
  storageFormat: "ext4_private_generation",
})

interface CellIdentity {
  readonly placeId: string
  readonly generation: number
  readonly fence: number
}

interface CellResources {
  readonly cpuMillis: number
  readonly memoryBytes: number
  readonly processCount: number
  readonly diskBytes: number
}

interface AllocationInput {
  readonly identity: CellIdentity
  readonly launchId: string
  readonly resources: CellResources
  readonly slotIndex: number
  readonly execFenceInstall: FirecrackerCellAdmission["execFenceInstall"]
  readonly baseDisk: FirecrackerBaseDisk | null
  readonly outerDrive: string
  readonly machineState: {
    readonly snapshotPath: string
    readonly memoryPath: string
  } | null
}

const FIRECRACKER_DIAL_PORT = 10242

type FirecrackerCellDial = {
  readonly listen: (input: {
    readonly target: FirecrackerCellTarget
    readonly uid: number
    readonly gid: number
  }) => Effect.Effect<void, PlaceError>
}

interface BootCellInput {
  readonly dial: FirecrackerCellDial
  readonly identity: CellIdentity
  readonly launchId: string
  readonly resources: CellResources
  readonly slotIndex: number
  readonly egressPolicy: FirecrackerEgressPolicySnapshot
  readonly execLease: { readonly leaseId: string; readonly tokenHash: string }
  readonly extraBootArguments: ReadonlyArray<string>
  readonly baseDisk: FirecrackerBaseDisk | null
  readonly outerDrive: string
  readonly uplink: boolean
}

export const FIRECRACKER_CELL_RESOURCES: CellResources = {
  cpuMillis: 2_000,
  memoryBytes: 2_147_483_648,
  processCount: 64,
  diskBytes: Math.max(MANAGED_GUEST_IMAGE_BYTES, SPACE_VM_DISK_DEFAULT_BYTES),
}

const FIRECRACKER_PLACE_SIZES: PlaceSizeRange = {
  cpuCount: { minimum: 1, maximum: 8 },
  memoryBytes: {
    minimum: 512 * FIRECRACKER_MEBIBYTE_BYTES,
    maximum: 16_384 * FIRECRACKER_MEBIBYTE_BYTES,
  },
}

export const firecrackerCellResources = (
  size: PlaceSize | undefined,
  diskBytes?: number,
): Effect.Effect<CellResources, PlaceError> => {
  const disk = {
    diskBytes: Math.max(
      MANAGED_GUEST_IMAGE_BYTES,
      diskBytes ?? FIRECRACKER_CELL_RESOURCES.diskBytes,
    ),
  }
  return size === undefined
    ? Effect.succeed({ ...FIRECRACKER_CELL_RESOURCES, ...disk })
    : placeSizeWithinRange({
          size,
          range: FIRECRACKER_PLACE_SIZES,
        })
      ? Effect.succeed({
          ...FIRECRACKER_CELL_RESOURCES,
          ...disk,
          cpuMillis: size.cpuCount * 1_000,
          memoryBytes: size.memoryBytes,
        })
      : Effect.fail(
          placeError({
            code: "policy_refused",
            message:
              "vm_size_unavailable: the requested VM size is outside the sizes a Firecracker VM offers.",
          }),
        )
}

const requireFirecrackerEligibleHost = (
  config: FirecrackerProviderConfig,
  probe: FirecrackerHostProbeApi,
) =>
  Effect.gen(function* () {
    const data = yield* probe.observe.pipe(
      Effect.mapError((error) =>
        providerUnavailable(
          "Firecracker host data could not be observed.",
          error,
        ),
      ),
    )
    const eligibility = yield* decideFirecrackerEligibility({
      facts: data,
      runtimePack: config.runtimePack,
    }).pipe(
      Effect.mapError((error) =>
        providerUnavailable(
          "Firecracker eligibility could not be decided.",
          error,
        ),
      ),
    )
    if (eligibility.disposition === "ineligible") {
      return yield* Effect.fail(
        providerUnavailable(
          `Firecracker host is ineligible: ${eligibility.refusals.join(", ")}.`,
        ),
      )
    }
    yield* requireFirecrackerRuntimePackSupply({
      binding: config.runtimePack,
      availability: config.runtimePackAvailability,
    }).pipe(
      Effect.mapError((error) => providerUnavailable(error.message, error)),
    )
    return eligibility
  })

const firecrackerCapabilityReport = (
  config: FirecrackerProviderConfig,
  probe: FirecrackerHostProbeApi,
) =>
  Effect.gen(function* () {
    yield* requireFirecrackerEligibleHost(config, probe)
    const identity = yield* makeProviderIdentity(config)
    const reportedAtMillis = yield* Clock.currentTimeMillis
    return {
      provider: identity.provider,
      trust: "verified_host_extension",
      validatorFingerprint: FIRECRACKER_DRIVER_FINGERPRINT,
      supportedCustodies: ["validator_constructed"],
      profiles: [identity.profile],
      reportedAt: new Date(reportedAtMillis).toISOString(),
    } satisfies PlaceCapabilityReport
  })

const makeFirecrackerProviderService = (
  config: FirecrackerProviderConfig,
  custodian: CellCustodianApi,
  probe: FirecrackerHostProbeApi,
  broker: FirecrackerHostBrokerApi,
) =>
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto
    const compatibility = compatibilityIdentity(config)

    const requireEligibleHost = requireFirecrackerEligibleHost(config, probe)
    const capabilities: PlaceProviderApi["capabilities"] =
      firecrackerCapabilityReport(config, probe).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
      )

    const buildAllocation = (
      input: AllocationInput,
    ): Effect.Effect<
      {
        readonly allocation: CellCustodianAllocationRequest
        readonly target: FirecrackerCellTarget
      },
      PlaceError
    > =>
      Effect.gen(function* () {
        const resources = input.resources
        const vcpuCount = Math.max(1, Math.ceil(resources.cpuMillis / 1_000))
        const memoryBytes = firecrackerMemoryReservationBytes(
          resources.memoryBytes,
        )
        const vmCeiling = {
          cpuQuotaMicros: Math.max(
            1,
            Math.ceil(
              (resources.cpuMillis * FIRECRACKER_CPU_PERIOD_MICROS) / 1_000,
            ),
          ),
          cpuPeriodMicros: FIRECRACKER_CPU_PERIOD_MICROS,
          memoryMaxBytes: cellMemoryCeilingBytes(memoryBytes),
          processMax: resources.processCount,
        }
        const { placeId, generation, fence } = input.identity
        const sliceRef = `cell:${placeId}:g${generation}:f${fence}`
        const slice = yield* makeCellSlicePlan({
          sliceRef,
          ceiling: vmCeiling,
        }).pipe(
          Effect.mapError((error) => validationFailed(error.message, error)),
        )
        const requestFingerprint = yield* digestJson({
          launchId: input.launchId,
          placeId,
          generation,
          fence,
          slotIndex: input.slotIndex,
        }).pipe(Effect.provideService(Crypto.Crypto, crypto))
        const jailerId = `cell-${requestFingerprint.slice(7, 39)}`
        const admission: FirecrackerCellAdmission = {
          operation: "allocate_cell",
          providerId: "place-firecracker",
          placeId,
          generation,
          fence,
          architecture: config.runtimePack.architecture,
          workspaceIsolationOwner: "place_owned",
          reservation: {
            vcpuCount,
            memoryBytes,
            diskBytes: resources.diskBytes,
            overcommit: false,
          },
          slice,
          artifacts: config.runtimePack.artifacts,
          execFenceInstall: input.execFenceInstall,
        }
        const custody: CellCustodianAllocationRequest = {
          schemaVersion: FIRECRACKER_CELL_CUSTODIAN_SCHEMA_VERSION,
          requestFingerprint,
          admission,
          jailer: {
            jailerId,
            uid: config.jailer.uidBase + input.slotIndex,
            gid: config.jailer.gidBase + input.slotIndex,
          },
          cleanupTimeoutMs: config.cleanupTimeoutMs,
          outerDrive: input.outerDrive,
        }
        const disked: CellCustodianAllocationRequest =
          input.baseDisk === null
            ? custody
            : { ...custody, baseDisk: input.baseDisk }
        const allocation: CellCustodianAllocationRequest =
          input.machineState === null
            ? disked
            : { ...disked, machineState: input.machineState }
        const target: FirecrackerCellTarget = {
          placeId,
          generation,
          fence,
          sliceRef,
          jailerId,
        }
        return { allocation, target }
      })

    const referenceOf = (
      target: FirecrackerCellTarget,
    ): CellCustodianReference => ({
      schemaVersion: FIRECRACKER_CELL_CUSTODIAN_SCHEMA_VERSION,
      placeId: target.placeId,
      generation: target.generation,
      fence: target.fence,
    })

    const releaseCell = (
      target: FirecrackerCellTarget,
      uplinkSlot: number | null,
    ) =>
      (uplinkSlot === null
        ? Effect.void
        : broker.network.detachSetupUplink(uplinkSlot).pipe(Effect.result)
      ).pipe(
        Effect.andThen(broker.network.releaseRoute(target).pipe(Effect.result)),
        Effect.andThen(custodian.release(referenceOf(target))),
        Effect.asVoid,
        Effect.catchIf(
          (error) => error.code === "cell_not_found",
          () => Effect.void,
        ),
        Effect.orDie,
      )

    const applyEgress = (
      target: FirecrackerCellTarget,
      slotIndex: number,
      policy: FirecrackerEgressPolicySnapshot,
      uplink: boolean,
    ) =>
      Effect.gen(function* () {
        const slot = yield* planFirecrackerNetworkSlot({
          slotIndex,
          uplink,
        }).pipe(
          Effect.mapError((error) => validationFailed(error.message, error)),
        )
        const route = yield* planFirecrackerEgressRoute({
          operation: "plan_egress_route",
          placeId: target.placeId,
          generation: target.generation,
          fence: target.fence,
          slot,
          policy,
        }).pipe(
          Effect.mapError((error) => validationFailed(error.message, error)),
        )
        yield* broker.network
          .applyRoute(target, route)
          .pipe(
            Effect.mapError((error) =>
              launchFailed(
                `Firecracker egress route could not be programmed: ${error.message}`,
                error,
              ),
            ),
          )
        if (uplink)
          yield* broker.network
            .attachSetupUplink(target, slotIndex)
            .pipe(
              Effect.mapError((error) =>
                launchFailed(
                  `The setup VM's uplink and its rules could not be installed, so setup did not run: ${error.message}`,
                  error,
                ),
              ),
            )
        return slot
      })

    const bootCell = (input: BootCellInput) =>
      Effect.gen(function* () {
        yield* requireEligibleHost
        const execFenceInstall = yield* planExecFenceInstall({
          cellId: input.identity.placeId,
          reason: "admit",
          previous: null,
          next: {
            protocol: EXEC_FENCE_PROTOCOL_VERSION,
            leaseId: input.execLease.leaseId,
            epoch: input.identity.fence,
            tokenHash: input.execLease.tokenHash,
          },
        }).pipe(Effect.mapError((error) => admissionRefused(error.message)))
        const { allocation, target } = yield* buildAllocation({
          identity: input.identity,
          launchId: input.launchId,
          resources: input.resources,
          slotIndex: input.slotIndex,
          execFenceInstall,
          baseDisk: input.baseDisk,
          outerDrive: input.outerDrive,
          machineState: null,
        })
        const custody = yield* custodian
          .allocate(allocation)
          .pipe(Effect.mapError(custodianLaunchError))
        yield* Effect.gen(function* () {
          const slot = yield* applyEgress(
            target,
            input.slotIndex,
            input.egressPolicy,
            input.uplink,
          )
          yield* input.dial.listen({
            target,
            uid: allocation.jailer.uid,
            gid: allocation.jailer.gid,
          })
          const plan = yield* planFirecrackerBoot({
            operation: "plan_boot",
            managedImage: config.managedImage,
            admission: allocation.admission,
            slot,
            compatibility,
            vsockGuestCid: config.vsockGuestCid,
            paths: {
              guestKernelPath: config.jailPaths.guestKernel,
              privateDiskPath: config.jailPaths.privateDisk,
              outerDrivePath: FIRECRACKER_OUTER_DRIVE_JAIL_PATH,
              vsockUdsPath: config.jailPaths.vsock,
            },
            extraBootArguments: [...input.extraBootArguments],
            rateLimiterPatches: config.rateLimiterPatches,
            stateFlipDeadlineMs: config.stateFlipDeadlineMs,
            dialPort: FIRECRACKER_DIAL_PORT,
          }).pipe(
            Effect.mapError((error) => validationFailed(error.message, error)),
          )
          return yield* executeFirecrackerBootPlan({ plan, target }).pipe(
            Effect.mapError(planExecutionError),
            Effect.provideService(FirecrackerHostBroker, broker),
          )
        }).pipe(
          Effect.onError(() =>
            releaseCell(target, input.uplink ? input.slotIndex : null),
          ),
        )
        return { allocation, target, custody, execFenceInstall }
      })

    const restoreCell = (
      input: BootCellInput & { readonly restore: MachineRestore },
    ) =>
      Effect.gen(function* () {
        yield* requireEligibleHost
        const execFenceInstall = yield* planExecFenceInstall({
          cellId: input.identity.placeId,
          reason: "wake",
          previous: {
            protocol: EXEC_FENCE_PROTOCOL_VERSION,
            leaseId: input.restore.leaseId,
            epoch: input.restore.epoch,
            tokenHash: input.restore.tokenHash,
          },
          next: {
            protocol: EXEC_FENCE_PROTOCOL_VERSION,
            leaseId: input.restore.leaseId,
            epoch: input.restore.epoch + input.identity.fence,
            tokenHash: input.execLease.tokenHash,
          },
        }).pipe(Effect.mapError((error) => admissionRefused(error.message)))
        const { allocation, target } = yield* buildAllocation({
          identity: input.identity,
          launchId: input.launchId,
          resources: input.resources,
          slotIndex: input.slotIndex,
          execFenceInstall,
          baseDisk: input.restore.disk,
          outerDrive: input.outerDrive,
          machineState: {
            snapshotPath: input.restore.snapshotPath,
            memoryPath: input.restore.memoryPath,
          },
        })
        const custody = yield* custodian
          .allocate(allocation)
          .pipe(Effect.mapError(custodianLaunchError))
        yield* Effect.gen(function* () {
          yield* applyEgress(target, input.slotIndex, input.egressPolicy, false)
          yield* input.dial.listen({
            target,
            uid: allocation.jailer.uid,
            gid: allocation.jailer.gid,
          })
          const plan = yield* planFirecrackerRestore({
            admission: allocation.admission,
            rateLimiterPatches: config.rateLimiterPatches,
            stateFlipDeadlineMs: config.stateFlipDeadlineMs,
          }).pipe(
            Effect.mapError((error) => validationFailed(error.message, error)),
          )
          yield* executeFirecrackerRestorePlan({ plan, target }).pipe(
            Effect.mapError(planExecutionError),
            Effect.provideService(FirecrackerHostBroker, broker),
          )
        }).pipe(Effect.onError(() => releaseCell(target, null)))
        return { allocation, target, custody, execFenceInstall }
      })

    const openPlaceCell = (input: {
      readonly identity: CellIdentity
      readonly resources: CellResources
      readonly slotIndex: number
      readonly egressPolicy: FirecrackerEgressPolicySnapshot
      readonly execLease: {
        readonly leaseId: string
        readonly tokenHash: string
      }
      readonly baseDisk: FirecrackerBaseDisk | null
      readonly restore: MachineRestore | undefined
      readonly setupDigest: string | null
      readonly execServerSha256: string
      readonly outerDrive: string
      readonly dial: FirecrackerCellDial
    }) =>
      Effect.gen(function* () {
        const cellInput: BootCellInput = {
          dial: input.dial,
          identity: input.identity,
          launchId: `task-place:${input.identity.placeId}:g${input.identity.generation}`,
          resources: input.resources,
          slotIndex: input.slotIndex,
          egressPolicy: input.egressPolicy,
          execLease: input.execLease,
          extraBootArguments: [],
          baseDisk: input.baseDisk,
          outerDrive: input.outerDrive,
          uplink: false,
        }
        const restore = input.restore
        const started =
          restore === undefined
            ? {
                booted: yield* bootCell(cellInput),
                placeStart: { restored: false },
              }
            : yield* restoreCell({ ...cellInput, restore }).pipe(
                Effect.map((booted) => ({
                  booted,
                  placeStart: { restored: true },
                })),
                Effect.catch((error) =>
                  bootCell({
                    ...cellInput,
                    identity: {
                      ...cellInput.identity,
                      fence: cellInput.identity.fence + 1,
                    },
                  }).pipe(
                    Effect.map((booted) => ({
                      booted,
                      placeStart: {
                        restored: false,
                        restoreFailure: `The VM did not restore from the memory saved for its place, so it booted instead: ${error.message}`,
                      },
                    })),
                  ),
                ),
              )
        const placeStart: PlaceStart = started.placeStart
        return {
          target: started.booted.target,
          execFence: started.booted.execFenceInstall.metadata,
          placeStart,
          environmentDigest: yield* firecrackerPlaceDigest({
            compatibility,
            config,
            setupDigest: input.setupDigest,
            execServerSha256: input.execServerSha256,
          }),
          release: releaseCell(started.booted.target, null),
        }
      })

    const bootSetupCell = (input: {
      readonly dial: FirecrackerCellDial
      readonly buildId: string
      readonly slotIndex: number
      readonly outerDrive: string
      readonly egressPolicy: FirecrackerEgressPolicySnapshot
      readonly execLease: {
        readonly leaseId: string
        readonly tokenHash: string
      }
    }) =>
      bootCell({
        dial: input.dial,
        identity: {
          placeId: `setup-${input.buildId}`,
          generation: 1,
          fence: 1,
        },
        launchId: `setup-${input.buildId}`,
        resources: FIRECRACKER_CELL_RESOURCES,
        slotIndex: input.slotIndex,
        egressPolicy: input.egressPolicy,
        execLease: input.execLease,
        extraBootArguments: [MANAGED_GUEST_SETUP_BOOT_ARGUMENT],
        baseDisk: null,
        outerDrive: input.outerDrive,
        uplink: true,
      }).pipe(
        Effect.map((booted) => ({
          target: booted.target,
          execFence: booted.execFenceInstall.metadata,
          release: releaseCell(booted.target, input.slotIndex),
        })),
      )

    const fence = (reference: CellCustodianReference) =>
      custodian.fence(reference).pipe(
        Effect.asVoid,
        Effect.catch((error) => {
          switch (error.code) {
            case "cell_not_found":
            case "stale_generation":
            case "stale_fence":
              return Effect.void
            case "current_generation_conflict":
              return Effect.fail(
                validationFailed(
                  "Firecracker recovery handle is ahead of broker custody.",
                  error,
                ),
              )
            default:
              return Effect.fail(
                placeError({
                  code: "shutdown",
                  message:
                    "Firecracker could not fence an unsettled execution cell.",
                  cause: error,
                }),
              )
          }
        }),
      )

    return {
      capabilities,
      placeCells: { open: openPlaceCell, fence },
      setupCells: { boot: bootSetupCell },
    }
  })

export const makeFirecrackerPlace = (
  configuration: FirecrackerProviderConfig,
) =>
  Effect.gen(function* () {
    const config = yield* decodeConfig(configuration).pipe(
      Effect.mapError(
        () =>
          new FirecrackerProviderConfigError({
            code: "schema_refused",
            message: "Firecracker provider configuration was refused.",
          }),
      ),
    )
    yield* bindFirecrackerManagedImage({
      image: config.managedImage,
      pack: config.runtimePack,
    }).pipe(
      Effect.mapError(
        () =>
          new FirecrackerProviderConfigError({
            code: "schema_refused",
            message: "Provider runtime pack does not bind its managed image.",
          }),
      ),
    )
    const custodian = yield* CellCustodian
    const probe = yield* FirecrackerHostProbe
    const broker = yield* FirecrackerHostBroker
    return yield* makeFirecrackerProviderService(
      config,
      custodian,
      probe,
      broker,
    )
  })
