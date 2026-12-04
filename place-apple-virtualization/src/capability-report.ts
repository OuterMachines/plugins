import {
  type PlaceCapabilityReport,
  type PlaceProfile,
  decodePlaceCapabilityReport,
} from "@outer/services/place"
import {
  EXECUTION_DIRECT_NETWORK_DEVICE,
  EXECUTION_EXEC_EGRESS_DEVICE,
} from "@outer/gate/contracts/execution-host"
import { EXEC_EGRESS_CAPABILITY } from "@outer/exec-server"
import {
  declarePlaceFolders,
  type PlaceDeclaration,
  TASK_PLACE_SCHEMA_VERSION,
} from "@outer/gate/contracts/place"
import { Clock, Effect, Exit, type FileSystem, type Path, Schema } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { openAppleVirtualizationBrokerSession } from "#apple-virtualization/broker-client"
import {
  AppleVirtualizationSha256DigestSchema,
  digestJson,
} from "#apple-virtualization/digest"
import {
  APPLE_MACOS_PROVIDER_ID,
  APPLE_VIRTUALIZATION_PROVIDER_ID,
} from "#apple-virtualization/driver"
import { makeAppleVirtualizationPlace } from "#apple-virtualization/place-lifecycle"
import {
  type AppleVirtualizationComputerConfiguration,
  AppleVirtualizationComputerConfigurationSchema,
} from "#apple-virtualization/provider-configuration"
import { appleExecFeaturesBeforeContact } from "#apple-virtualization/host-invocation"
import {
  APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
  APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
  type AppleVirtualizationGuestProfileDescriptor,
  AppleVirtualizationProfileIdSchema,
  appleVirtualizationGuestProfiles,
  appleVirtualizationRestoreCompatibilityFingerprint,
} from "#apple-virtualization/guest-profiles"
import {
  type AppleVirtualizationHelperAttestationBoundaryValue,
  AppleVirtualizationHelperAttestationService,
  makeAppleVirtualizationHelperAttestationLayer,
} from "#apple-virtualization/helper-attestation"
import {
  APPLE_VIRTUALIZATION_BROKER_FRAME_BYTES,
  APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
  type AppleVirtualizationBrokerRefusalCode,
  AppleVirtualizationBrokerRefusalCodeSchema,
  type AppleVirtualizationBrokerStartupConfiguration,
  appleVirtualizationNetworkModes,
  VIRTUALIZATION_GATEWAY_COMMITMENT_SCHEMA_VERSION,
  VIRTUALIZATION_BROKER_STARTUP_SCHEMA_VERSION,
} from "#apple-virtualization/helper-protocol"
import {
  type AppleVirtualizationHostFacts,
  AppleVirtualizationHostFactsSchema,
  AppleVirtualizationHostFloorSchema,
  AppleVirtualizationHostProbeService,
  AppleVirtualizationLiveCapacitySchema,
  computeAppleVirtualizationLiveCapacity,
  evaluateAppleVirtualizationHostFloor,
} from "#apple-virtualization/host-probe"
import {
  APPLE_VIRTUALIZATION_MACOS_GUEST_DESKTOP_CAPABILITY,
  type AppleVirtualizationSealedTemplate,
  AppleVirtualizationTemplateService,
} from "#apple-virtualization/template"
import {
  AppleVirtualizationGuestRuntimePacksSchema,
  appleVirtualizationGuestRuntimePackSupply,
  appleVirtualizationMacosGuestRuntimePackSupply,
} from "#apple-virtualization/guest-runtime-packs"
import * as Crypto from "@outer/utils/crypto"

const VIRTUALIZATION_COMPUTER_PROBE_REPORT_SCHEMA_VERSION =
  "outer-virtualization-computer-probe-report.v1" as const

export const appleVirtualizationPlaceFolders = declarePlaceFolders({
  supports: ["copied_in", "on_disk"],
  starting: "on_disk",
})

export const appleVirtualizationLinuxPlace: PlaceDeclaration = {
  placeId: "apple-virtualization-linux",
  displayName: "Linux VM on this Mac",
  unbound: false,
  power: "suspend",
  target: "linux-arm64-glibc",
  sharesInstance: false,
  warmMinutes: 5,
  cannot: [],
  folders: appleVirtualizationPlaceFolders,
  folderViews: "copy",
  defaultPermission: "full_access",
}

const APPLE_STANDING_TASKS_PER_VM = 8

export const appleVirtualizationMacosPlace: PlaceDeclaration = {
  placeId: "apple-virtualization-macos",
  displayName: "macOS VM on this Mac",
  unbound: false,
  power: "suspend",
  target: "darwin-arm64",
  sharesInstance: false,
  standing: true,
  warmMinutes: 30,
  cannot: [],
  folders: declarePlaceFolders({
    supports: ["copied_in"],
    starting: "copied_in",
  }),
  folderViews: "copy",
  defaultPermission: "full_access",
  startsDetached: true,
}

export const appleVirtualizationMacosPlaceWithoutDesktop: PlaceDeclaration = {
  ...appleVirtualizationMacosPlace,
  cannot: [
    {
      feature: "screen",
      sentence:
        "This Mac's macOS VM image was set up before Outer let a Task see and use its desktop, so it offers no computer use. Remove the macOS VM on the Computers page and set it up again to rebuild its image; that downloads macOS again.",
    },
  ],
}

const BoundedRefSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
)

export const AppleVirtualizationTemplateDispositionSchema = Schema.Union([
  Schema.Struct({
    profileId: AppleVirtualizationProfileIdSchema,
    _tag: Schema.Literal("sealed"),
    templateId: BoundedRefSchema,
    sealFingerprint: AppleVirtualizationSha256DigestSchema,
    restoreCompatibilityFingerprint: AppleVirtualizationSha256DigestSchema,
    guestRuntimePacks: Schema.optional(
      AppleVirtualizationGuestRuntimePacksSchema,
    ),
    execEgress: Schema.optional(Schema.Literal(EXEC_EGRESS_CAPABILITY)),
    guestDesktop: Schema.optional(
      Schema.Literal(APPLE_VIRTUALIZATION_MACOS_GUEST_DESKTOP_CAPABILITY),
    ),
  }),
  Schema.Struct({
    profileId: AppleVirtualizationProfileIdSchema,
    _tag: Schema.Literal("absent"),
  }),
  Schema.Struct({
    profileId: AppleVirtualizationProfileIdSchema,
    _tag: Schema.Literal("refused"),
    code: Schema.String,
    message: Schema.String,
  }),
])

export const AppleVirtualizationLiveProbeSchema = Schema.Union([
  Schema.Struct({
    profileId: AppleVirtualizationProfileIdSchema,
    _tag: Schema.Literal("passed"),
    observedAtEpochMs: Schema.Int,
  }),
  Schema.Struct({
    profileId: AppleVirtualizationProfileIdSchema,
    _tag: Schema.Literal("refused"),
    code: Schema.Union([
      AppleVirtualizationBrokerRefusalCodeSchema,
      Schema.Literals([
        "helper_unavailable",
        "attestation_refused",
        "client_failed",
      ]),
    ]),
    message: Schema.String,
  }),
  Schema.Struct({
    profileId: AppleVirtualizationProfileIdSchema,
    _tag: Schema.Literal("skipped"),
    reason: Schema.Literals(["template_unavailable", "host_ineligible"]),
  }),
])

export const AppleVirtualizationComputerProbeReportSchema = Schema.Struct({
  schemaVersion: Schema.Literal(
    VIRTUALIZATION_COMPUTER_PROBE_REPORT_SCHEMA_VERSION,
  ),
  providerId: Schema.Literals([
    APPLE_VIRTUALIZATION_PROVIDER_ID,
    APPLE_MACOS_PROVIDER_ID,
  ]),
  hostFacts: AppleVirtualizationHostFactsSchema,
  floor: AppleVirtualizationHostFloorSchema,
  helper: Schema.Union([
    Schema.Struct({
      _tag: Schema.Literal("attested"),
      helperArtifactDigest: AppleVirtualizationSha256DigestSchema,
    }),
    Schema.Struct({
      _tag: Schema.Literal("refused"),
      code: Schema.String,
      message: Schema.String,
    }),
  ]),
  templates: Schema.Array(AppleVirtualizationTemplateDispositionSchema),
  liveProbes: Schema.Array(AppleVirtualizationLiveProbeSchema),
  capacity: AppleVirtualizationLiveCapacitySchema,
  offeredProfileIds: Schema.Array(AppleVirtualizationProfileIdSchema),
  disposition: Schema.Literals(["eligible", "ineligible"]),
})

export type AppleVirtualizationComputerProbeReport = Schema.Schema.Type<
  typeof AppleVirtualizationComputerProbeReportSchema
>

export type AppleVirtualizationTemplateDisposition = Schema.Schema.Type<
  typeof AppleVirtualizationTemplateDispositionSchema
>

export type AppleVirtualizationLiveProbe = Schema.Schema.Type<
  typeof AppleVirtualizationLiveProbeSchema
>

export class AppleVirtualizationComputerProbeError extends Schema.TaggedError<AppleVirtualizationComputerProbeError>()(
  "AppleVirtualizationComputerProbeError",
  {
    code: Schema.Literals(["configuration_invalid", "host_observation_failed"]),
    message: Schema.String,
  },
) {}

const decodeConfiguration = Schema.decodeUnknownEffect(
  AppleVirtualizationComputerConfigurationSchema,
  { onExcessProperty: "error" },
)
const decodeReport = Schema.decodeUnknownEffect(
  AppleVirtualizationComputerProbeReportSchema,
  { onExcessProperty: "error" },
)

type LoadedTemplate = {
  readonly profile: AppleVirtualizationGuestProfileDescriptor
  readonly template: AppleVirtualizationSealedTemplate | null
  readonly disposition: AppleVirtualizationTemplateDisposition
}

function probeStartupConfiguration(input: {
  readonly configuration: AppleVirtualizationComputerConfiguration
  readonly template: AppleVirtualizationSealedTemplate
  readonly helperArtifactDigest: string
  readonly nowEpochMs: number
  readonly probeRef: string
}): AppleVirtualizationBrokerStartupConfiguration {
  const policy = input.configuration.helperAttestationPolicy
  const capacity = input.configuration.capacityPolicy
  return {
    schemaVersion: VIRTUALIZATION_BROKER_STARTUP_SCHEMA_VERSION,
    protocolVersion: APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
    privateStateRoot: input.configuration.privateStateRoot,
    guestProfile: input.template.brokerGuestProfile,
    networkModes: appleVirtualizationNetworkModes(capacity.networkMode),
    capacity: {
      minimumFreeDiskBytes: capacity.hostReserve.diskBytes,
      cpuCount: capacity.perPlace.cpuCount,
      memoryBytes: capacity.perPlace.memoryBytes,
      writableDiskBytes: capacity.perPlace.writableDiskBytes,
      maximumFrameBytes: APPLE_VIRTUALIZATION_BROKER_FRAME_BYTES,
      maximumInFlightOperations: 4,
      maximumRetainedNonces: 1_024,
    },
    gatewayCommitment: {
      schemaVersion: VIRTUALIZATION_GATEWAY_COMMITMENT_SCHEMA_VERSION,
      commitmentRef: `gateway-commitment:${input.probeRef}`,
      issuer: "gateway_invocation_kernel",
      gatewayInstanceRef: input.configuration.gatewayInstanceRef,
      placeId: `place:${input.probeRef}`,
      workId: `task:${input.probeRef}`,
      leaseRef: `place-lease:${input.probeRef}`,
      generation: 1,
      highestCommittedFence: 1,
      placeBindingFingerprint: input.template.manifest.sealFingerprint,
      commitmentFingerprint: input.template.manifest.sealFingerprint,
      issuedAtEpochMs: input.nowEpochMs - 1_000,
      expiresAtEpochMs: input.nowEpochMs + 60_000,
    },
    helperRequirement: {
      expectedHelperArtifactDigest: policy.expectedHelperArtifactDigest,
      maximumAttestationAgeMs: policy.maximumObservationAgeMs,
      maximumFutureSkewMs: policy.maximumFutureSkewMs,
    },
    maximumRequestLifetimeMs: 30_000,
    maximumFutureSkewMs: 5_000,
  }
}

export function probeAppleVirtualizationComputer(input: {
  readonly configuration: AppleVirtualizationHelperAttestationBoundaryValue
  readonly helperObservation: AppleVirtualizationHelperAttestationBoundaryValue
}): Effect.Effect<
  AppleVirtualizationComputerProbeReport,
  AppleVirtualizationComputerProbeError,
  | AppleVirtualizationHostProbeService
  | AppleVirtualizationTemplateService
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | Path.Path
> {
  return Effect.gen(function* () {
    const configuration = yield* decodeConfiguration(input.configuration).pipe(
      Effect.mapError(
        () =>
          new AppleVirtualizationComputerProbeError({
            code: "configuration_invalid",
            message:
              "Apple Virtualization computer configuration failed strict decoding.",
          }),
      ),
    )
    const hostProbe = yield* AppleVirtualizationHostProbeService
    const templates = yield* AppleVirtualizationTemplateService
    const nowEpochMs = yield* Clock.currentTimeMillis
    const hostFacts: AppleVirtualizationHostFacts = yield* hostProbe
      .observe(configuration.privateStateRoot)
      .pipe(
        Effect.withSpan("AppleVirtualizationComputerProbe.hostFacts"),
        Effect.mapError(
          (error) =>
            new AppleVirtualizationComputerProbeError({
              code: "host_observation_failed",
              message: error.message,
            }),
        ),
      )
    const floor = evaluateAppleVirtualizationHostFloor(hostFacts)
    const capacity = computeAppleVirtualizationLiveCapacity({
      facts: hostFacts,
      policy: configuration.capacityPolicy,
    })
    const attestationService =
      yield* AppleVirtualizationHelperAttestationService.pipe(
        Effect.provide(
          makeAppleVirtualizationHelperAttestationLayer(
            configuration.helperAttestationPolicy,
          ),
        ),
      ).pipe(
        Effect.mapError(
          () =>
            new AppleVirtualizationComputerProbeError({
              code: "configuration_invalid",
              message:
                "Apple Virtualization helper attestation policy failed strict decoding.",
            }),
        ),
      )
    const attested = yield* attestationService
      .attest(input.helperObservation, nowEpochMs)
      .pipe(Effect.exit)
    const attestationFailure = Exit.findErrorOption(attested)
    const helper: AppleVirtualizationComputerProbeReport["helper"] =
      attested._tag === "Success"
        ? {
            _tag: "attested",
            helperArtifactDigest: attested.value.helperArtifactDigest,
          }
        : {
            _tag: "refused",
            code:
              attestationFailure._tag === "Some"
                ? attestationFailure.value.code
                : "helper_attestation_invalid",
            message:
              attestationFailure._tag === "Some"
                ? attestationFailure.value.message
                : "Apple Virtualization helper identity was refused.",
          }

    const loadedTemplates: ReadonlyArray<LoadedTemplate> =
      yield* Effect.forEach(appleVirtualizationGuestProfiles, (profile) =>
        Effect.gen(function* () {
          const root =
            configuration.templateRoots[profile.guestPlatform] ?? null
          if (root === null) {
            return {
              profile,
              template: null,
              disposition: { profileId: profile.profileId, _tag: "absent" },
            } satisfies LoadedTemplate
          }
          const loaded = yield* templates
            .load(root)
            .pipe(
              Effect.withSpan("AppleVirtualizationComputerProbe.template"),
              Effect.exit,
            )
          if (loaded._tag === "Failure") {
            const loadFailure = Exit.findErrorOption(loaded)
            const failure =
              loadFailure._tag === "Some"
                ? loadFailure.value
                : {
                    code: "template_io_failed" as const,
                    message: "Apple Virtualization template load failed.",
                  }
            return {
              profile,
              template: null,
              disposition: {
                profileId: profile.profileId,
                _tag: "refused",
                code: failure.code,
                message: failure.message,
              },
            } satisfies LoadedTemplate
          }
          if (loaded.value.profile.profileId !== profile.profileId) {
            return {
              profile,
              template: null,
              disposition: {
                profileId: profile.profileId,
                _tag: "refused",
                code: "template_profile_mismatch",
                message:
                  "Apple Virtualization template guest platform does not match the configured profile root.",
              },
            } satisfies LoadedTemplate
          }
          const restoreCompatibilityFingerprint =
            yield* appleVirtualizationRestoreCompatibilityFingerprint({
              providerId: configuration.providerId,
              profileId: profile.profileId,
              templateSealFingerprint: loaded.value.manifest.sealFingerprint,
              helperArtifactDigest:
                configuration.helperAttestationPolicy
                  .expectedHelperArtifactDigest,
              hostOsProductVersion: hostFacts.osProductVersion,
              hostChipBrand: hostFacts.chipBrand,
              cpuCount: configuration.capacityPolicy.perPlace.cpuCount,
              memoryBytes: configuration.capacityPolicy.perPlace.memoryBytes,
              writableDiskBytes:
                configuration.capacityPolicy.perPlace.writableDiskBytes,
            })
          const sealedDisposition = {
            profileId: profile.profileId,
            _tag: "sealed" as const,
            templateId: loaded.value.manifest.templateId,
            sealFingerprint: loaded.value.manifest.sealFingerprint,
            restoreCompatibilityFingerprint,
          }
          const guestRuntimePacks = loaded.value.manifest.guestRuntimePacks
          const withGuestRuntimePacks = guestRuntimePacks
            ? { ...sealedDisposition, guestRuntimePacks }
            : sealedDisposition
          const execEgress =
            appleExecFeaturesBeforeContact(loaded.value.manifest).execEgress ===
            EXEC_EGRESS_CAPABILITY
              ? EXEC_EGRESS_CAPABILITY
              : loaded.value.manifest.execEgress
          const withExecEgress = execEgress
            ? { ...withGuestRuntimePacks, execEgress }
            : withGuestRuntimePacks
          const guestDesktop = loaded.value.manifest.guestDesktop
          return {
            profile,
            template: loaded.value,
            disposition: guestDesktop
              ? { ...withExecEgress, guestDesktop }
              : withExecEgress,
          } satisfies LoadedTemplate
        }),
      )

    const liveProbes: ReadonlyArray<AppleVirtualizationLiveProbe> =
      yield* Effect.forEach(loadedTemplates, (entry) =>
        Effect.gen(function* () {
          const profileId = entry.profile.profileId
          const disposition = entry.disposition
          if (floor._tag === "refused") {
            return {
              profileId,
              _tag: "skipped",
              reason: "host_ineligible",
            } satisfies AppleVirtualizationLiveProbe
          }
          if (entry.template === null || disposition._tag !== "sealed") {
            return {
              profileId,
              _tag: "skipped",
              reason: "template_unavailable",
            } satisfies AppleVirtualizationLiveProbe
          }
          if (helper._tag === "refused") {
            return {
              profileId,
              _tag: "refused",
              code: "attestation_refused",
              message: helper.message,
            } satisfies AppleVirtualizationLiveProbe
          }
          const probeRef = `probe:${profileId}:${String(nowEpochMs)}`
          const template = entry.template
          const startup = probeStartupConfiguration({
            configuration,
            template,
            helperArtifactDigest: helper.helperArtifactDigest,
            nowEpochMs,
            probeRef,
          })
          const outcome = yield* Effect.scoped(
            Effect.gen(function* () {
              const session = yield* openAppleVirtualizationBrokerSession({
                helperPath: configuration.helperPath,
                startupConfiguration: startup,
              }).pipe(
                Effect.withSpan("AppleVirtualizationComputerProbe.openSession"),
              )
              const place = yield* makeAppleVirtualizationPlace({
                session,
                bindings: {
                  place: {
                    schemaVersion: TASK_PLACE_SCHEMA_VERSION,
                    placeId: startup.gatewayCommitment.placeId,
                    workId: startup.gatewayCommitment.workId,
                    generation: 1,
                    fence: 1,
                    workspaceIsolationOwner: "place_owned",
                    providerId: configuration.providerId,
                    profileId,
                    bindingFingerprint:
                      startup.gatewayCommitment.placeBindingFingerprint,
                  },
                  machine: {
                    restoreImageDigest:
                      template.manifest.artifacts.baseDisk.sha256Digest,
                    hardwareModelDigest:
                      template.platformArtifactDigests.hardwareModelDigest,
                    auxiliaryStorageDigest:
                      template.platformArtifactDigests.auxiliaryStorageDigest,
                    machineIdentity: `machine:${probeRef}`,
                    helperArtifactDigest: helper.helperArtifactDigest,
                    runtimeArtifactDigest:
                      template.manifest.execServer?.artifactDigest ??
                      template.manifest.sealFingerprint,
                    diskGeneration: 1,
                    diskStateDigest:
                      template.manifest.artifacts.baseDisk.sha256Digest,
                    restoreCompatibilityFingerprint:
                      disposition.restoreCompatibilityFingerprint,
                    execServerChannel: {
                      transport: "virtio_socket",
                      channelIdentity: `exec-server-channel:${probeRef}`,
                      contextId: APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
                      port: APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
                    },
                  },
                  gatewayCommitment: startup.gatewayCommitment,
                },
                helperObservation: input.helperObservation,
                attestation: attestationService,
              })
              return yield* place.preflight.pipe(
                Effect.withSpan("AppleVirtualizationComputerProbe.preflight"),
              )
            }),
          ).pipe(
            Effect.withSpan("AppleVirtualizationComputerProbe.liveProbe"),
            Effect.exit,
          )
          if (outcome._tag === "Success") {
            return {
              profileId,
              _tag: "passed",
              observedAtEpochMs: outcome.value.observedAtEpochMs,
            } satisfies AppleVirtualizationLiveProbe
          }
          const probeFailure = Exit.findErrorOption(outcome)
          if (probeFailure._tag !== "Some") {
            return {
              profileId,
              _tag: "refused",
              code: "client_failed",
              message: "Apple Virtualization live probe was interrupted.",
            } satisfies AppleVirtualizationLiveProbe
          }
          const error = probeFailure.value
          if (error._tag === "AppleVirtualizationBrokerClientError") {
            return {
              profileId,
              _tag: "refused",
              code:
                error.code === "helper_spawn_failed"
                  ? "helper_unavailable"
                  : error.code === "protocol_version_mismatch"
                    ? "helper_protocol_version_mismatch"
                    : "client_failed",
              message: error.message,
            } satisfies AppleVirtualizationLiveProbe
          }
          const code:
            | AppleVirtualizationBrokerRefusalCode
            | "attestation_refused"
            | "client_failed" = Schema.is(
            AppleVirtualizationBrokerRefusalCodeSchema,
          )(error.code)
            ? error.code
            : error.code === "attestation_refused"
              ? "attestation_refused"
              : "client_failed"
          return {
            profileId,
            _tag: "refused",
            code,
            message: error.message,
          } satisfies AppleVirtualizationLiveProbe
        }),
      )

    const offeredProfileIds = liveProbes
      .filter((probe) => probe._tag === "passed")
      .map((probe) => probe.profileId)
      .filter(() => capacity.offeredPlaces > 0)
    return yield* decodeReport({
      schemaVersion: VIRTUALIZATION_COMPUTER_PROBE_REPORT_SCHEMA_VERSION,
      providerId: configuration.providerId,
      hostFacts,
      floor,
      helper,
      templates: loadedTemplates.map((entry) => entry.disposition),
      liveProbes,
      capacity,
      offeredProfileIds,
      disposition:
        floor._tag === "eligible" && offeredProfileIds.length > 0
          ? "eligible"
          : "ineligible",
    }).pipe(Effect.orDie)
  })
}

export function makeAppleVirtualizationPlaceProfile(input: {
  readonly report: AppleVirtualizationComputerProbeReport
  readonly profileId: AppleVirtualizationGuestProfileDescriptor["profileId"]
}): Effect.Effect<PlaceProfile | null, never, Crypto.Crypto> {
  return Effect.gen(function* () {
    const template = input.report.templates.find(
      (entry) => entry.profileId === input.profileId && entry._tag === "sealed",
    )
    if (
      template === undefined ||
      template._tag !== "sealed" ||
      !input.report.offeredProfileIds.includes(input.profileId)
    ) {
      return null
    }
    const descriptor = appleVirtualizationGuestProfiles.find(
      (profile) => profile.profileId === input.profileId,
    )
    if (descriptor === undefined) return null
    const directNetwork = input.report.capacity.networkMode === "nat"
    const perPlace = input.report.capacity.perPlace
    const sizes = input.report.capacity.placeSizes
    const placeCapabilities = {
      maximumAttemptCapacity: {
        cpuMillis: Math.max(perPlace.cpuCount, sizes.cpuCount.maximum) * 1_000,
        memoryBytes: Math.max(perPlace.memoryBytes, sizes.memoryBytes.maximum),
        storageBytes: perPlace.writableDiskBytes,
      },
      defaultAttemptCapacity: {
        cpuMillis: perPlace.cpuCount * 1_000,
        memoryBytes: perPlace.memoryBytes,
        storageBytes: perPlace.writableDiskBytes,
      },
      guestOperatingSystem: descriptor.guestPlatform,
      guestArchitecture: descriptor.architecture,
      brokers: ["egress:enforced", "host_control:declarative"],
      tools: [],
      devices: [
        ...(directNetwork ? [EXECUTION_DIRECT_NETWORK_DEVICE] : []),
        ...(template.execEgress === EXEC_EGRESS_CAPABILITY
          ? [EXECUTION_EXEC_EGRESS_DEVICE]
          : []),
      ],
    }
    const runtimePackGuestSupply =
      descriptor.guestPlatform === "macos"
        ? appleVirtualizationMacosGuestRuntimePackSupply
        : template.guestRuntimePacks
          ? appleVirtualizationGuestRuntimePackSupply({
              declaration: template.guestRuntimePacks,
            })
          : undefined
    const { maximumAttemptCapacity: _hostSized, ...fingerprintedCapabilities } =
      placeCapabilities
    const profileFingerprint = yield* digestJson({
      ...(runtimePackGuestSupply ? { runtimePackGuestSupply } : {}),
      placeCapabilities: fingerprintedCapabilities,
      schemaVersion: "outer-virtualization-profile-fingerprint.v1",
      providerId: input.report.providerId,
      profileId: descriptor.profileId,
      guestPlatform: descriptor.guestPlatform,
      architecture: descriptor.architecture,
      templateSealFingerprint: template.sealFingerprint,
      restoreCompatibilityFingerprint: template.restoreCompatibilityFingerprint,
    })
    const profile: PlaceProfile = {
      placeCapabilities,
      availableConcurrentAttempts:
        descriptor.guestPlatform === "macos"
          ? input.report.capacity.offeredPlaces * APPLE_STANDING_TASKS_PER_VM
          : input.report.capacity.offeredPlaces,
      placeSizes: input.report.capacity.placeSizes,
      profileId: descriptor.profileId,
      profileFingerprint,
      confinementClass: "vm_confined",
      claims: {
        filesystem: "profile_enforced",
        network: {
          direct: "denied",
          hostCalls: "brokered",
        },
        process: "vm_isolated",
        resources: "kernel_enforced",
        transport: "local_authenticated",
      },
      place:
        descriptor.guestPlatform !== "macos"
          ? appleVirtualizationLinuxPlace
          : template.guestDesktop === undefined
            ? appleVirtualizationMacosPlaceWithoutDesktop
            : appleVirtualizationMacosPlace,
      enforcementMechanisms: ["virtual_machine"],
      brokerSupport: {
        credential: "none",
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
      supportedWorkspaceIsolationOwners: ["folder_owned", "place_owned"],
      ...(runtimePackGuestSupply
        ? {
            runtimePackSupplyBoundary: "place_guest",
            runtimePackGuestSupply,
          }
        : { runtimePackSupplyBoundary: "managed_workload" }),
    }
    return profile
  })
}

export type AppleVirtualizationComputerRef = {
  readonly computerId: string
}

export function makeAppleVirtualizationCapabilityReport(input: {
  readonly report: AppleVirtualizationComputerProbeReport
  readonly computer: AppleVirtualizationComputerRef
  readonly validatorFingerprint: string
  readonly reportedAt: string
}): Effect.Effect<PlaceCapabilityReport, never, Crypto.Crypto> {
  return Effect.gen(function* () {
    const providerFingerprint = yield* digestJson({
      providerId: input.report.providerId,
      implementation: "apple-virtualization-broker.v1",
      helper:
        input.report.helper._tag === "attested"
          ? input.report.helper.helperArtifactDigest
          : null,
    })
    const profiles: Array<PlaceProfile> = []
    for (const descriptor of appleVirtualizationGuestProfiles) {
      const profile = yield* makeAppleVirtualizationPlaceProfile({
        report: input.report,
        profileId: descriptor.profileId,
      })
      if (profile !== null) profiles.push(profile)
    }
    return decodePlaceCapabilityReport({
      provider: {
        providerId: input.report.providerId,
        providerFingerprint,
        locus: { computer: input.computer },
      },
      trust: "verified_host_extension",
      validatorFingerprint: input.validatorFingerprint,
      supportedCustodies: ["validator_constructed"],
      profiles,
      reportedAt: input.reportedAt,
    })
  })
}
