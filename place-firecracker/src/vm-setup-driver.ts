import { vmSetupSectionLabel } from "@outer/gate/contracts/vm-setup"
import { ExecFenceMetadataSchema } from "@outer/exec-server/protocol"
import {
  placeError,
  renderVmSetupSection,
  verifyVmSetupPlan,
  vmSetupDigestOf,
  type VmSetupPlan,
} from "@outer/services/place"
import { canonicalJson } from "@outer/utils/canonical-json"
import { Effect, Schema } from "effect"
import {
  FirecrackerSetupSnapshotSummarySchema,
  type FirecrackerBrokerRequest,
  type FirecrackerLaunchSetup,
} from "#firecracker/privileged-broker-protocol"
import * as Crypto from "@outer/utils/crypto"
import * as Hex from "effect/encoding/Hex"

export const FIRECRACKER_VM_SETUP_DEADLINE_MARGIN_MS = 60_000
export const FIRECRACKER_PLACE_FRAME_MAX_BYTES = 1_040_384

type FirecrackerSetupBroker = {
  readonly request: (
    operation: FirecrackerBrokerRequest["operation"],
  ) => Effect.Effect<Schema.Json, Error>
}

const failure = (message: string, retryable = false) =>
  placeError({
    code: "launch_failed",
    message,
    retryable,
  })

const SnapshotStatusSchema = Schema.Struct({
  snapshot: Schema.NullOr(FirecrackerSetupSnapshotSummarySchema),
})
export const SetupBeginSchema = Schema.Struct({
  buildId: Schema.String,
  leaseId: Schema.String,
  epoch: Schema.Int,
  execFence: ExecFenceMetadataSchema,
  vmProcessId: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
})
export const SetupAbortSchema = Schema.Struct({
  aborted: Schema.Literal(true),
  gaveWay: Schema.Boolean,
})
export const decode = <A, I>(schema: Schema.Codec<A, I>) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })

const firecrackerSetupSnapshotKey = (input: {
  readonly ownerPrincipalRef: string
  readonly assembledDigest: string
  readonly bootDigest: string
  readonly rootfsSha256: string
  readonly kernelSha256: string
}) =>
  Crypto.Crypto.use((crypto) =>
    crypto.digest(
      "SHA-256",
      new TextEncoder().encode(
        canonicalJson({
          schemaVersion: "outer.firecracker-setup-snapshot-key.v1",
          ownerPrincipalRef: input.ownerPrincipalRef,
          assembledDigest: input.assembledDigest,
          bootDigest: input.bootDigest,
          networkMode: "none",
          rootfsSha256: input.rootfsSha256,
          kernelSha256: input.kernelSha256,
        }),
      ),
    ),
  ).pipe(Effect.map((bytes) => `sha256:${Hex.encode(bytes)}`))

export const snapshotFirecrackerVmSetup = (input: {
  readonly broker: FirecrackerSetupBroker
  readonly snapshotRef: string
}) =>
  input.broker
    .request({ operation: "setup_snapshot", key: input.snapshotRef })
    .pipe(
      Effect.flatMap(decode(SnapshotStatusSchema)),
      Effect.map(({ snapshot }) =>
        snapshot === null
          ? null
          : {
              snapshotRef: snapshot.snapshotRef,
              createdAtEpochMs: snapshot.createdAtEpochMs,
            },
      ),
      Effect.mapError((cause) =>
        failure(
          `The Firecracker VM setup snapshot could not be read: ${cause.message.slice(0, 512)}`,
        ),
      ),
    )

export const verifiedFirecrackerPlan = (plan: VmSetupPlan) =>
  verifyVmSetupPlan(plan).pipe(
    Effect.mapError((cause) =>
      placeError({
        code: "policy_refused",
        message: `vm_setup_unavailable: ${cause.message}`,
      }),
    ),
  )

export const firecrackerLaunchSetup = (input: {
  readonly plan: VmSetupPlan
  readonly snapshotKey: string | null
}) =>
  Effect.gen(function* () {
    const plan = yield* verifiedFirecrackerPlan(input.plan)
    const launchSetup: FirecrackerLaunchSetup = {
      snapshotKey: input.snapshotKey,
      setupDigest: yield* vmSetupDigestOf(plan).pipe(
        Effect.mapError((cause) =>
          failure(
            `The Firecracker VM setup digest could not be computed: ${cause.message.slice(0, 512)}`,
          ),
        ),
      ),
      bootSections: plan.bootSections.map((section) => ({
        label: vmSetupSectionLabel(section),
        script: renderVmSetupSection(section),
      })),
    }
    return launchSetup
  })

export const firecrackerSetupSnapshotKeyOf = (input: {
  readonly ownerPrincipalRef: string
  readonly plan: Effect.Success<ReturnType<typeof verifiedFirecrackerPlan>>
  readonly image: {
    readonly rootfsSha256: string
    readonly kernelSha256: string
  }
}) =>
  firecrackerSetupSnapshotKey({
    ownerPrincipalRef: input.ownerPrincipalRef,
    assembledDigest: input.plan.assembledDigest,
    bootDigest: input.plan.bootDigest,
    rootfsSha256: input.image.rootfsSha256,
    kernelSha256: input.image.kernelSha256,
  })
