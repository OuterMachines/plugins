import {
  attachExecServerProcess,
  type ExecServerAttachOptions,
  type ExecServerFrame,
} from "@outermachines/visor/agent/socket-client"
import { type ExecFenceMetadata } from "@outermachines/visor/agent/protocol"
import type { RuntimeExecutableResolvedTargetArtifact } from "@outer/services/runtime-executable"
import { localPlacesStopSilently } from "@outer/services/host-process"
import {
  placeError,
  type PlaceVmSetup,
  type VmSetupPlan,
} from "@outer/services/place"
import { Effect, Option, Schema } from "effect"
import type { AppleVirtualizationVmApi } from "@outermachines/visor/apple/vm-lifecycle"
import type { AppleVirtualizationPackCacheDisk } from "@outermachines/visor/apple/protocol"
import { captureAppleGuestRuntimePackCache } from "#apple-virtualization/host-invocation"
import type {
  AppleVirtualizationPackCacheApi,
  AppleVirtualizationPackCacheIdentity,
} from "#apple-virtualization/pack-cache"
import { makeApplePlacePreparation } from "#apple-virtualization/vm-setup"

const APPLE_RELAY_GONE_RETRY_MS = 5_000
const lifecycleFailure = (cause: { readonly message: string }) =>
  placeError({
    code: "launch_failed",
    message: `VM setup place failed: ${cause.message.slice(0, 1024)}`,
    cause,
    retryable: true,
  })

type AppleVmSetupPlaceContact = {
  readonly place: AppleVirtualizationVmApi
  readonly contact: Effect.Effect<ExecFenceMetadata, Error>
  readonly exchange: (
    frame: ExecServerFrame,
  ) => Effect.Effect<Schema.Schema.Type<typeof Schema.Json>, Error>
  readonly exportDisk: (
    stagingRef: string,
    publishedRef: string,
  ) => Effect.Effect<AppleVirtualizationPackCacheDisk, Error>
}

export const prebuildAppleVmSetupOnPlace = (
  input: AppleVmSetupPlaceContact & {
    readonly relaySocketPath: string
    readonly brokerAlive: Effect.Effect<boolean>
    readonly setup: PlaceVmSetup
    readonly plan: VmSetupPlan
    readonly launchId: string
    readonly deadlineEpochMs: number
    readonly cache: AppleVirtualizationPackCacheApi
    readonly identity: AppleVirtualizationPackCacheIdentity
    readonly artifact: RuntimeExecutableResolvedTargetArtifact
  },
) =>
  Effect.gen(function* () {
    const place = input.place
    yield* place.allocate.pipe(Effect.mapError(lifecycleFailure))
    const relayAttach: ExecServerAttachOptions = {
      stopsSilently: localPlacesStopSilently,
      resumeWhileGone: {
        forMs: APPLE_RELAY_GONE_RETRY_MS,
        alive: input.brokerAlive,
      },
    }
    yield* Effect.gen(function* () {
      const fence = yield* input.contact.pipe(Effect.mapError(lifecycleFailure))
      const prepare = yield* makeApplePlacePreparation({
        setup: input.setup,
        plan: input.plan,
        launchId: input.launchId,
        coldBoot: true,
        fromTemplate: true,
        execScripts: true,
        deadlineEpochMs: input.deadlineEpochMs,
        execServer: {
          fence,
          exchangeScript: (request) => input.exchange(request),
          exchangeEgress: (request) => input.exchange(request),
          attachScript: (request) =>
            attachExecServerProcess(
              input.relaySocketPath,
              request,
              relayAttach,
            ),
        },
        onSnapshot: Effect.succeedNone,
        installRuntime: Effect.void,
        capture: (harnessInstalls) =>
          captureAppleGuestRuntimePackCache({
            cache: input.cache,
            identity: input.identity,
            runtimeExecutable: input.artifact.manifest,
            measureDisk: place.sample.pipe(
              Effect.map((sample) => sample.writableDiskAllocatedBytes),
            ),
            exportDisk: input.exportDisk,
            epoch: fence.epoch,
            harnessInstalls,
          }).pipe(
            Effect.catchTag("AppleVirtualizationPackCacheError", (error) =>
              Effect.logWarning(
                "VM setup prebuild succeeded but its snapshot was not saved.",
                error.message,
              ).pipe(Effect.as(Option.none())),
            ),
          ),
        publishHarnessInstalls: false,
        startTaskEgress: undefined,
        taskEgressEnvironment: [],
        runBoot: false,
      })
      yield* prepare
    }).pipe(Effect.ensuring(place.release.pipe(Effect.ignore)))
  })

export const beginAppleVmSetupOnPlace = (input: AppleVmSetupPlaceContact) =>
  input.place.allocate.pipe(
    Effect.andThen(input.contact),
    Effect.mapError(lifecycleFailure),
  )

export const commitAppleVmSetupOnPlace = (
  input: AppleVmSetupPlaceContact & {
    readonly fence: ExecFenceMetadata
    readonly cache: AppleVirtualizationPackCacheApi
    readonly identity: AppleVirtualizationPackCacheIdentity
    readonly artifact: RuntimeExecutableResolvedTargetArtifact
    readonly harnessInstalls: Parameters<
      typeof captureAppleGuestRuntimePackCache
    >[0]["harnessInstalls"]
  },
) =>
  captureAppleGuestRuntimePackCache({
    cache: input.cache,
    identity: input.identity,
    runtimeExecutable: input.artifact.manifest,
    measureDisk: input.place.sample.pipe(
      Effect.map((sample) => sample.writableDiskAllocatedBytes),
    ),
    exportDisk: input.exportDisk,
    epoch: input.fence.epoch,
    harnessInstalls: input.harnessInstalls,
  })
