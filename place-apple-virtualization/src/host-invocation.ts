import type { VmSetupHarnessInstall } from "@outer/gate/contracts/vm-setup"
import {
  RuntimeExecutableTargetArtifactSchema,
  type RuntimeExecutableResolvedTargetArtifact,
  type RuntimeExecutableTargetArtifact,
} from "@outer/services/runtime-executable"
import { Clock, Effect, FileSystem, Option, Ref, Schema } from "effect"
import {
  type PlaceError,
  placeError,
  type PlaceExecEgress,
} from "@outer/services/place"
import {
  EXEC_PROCESS_DEADLINE_CAPABILITY,
  EXEC_PROCESS_INSTALL_CHUNK_CAPABILITY,
  EXEC_PROCESS_MAX_CHUNK_BYTES,
  EXEC_PROCESS_MAX_INSTALL_CHUNK_BYTES,
  type ExecProcessRequest,
  type ExecProcessResponse,
} from "@outermachines/visor/agent/process"
import {
  execRuntimeGuestLaunch,
  execRuntimeSpawnAdmission,
} from "@outer/exec-server"
import {
  type ExecFenceMetadata,
  EXEC_PROCESS_PROTOCOL_VERSION,
} from "@outermachines/visor/agent/protocol"
import { EXEC_EGRESS_CAPABILITY } from "@outermachines/visor/agent/egress"
import { EXEC_SCRIPT_CAPABILITY } from "@outermachines/visor/agent/script"
import type { AppleVirtualizationPackCacheDisk } from "@outermachines/visor/apple/protocol"
import {
  AppleVirtualizationPackCacheError,
  type AppleVirtualizationPackCacheApi,
  type AppleVirtualizationPackCacheIdentity,
  type AppleVirtualizationSetupSnapshotKey,
} from "#apple-virtualization/pack-cache"
import { APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL } from "#apple-virtualization/guest-runtime-packs"
import type { AppleVirtualizationTemplateLabels } from "@outermachines/visor/apple/template"
import {
  appleTemplateHasAttachedExecServer,
  appleTemplateLabels,
} from "#apple-virtualization/template-labels"
import * as Base64 from "effect/encoding/Base64"

const SPAWN_TIMEOUT_A_TEMPLATE_WITHOUT_THE_DEADLINE_CAPABILITY_ACCEPTS_MS = 86_400_000

export type AppleExecFeatures = {
  readonly execScripts: string | undefined
  readonly execEgress: string | undefined
  readonly execProcessDeadline: string | undefined
  readonly execProcessInstallChunk: string | undefined
}

export type AppleExecFeatureLabel = {
  readonly labels?: AppleVirtualizationTemplateLabels | undefined
}

export const APPLE_GATEWAY_EXEC_FEATURES: AppleExecFeatures = {
  execScripts: EXEC_SCRIPT_CAPABILITY,
  execEgress: EXEC_EGRESS_CAPABILITY,
  execProcessDeadline: EXEC_PROCESS_DEADLINE_CAPABILITY,
  execProcessInstallChunk: EXEC_PROCESS_INSTALL_CHUNK_CAPABILITY,
}

const labelledExecFeatures = (manifest: AppleExecFeatureLabel) => {
  const label = appleTemplateLabels(manifest)
  return {
    execScripts: label.execScripts,
    execEgress: label.execEgress,
    execProcessDeadline: label.execProcessDeadline,
    execProcessInstallChunk: label.execProcessInstallChunk,
  }
}

export const appleExecFeaturesBeforeContact = (
  label: AppleExecFeatureLabel,
): AppleExecFeatures =>
  appleTemplateHasAttachedExecServer(appleTemplateLabels(label))
    ? APPLE_GATEWAY_EXEC_FEATURES
    : labelledExecFeatures(label)

export const appleExecFeaturesOfContact = (input: {
  readonly label: AppleExecFeatureLabel
  readonly runsPinned: boolean
}): AppleExecFeatures =>
  input.runsPinned
    ? APPLE_GATEWAY_EXEC_FEATURES
    : labelledExecFeatures(input.label)

export const requireAppleExecProcessDeadline = (
  features: AppleExecFeatures,
): Effect.Effect<void, PlaceError> =>
  features.execProcessDeadline === EXEC_PROCESS_DEADLINE_CAPABILITY
    ? Effect.void
    : Effect.fail(
        placeError({
          code: "profile_unavailable",
          message:
            "Task preparation requires the selected sealed VM and a place-lifetime guest runtime.",
        }),
      )

export const appleGuestSpawnTimeoutForTemplate = (input: {
  readonly timeoutMs: number
  readonly templateExecProcessDeadline: string | undefined
}) =>
  input.templateExecProcessDeadline === EXEC_PROCESS_DEADLINE_CAPABILITY
    ? input.timeoutMs
    : Math.min(
        input.timeoutMs,
        SPAWN_TIMEOUT_A_TEMPLATE_WITHOUT_THE_DEADLINE_CAPABILITY_ACCEPTS_MS,
      )

export const appleGuestRuntimePackCacheIdentity = (input: {
  readonly execPackCache: string | undefined
  readonly ownerFingerprint: string
  readonly templateBaseFingerprint: string
  readonly writableDiskBytes: number
  readonly setup: AppleVirtualizationSetupSnapshotKey | undefined
}): AppleVirtualizationPackCacheIdentity | undefined =>
  input.setup !== undefined &&
  input.execPackCache === APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL
    ? {
        ownerFingerprint: input.ownerFingerprint,
        templateBaseFingerprint: input.templateBaseFingerprint,
        writableDiskBytes: input.writableDiskBytes,
        setup: input.setup,
      }
    : undefined

export const captureAppleGuestRuntimePackCache = (input: {
  readonly cache: AppleVirtualizationPackCacheApi
  readonly identity: AppleVirtualizationPackCacheIdentity
  readonly runtimeExecutable: RuntimeExecutableTargetArtifact
  readonly measureDisk: Effect.Effect<number, Error>
  readonly exportDisk: (
    stagingRef: string,
    publishedRef: string,
  ) => Effect.Effect<AppleVirtualizationPackCacheDisk, Error>
  readonly epoch: number
  readonly harnessInstalls?: ReadonlyArray<VmSetupHarnessInstall>
  readonly replacing?: { readonly createdAtEpochMs: number }
}) =>
  Effect.gen(function* () {
    const allocatedBytes = yield* input.measureDisk.pipe(
      Effect.mapError(
        (cause) =>
          new AppleVirtualizationPackCacheError({
            message: `Guest disk could not be measured before the runtime pack cache export: ${cause.message.slice(0, 1024)}`,
          }),
      ),
    )
    const publishedRef = yield* input.cache.ref(input.identity)
    const stagingRef = yield* input.cache.stage(allocatedBytes, {
      kind: "setup_snapshot",
      ...(input.replacing === undefined ? {} : { replacesRef: publishedRef }),
    })
    const disk = yield* input.exportDisk(stagingRef, publishedRef).pipe(
      Effect.mapError(
        (cause) =>
          new AppleVirtualizationPackCacheError({
            message: `Guest disk could not be exported into the runtime pack cache: ${cause.message.slice(0, 1024)}`,
          }),
      ),
      Effect.tapError(() =>
        input.cache.discard(stagingRef).pipe(Effect.ignore),
      ),
      Effect.withSpan("AppleVirtualizationSetupSnapshot.export", {
        attributes: { stagingRef },
      }),
    )
    const publication = {
      identity: input.identity,
      runtimeExecutable: input.runtimeExecutable,
      stagingRef,
      disk,
      epoch: input.epoch,
      ...(input.replacing === undefined ? {} : { replacing: input.replacing }),
    }
    const installed =
      input.harnessInstalls === undefined
        ? publication
        : { ...publication, harnessInstalls: input.harnessInstalls }
    return yield* input.cache.publish(installed).pipe(
      Effect.withSpan("AppleVirtualizationSetupSnapshot.publish", {
        attributes: { stagingRef },
      }),
    )
  })

export const requireAppleTemplateExecEgress = (input: {
  readonly egress: PlaceExecEgress | undefined
  readonly templateExecEgress: string | undefined
}): Effect.Effect<void, PlaceError> =>
  input.egress === undefined ||
  input.templateExecEgress === EXEC_EGRESS_CAPABILITY
    ? Effect.void
    : Effect.fail(
        placeError({
          code: "profile_unavailable",
          message:
            "exec_egress_unavailable: this Apple release's VM template has no exec server egress, so its VM would have no network for this Task, and it was not started; reinstall the Apple release from this Outer's source with install:local-release.",
        }),
      )

export const makeAppleRuntimeBootstrap = (input: {
  readonly artifact: RuntimeExecutableResolvedTargetArtifact
  readonly admission: import("@outer/services/runtime-executable").RuntimeExecutableAdmissionEnvelope
  readonly process: {
    readonly processId: string
    readonly artifactDigest: string
  }
  readonly identity: string
  readonly expiresAt: string
  readonly fence: ExecFenceMetadata
  readonly installedArtifact?: Schema.Schema.Type<
    typeof RuntimeExecutableTargetArtifactSchema
  >
  readonly exchange: (
    request: ExecProcessRequest,
  ) => Effect.Effect<ExecProcessResponse, Error>
  readonly startExecEgress?: Effect.Effect<void, Error>
  readonly egressId?: string
  readonly templateExecProcessDeadline: string | undefined
  readonly templateExecProcessInstallChunk: string | undefined
  readonly installOnly?: true | undefined
  readonly guestPlatform: "linux" | "macos"
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const process = input.process
    if (process.artifactDigest !== input.artifact.manifest.identity.sha256)
      return yield* Effect.fail(
        new Error(
          "Native runtime payload substituted the admitted executable artifact.",
        ),
      )
    const installed =
      input.installedArtifact !== undefined &&
      Schema.toEquivalence(RuntimeExecutableTargetArtifactSchema)(
        input.installedArtifact,
        input.artifact.manifest,
      )
    const file = installed
      ? undefined
      : yield* fs.open(input.artifact.executablePath, {
          flag: "r",
        })
    const chunkBytes =
      input.templateExecProcessInstallChunk ===
      EXEC_PROCESS_INSTALL_CHUNK_CAPABILITY
        ? EXEC_PROCESS_MAX_INSTALL_CHUNK_BYTES
        : EXEC_PROCESS_MAX_CHUNK_BYTES
    const state = yield* Ref.make({ offset: 0, ready: false })
    const request = (offset: number) => ({
      protocol: EXEC_PROCESS_PROTOCOL_VERSION,
      commandId: `runtime-prepare:${input.identity}:${offset}`,
      processId: process.processId,
      leaseId: input.fence.leaseId,
      epoch: input.fence.epoch,
    })
    const spawn = (offset: number) =>
      Effect.gen(function* () {
        if (input.startExecEgress) yield* input.startExecEgress
        const runtimeSpawn = yield* execRuntimeSpawnAdmission({
          admission: input.admission,
          launchExpiresAt: input.expiresAt,
        })
        if (runtimeSpawn === null)
          return yield* Effect.fail(
            new Error("Native runtime preparation exceeded its launch lease."),
          )
        yield* Effect.annotateCurrentSpan(
          "remainingLeaseMs",
          runtimeSpawn.remainingMs,
        )
        const spawned = yield* input.exchange({
          ...request(offset),
          action: "spawn",
          ...(input.egressId === undefined ? {} : { egressId: input.egressId }),
          artifactDigest: process.artifactDigest,
          admission: runtimeSpawn.admission,
          timeoutMs: appleGuestSpawnTimeoutForTemplate({
            timeoutMs: runtimeSpawn.timeoutMs,
            templateExecProcessDeadline: input.templateExecProcessDeadline,
          }),
          ...execRuntimeGuestLaunch(input.guestPlatform),
        })
        if (
          spawned.state !== "running" ||
          spawned.stdout !== "" ||
          spawned.stderr !== "" ||
          spawned.artifactDigest !== process.artifactDigest
        )
          return yield* Effect.fail(
            new Error(
              "Exec server runtime did not enter its authenticated waiting state.",
            ),
          )
        yield* Ref.set(state, { offset, ready: true })
        return { offset, ready: true }
      })
    return (offset: number) =>
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        if (current.offset !== offset || current.ready)
          return yield* Effect.fail(
            new Error(
              "Native runtime preparation offset was replayed or substituted.",
            ),
          )
        let nextOffset = offset
        if (file === undefined)
          return input.installOnly === true
            ? { offset: input.artifact.manifest.byteCount, ready: true }
            : yield* spawn(input.artifact.manifest.byteCount)
        const batchStartedAt = yield* Clock.currentTimeMillis
        for (let batch = 0; batch < 256; batch += 1) {
          const now = yield* Clock.currentTimeMillis
          if (now >= Date.parse(input.expiresAt))
            return yield* Effect.fail(
              new Error(
                "Native runtime preparation exceeded its launch lease.",
              ),
            )
          if (batch > 0 && now - batchStartedAt >= 1_000) break
          const remaining = input.artifact.manifest.byteCount - nextOffset
          const chunk = yield* file.readAlloc(Math.min(remaining, chunkBytes))
          if (Option.isNone(chunk) || chunk.value.byteLength === 0)
            return yield* Effect.fail(
              new Error(
                "Native runtime artifact ended before its pinned byte count.",
              ),
            )
          const final =
            nextOffset + chunk.value.byteLength ===
            input.artifact.manifest.byteCount
          const installed = yield* input.exchange({
            ...request(nextOffset),
            action: "install",
            artifactDigest: process.artifactDigest,
            offset: nextOffset,
            data: Base64.encode(chunk.value),
            final,
          })
          nextOffset += chunk.value.byteLength
          if (installed.offset !== nextOffset || installed.state !== "ready")
            return yield* Effect.fail(
              new Error(
                "Exec server runtime installation did not acknowledge its exact byte offset.",
              ),
            )
          if (final && input.installOnly === true) {
            yield* Ref.set(state, { offset: nextOffset, ready: true })
            return { offset: nextOffset, ready: true }
          }
          yield* Ref.set(state, { offset: nextOffset, ready: false })
          if (final) {
            return yield* spawn(nextOffset)
          }
        }
        return { offset: nextOffset, ready: false }
      })
  })
