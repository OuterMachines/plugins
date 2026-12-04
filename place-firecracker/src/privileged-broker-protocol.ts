import { Schema } from "effect"
import { FIRECRACKER_FOLDER_SLOTS } from "#firecracker/folder-disk-layout"
import { ExecFenceMetadataSchema } from "@outer/exec-server/protocol"
import {
  PlaceRefSchema,
  PlaceSha256Schema,
} from "@outer/place-kernel/primitives"
import { CellCustodianReferenceSchema } from "#firecracker/cell-custodian"
import { FirecrackerProviderConfigSchema } from "#firecracker/provider-service"
import { LinuxCellCustodianHostConfigSchema } from "#firecracker/linux-host-adapter"
import { LinuxHostKernelConfigSchema } from "#firecracker/linux-host-kernel"
import { VmSetupHarnessInstallSchema } from "@outer/gate/contracts/vm-setup"
import {
  EnvironmentDigestSchema,
  PlaceStartSchema,
} from "@outer/gate/contracts/place"
import {
  PlaceSizeSchema,
  SpaceVmDiskBytesSchema,
} from "@outer/gate/contracts/place-requirements"

export const FIRECRACKER_BROKER_LOCATOR_SCHEMA_VERSION =
  "outer.firecracker-broker-locator.v1" as const
export const FIRECRACKER_PRIVILEGED_BROKER_CONFIG_SCHEMA_VERSION =
  "outer.firecracker-privileged-broker-config.v1" as const

export const FIRECRACKER_BROKER_PROTOCOL =
  "outer.firecracker-privileged-broker.v25"
export const FIRECRACKER_BROKER_MAX_BYTES = 1_048_576
export const FirecrackerPrivatePathSchema = Schema.String.check(
  Schema.isPattern(/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/u),
  Schema.makeFilter((value) =>
    value.split("/").some((part) => part === "." || part === "..")
      ? "Paths must be canonical."
      : undefined,
  ),
)
export const FirecrackerBrokerLocatorSchema = Schema.Struct({
  schemaVersion: Schema.Literal(FIRECRACKER_BROKER_LOCATOR_SCHEMA_VERSION),
  socketPath: FirecrackerPrivatePathSchema,
  credentialPath: FirecrackerPrivatePathSchema,
  gatewayUid: Schema.Int.check(Schema.isGreaterThan(0)),
  releaseRoot: FirecrackerPrivatePathSchema,
  imageManifestSha256: Schema.String.check(
    Schema.isPattern(/^sha256:[a-f0-9]{64}$/u),
  ),
})
export const FirecrackerBrokerConfigurationSchema = Schema.Struct({
  schemaVersion: Schema.Literal(
    FIRECRACKER_PRIVILEGED_BROKER_CONFIG_SCHEMA_VERSION,
  ),
  locator: FirecrackerBrokerLocatorSchema,
  provider: FirecrackerProviderConfigSchema,
  host: LinuxCellCustodianHostConfigSchema,
  kernel: LinuxHostKernelConfigSchema,
})
export type FirecrackerBrokerConfiguration = Schema.Schema.Type<
  typeof FirecrackerBrokerConfigurationSchema
>

const generation = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)
const boundPlace = Schema.Struct({
  placeId: PlaceRefSchema,
  generation,
})
const setupKey = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))
const FirecrackerSetupBuildIdSchema = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{32}$/u),
)
export const FirecrackerLaunchSetupSchema = Schema.Struct({
  snapshotKey: Schema.NullOr(setupKey),
  setupDigest: setupKey,
  bootSections: Schema.Array(
    Schema.Struct({
      label: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(256),
      ),
      script: Schema.String.check(Schema.isMinLength(1)),
    }),
  ),
})
export type FirecrackerLaunchSetup = Schema.Schema.Type<
  typeof FirecrackerLaunchSetupSchema
>
const FirecrackerOuterFileSchema = Schema.Struct({
  path: FirecrackerPrivatePathSchema,
  bytes: Schema.Int.check(Schema.isGreaterThan(0)),
})
const DialTokenSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,256}$/u),
)
const GatewaySocketPathSchema = Schema.String.check(
  Schema.isPattern(/^\/[^\0]*$/u),
  Schema.isMaxLength(106),
)
export const FirecrackerPlaceDialSchema = Schema.Struct({
  instanceId: DialTokenSchema,
  credential: Schema.optional(DialTokenSchema),
  handoverSocketPath: Schema.optional(GatewaySocketPathSchema),
  notifySocketPath: Schema.optional(GatewaySocketPathSchema),
})

export const FirecrackerOuterFilesSchema = Schema.Struct({
  runtime: FirecrackerOuterFileSchema,
  execServer: FirecrackerOuterFileSchema,
})
export type FirecrackerOuterFilesRequest = Schema.Schema.Type<
  typeof FirecrackerOuterFilesSchema
>
export const FirecrackerSetupSnapshotSummarySchema = Schema.Struct({
  snapshotRef: setupKey,
  planDigest: setupKey,
  createdAtEpochMs: Schema.Int,
  harnessInstalls: Schema.Array(VmSetupHarnessInstallSchema),
})
export const FirecrackerPlaceListedSchema = Schema.Struct({
  places: Schema.Array(
    Schema.Struct({
      ...boundPlace.fields,
      fence: generation,
      spare: Schema.Boolean,
    }),
  ),
})
const FolderSlotSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(FIRECRACKER_FOLDER_SLOTS),
)
const FolderKeySchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))
export const FirecrackerFolderDiskAttachedSchema = Schema.Union([
  Schema.Struct({ attached: Schema.Literal(false) }),
  Schema.Struct({
    attached: Schema.Literal("taken"),
    serial: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    attached: Schema.Literal(true),
    serial: Schema.String,
    image: Schema.NullOr(
      Schema.Struct({ imageId: Schema.String, label: Schema.String }),
    ),
  }),
])
export const FirecrackerFolderImageSavedSchema = Schema.Union([
  Schema.Struct({ saved: Schema.Literal(false), reason: Schema.String }),
  Schema.Struct({
    saved: Schema.Literal(true),
    imageId: Schema.String,
    allocatedBytes: Schema.Int,
  }),
])
const FirecrackerBrokerOperationSchema = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("setup_snapshot"),
    key: setupKey,
  }),
  Schema.Struct({
    operation: Schema.Literal("setup_begin"),
    buildId: FirecrackerSetupBuildIdSchema,
    deadlineEpochMs: Schema.Int,
    prebuild: Schema.Boolean,
    runtimeSha256: PlaceSha256Schema,
    execServerSha256: PlaceSha256Schema,
    outerFiles: FirecrackerOuterFilesSchema,
    dial: FirecrackerPlaceDialSchema,
  }),
  Schema.Struct({
    operation: Schema.Literal("setup_commit"),
    buildId: FirecrackerSetupBuildIdSchema,
    key: setupKey,
    ownerPrincipalRef: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4096),
    ),
    planDigest: setupKey,
    harnessInstalls: Schema.Array(VmSetupHarnessInstallSchema),
  }),
  Schema.Struct({
    operation: Schema.Literal("setup_abort"),
    buildId: FirecrackerSetupBuildIdSchema,
  }),
  Schema.Struct({ operation: Schema.Literal("capabilities") }),
  Schema.Struct({
    operation: Schema.Literal("outer_drive_ensure"),
    runtimeSha256: PlaceSha256Schema,
    execServerSha256: PlaceSha256Schema,
    outerFiles: FirecrackerOuterFilesSchema,
  }),
  Schema.Struct({
    operation: Schema.Literal("place_open"),
    ...boundPlace.fields,
    fence: generation,
    execLease: Schema.Struct({
      leaseId: PlaceRefSchema,
      tokenHash: PlaceSha256Schema,
    }),
    ownerPrincipalRef: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4096),
    ),
    size: Schema.optional(PlaceSizeSchema),
    diskBytes: Schema.optional(SpaceVmDiskBytesSchema),
    setup: Schema.optional(FirecrackerLaunchSetupSchema),
    runtimeSha256: PlaceSha256Schema,
    execServerSha256: PlaceSha256Schema,
    outerFiles: FirecrackerOuterFilesSchema,
    spare: Schema.optional(Schema.Literal(true)),
    dial: FirecrackerPlaceDialSchema,
  }),
  Schema.Struct({
    operation: Schema.Literal("place_save"),
    ...boundPlace.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("place_claim"),
    ...boundPlace.fields,
    ownerPrincipalRef: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4096),
    ),
  }),
  Schema.Struct({
    operation: Schema.Literal("place_sample"),
    ...boundPlace.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("place_renew"),
    ...boundPlace.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("place_network"),
    ...boundPlace.fields,
    socketPath: FirecrackerPrivatePathSchema,
  }),
  Schema.Struct({
    operation: Schema.Literal("place_release"),
    reference: CellCustodianReferenceSchema,
  }),
  Schema.Struct({ operation: Schema.Literal("place_list") }),
  Schema.Struct({
    operation: Schema.Literal("folder_disk_attach"),
    ...boundPlace.fields,
    slot: FolderSlotSchema,
    folderKey: FolderKeySchema,
    want: Schema.Literals(["image", "image_or_fresh", "fresh"]),
  }),
  Schema.Struct({
    operation: Schema.Literal("folder_disk_release"),
    ...boundPlace.fields,
    slot: FolderSlotSchema,
  }),
  Schema.Struct({
    operation: Schema.Literal("folder_image_save"),
    ...boundPlace.fields,
    slot: FolderSlotSchema,
    folderKey: FolderKeySchema,
    label: Schema.String.check(Schema.isMaxLength(16_384)),
  }),
])
export const FirecrackerBrokerRequestSchema = Schema.Struct({
  protocol: Schema.Literal(FIRECRACKER_BROKER_PROTOCOL),
  requestId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u)),
  credential: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  issuedAtEpochMs: Schema.Int,
  deadlineEpochMs: Schema.Int,
  operation: FirecrackerBrokerOperationSchema,
})
export type FirecrackerBrokerRequest = Schema.Schema.Type<
  typeof FirecrackerBrokerRequestSchema
>
export const FIRECRACKER_BROKER_REQUEST_LIFETIME_MS = 60_000
export const FIRECRACKER_SETTLED_CELL_HOLD_MS =
  2 * FIRECRACKER_BROKER_REQUEST_LIFETIME_MS
export const FIRECRACKER_PLACE_LEASE_MS = 120_000
export const FIRECRACKER_DIAL_LEASE_MS = 16 * 60_000

export const FirecrackerBootFailureSchema = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
})
export type FirecrackerBootFailure = Schema.Schema.Type<
  typeof FirecrackerBootFailureSchema
>

export const FirecrackerPlaceOpenedSchema = Schema.Struct({
  generation,
  fence: generation,
  environmentDigest: EnvironmentDigestSchema,
  placeStart: PlaceStartSchema,
  execFence: ExecFenceMetadataSchema,
  vmProcessId: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
})
export const FirecrackerBrokerProtocolEnvelopeSchema = Schema.Struct({
  protocol: Schema.String,
})
export const FIRECRACKER_BROKER_MATCHING_RELEASE =
  "build the privileged worker from this Gateway's source with the Firecracker plugin's build:privileged-worker script and install it with install:privileged-broker."
export const FirecrackerBrokerResponseSchema = Schema.Struct({
  protocol: Schema.Literal(FIRECRACKER_BROKER_PROTOCOL),
  requestId: Schema.String,
  result: Schema.Union([
    Schema.Struct({ status: Schema.Literal("accepted"), value: Schema.Json }),
    Schema.Struct({
      status: Schema.Literal("refused"),
      code: Schema.String.check(Schema.isMaxLength(128)),
      message: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
      bootFailure: Schema.optional(FirecrackerBootFailureSchema),
    }),
  ]),
})
export const FirecrackerBrokerPeerRequestSchema = Schema.Struct({
  peerUid: Schema.Int.check(Schema.isGreaterThan(0)),
  peerPid: Schema.Int.check(Schema.isGreaterThan(0)),
  request: FirecrackerBrokerRequestSchema,
})
export class FirecrackerPrivilegedBrokerError extends Schema.TaggedError<FirecrackerPrivilegedBrokerError>()(
  "FirecrackerPrivilegedBrokerError",
  {
    code: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.String),
    bootFailure: Schema.optional(FirecrackerBootFailureSchema),
  },
) {}
