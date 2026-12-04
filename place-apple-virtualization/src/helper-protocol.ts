import { Effect, Schema } from "effect"
import { TASK_PLACE_SCHEMA_VERSION } from "@outer/gate/contracts/place"

export const VIRTUALIZATION_BROKER_REQUEST_SCHEMA_VERSION =
  "outer-virtualization-broker-request.v1" as const
export const VIRTUALIZATION_GATEWAY_COMMITMENT_SCHEMA_VERSION =
  "outer-virtualization-gateway-commitment.v1" as const
const VIRTUALIZATION_BROKER_OUTPUT_FRAME_SCHEMA_VERSION =
  "outer-virtualization-broker-output-frame.v1" as const
export const VIRTUALIZATION_BROKER_STARTUP_SCHEMA_VERSION =
  "outer-virtualization-broker-startup.v1" as const
export const VIRTUALIZATION_HELPER_ATTESTATION_SCHEMA_VERSION =
  "outer-virtualization-helper-attestation.v1" as const

export const APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION =
  "outer.apple-virtualization-broker.v10"
export const APPLE_VIRTUALIZATION_SPARE_SHARE_DEVICES = 8
export const APPLE_VIRTUALIZATION_BROKER_MAX_REQUEST_LIFETIME_MS = 30_000
export const APPLE_VIRTUALIZATION_BROKER_MAX_FUTURE_SKEW_MS = 5_000
export const APPLE_VIRTUALIZATION_BROKER_HARD_MAXIMUM_FRAME_BYTES = 2_097_152
export const APPLE_VIRTUALIZATION_BROKER_FRAME_BYTES =
  APPLE_VIRTUALIZATION_BROKER_HARD_MAXIMUM_FRAME_BYTES
export const APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES = 1_048_576
export const APPLE_VIRTUALIZATION_RUNTIME_MAXIMUM_RETAINED_NONCES = 65_536

const Sha256DigestSchema = Schema.String.check(
  Schema.isPattern(/^sha256:[a-f0-9]{64}$/u),
)
const PositiveIntegerSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const NonNegativeIntegerSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
)
const BoundedRefSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
)
const AbsoluteHostPathSchema = Schema.String.check(
  Schema.isPattern(/^\/(?!.*\0).{1,4095}$/u),
)
const UInt64Schema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const AppleVirtualizationNetworkModeSchema = Schema.Literals([
  "none",
  "nat",
])

export type AppleVirtualizationNetworkMode = Schema.Schema.Type<
  typeof AppleVirtualizationNetworkModeSchema
>

export const AppleVirtualizationNetworkModesSchema = Schema.Array(
  AppleVirtualizationNetworkModeSchema,
).check(
  Schema.makeFilter((modes) =>
    modes.includes("none") &&
    modes.every((mode, index) => index === 0 || modes[index - 1]! < mode)
      ? undefined
      : "Apple Virtualization network modes must be sorted, unique and include none.",
  ),
)

export const AppleVirtualizationArtifactBindingSchema = Schema.Struct({
  path: AbsoluteHostPathSchema,
  sha256Digest: Sha256DigestSchema,
})

export const AppleVirtualizationBrokerCapacitySchema = Schema.Struct({
  minimumFreeDiskBytes: NonNegativeIntegerSchema,
  cpuCount: PositiveIntegerSchema,
  memoryBytes: PositiveIntegerSchema,
  writableDiskBytes: PositiveIntegerSchema,
  maximumFrameBytes: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1_024),
    Schema.isLessThanOrEqualTo(
      APPLE_VIRTUALIZATION_BROKER_HARD_MAXIMUM_FRAME_BYTES,
    ),
  ),
  maximumInFlightOperations: PositiveIntegerSchema,
  maximumRetainedNonces: PositiveIntegerSchema,
  hostMemoryBudgetBytes: Schema.optional(PositiveIntegerSchema),
  defaultPlaceCpuCount: Schema.optional(PositiveIntegerSchema),
  defaultPlaceMemoryBytes: Schema.optional(PositiveIntegerSchema),
}).check(
  Schema.makeFilter((capacity) =>
    capacity.hostMemoryBudgetBytes === undefined ||
    capacity.memoryBytes <= capacity.hostMemoryBudgetBytes
      ? undefined
      : "Apple Virtualization place memory exceeds the host memory budget.",
  ),
)

export const AppleVirtualizationBrokerHelperRequirementSchema = Schema.Struct({
  expectedHelperArtifactDigest: Sha256DigestSchema,
  maximumAttestationAgeMs: PositiveIntegerSchema,
  maximumFutureSkewMs: NonNegativeIntegerSchema,
})

export type AppleVirtualizationHelperProtocolBoundaryValue = Schema.Schema.Type<
  typeof Schema.Unknown
>

export const AppleVirtualizationHelperAttestationBindingSchema = Schema.Struct({
  schemaVersion: Schema.Literal(
    VIRTUALIZATION_HELPER_ATTESTATION_SCHEMA_VERSION,
  ),
  attestationRef: BoundedRefSchema,
  observationRef: BoundedRefSchema,
  verificationSource: Schema.Literal("gateway_codesign_preflight"),
  helperArtifactDigest: Sha256DigestSchema,
  protocolVersion: Schema.Literal(APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION),
  observedAtEpochMs: NonNegativeIntegerSchema,
})

export type AppleVirtualizationHelperAttestationBinding = Schema.Schema.Type<
  typeof AppleVirtualizationHelperAttestationBindingSchema
>

export const AppleVirtualizationTaskPlaceBindingSchema = Schema.Struct({
  schemaVersion: Schema.Literal(TASK_PLACE_SCHEMA_VERSION),
  placeId: BoundedRefSchema,
  workId: BoundedRefSchema,
  generation: PositiveIntegerSchema,
  fence: PositiveIntegerSchema,
  workspaceIsolationOwner: Schema.Literals(["folder_owned", "place_owned"]),
  providerId: BoundedRefSchema,
  profileId: BoundedRefSchema,
  bindingFingerprint: Sha256DigestSchema,
})

export const AppleVirtualizationGatewayCommitmentSchema = Schema.Struct({
  schemaVersion: Schema.Literal(
    VIRTUALIZATION_GATEWAY_COMMITMENT_SCHEMA_VERSION,
  ),
  commitmentRef: BoundedRefSchema,
  issuer: Schema.Literal("gateway_invocation_kernel"),
  gatewayInstanceRef: BoundedRefSchema,
  placeId: BoundedRefSchema,
  workId: BoundedRefSchema,
  leaseRef: BoundedRefSchema,
  generation: PositiveIntegerSchema,
  highestCommittedFence: PositiveIntegerSchema,
  placeBindingFingerprint: Sha256DigestSchema,
  commitmentFingerprint: Sha256DigestSchema,
  issuedAtEpochMs: NonNegativeIntegerSchema,
  expiresAtEpochMs: NonNegativeIntegerSchema,
})

export type AppleVirtualizationGatewayCommitment = Schema.Schema.Type<
  typeof AppleVirtualizationGatewayCommitmentSchema
>

export const AppleVirtualizationExecServerChannelBindingSchema = Schema.Struct({
  transport: Schema.Literal("virtio_socket"),
  channelIdentity: BoundedRefSchema,
  contextId: PositiveIntegerSchema,
  port: PositiveIntegerSchema,
})

const KernelCommandLineSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.isPattern(/^[^\u0000-\u001f]+$/u),
)

export const AppleVirtualizationLinuxGuestProfileSchema = Schema.Struct({
  kind: Schema.Literal("linux"),
  kernel: AppleVirtualizationArtifactBindingSchema,
  initialRamdisk: Schema.NullOr(AppleVirtualizationArtifactBindingSchema),
  baseDisk: AppleVirtualizationArtifactBindingSchema,
  kernelCommandLine: KernelCommandLineSchema,
  attachedDisk: Schema.optional(AppleVirtualizationArtifactBindingSchema),
})

export const AppleVirtualizationMacosGuestProfileSchema = Schema.Struct({
  kind: Schema.Literal("macos"),
  baseDisk: AppleVirtualizationArtifactBindingSchema,
  auxiliaryStorage: AppleVirtualizationArtifactBindingSchema,
  hardwareModel: AppleVirtualizationArtifactBindingSchema,
  attachedDisk: Schema.optional(AppleVirtualizationArtifactBindingSchema),
})

export const AppleVirtualizationGuestProfileSchema = Schema.Union([
  AppleVirtualizationLinuxGuestProfileSchema,
  AppleVirtualizationMacosGuestProfileSchema,
])

export type AppleVirtualizationGuestProfile = Schema.Schema.Type<
  typeof AppleVirtualizationGuestProfileSchema
>

export const AppleVirtualizationSharedDirectorySchema = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  hostPath: AbsoluteHostPathSchema,
  readOnly: Schema.Boolean,
})

export type AppleVirtualizationSharedDirectory = Schema.Schema.Type<
  typeof AppleVirtualizationSharedDirectorySchema
>

const AppleUnixSocketPathSchema = AbsoluteHostPathSchema.check(
  Schema.makeFilter((path) =>
    new TextEncoder().encode(path).byteLength <= 103
      ? undefined
      : "Expected a Unix socket path of at most 103 bytes.",
  ),
)

const AppleDialTokenSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,256}$/u),
)

export const APPLE_VIRTUALIZATION_EXEC_SERVER_DIAL_PORT = 10_242

export const AppleExecServerDialSchema = Schema.Struct({
  port: Schema.Literal(APPLE_VIRTUALIZATION_EXEC_SERVER_DIAL_PORT),
  instanceId: AppleDialTokenSchema,
  credential: AppleDialTokenSchema,
  handoverSocketPath: AppleUnixSocketPathSchema,
  notifySocketPath: AppleUnixSocketPathSchema,
})

export const AppleVirtualizationBrokerStartupConfigurationSchema =
  Schema.Struct({
    schemaVersion: Schema.Literal(VIRTUALIZATION_BROKER_STARTUP_SCHEMA_VERSION),
    protocolVersion: Schema.Literal(
      APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
    ),
    privateStateRoot: AbsoluteHostPathSchema,
    sharedDirectories: Schema.optional(
      Schema.Array(AppleVirtualizationSharedDirectorySchema).check(
        Schema.isMaxLength(1024),
      ),
    ),
    guestProfile: AppleVirtualizationGuestProfileSchema,
    networkModes: AppleVirtualizationNetworkModesSchema,
    capacity: AppleVirtualizationBrokerCapacitySchema,
    gatewayCommitment: AppleVirtualizationGatewayCommitmentSchema,
    helperRequirement: AppleVirtualizationBrokerHelperRequirementSchema,
    maximumRequestLifetimeMs: PositiveIntegerSchema,
    maximumFutureSkewMs: NonNegativeIntegerSchema,
    machineSaveScope: Schema.optional(
      Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/u)),
    ),
    execServerDial: Schema.optional(AppleExecServerDialSchema),
    networkCard: Schema.optional(
      Schema.Struct({ egressFile: Schema.NonEmptyString }),
    ),
  })

export type AppleVirtualizationBrokerStartupConfiguration = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerStartupConfigurationSchema
>

export const AppleVirtualizationMachineBindingSchema = Schema.Struct({
  restoreImageDigest: Sha256DigestSchema,
  hardwareModelDigest: Sha256DigestSchema,
  auxiliaryStorageDigest: Sha256DigestSchema,
  machineIdentity: BoundedRefSchema,
  helperArtifactDigest: Sha256DigestSchema,
  runtimeArtifactDigest: Sha256DigestSchema,
  diskGeneration: PositiveIntegerSchema,
  diskStateDigest: Sha256DigestSchema,
  restoreCompatibilityFingerprint: Sha256DigestSchema,
  execServerChannel: AppleVirtualizationExecServerChannelBindingSchema,
  networkMode: Schema.optional(AppleVirtualizationNetworkModeSchema),
})

export function appleVirtualizationNetworkModes(
  permitted: AppleVirtualizationNetworkMode,
): ReadonlyArray<AppleVirtualizationNetworkMode> {
  return permitted === "nat" ? ["nat", "none"] : ["none"]
}

export function appleVirtualizationLaunchNetworkMode(launch: {
  readonly networkPosture?: "open" | "locked" | "direct" | undefined
}): AppleVirtualizationNetworkMode {
  return launch.networkPosture === "direct" ? "nat" : "none"
}

const AppleVirtualizationBrokerOperationKindSchema = Schema.Literals([
  "preflight",
  "allocate",
  "prepare_place",
  "quiesce",
  "handoff",
  "observe",
  "sample",
  "release",
  "recover",
  "export_pack_cache",
  "save_machine",
  "seal_pack_cache",
  "attach_shares",
  "release_shares",
])

export type AppleVirtualizationBrokerOperationKind = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerOperationKindSchema
>

export const AppleVirtualizationPackCacheRefSchema = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/u),
)

export const AppleVirtualizationPackCacheStagingRefSchema = Schema.String.check(
  Schema.isPattern(/^staging-[a-f0-9]{32}$/u),
)

export const AppleVirtualizationPackCacheDiskSchema = Schema.Struct({
  diskStateDigest: Sha256DigestSchema,
  bytes: PositiveIntegerSchema,
})

export type AppleVirtualizationPackCacheDisk = Schema.Schema.Type<
  typeof AppleVirtualizationPackCacheDiskSchema
>

export const AppleVirtualizationMachineStateSchema = Schema.Struct({
  machineStateDigest: Sha256DigestSchema,
  bytes: PositiveIntegerSchema,
})

export type AppleVirtualizationMachineState = Schema.Schema.Type<
  typeof AppleVirtualizationMachineStateSchema
>

const AppleVirtualizationBrokerOperationSchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("prepare_place"),
    placeRef: BoundedRefSchema,
  }),
  Schema.Struct({ _tag: Schema.Literal("preflight") }),
  Schema.Struct({
    _tag: Schema.Literal("allocate"),
    packCacheRef: Schema.optional(AppleVirtualizationPackCacheRefSchema),
    restoreMachine: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    _tag: Schema.Literal("save_machine"),
    placeRef: BoundedRefSchema,
    packCacheRef: AppleVirtualizationPackCacheStagingRefSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("attach_shares"),
    placeRef: BoundedRefSchema,
    shareDevice: Schema.optional(
      Schema.Int.check(
        Schema.isBetween({
          minimum: 1,
          maximum: APPLE_VIRTUALIZATION_SPARE_SHARE_DEVICES,
        }),
      ),
    ),
    sharedDirectories: Schema.optional(
      Schema.Array(AppleVirtualizationSharedDirectorySchema).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(1024),
      ),
    ),
  }),
  Schema.Struct({
    _tag: Schema.Literal("release_shares"),
    placeRef: BoundedRefSchema,
    shareDevice: Schema.Int.check(
      Schema.isBetween({
        minimum: 1,
        maximum: APPLE_VIRTUALIZATION_SPARE_SHARE_DEVICES,
      }),
    ),
  }),
  Schema.Struct({
    _tag: Schema.Literal("export_pack_cache"),
    attemptRef: BoundedRefSchema,
    packCacheRef: AppleVirtualizationPackCacheStagingRefSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("export_pack_cache"),
    placeRef: BoundedRefSchema,
    packCacheRef: AppleVirtualizationPackCacheStagingRefSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("seal_pack_cache"),
    packCacheRef: AppleVirtualizationPackCacheStagingRefSchema,
    publishedRef: AppleVirtualizationPackCacheRefSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("quiesce"),
    attemptRef: BoundedRefSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("handoff"),
    successorCommitment: AppleVirtualizationGatewayCommitmentSchema,
  }),
  Schema.Struct({ _tag: Schema.Literal("observe") }),
  Schema.Struct({ _tag: Schema.Literal("sample") }),
  Schema.Struct({ _tag: Schema.Literal("release") }),
  Schema.Struct({ _tag: Schema.Literal("recover") }),
])

export type AppleVirtualizationBrokerOperation = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerOperationSchema
>

export const AppleVirtualizationBrokerRequestDraftSchema = Schema.Struct({
  schemaVersion: Schema.Literal(VIRTUALIZATION_BROKER_REQUEST_SCHEMA_VERSION),
  protocolVersion: Schema.Literal(APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION),
  requestNonce: BoundedRefSchema,
  issuedAtEpochMs: NonNegativeIntegerSchema,
  expiresAtEpochMs: NonNegativeIntegerSchema,
  place: AppleVirtualizationTaskPlaceBindingSchema,
  machine: AppleVirtualizationMachineBindingSchema,
  operation: AppleVirtualizationBrokerOperationSchema,
})

export type AppleVirtualizationBrokerRequestDraft = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerRequestDraftSchema
>

export const AppleVirtualizationBrokerRequestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(VIRTUALIZATION_BROKER_REQUEST_SCHEMA_VERSION),
  protocolVersion: Schema.Literal(APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION),
  requestNonce: BoundedRefSchema,
  issuedAtEpochMs: NonNegativeIntegerSchema,
  expiresAtEpochMs: NonNegativeIntegerSchema,
  helperAttestation: AppleVirtualizationHelperAttestationBindingSchema,
  gatewayCommitment: AppleVirtualizationGatewayCommitmentSchema,
  place: AppleVirtualizationTaskPlaceBindingSchema,
  machine: AppleVirtualizationMachineBindingSchema,
  operation: AppleVirtualizationBrokerOperationSchema,
})

export type AppleVirtualizationBrokerRequest = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerRequestSchema
>

export const AppleVirtualizationBrokerRefusalCodeSchema = Schema.Literals([
  "helper_protocol_version_mismatch",
  "helper_tamper",
  "clock_skew",
  "stale_request",
  "replayed_nonce",
  "stale_fence",
  "unsupported_host",
  "framework_unavailable",
  "entitlement_missing",
  "restore_image_incompatible",
  "hardware_model_incompatible",
  "capacity_exhausted",
  "foreign_disk_state_pairing",
  "exec_server_unavailable",
  "broker_implementation_unavailable",
  "network_mode_unavailable",
  "machine_restore_failed",
])

export type AppleVirtualizationBrokerRefusalCode = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerRefusalCodeSchema
>

export const AppleVirtualizationBrokerObservationSchema = Schema.Struct({
  placeId: BoundedRefSchema,
  workId: BoundedRefSchema,
  generation: PositiveIntegerSchema,
  fence: PositiveIntegerSchema,
  machineIdentity: BoundedRefSchema,
  diskGeneration: PositiveIntegerSchema,
  execServerChannelIdentity: BoundedRefSchema,
  operation: AppleVirtualizationBrokerOperationKindSchema,
  state: Schema.Literals([
    "allocated",
    "ready",
    "active",
    "quiesced",
    "recovering",
    "released",
  ]),
  observedAtEpochMs: NonNegativeIntegerSchema,
})

export type AppleVirtualizationBrokerObservation = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerObservationSchema
>

export const AppleVirtualizationBrokerResourceSampleSchema = Schema.Struct({
  cpuCount: PositiveIntegerSchema,
  memoryLimitBytes: UInt64Schema,
  writableDiskLimitBytes: UInt64Schema,
  writableDiskAllocatedBytes: UInt64Schema,
  networkMode: AppleVirtualizationNetworkModeSchema,
  execServerChannelConnected: Schema.Boolean,
})

export type AppleVirtualizationBrokerResourceSample = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerResourceSampleSchema
>

const AppleVirtualizationBrokerAcceptedResultSchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("accepted"),
    observation: AppleVirtualizationBrokerObservationSchema,
    packCacheDisk: AppleVirtualizationPackCacheDiskSchema,
    machineState: AppleVirtualizationMachineStateSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("accepted"),
    observation: AppleVirtualizationBrokerObservationSchema,
    packCacheDisk: AppleVirtualizationPackCacheDiskSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("accepted"),
    observation: AppleVirtualizationBrokerObservationSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("accepted"),
    observation: AppleVirtualizationBrokerObservationSchema,
    resourceSample: AppleVirtualizationBrokerResourceSampleSchema,
  }),
])

export const AppleVirtualizationBrokerResultSchema = Schema.Union([
  AppleVirtualizationBrokerAcceptedResultSchema,
  Schema.Struct({
    _tag: Schema.Literal("refused"),
    code: AppleVirtualizationBrokerRefusalCodeSchema,
    message: BoundedRefSchema,
    retryable: Schema.Boolean,
  }),
  Schema.Struct({
    _tag: Schema.Literal("failed"),
    code: Schema.Literals([
      "protocol_decode_failure",
      "broker_operation_failed",
    ]),
    message: BoundedRefSchema,
  }),
])

export type AppleVirtualizationBrokerResult = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerResultSchema
>

export const AppleVirtualizationBrokerResponseSchema = Schema.Struct({
  schemaVersion: Schema.Literal("outer-virtualization-broker-response.v1"),
  protocolVersion: Schema.Literal(APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION),
  requestNonce: BoundedRefSchema,
  operation: AppleVirtualizationBrokerOperationKindSchema,
  result: AppleVirtualizationBrokerResultSchema,
})

export type AppleVirtualizationBrokerResponse = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerResponseSchema
>

export const AppleVirtualizationBrokerOutputFrameSchema = Schema.Union([
  Schema.Struct({
    schemaVersion: Schema.Literal(
      VIRTUALIZATION_BROKER_OUTPUT_FRAME_SCHEMA_VERSION,
    ),
    protocolVersion: Schema.Literal(
      APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
    ),
    _tag: Schema.Literal("startup_accepted"),
    processId: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal(
      VIRTUALIZATION_BROKER_OUTPUT_FRAME_SCHEMA_VERSION,
    ),
    protocolVersion: Schema.Literal(
      APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
    ),
    _tag: Schema.Literal("broker_response"),
    response: AppleVirtualizationBrokerResponseSchema,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal(
      VIRTUALIZATION_BROKER_OUTPUT_FRAME_SCHEMA_VERSION,
    ),
    protocolVersion: Schema.Literal(
      APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
    ),
    _tag: Schema.Literal("transport_failed"),
    failureCode: Schema.Literals([
      "startup_frame_missing",
      "startup_frame_invalid",
      "startup_configuration_refused",
      "request_frame_invalid",
      "transport_read_failed",
      "transport_write_failed",
      "protocol_version_mismatch",
    ]),
  }),
])

const decodeProtocolVersionEnvelope = Schema.decodeUnknownOption(
  Schema.Struct({ protocolVersion: Schema.String }),
)

export function appleVirtualizationBrokerFrameProtocolVersion(
  frame: AppleVirtualizationHelperProtocolBoundaryValue,
): string | null {
  const envelope = decodeProtocolVersionEnvelope(frame)
  return envelope._tag === "Some" ? envelope.value.protocolVersion : null
}

export type AppleVirtualizationBrokerOutputFrame = Schema.Schema.Type<
  typeof AppleVirtualizationBrokerOutputFrameSchema
>

export class AppleVirtualizationHelperProtocolError extends Schema.TaggedError<AppleVirtualizationHelperProtocolError>()(
  "AppleVirtualizationHelperProtocolError",
  {
    code: Schema.Literals([
      "protocol_decode_failure",
      "clock_skew",
      "stale_request",
      "stale_fence",
      "helper_tamper",
      "foreign_disk_state_pairing",
      "foreign_observation",
    ]),
    message: Schema.String,
    requestNonce: Schema.NullOr(Schema.String),
  },
) {}

const decodeRequest = Schema.decodeUnknownEffect(
  AppleVirtualizationBrokerRequestSchema,
  { onExcessProperty: "error" },
)
const decodeResponse = Schema.decodeUnknownEffect(
  AppleVirtualizationBrokerResponseSchema,
  { onExcessProperty: "error" },
)
const decodeStartupConfiguration = Schema.decodeUnknownEffect(
  AppleVirtualizationBrokerStartupConfigurationSchema,
  { onExcessProperty: "error" },
)
const decodeOutputFrame = Schema.decodeUnknownEffect(
  AppleVirtualizationBrokerOutputFrameSchema,
  { onExcessProperty: "error" },
)

export function decodeAppleVirtualizationBrokerStartupConfiguration(
  input: AppleVirtualizationHelperProtocolBoundaryValue,
) {
  return decodeStartupConfiguration(input).pipe(
    Effect.mapError(
      () =>
        new AppleVirtualizationHelperProtocolError({
          code: "protocol_decode_failure",
          message:
            "Apple Virtualization broker startup configuration failed strict decoding.",
          requestNonce: null,
        }),
    ),
  )
}

export function decodeAppleVirtualizationBrokerOutputFrame(
  input: AppleVirtualizationHelperProtocolBoundaryValue,
) {
  return decodeOutputFrame(input).pipe(
    Effect.mapError(
      () =>
        new AppleVirtualizationHelperProtocolError({
          code: "protocol_decode_failure",
          message:
            "Apple Virtualization broker output frame failed strict decoding.",
          requestNonce: null,
        }),
    ),
  )
}

export function decodeAppleVirtualizationBrokerRequest(
  input: AppleVirtualizationHelperProtocolBoundaryValue,
) {
  return decodeRequest(input).pipe(
    Effect.mapError(
      () =>
        new AppleVirtualizationHelperProtocolError({
          code: "protocol_decode_failure",
          message:
            "Apple Virtualization broker request failed strict decoding.",
          requestNonce: null,
        }),
    ),
  )
}

export function decodeAppleVirtualizationBrokerResponse(
  input: AppleVirtualizationHelperProtocolBoundaryValue,
) {
  return decodeResponse(input).pipe(
    Effect.mapError(
      () =>
        new AppleVirtualizationHelperProtocolError({
          code: "protocol_decode_failure",
          message:
            "Apple Virtualization broker response failed strict decoding.",
          requestNonce: null,
        }),
    ),
  )
}

export function validateAppleVirtualizationBrokerResponseForRequest(
  input: AppleVirtualizationHelperProtocolBoundaryValue,
  request: AppleVirtualizationBrokerRequest,
) {
  return decodeAppleVirtualizationBrokerResponse(input).pipe(
    Effect.flatMap((response) => {
      const observation =
        response.result._tag === "accepted"
          ? response.result.observation
          : undefined
      if (
        response.requestNonce !== request.requestNonce ||
        response.operation !== request.operation._tag ||
        (observation !== undefined &&
          (observation.placeId !== request.place.placeId ||
            observation.workId !== request.place.workId ||
            observation.generation !== request.place.generation ||
            observation.fence !== request.place.fence ||
            observation.machineIdentity !== request.machine.machineIdentity ||
            observation.diskGeneration !== request.machine.diskGeneration ||
            observation.execServerChannelIdentity !==
              request.machine.execServerChannel.channelIdentity ||
            observation.operation !== request.operation._tag))
      ) {
        return Effect.fail(
          new AppleVirtualizationHelperProtocolError({
            code: "foreign_observation",
            message:
              "Apple Virtualization broker response does not bind the exact request authority.",
            requestNonce: request.requestNonce,
          }),
        )
      }
      if (response.result._tag === "accepted") {
        const resourceSample =
          "resourceSample" in response.result
            ? response.result.resourceSample
            : undefined
        const packCacheDisk =
          "packCacheDisk" in response.result
            ? response.result.packCacheDisk
            : undefined
        const machineState =
          "machineState" in response.result
            ? response.result.machineState
            : undefined
        const sealed = request.operation._tag === "seal_pack_cache"
        if (
          (!sealed && packCacheDisk !== undefined) ||
          (machineState !== undefined &&
            (!sealed || packCacheDisk === undefined)) ||
          (request.operation._tag !== "sample" && resourceSample !== undefined)
        ) {
          return Effect.fail(
            new AppleVirtualizationHelperProtocolError({
              code: "foreign_observation",
              message:
                "Apple Virtualization broker response substituted lifecycle evidence authority.",
              requestNonce: request.requestNonce,
            }),
          )
        }
      }
      return Effect.succeed(response)
    }),
  )
}
