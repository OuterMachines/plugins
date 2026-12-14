import {
  appleFolderMounts,
  appleFolderShares,
  mountAppleShares,
  shareCovers,
  unmountAppleShareDevice,
  type AppleFolderMount,
  type AppleShareDevices,
} from "#apple-virtualization/folder-shares"
import {
  APPLE_OUTER_NAMES,
  appleTemplateLabels,
} from "#apple-virtualization/template-labels"
import { localPlacesStopSilently } from "@outer/services/host-process"
import { VisorError } from "@outermachines/visor/shared/errors"
import {
  PlaceError,
  PlaceAttemptWorkspaceSchema,
  placeError,
  placeErrorFromVisor,
  placeDriverControlSocketName,
  type PlaceAttemptWorkspace,
  type PlaceHostPreparation,
  type PlaceHostSparePreparation,
  type PlaceDriverEndpoint,
  type PlaceDriverExecTarget,
  type PlaceDriverPrepared,
  type PlaceResourceSample,
  type PlaceSparePrewarm,
  type PlaceSparePrewarmed,
  type VmSetupPlan,
  vmSetupDigestOf,
} from "@outer/services/place"
import type { PlaceStart } from "@outer/gate/contracts/place"
import type { VmSetupHarnessInstall } from "@outer/gate/contracts/vm-setup"
import {
  EXEC_PROCESS_DEADLINE_CAPABILITY,
  requireExecProcessResponse,
  type ExecProcessRequest,
} from "@outermachines/visor/agent/process"
import {
  EXEC_SCRIPT_CAPABILITY,
  type ExecScriptRequest,
} from "@outermachines/visor/agent/script"
import { makeExecWorkspaceTransfer } from "@outermachines/visor/agent/workspace-transfer"
import { streamingHashLayer } from "@outermachines/visor/shared/streaming-hash"
import {
  attachExecServerProcess,
  type ExecServerAttach,
  exchangeExecServer,
  type ExecServerFrame,
} from "@outermachines/visor/agent/socket-client"
import {
  reseedGuestEntropy,
  macosGuestEntropyReseed,
  requireExecRunResponse,
  visorInitEntropyReseed,
} from "@outermachines/visor/agent/exec"
import {
  execAtCapacity,
  execRefusalAtCapacity,
  execRefusalMessage,
  execServerRefusal,
  type ExecFenceMetadata,
  EXEC_COMMAND_PROTOCOL_VERSION,
} from "@outermachines/visor/agent/protocol"
import {
  EXEC_WORKSPACE_ROOT_BASE,
  placeContentsStore,
  execRuntimeGuestLaunch,
  startExecSpareRuntime,
  makeEndpointTaskPlace,
  type ExecTaskPlaceCopying,
} from "@outer/exec-server"
import { requireExecResponseEpoch } from "@outermachines/visor/agent/fence"
import { requireExecWorkspaceResponse } from "@outermachines/visor/agent/workspace"
import { type ExecEgressRequest } from "@outermachines/visor/agent/egress"
import { type ExecHandedOverRuntime } from "@outermachines/visor/agent/spare"
import { type ExecServerContact } from "@outermachines/visor/agent/self-update"
import { type ExecEndpointAnswer } from "@outermachines/visor/agent/endpoint"
import type {
  RuntimeExecutableResolvedTargetArtifact,
  RuntimeExecutableTargetArtifact,
} from "@outer/services/runtime-executable"
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  Ref,
  Result,
  Schema,
  Scope,
  Semaphore,
  Struct,
  type Types,
} from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  APPLE_VIRTUALIZATION_MACOS_BROKER_EXCHANGE_DEADLINE,
  type AppleVirtualizationBrokerSessionApi,
  openAppleVirtualizationBrokerSession,
} from "@outermachines/visor/apple/broker-client"
import { makeAppleVirtualizationPlaceProfile } from "#apple-virtualization/capability-report"
import {
  APPLE_MACOS_GUEST_EXEC_RUNTIME_ROOT,
  copyAppleGuestPacks,
} from "#apple-virtualization/guest-pack-copies"
import {
  appleGrownDiskDigest,
  canonicalJson,
  digestJson,
} from "@outermachines/visor/apple/digest"
import { applePlaceDigest } from "#apple-virtualization/place-digest"
import { appleVirtualizationIdentityFor } from "#apple-virtualization/driver"
import {
  makeAppleVirtualizationVm,
  type AppleVirtualizationVmBindings,
} from "@outermachines/visor/apple/vm-lifecycle"
import {
  APPLE_LEASE_WITHOUT_EXPIRY_EPOCH_MS,
  type AppleLease,
  mintLease,
} from "@outermachines/visor/apple/lease"
import {
  APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
  APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
} from "@outermachines/visor/apple/guest-profiles"
import {
  AppleVirtualizationHelperAttestationService,
  type AppleVirtualizationHelperAttestationServiceApi,
  makeAppleVirtualizationHelperAttestationLayer,
} from "@outermachines/visor/apple/helper-attestation"
import {
  type AppleVirtualizationHelperObservationBoundaryValue,
  AppleVirtualizationHelperObservationService,
} from "@outermachines/visor/apple/helper-observation"
import {
  APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
  APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES,
  APPLE_VIRTUALIZATION_EXEC_SERVER_DIAL_PORT,
  APPLE_VIRTUALIZATION_SPARE_SHARE_DEVICES,
  appleVirtualizationLaunchNetworkMode,
  type AppleVirtualizationBrokerOperation,
  type AppleVirtualizationBrokerResult,
  type AppleVirtualizationSharedDirectory,
  VIRTUALIZATION_BROKER_REQUEST_SCHEMA_VERSION,
} from "@outermachines/visor/apple/protocol"
import type { AppleVirtualizationHostInspectionSchema } from "#apple-virtualization/host-inspection"
import type { AppleRuntimeDisk } from "#apple-virtualization/runtime-disk"
import {
  appleGuestRuntimePackCacheIdentity,
  appleGuestSpawnTimeoutForTemplate,
  captureAppleGuestRuntimePackCache,
  makeAppleRuntimeBootstrap,
  requireAppleTemplateExecEgress,
  appleExecFeaturesBeforeContact,
  appleExecFeaturesOfContact,
  requireAppleExecProcessDeadline,
} from "#apple-virtualization/host-invocation"
import {
  APPLE_VIRTUALIZATION_MACHINE_SAVE_FREE_FLOOR_BYTES,
  APPLE_VIRTUALIZATION_SEAL_TIMEOUT_MS,
  appleVirtualizationMachineSaveRef,
  awaitAppleVirtualizationSeal,
  type AppleVirtualizationMachineSaveEntry,
  type AppleVirtualizationMachineSaveIdentity,
  type AppleVirtualizationPackCacheApi,
  type AppleVirtualizationPackCacheHit,
} from "#apple-virtualization/pack-cache"
import type {
  AppleParkedMachineLedger,
  AppleParkedMachineRecord,
} from "@outermachines/visor/apple/parked"
import { appleVirtualizationPlaceDiskBytes } from "#apple-virtualization/provider-configuration"
import {
  appleVirtualizationPlaceSize,
  makeAppleVirtualizationBrokerStartupConfiguration,
} from "#apple-virtualization/provider"
import {
  appleVmSetupSnapshotKey,
  makeApplePlacePreparation,
  readAppleVmHarnessInstalls,
} from "#apple-virtualization/vm-setup"
import { TASK_PLACE_SCHEMA_VERSION } from "@outer/gate/contracts/place"
import {
  APPLE_PARKED_MACHINE_SCHEMA_VERSION,
  openRecordedParkedMachine,
  reattachWithRecordedLease,
} from "@outermachines/visor/apple/parked"
import * as Crypto from "@outer/utils/crypto"

const APPLE_TASK_PLACE_KIND = "apple-task-place.v1" as const

export const refused = (message: string, cause?: unknown) =>
  placeError({ code: "validation_failed", message, cause })

class AppleMachineRestoreLocked extends Schema.TaggedError<AppleMachineRestoreLocked>()(
  "AppleMachineRestoreLocked",
  { message: Schema.String },
) {}

const APPLE_LOCKED_RESTORE_STATEMENT =
  "This Mac is locked, so macOS can't open the VM's saved memory; the VM started fresh instead, and its saved memory is kept for when the Mac is unlocked."
const RELAY_GONE_RETRY_MS = 5_000

export const appleVmInstanceKey = (owner: {
  readonly taskId: string
  readonly identity: string
}) => `vm:task:${owner.taskId}:${owner.identity}`

const unlessKeptRunning = (kept: Ref.Ref<boolean>, step: Effect.Effect<void>) =>
  Ref.get(kept).pipe(
    Effect.flatMap((keeps) =>
      keeps
        ? Effect.logInfo(
            "The Gateway stopped without quitting, so this VM keeps running with its work for the next Gateway to take over.",
          )
        : step,
    ),
  )

export const attachThroughAppleRelay =
  (machine: {
    readonly relaySocketPath: string
    readonly brokerAlive: Effect.Effect<boolean>
  }) =>
  (request: ExecServerAttach) =>
    attachExecServerProcess(machine.relaySocketPath, request, {
      stopsSilently: localPlacesStopSilently,
      resumeWhileGone: {
        forMs: RELAY_GONE_RETRY_MS,
        alive: machine.brokerAlive,
      },
    })
const FULL_HOST_RETRY = "5 seconds"
const FULL_HOST_RETRIES = 36

const noAppleVmRoom = (message: string) =>
  placeError({ code: "resource_exhausted", message, retryable: true })

export const failed = (cause: unknown) =>
  cause instanceof PlaceError || cause instanceof VisorError
    ? placeErrorFromVisor(cause)
    : refused(cause instanceof Error ? cause.message : String(cause), cause)

type ExecExchange<E> = (
  frame: ExecServerFrame,
  expectResponse?: boolean,
  preceding?: ReadonlyArray<ExecServerFrame>,
) => Effect.Effect<Schema.Json | null, E>

const reseedAppleGuestEntropy = <E>(input: {
  readonly fence: ExecFenceMetadata
  readonly commandId: string
  readonly exchange: ExecExchange<E>
  readonly guestPlatform: "linux" | "macos"
}) =>
  Effect.gen(function* () {
    const effectCrypto = yield* Crypto.Crypto
    yield* reseedGuestEntropy({
      fence: input.fence,
      commandId: input.commandId,
      entropy: effectCrypto.randomBytes(64),
      run: (request) =>
        input
          .exchange(request)
          .pipe(
            Effect.flatMap((response) =>
              requireExecRunResponse({ request, response }),
            ),
          ),
      argv:
        input.guestPlatform === "macos"
          ? macosGuestEntropyReseed
          : visorInitEntropyReseed,
    })
  }).pipe(Effect.mapError(failed))

const APPLE_SPARE_AWAIT_SAVING_MS =
  30_000 + APPLE_VIRTUALIZATION_SEAL_TIMEOUT_MS

type SaveMachineInput<E, F, G> = {
  readonly cache: AppleVirtualizationPackCacheApi
  readonly identity: AppleVirtualizationMachineSaveIdentity
  readonly publishedRef: string
  readonly placeRef: string
  readonly fence: ExecFenceMetadata
  readonly exchange: ExecExchange<E>
  readonly accepted: (
    operation: AppleVirtualizationBrokerOperation,
  ) => Effect.Effect<
    Extract<AppleVirtualizationBrokerResult, { readonly _tag: "accepted" }>,
    F
  >
  readonly diskAllocatedBytes: Effect.Effect<number, G>
  readonly harnessInstalls: ReadonlyArray<VmSetupHarnessInstall>
  readonly scope: Scope.Scope
  readonly maximumStoredBytes: number | undefined
}

const saveMachine = <E, F, G>(input: SaveMachineInput<E, F, G>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const saved = yield* input.cache.tryBeginMachineSave(input.identity)
      if (Option.isNone(saved)) {
        yield* Effect.annotateCurrentSpan("alreadySaving", true)
        return Effect.void
      }
      const ended = saved.value
      return yield* restore(saveMachineFrom({ ...input, ended })).pipe(
        Effect.onError(() => ended),
      )
    }),
  ).pipe(
    Effect.catch((cause) =>
      Effect.logWarning(
        "Apple Virtualization did not save this VM's memory; the next launch boots.",
        cause,
      ).pipe(Effect.as(Effect.void)),
    ),
    Effect.withSpan("AppleVirtualizationTaskPlace.saveMachine"),
  )

const saveMachineFrom = <E, F, G>(
  input: SaveMachineInput<E, F, G> & { readonly ended: Effect.Effect<void> },
) =>
  Effect.gen(function* () {
    const stagingRef = yield* input.cache.stage(input.identity.memoryBytes, {
      kind: "machine_save",
      storedBytes:
        input.identity.memoryBytes + (yield* input.diskAllocatedBytes),
      freeSpaceFloorBytes: APPLE_VIRTUALIZATION_MACHINE_SAVE_FREE_FLOOR_BYTES,
      ...(input.maximumStoredBytes === undefined
        ? {}
        : { maximumStoredBytes: input.maximumStoredBytes }),
    })
    const discardStaged = Effect.onError(() =>
      input.cache.discard(stagingRef).pipe(Effect.ignore),
    )
    yield* Effect.gen(function* () {
      yield* requireExecResponseEpoch(
        input.fence,
        yield* input.exchange({
          protocol: EXEC_COMMAND_PROTOCOL_VERSION,
          commandId: `flush:${input.placeRef}`,
          action: "quiesce",
          leaseId: input.fence.leaseId,
          epoch: input.fence.epoch,
        }),
      )
      yield* input.accepted({
        _tag: "save_machine",
        placeRef: input.placeRef,
        packCacheRef: stagingRef,
      })
    }).pipe(discardStaged)
    const publishing = yield* Effect.gen(function* () {
      const sealed = yield* awaitAppleVirtualizationSeal(
        input.accepted({
          _tag: "seal_pack_cache",
          packCacheRef: stagingRef,
          publishedRef: input.publishedRef,
        }),
      )
      if (!("machineState" in sealed))
        return yield* Effect.fail(
          refused("The helper verified the VM's disk but not its memory."),
        )
      const published = yield* input.cache.publishMachine({
        identity: input.identity,
        stagingRef,
        disk: sealed.packCacheDisk,
        machineState: sealed.machineState,
        leaseId: input.fence.leaseId,
        epoch: input.fence.epoch,
        harnessInstalls: input.harnessInstalls,
      })
      if (!published)
        yield* Effect.logWarning(
          "Apple Virtualization saved this VM's memory but could not keep it; the next launch boots.",
        )
      return published
    }).pipe(
      discardStaged,
      Effect.catch((cause) =>
        Effect.logWarning(
          "Apple Virtualization did not verify this VM's saved memory, so it is not kept; the next launch boots.",
          cause,
        ),
      ),
      Effect.withSpan("AppleVirtualizationTaskPlace.publishMachine"),
      Effect.ensuring(input.ended),
      Effect.forkIn(input.scope),
    )
    return Fiber.join(publishing).pipe(Effect.asVoid)
  })

export const AppleTaskPlaceRecoverySchema = Schema.Struct({
  kind: Schema.Literal(APPLE_TASK_PLACE_KIND),
  taskId: Schema.NonEmptyString,
  identity: Schema.NonEmptyString,
  placeId: Schema.NonEmptyString,
})

export type AppleDialInHost = {
  readonly mint: (instanceKey: string) => Effect.Effect<
    {
      readonly instanceId: string
      readonly credential: string
      readonly handoverSocketPath: string
      readonly notifySocketPath: string
      readonly relaySocketPath: string
    },
    PlaceError
  >
  readonly connected: (
    instanceId: string,
  ) => Effect.Effect<ExecFenceMetadata, PlaceError>
  readonly rotate: (
    instanceId: string,
  ) => Effect.Effect<ExecFenceMetadata, PlaceError>
  readonly end: (instanceId: string, reason: string) => Effect.Effect<void>
  readonly launched: (
    instanceId: string,
    processId: number,
  ) => Effect.Effect<void, PlaceError>
  readonly resume: (instanceKey: string) => Effect.Effect<
    {
      readonly instanceId: string
      readonly relaySocketPath: string
      readonly fence: ExecFenceMetadata
    } | null,
    PlaceError
  >
}

export type AppleTaskPlaceHost = {
  readonly inspection: typeof AppleVirtualizationHostInspectionSchema.Type
  readonly ownerFingerprint: string
  readonly cache: AppleVirtualizationPackCacheApi
  readonly ledger: AppleParkedMachineLedger
  readonly attachedDisk: AppleRuntimeDisk
  readonly dialIn: AppleDialInHost
}

export type AppleMachineShares = {
  devices: AppleShareDevices
  readonly mounts: Array<AppleFolderMount>
  readonly gate: Semaphore.Semaphore
  readonly owners: Map<string, Set<string>>
  readonly mountsOf: Map<string, ReadonlyArray<AppleFolderMount>>
  readonly evictions: Map<string, Effect.Effect<void>>
  readonly waits: Map<string, string>
  readonly changed: Effect.Effect<void>
  readonly tasksOf: Map<string, string>
  readonly restored: Set<string>
  readonly record: Effect.Effect<void>
}

const SHARE_WAIT = Duration.minutes(10)
const SHARE_RETRY = Duration.seconds(1)
export const appleShareOwnerKey = (
  directory: Pick<AppleVirtualizationSharedDirectory, "hostPath" | "readOnly">,
) =>
  directory.readOnly ? `${directory.hostPath}\0ro` : `${directory.hostPath}\0rw`
const sharedPathOf = (directory: AppleVirtualizationSharedDirectory) =>
  directory.readOnly ? `${directory.hostPath} (read-only)` : directory.hostPath
const PLACE_SLOT_SEPARATOR = ".place."
const heldBy = (holders: ReadonlyArray<string>) =>
  holders.length === 0
    ? ""
    : `, held by ${holders.length === 1 ? "Task" : "Tasks"} ${holders.join(", ")}`
const shareWaitStatement = (reason: string, holders: ReadonlyArray<string>) =>
  holders.length === 0
    ? `This Task waits for its VM: ${reason}. It goes on once the VM has room for its Folders.`
    : `This Task waits for its VM: ${reason}${heldBy(holders)}. It goes on once ${holders.length === 1 ? "that Task no longer uses" : "those Tasks no longer use"} the VM, which lasts while a turn runs there or a terminal opened there is open.`

export type AppleMachineJoin = {
  readonly processRef: string
  readonly shares: AppleMachineShares
  readonly egressPorts: Set<number>
  readonly left: Effect.Effect<void>
}

export type AppleTaskPlaceServices =
  | FileSystem.FileSystem
  | Path.Path
  | Crypto.Crypto
  | ChildProcessSpawner.ChildProcessSpawner
  | AppleVirtualizationHelperObservationService
  | Scope.Scope

const appleMachineRuntimeDigest = (input: {
  readonly attachedDisk: AppleRuntimeDisk
  readonly artifact: RuntimeExecutableResolvedTargetArtifact
}): Effect.Effect<string, PlaceError> =>
  input.attachedDisk.execServerDigest === input.artifact.execServer.sha256 &&
  input.attachedDisk.runtimeDigest === input.artifact.manifest.identity.sha256
    ? Effect.succeed(input.attachedDisk.sha256)
    : Effect.fail(
        refused(
          "This Gateway's read-only Outer disk for its VMs is not ready, so the VM was not started.",
        ),
      )

export const planAppleMachine = (input: {
  readonly host: AppleTaskPlaceHost
  readonly profileFingerprint: string
  readonly preparation: PlaceHostSparePreparation["preparation"]
  readonly setupPlan: VmSetupPlan | undefined
  readonly artifact: RuntimeExecutableResolvedTargetArtifact
  readonly guestPackCopyDigests: ReadonlyArray<string> | undefined
}) =>
  Effect.gen(function* () {
    const { configuration, report, template } = input.host.inspection
    const execServer = input.artifact.execServer
    const profile = yield* makeAppleVirtualizationPlaceProfile({
      report,
      profileId: template.profile.profileId,
    })
    const disposition = report.templates.find(
      (candidate) =>
        candidate._tag === "sealed" &&
        candidate.profileId === profile?.profileId,
    )
    if (
      profile === null ||
      disposition?._tag !== "sealed" ||
      profile.profileFingerprint !== input.profileFingerprint ||
      input.preparation.provider.locus.computer.computerId !==
        configuration.computerId ||
      appleExecFeaturesBeforeContact(template.manifest).execProcessDeadline !==
        EXEC_PROCESS_DEADLINE_CAPABILITY
    )
      return yield* Effect.fail(
        refused(
          "Task preparation requires the selected sealed VM and a place-lifetime guest runtime.",
        ),
      )
    const machineRuntimeDigest = yield* appleMachineRuntimeDigest({
      attachedDisk: input.host.attachedDisk,
      artifact: input.artifact,
    })
    const networkMode = appleVirtualizationLaunchNetworkMode(input.preparation)
    if (networkMode === "nat" && report.capacity.networkMode !== "nat")
      return yield* Effect.fail(
        refused("This VM cannot enforce the selected Task network posture."),
      )
    const size = appleVirtualizationPlaceSize({
      configuration,
      requested: input.preparation.placeSize,
    })
    const writableDiskBytes = appleVirtualizationPlaceDiskBytes({
      configuration,
      requested: input.preparation.placeDiskBytes,
    })
    const environmentDigest = yield* applePlaceDigest({
      ...(input.preparation.disposableJob ? { disposable: true } : {}),
      templateSealFingerprint: template.manifest.sealFingerprint,
      helperArtifactDigest:
        configuration.helperAttestationPolicy.expectedHelperArtifactDigest,
      execServerDigest: execServer.sha256,
      setupDigest:
        input.setupPlan === undefined
          ? null
          : yield* vmSetupDigestOf(input.setupPlan),
      guestPackCopyDigests: input.guestPackCopyDigests,
    })
    const machineIdentity: AppleVirtualizationMachineSaveIdentity | undefined =
      networkMode === "none"
        ? {
            ownerPrincipalRef: canonicalJson(input.preparation.ownerPrincipal),
            environmentDigest,
            runtimeArtifactDigest: input.artifact.manifest.identity.sha256,
            cpuCount: size.cpuCount,
            memoryBytes: size.memoryBytes,
            writableDiskBytes,
          }
        : undefined
    return {
      execServer,
      machineRuntimeDigest,
      profile,
      disposition,
      networkMode,
      size,
      writableDiskBytes,
      environmentDigest,
      machineIdentity,
      machineSaveRef:
        machineIdentity === undefined
          ? undefined
          : yield* appleVirtualizationMachineSaveRef(machineIdentity),
    }
  })

type AppleMachinePlan = Effect.Success<ReturnType<typeof planAppleMachine>>

const setupSnapshotIdentity = (input: {
  readonly host: AppleTaskPlaceHost
  readonly plan: AppleMachinePlan
  readonly setup: PlaceHostPreparation["setup"]
}) =>
  appleGuestRuntimePackCacheIdentity({
    execPackCache: appleTemplateLabels(input.host.inspection.template.manifest)
      .execPackCache,
    ownerFingerprint: input.host.ownerFingerprint,
    templateBaseFingerprint:
      input.host.inspection.template.manifest.baseFingerprint,
    writableDiskBytes: appleVirtualizationPlaceDiskBytes({
      configuration: input.host.inspection.configuration,
    }),
    setup:
      input.setup && input.setup.plan.setupSections.length > 0
        ? appleVmSetupSnapshotKey({
            plan: input.setup.plan,
            ownerPrincipalRef: input.setup.ownerPrincipalRef,
            networkMode: input.plan.networkMode,
          })
        : undefined,
  })

const restoredSetupSnapshot = (input: {
  readonly host: AppleTaskPlaceHost
  readonly plan: AppleMachinePlan
  readonly setup: PlaceHostPreparation["setup"]
  readonly saved: AppleVirtualizationMachineSaveEntry
}) =>
  Effect.suspend(() => {
    const identity = setupSnapshotIdentity(input)
    return identity === undefined
      ? Effect.succeedNone
      : input.host.cache.ref(identity).pipe(
          Effect.flatMap((cacheRef) =>
            input.host.cache.peek(cacheRef).pipe(
              Effect.map(
                Option.map((snapshot) => ({
                  cacheRef,
                  createdAtEpochMs: snapshot.createdAtEpochMs,
                  harnessInstalls: input.saved.harnessInstalls,
                })),
              ),
            ),
          ),
          Effect.orElseSucceed(() => Option.none()),
        )
  })

type AppleMachineStart = {
  readonly host: AppleTaskPlaceHost
  readonly plan: AppleMachinePlan
  readonly place: PlaceHostPreparation["place"]
  readonly artifact: RuntimeExecutableResolvedTargetArtifact
  readonly workId: string
  readonly placeRef: string
  readonly leaseId: string
  readonly job?: {
    readonly reservationId: string
    readonly expiresAtEpochMs: number
  }
  readonly sharedDirectories: ReadonlyArray<AppleVirtualizationSharedDirectory>
  readonly saved: AppleVirtualizationMachineSaveEntry | undefined
  readonly owner?: { readonly taskId: string; readonly identity: string }
  readonly setup:
    | {
        readonly setup: PlaceHostPreparation["setup"]
        readonly deadlineEpochMs: number
      }
    | undefined
}

const appleTaskPlaceLease = (input: {
  readonly place: PlaceHostPreparation["place"]
  readonly workId: string
  readonly leaseId: string
  readonly expiresAtEpochMs?: number | undefined
}) =>
  input.place.generation > 0 &&
  input.place.fence > 0 &&
  input.workId.length > 0 &&
  input.place.bindingFingerprint.length > 0
    ? mintLease({
        leaseId: input.leaseId,
        expiresAtEpochMs:
          input.expiresAtEpochMs ?? APPLE_LEASE_WITHOUT_EXPIRY_EPOCH_MS,
      })
    : Effect.fail(
        placeError({
          code: "admission_refused",
          message: `Place ${input.place.placeId} names no live generation, fence and work, so no VM starts for it.`,
        }),
      )

export const makeAppleMachineExchange = (input: {
  readonly session: AppleVirtualizationBrokerSessionApi
  readonly bindings: AppleVirtualizationVmBindings
  readonly lease: Ref.Ref<AppleLease>
  readonly attestation: AppleVirtualizationHelperAttestationServiceApi
  readonly observeHelper: Effect.Effect<
    AppleVirtualizationHelperObservationBoundaryValue,
    Error
  >
  readonly guestPlatform: "linux" | "macos"
  readonly relaySocketPath: string
}) =>
  Effect.gen(function* () {
    const effectCrypto = yield* Crypto.Crypto
    const { session, bindings, attestation, observeHelper } = input
    const submit = (
      operation: AppleVirtualizationBrokerOperation,
      nonce?: string,
    ) =>
      session
        .submit(
          Effect.gen(function* () {
            const issuedAtEpochMs = yield* Clock.currentTimeMillis
            const lease = yield* Ref.get(input.lease)
            return yield* attestation.bindRequest({
              draft: {
                schemaVersion: VIRTUALIZATION_BROKER_REQUEST_SCHEMA_VERSION,
                protocolVersion: APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
                vmId: bindings.vmId,
                lease: { leaseId: lease.leaseId, epoch: lease.epoch },
                requestNonce: nonce ?? (yield* effectCrypto.randomUUIDv4),
                issuedAtEpochMs,
                expiresAtEpochMs: issuedAtEpochMs + 20_000,
                machine: bindings.machine,
                operation,
              },
              helperObservation: yield* observeHelper,
              lease,
              nowEpochMs: issuedAtEpochMs,
            })
          }),
        )
        .pipe(
          Effect.withSpan("AppleVirtualizationTaskPlace.broker", {
            attributes: { operation: operation._tag },
          }),
        )
    const accepted = (operation: AppleVirtualizationBrokerOperation) =>
      submit(operation).pipe(
        Effect.flatMap((response) =>
          response.result._tag === "accepted"
            ? Effect.succeed(response.result)
            : Effect.fail(refused(response.result.message)),
        ),
      )
    const execAction = (frame: Schema.Json) =>
      typeof frame === "object" &&
      frame !== null &&
      "action" in frame &&
      typeof frame.action === "string"
        ? frame.action
        : "fence"
    const answerOf = (frame: Schema.Json, answer: Schema.Json) => {
      const refusal = execServerRefusal(answer)
      return Option.isSome(refusal)
        ? Effect.fail(
            execRefusalAtCapacity(refusal.value)
              ? execAtCapacity(execAction(frame))
              : refused(execRefusalMessage(execAction(frame), refusal.value)),
          )
        : Effect.succeed(answer)
    }
    const exchangeThroughRelay = (
      frame: ExecServerFrame,
      expectResponse: boolean,
      preceding: ReadonlyArray<ExecServerFrame>,
    ) =>
      expectResponse
        ? exchangeExecServer(input.relaySocketPath, frame, preceding).pipe(
            Effect.flatMap((value) =>
              Schema.decodeUnknownEffect(Schema.Json)(value),
            ),
            Effect.mapError((cause) =>
              refused(
                `Exec server ${execAction(frame)} exchange failed: ${cause.message}`,
                cause,
              ),
            ),
            Effect.flatMap((answer) => answerOf(frame, answer)),
          )
        : Effect.succeed(null)
    const exchange = (
      frame: ExecServerFrame,
      expectResponse = true,
      preceding: ReadonlyArray<ExecServerFrame> = [],
    ) => exchangeThroughRelay(frame, expectResponse, preceding)
    const relayExchange = (frame: ExecServerFrame) =>
      exchangeExecServer(input.relaySocketPath, frame).pipe(
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(Schema.Json)(value),
        ),
        Effect.mapError((cause) =>
          refused(`Exec server relay exchange failed: ${cause.message}`, cause),
        ),
      )
    return { submit, accepted, exchange, relayExchange }
  })

const bootAppleMachine = (
  input: AppleMachineStart & {
    readonly cacheIdentity: ReturnType<typeof setupSnapshotIdentity>
    readonly cacheScope: Scope.Closeable
    readonly cached: Option.Option<AppleVirtualizationPackCacheHit>
  },
) =>
  Effect.gen(function* () {
    const observations = yield* AppleVirtualizationHelperObservationService
    const { configuration, report, template, helperObservation } =
      input.host.inspection
    const {
      plan,
      saved,
      placeRef,
      leaseId,
      cacheIdentity,
      cacheScope,
      cached,
    } = input
    const baseDisk = template.manifest.artifacts.baseDisk
    const templateDiskDigest =
      plan.writableDiskBytes === baseDisk.bytes
        ? baseDisk.sha256Digest
        : yield* appleGrownDiskDigest({
            baseDigest: baseDisk.sha256Digest,
            bytes: plan.writableDiskBytes,
            label: APPLE_OUTER_NAMES.grownDiskLabel,
          })
    const cachedDiskDigest = Option.isNone(cached)
      ? undefined
      : cached.value.diskBytes === plan.writableDiskBytes
        ? cached.value.diskStateDigest
        : yield* appleGrownDiskDigest({
            baseDigest: cached.value.diskStateDigest,
            bytes: plan.writableDiskBytes,
            label: APPLE_OUTER_NAMES.grownDiskLabel,
          })
    yield* Effect.annotateCurrentSpan(
      "start",
      saved !== undefined
        ? "memory"
        : Option.isSome(cached)
          ? "snapshot"
          : "template",
    )
    const lease = yield* Ref.make(
      yield* appleTaskPlaceLease({
        place: input.place,
        workId: input.workId,
        leaseId,
        expiresAtEpochMs: input.job?.expiresAtEpochMs,
      }),
    )
    const bindings: AppleVirtualizationVmBindings = {
      vmId: input.place.placeId,
      machine: {
        restoreImageDigest: template.manifest.artifacts.baseDisk.sha256Digest,
        hardwareModelDigest:
          template.platformArtifactDigests.hardwareModelDigest,
        auxiliaryStorageDigest:
          template.platformArtifactDigests.auxiliaryStorageDigest,
        machineIdentity: `machine:${placeRef}`,
        helperArtifactDigest:
          configuration.helperAttestationPolicy.expectedHelperArtifactDigest,
        runtimeArtifactDigest: plan.machineRuntimeDigest,
        diskGeneration: 1,
        diskStateDigest:
          saved !== undefined
            ? saved.diskStateDigest
            : (cachedDiskDigest ?? templateDiskDigest),
        restoreCompatibilityFingerprint:
          plan.disposition.restoreCompatibilityFingerprint,
        execServerChannel: {
          transport: "virtio_socket",
          channelIdentity: `exec-server-channel:${placeRef}`,
          contextId: APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
          port: APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
        },
        ...(plan.networkMode === "nat"
          ? { networkMode: plan.networkMode }
          : {}),
      },
    }
    const shared = makeAppleVirtualizationBrokerStartupConfiguration({
      sharedDirectories: input.sharedDirectories,
      attachedDisk: input.host.attachedDisk,
      configuration,
      template,
      vmId: bindings.vmId,
      lease: yield* Ref.get(lease),
      placeSize: plan.size,
      writableDiskBytes: plan.writableDiskBytes,
      hostMemoryBudgetBytes: report.capacity.hostBudget.memoryBytes,
    })
    const startup =
      plan.machineSaveRef === undefined
        ? shared
        : { ...shared, machineSaveScope: plan.machineSaveRef.slice(0, 16) }
    const parked = {
      schemaVersion: APPLE_PARKED_MACHINE_SCHEMA_VERSION,
      helperPath: configuration.helperPath,
      helperAttestationPolicy: configuration.helperAttestationPolicy,
      startup,
      bindings,
      lease: yield* Ref.get(lease),
    }
    yield* input.host.ledger.record(input.place.placeId, parked)
    const dialIn = input.host.dialIn
    const instanceKey =
      input.job?.reservationId ??
      (input.owner === undefined
        ? `vm:${placeRef}`
        : appleVmInstanceKey(input.owner))
    const dial = yield* dialIn.mint(instanceKey)
    const keptRunning = yield* Ref.make(false)
    yield* Effect.addFinalizer(() =>
      unlessKeptRunning(
        keptRunning,
        dialIn.end(dial.instanceId, "its VM ended"),
      ),
    )
    const relaySocketPath = dial.relaySocketPath
    const placesPath = yield* Path.Path
    const controlSocketPath = placesPath.join(
      placesPath.dirname(dial.notifySocketPath),
      placeDriverControlSocketName(dial.instanceId),
    )
    const launch: Types.Mutable<
      Parameters<typeof openAppleVirtualizationBrokerSession>[0]
    > = {
      helperPath: configuration.helperPath,
      controlSocketPath,
      startupConfiguration: {
        ...startup,
        execServerDial: {
          port: APPLE_VIRTUALIZATION_EXEC_SERVER_DIAL_PORT,
          instanceId: dial.instanceId,
          credential: dial.credential,
          handoverSocketPath: dial.handoverSocketPath,
          notifySocketPath: dial.notifySocketPath,
        },
      },
    }
    if (input.job) launch.networkCard = false
    if (template.manifest.guest.platform === "macos")
      launch.exchangeDeadline =
        APPLE_VIRTUALIZATION_MACOS_BROKER_EXCHANGE_DEADLINE
    const session = yield* openAppleVirtualizationBrokerSession(launch)
    if (session.helperProcessId !== undefined) {
      yield* dialIn.launched(dial.instanceId, session.helperProcessId)
      yield* input.host.ledger.record(input.place.placeId, {
        ...parked,
        helper: {
          processId: session.helperProcessId,
          controlSocketPath,
          instanceId: dial.instanceId,
          instanceKey,
          agentDigest: plan.execServer.sha256,
          ...(input.owner === undefined
            ? {}
            : {
                owner: input.owner.taskId,
                ownerIdentity: input.owner.identity,
              }),
        },
      })
    }
    const attestation = yield* AppleVirtualizationHelperAttestationService.pipe(
      Effect.provide(
        makeAppleVirtualizationHelperAttestationLayer(
          configuration.helperAttestationPolicy,
        ),
      ),
    )
    const observeHelper = yield* Effect.cachedWithTTL(
      observations.observe({ helperPath: configuration.helperPath }),
      configuration.helperAttestationPolicy.maximumObservationAgeMs / 2,
    )
    const place = yield* makeAppleVirtualizationVm({
      session,
      bindings,
      lease,
      helperObservation,
      observeHelper,
      attestation,
      ...(Option.isSome(cached) ? { packCacheRef: cached.value.cacheRef } : {}),
    })
    const release = yield* Effect.cached(
      Effect.uninterruptible(
        place.release.pipe(
          Effect.asVoid,
          Effect.catch((cause) =>
            session.exited.pipe(
              Effect.flatMap((exited) =>
                exited
                  ? Effect.logWarning(
                      "A VM whose broker exited has nothing left to release.",
                      cause.message,
                    )
                  : Effect.fail(cause),
              ),
            ),
          ),
          Effect.andThen(input.host.ledger.forget(input.place.placeId)),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(
                  `The VM of place ${input.place.placeId} was not released cleanly, so its record stays and Outer releases that VM when it next starts.`,
                  Cause.pretty(cause),
                ),
          ),
        ),
      ),
    )
    yield* Effect.addFinalizer(() => unlessKeptRunning(keptRunning, release))
    const { submit, accepted, exchange, relayExchange } =
      yield* makeAppleMachineExchange({
        session,
        bindings,
        lease,
        attestation,
        observeHelper,
        guestPlatform: template.manifest.guest.platform,
        relaySocketPath,
      })
    const allocate =
      saved === undefined
        ? place.allocate.pipe(
            Effect.ensuring(Scope.close(cacheScope, Exit.void)),
            Effect.asVoid,
          )
        : place
            .accepted({
              _tag: "allocate",
              packCacheRef: saved.cacheRef,
              restoreMachine: true,
            })
            .pipe(Effect.asVoid)
    yield* allocate.pipe(
      Effect.mapError((error) =>
        error.code === "capacity_exhausted" && error.retryable
          ? noAppleVmRoom(error.message)
          : failed(error),
      ),
    )
    const prepare = submit({ _tag: "prepare_place", placeRef })
    let prepared = yield* prepare
    for (
      let waited = 0;
      waited < FULL_HOST_RETRIES &&
      prepared.result._tag === "refused" &&
      prepared.result.code === "capacity_exhausted" &&
      prepared.result.retryable;
      waited += 1
    ) {
      yield* Effect.sleep(FULL_HOST_RETRY)
      prepared = yield* prepare
    }
    if (prepared.result._tag !== "accepted")
      return yield* Effect.fail(
        saved !== undefined &&
          prepared.result._tag === "refused" &&
          prepared.result.code === "machine_restore_failed" &&
          prepared.result.retryable
          ? new AppleMachineRestoreLocked({
              message: prepared.result.message,
            })
          : prepared.result._tag === "refused" &&
              prepared.result.code === "capacity_exhausted" &&
              prepared.result.retryable
            ? noAppleVmRoom(prepared.result.message)
            : refused(prepared.result.message),
      )
    const fence = yield* dialIn.connected(dial.instanceId)
    const machine = {
      bindings,
      startup,
      place,
      release,
      submit,
      accepted,
      exchange,
      relaySocketPath,
      relayExchange,
      brokerAlive: session.exited.pipe(Effect.map((exited) => !exited)),
      networkCard: session.networkCard,
      keepRunning: Ref.set(keptRunning, true),
    }
    const contact = yield* fenceAppleMachine({
      machine,
      fence,
      placeRef,
      reseed: saved !== undefined,
      pinned: plan.execServer,
      guestPlatform: template.manifest.guest.platform,
    })
    const execFeatures = appleExecFeaturesOfContact({
      label: template.manifest,
      runsPinned: contact.runsPinned,
    })
    yield* requireAppleExecProcessDeadline(execFeatures)
    if (input.setup !== undefined) {
      const setup = yield* makeApplePlacePreparation({
        setup: input.setup.setup,
        plan: input.setup.setup?.plan,
        launchId: placeRef,
        coldBoot: saved === undefined,
        fromTemplate: saved === undefined,
        execScripts: execFeatures.execScripts === EXEC_SCRIPT_CAPABILITY,
        deadlineEpochMs: input.setup.deadlineEpochMs,
        execServer: {
          fence,
          exchangeScript: (request: ExecScriptRequest) => exchange(request),
          exchangeEgress: (request: ExecEgressRequest) => exchange(request),
          attachScript: (request) => attachThroughAppleRelay(machine)(request),
        },
        onSnapshot:
          saved === undefined
            ? Effect.succeed(cached)
            : restoredSetupSnapshot({
                host: input.host,
                plan,
                setup: input.setup.setup,
                saved,
              }),
        installRuntime: Effect.void,
        capture: (harnessInstalls) =>
          cacheIdentity === undefined ||
          plan.writableDiskBytes !==
            appleVirtualizationPlaceDiskBytes({ configuration })
            ? Effect.succeedNone
            : captureAppleGuestRuntimePackCache({
                cache: input.host.cache,
                identity: cacheIdentity,
                runtimeExecutable: input.artifact.manifest,
                measureDisk: place.sample.pipe(
                  Effect.map((sample) => sample.writableDiskAllocatedBytes),
                ),
                exportDisk: (stagingRef, publishedRef) =>
                  accepted({
                    _tag: "export_pack_cache",
                    placeRef,
                    packCacheRef: stagingRef,
                  }).pipe(
                    Effect.andThen(
                      awaitAppleVirtualizationSeal(
                        accepted({
                          _tag: "seal_pack_cache",
                          packCacheRef: stagingRef,
                          publishedRef,
                        }),
                      ),
                    ),
                    Effect.map((sealed) => sealed.packCacheDisk),
                  ),
                epoch: fence.epoch,
                harnessInstalls,
              }).pipe(
                Effect.catchTag("AppleVirtualizationPackCacheError", (error) =>
                  Effect.logWarning(
                    "VM setup succeeded but its snapshot was not saved.",
                    error.message,
                  ).pipe(Effect.as(Option.none())),
                ),
              ),
        startTaskEgress: undefined,
        taskEgressEnvironment: [],
        runBoot: saved === undefined,
      })
      yield* setup
    }
    return {
      ...machine,
      placeRef,
      processRef: placeRef,
      dialInstanceId: dial?.instanceId,
      fence,
      contact,
      execFeatures,
      diskRuntime: input.artifact.manifest,
    }
  })

const endKeptAppleMachine = (
  host: AppleTaskPlaceHost,
  kept: { readonly file: string; readonly value: AppleParkedMachineRecord },
  reason: string,
) =>
  Effect.gen(function* () {
    const observations = yield* AppleVirtualizationHelperObservationService
    yield* Effect.logInfo(
      `A VM kept running while the Gateway was away is ended: ${reason}`,
      { helperProcessId: kept.value.helper?.processId ?? null },
    )
    yield* Effect.scoped(
      openRecordedParkedMachine({
        openSession: openAppleVirtualizationBrokerSession,
        observations,
      })(kept.value).pipe(
        Effect.flatMap((machine) =>
          machine.recover.pipe(Effect.andThen(machine.release)),
        ),
      ),
    ).pipe(Effect.ignore)
    yield* host.ledger.remove(kept.file)
  })

const resumeAppleMachine = (
  input: AppleMachineStart & {
    readonly owner: { readonly taskId: string; readonly identity: string }
  },
) =>
  Effect.gen(function* () {
    const dialIn = input.host.dialIn
    const kept = (yield* input.host.ledger.drain.pipe(
      Effect.orElseSucceed(() => []),
    )).find(
      ({ value }) =>
        value.helper?.owner === input.owner.taskId &&
        value.helper.ownerIdentity === input.owner.identity,
    )
    const helper = kept?.value.helper
    if (kept === undefined || helper === undefined) return undefined
    const record = kept.value
    const resumed = yield* dialIn
      .resume(helper.instanceKey)
      .pipe(Effect.orElseSucceed(() => null))
    if (resumed === null) return undefined
    if (
      canonicalJson(record.startup.sharedDirectories ?? []) !==
      canonicalJson(input.sharedDirectories)
    ) {
      yield* dialIn.end(resumed.instanceId, "its Task shares other folders now")
      yield* endKeptAppleMachine(
        input.host,
        kept,
        "its Task now shares other folders with it, so a new VM starts.",
      )
      return undefined
    }
    const opened = yield* reattachWithRecordedLease({
      vmId: record.bindings.vmId,
      lease: record.lease,
      pendingLease: record.pendingLease,
      open: (reattach) =>
        openAppleVirtualizationBrokerSession({
          helperPath: record.helperPath,
          startupConfiguration: record.startup,
          controlSocketPath: helper.controlSocketPath,
          reattach,
        }),
    }).pipe(Effect.option)
    if (Option.isNone(opened)) {
      yield* dialIn.end(resumed.instanceId, "its VM's helper has ended")
      yield* input.host.ledger.remove(kept.file)
      yield* Effect.logInfo(
        "The helper of a VM kept while the Gateway was away has ended, so a new VM starts.",
      )
      return undefined
    }
    const session = opened.value.session
    const observations = yield* AppleVirtualizationHelperObservationService
    const bindings = record.bindings
    const lease = yield* Ref.make(opened.value.lease)
    const placeRef = `task-place:${bindings.vmId}:g${input.place.generation}`
    yield* input.host.ledger.record(bindings.vmId, {
      ...Struct.omit(record, ["pendingLease"]),
      lease: opened.value.lease,
      helper: { ...helper, instanceId: resumed.instanceId },
    })
    const keptRunning = yield* Ref.make(false)
    yield* Effect.addFinalizer(() =>
      unlessKeptRunning(
        keptRunning,
        dialIn.end(resumed.instanceId, "its VM ended"),
      ),
    )
    const attestation = yield* AppleVirtualizationHelperAttestationService.pipe(
      Effect.provide(
        makeAppleVirtualizationHelperAttestationLayer(
          record.helperAttestationPolicy,
        ),
      ),
    )
    const observeHelper = yield* Effect.cachedWithTTL(
      observations.observe({ helperPath: record.helperPath }),
      record.helperAttestationPolicy.maximumObservationAgeMs / 2,
    )
    const place = yield* makeAppleVirtualizationVm({
      session,
      bindings,
      lease,
      helperObservation: yield* observeHelper,
      observeHelper,
      attestation,
    })
    const release = yield* Effect.cached(
      Effect.uninterruptible(
        place.release.pipe(
          Effect.asVoid,
          Effect.andThen(input.host.ledger.forget(bindings.vmId)),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(
                  `The VM of place ${bindings.vmId} was not released cleanly, so its record stays and Outer releases that VM when it next starts.`,
                  Cause.pretty(cause),
                ),
          ),
        ),
      ),
    )
    yield* Effect.addFinalizer(() => unlessKeptRunning(keptRunning, release))
    const { submit, accepted, exchange, relayExchange } =
      yield* makeAppleMachineExchange({
        session,
        bindings,
        lease,
        attestation,
        observeHelper,
        guestPlatform: input.host.inspection.template.manifest.guest.platform,
        relaySocketPath: resumed.relaySocketPath,
      })
    const machine = {
      bindings,
      startup: record.startup,
      place,
      release,
      submit,
      accepted,
      exchange,
      relaySocketPath: resumed.relaySocketPath,
      relayExchange,
      brokerAlive: session.exited.pipe(Effect.map((exited) => !exited)),
      networkCard: session.networkCard,
      keepRunning: Ref.set(keptRunning, true),
    }
    const booted = helper.agentDigest ?? input.plan.execServer.sha256
    const contact = yield* fenceAppleMachine({
      machine,
      fence: resumed.fence,
      placeRef,
      reseed: false,
      pinned: { ...input.plan.execServer, sha256: booted },
      guestPlatform: input.host.inspection.template.manifest.guest.platform,
    })
    if (booted !== input.plan.execServer.sha256)
      yield* Effect.logInfo(
        "The VM kept through an update keeps serving with the exec server it booted with; it starts this build's when it next boots.",
        {
          placeId: input.place.placeId,
          execServerDigest: booted,
          thisBuildExecServerDigest: input.plan.execServer.sha256,
        },
      )
    const execFeatures = appleExecFeaturesOfContact({
      label: input.host.inspection.template.manifest,
      runsPinned: contact.runsPinned,
    })
    yield* requireAppleExecProcessDeadline(execFeatures)
    yield* Effect.logInfo(
      "A Task took back the VM that kept running while the Gateway was away, with its work.",
      {
        placeId: input.place.placeId,
        helperProcessId: helper.processId,
        instanceId: resumed.instanceId,
      },
    )
    return {
      ...machine,
      placeRef,
      processRef: input.placeRef,
      dialInstanceId: resumed.instanceId,
      fence: resumed.fence,
      contact,
      execFeatures,
      diskRuntime: input.artifact.manifest,
    }
  })

const startAppleMachine = (input: AppleMachineStart) =>
  Effect.gen(function* () {
    const cacheIdentity = setupSnapshotIdentity({
      host: input.host,
      plan: input.plan,
      setup: input.setup?.setup,
    })
    const cacheScope = yield* Scope.fork(yield* Effect.scope)
    const resolveCached =
      cacheIdentity === undefined || input.saved !== undefined
        ? Effect.succeed(Option.none<AppleVirtualizationPackCacheHit>())
        : input.host.cache
            .resolve(cacheIdentity)
            .pipe(Scope.provide(cacheScope))
    const boot = (cached: Option.Option<AppleVirtualizationPackCacheHit>) =>
      bootAppleMachine({ ...input, cacheIdentity, cacheScope, cached })
    const setup = input.setup?.setup
    if (
      setup === undefined ||
      cacheIdentity?.setup === undefined ||
      input.saved !== undefined
    )
      return yield* boot(yield* resolveCached)
    if (setup.snapshotMissing !== undefined) {
      const cached = yield* resolveCached
      if (Option.isSome(cached)) return yield* boot(cached)
      yield* setup.snapshotMissing
    }
    const started = yield* setup.joinBuild(
      yield* input.host.cache.ref(cacheIdentity),
      Effect.gen(function* () {
        const cached = yield* resolveCached
        if (Option.isSome(cached)) return { cached, machine: undefined }
        return { cached, machine: yield* boot(cached) }
      }).pipe(Effect.mapError(failed)),
    )
    return started.machine ?? (yield* boot(started.cached))
  }).pipe(Effect.withSpan("AppleVirtualizationTaskPlace.startMachine"))

export type AppleMachine = Effect.Success<ReturnType<typeof startAppleMachine>>

export const fenceAppleMachine = <E>(input: {
  readonly machine: { readonly exchange: ExecExchange<E> }
  readonly fence: ExecFenceMetadata
  readonly placeRef: string
  readonly reseed: boolean
  readonly pinned: RuntimeExecutableResolvedTargetArtifact["execServer"]
  readonly guestPlatform: "linux" | "macos"
  readonly installs?: true
}) =>
  Effect.gen(function* () {
    const { exchange } = input.machine
    const admitted = yield* requireExecResponseEpoch(
      input.fence,
      yield* exchange(
        {
          protocol: EXEC_COMMAND_PROTOCOL_VERSION,
          commandId: `admit:${input.placeRef}:${String(input.fence.epoch)}`,
          action: "admit",
          leaseId: input.fence.leaseId,
          epoch: input.fence.epoch,
          hostTimeUnixMs: yield* Clock.currentTimeMillis,
        },
        true,
        input.installs === true ? [input.fence] : [],
      ),
    )
    if (input.reseed)
      yield* reseedAppleGuestEntropy({
        fence: input.fence,
        commandId: `entropy:${input.placeRef}:${String(input.fence.epoch)}`,
        exchange,
        guestPlatform: input.guestPlatform,
      })
    return admitted.execServerDigest === input.pinned.sha256
      ? ({ runsPinned: true, start: {} } satisfies ExecServerContact)
      : yield* Effect.fail(
          refused(
            `This VM runs exec server ${admitted.execServerDigest ?? "of no stated build"} instead of ${input.pinned.sha256} from its read-only Outer disk, so it was not used.`,
          ),
        )
  })

export type AppleVmTask = Omit<
  PlaceHostPreparation,
  "content" | "preparationEgress" | "setup"
>

export type ApplePreparedVm = {
  readonly prepared: PlaceDriverPrepared
  readonly endpoint: PlaceDriverEndpoint
  readonly alive: Effect.Effect<boolean>
  readonly close: Effect.Effect<void>
  readonly keepRunning: Effect.Effect<void>
  readonly share: (joining: {
    readonly taskId: string
    readonly workspace: PlaceAttemptWorkspace
    readonly guestPackCopies?: PlaceHostPreparation["guestPackCopies"]
  }) => Effect.Effect<{ readonly shareId: string }, PlaceError>
  readonly unshare: (shareId: string) => Effect.Effect<void>
  readonly sample: Effect.Effect<PlaceResourceSample, PlaceError>
  readonly copying: ExecTaskPlaceCopying
  readonly initialFiles: ExecTaskPlaceCopying | undefined
  readonly egressPortsHeld: Set<number> | undefined
}

export const applePlaceOf = (
  vm: ApplePreparedVm,
  task: PlaceHostPreparation,
  leaving?: Effect.Effect<void>,
) =>
  makeEndpointTaskPlace({
    preparation: task.preparation,
    place: task.place,
    artifact: task.artifact,
    runtimeAdmission: task.runtimeAdmission,
    workspace: task.workspace,
    content: task.content,
    preparationEgress: task.preparationEgress,
    prepared: vm.prepared,
    egressPortsHeld: vm.egressPortsHeld,
    reask: vm.alive.pipe(
      Effect.map(
        (alive): ExecEndpointAnswer =>
          alive
            ? { kind: "endpoint", endpoint: vm.endpoint }
            : { kind: "gone" },
      ),
    ),
    alive: vm.alive,
    gone: APPLE_VM_GONE,
    close: vm.close,
    share: vm.share,
    unshare: vm.unshare,
    sample: vm.sample,
    copying: vm.copying,
    initialFiles: vm.initialFiles,
    runtimeUpload: true,
    leaving,
  })

export const APPLE_VM_GONE =
  "This Task's VM is gone: its Apple Virtualization helper stopped."

export const takeAppleMachine = (input: {
  readonly host: AppleTaskPlaceHost
  readonly plan: AppleMachinePlan
  readonly machine: AppleMachine
  readonly task: AppleVmTask
  readonly preparedWorkspace: PlaceAttemptWorkspace
  readonly sharedMounts: Array<AppleFolderMount>
  readonly shareDevices: AppleShareDevices
  readonly attachBootShares: Effect.Effect<void, PlaceError>
  readonly placeStart: PlaceStart | undefined
  readonly saveMemory: boolean
  readonly spareRuntime?: ExecHandedOverRuntime
  readonly joined?: AppleMachineJoin
}): Effect.Effect<ApplePreparedVm, PlaceError, AppleTaskPlaceServices> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const services = (yield* Effect.context<
      FileSystem.FileSystem | Path.Path | Crypto.Crypto
    >()).pipe(Context.pick(FileSystem.FileSystem, Path.Path, Crypto.Crypto))
    const { template } = input.host.inspection
    const { plan, machine, task, preparedWorkspace } = input
    const { bindings, place, exchange, fence } = machine
    const { placeRef } = machine
    const joined = input.joined
    const processRef = joined?.processRef ?? machine.processRef
    const shares = joined?.shares ?? {
      devices: input.shareDevices,
      mounts: input.sharedMounts,
      gate: yield* Semaphore.make(1),
      owners: new Map<string, Set<string>>(),
      mountsOf: new Map<string, ReadonlyArray<AppleFolderMount>>(),
      evictions: new Map<string, Effect.Effect<void>>(),
      waits: new Map<string, string>(),
      changed: Effect.void,
      tasksOf: new Map<string, string>(),
      restored: new Set<string>(),
      record: Effect.void,
    }
    const preparation = task.preparation
    const processExchange = (request: ExecProcessRequest) =>
      exchange(request).pipe(
        Effect.flatMap((response) =>
          requireExecProcessResponse(request, response),
        ),
        Effect.mapError((cause) =>
          refused(
            `Exec server process ${request.action} failed for ${request.processId}: ${failed(cause).message}`,
            cause,
          ),
        ),
      )
    const artifactDigest = task.artifact.manifest.identity.sha256
    const runtimeProcess = {
      processId: processRef,
      artifactDigest,
    }
    const copyGuestPacks = (
      copies: PlaceHostPreparation["guestPackCopies"],
      stage: string,
    ) =>
      copies === undefined || copies.length === 0
        ? Effect.void
        : template.manifest.guest.platform !== "macos"
          ? Effect.fail(
              refused(
                "Only a macOS VM takes copies of the host's runtime packs.",
              ),
            )
          : copyAppleGuestPacks({
              copies,
              fence,
              processIdPrefix: `${processRef}:guest-pack:${stage}`,
              runtimeRoot: APPLE_MACOS_GUEST_EXEC_RUNTIME_ROOT,
              exchange: (frame) => exchange(frame),
              attach: (request) => attachThroughAppleRelay(machine)(request),
            }).pipe(
              Effect.asVoid,
              Effect.provideService(FileSystem.FileSystem, fs),
            )
    yield* joined === undefined
      ? copyGuestPacks(task.guestPackCopies, "prepare")
      : shares.gate.withPermits(1)(
          copyGuestPacks(task.guestPackCopies, "prepare"),
        )
    const prepareRuntime = (runtime: {
      readonly process: typeof runtimeProcess
      readonly installedArtifact: RuntimeExecutableTargetArtifact | undefined
      readonly startExecEgress: Effect.Effect<void, Error> | undefined
      readonly installOnly?: true
    }) =>
      Effect.gen(function* () {
        const bootstrap = yield* makeAppleRuntimeBootstrap({
          artifact: task.artifact,
          admission: task.runtimeAdmission,
          process: runtime.process,
          identity: runtime.process.processId,
          expiresAt: new Date(preparation.expiresAtEpochMs).toISOString(),
          fence,
          installedArtifact: runtime.installedArtifact,
          exchange: processExchange,
          templateExecProcessDeadline: machine.execFeatures.execProcessDeadline,
          templateExecProcessInstallChunk:
            machine.execFeatures.execProcessInstallChunk,
          startExecEgress: runtime.startExecEgress,
          installOnly: runtime.installOnly,
          guestPlatform: template.manifest.guest.platform,
        })
        let installation = yield* bootstrap(0)
        while (!installation.ready)
          installation = yield* bootstrap(installation.offset)
      })
    let saving: Effect.Effect<void> = Effect.void
    if (
      plan.machineIdentity !== undefined &&
      plan.machineSaveRef !== undefined &&
      input.placeStart?.restored === false &&
      input.saveMemory &&
      machine.contact.runsPinned
    ) {
      yield* prepareRuntime({
        process: { ...runtimeProcess, processId: `${placeRef}:install` },
        installedArtifact: machine.diskRuntime,
        startExecEgress: undefined,
        installOnly: true,
      }).pipe(Effect.withSpan("AppleVirtualizationTaskPlace.installRuntime"))
      saving = yield* saveMachine({
        cache: input.host.cache,
        identity: plan.machineIdentity,
        publishedRef: plan.machineSaveRef,
        placeRef,
        fence,
        exchange,
        accepted: machine.accepted,
        diskAllocatedBytes: place.sample.pipe(
          Effect.map((sample) => sample.writableDiskAllocatedBytes),
        ),
        scope: yield* Effect.scope,
        maximumStoredBytes:
          template.manifest.guest.platform === "macos"
            ? 2 * (plan.size.memoryBytes + plan.writableDiskBytes)
            : undefined,
        harnessInstalls: yield* readAppleVmHarnessInstalls({
          execServer: {
            fence,
            exchangeScript: (frame) => exchange(frame),
            exchangeEgress: (frame) => exchange(frame),
            attachScript: (request) =>
              attachThroughAppleRelay(machine)(request),
          },
          processId: `${placeRef}:harness-installs:save`,
          deadlineEpochMs: preparation.expiresAtEpochMs,
        }).pipe(
          Effect.map((recorded) => recorded?.installs ?? []),
          Effect.orElseSucceed(() => []),
        ),
      })
    }
    yield* input.attachBootShares.pipe(
      Effect.withSpan("AppleVirtualizationTaskPlace.attachBootShares"),
    )
    const shareGate = shares.gate
    const firstCopied = yield* awaitingFirstVmCopy
    const freeShareDevice = () => {
      for (
        let device = 1;
        device <= APPLE_VIRTUALIZATION_SPARE_SHARE_DEVICES;
        device += 1
      )
        if ((shares.devices[device] ?? []).length === 0) return device
      return undefined
    }
    const attachDevice = (
      device: number,
      directories: ReadonlyArray<AppleVirtualizationSharedDirectory>,
    ) =>
      Effect.gen(function* () {
        yield* machine.accepted({
          _tag: "attach_shares",
          placeRef,
          shareDevice: device,
          sharedDirectories: [...directories],
        })
        const devices = [...shares.devices]
        while (devices.length <= device) devices.push([])
        devices[device] = directories
        shares.devices = devices
      })
    const addOwner = (
      directory: Pick<
        AppleVirtualizationSharedDirectory,
        "hostPath" | "readOnly"
      >,
      owner: string,
    ) => {
      const key = appleShareOwnerKey(directory)
      const owners = shares.owners.get(key) ?? new Set<string>()
      owners.add(owner)
      shares.owners.set(key, owners)
      shares.tasksOf.set(owner, task.place.taskId)
    }
    const takeOverRestored = (owner: string) => {
      const earlier = [...shares.restored].filter(
        (restored) => shares.tasksOf.get(restored) === task.place.taskId,
      )
      for (const restored of earlier) {
        for (const owners of shares.owners.values())
          if (owners.delete(restored)) owners.add(owner)
        shares.restored.delete(restored)
        shares.tasksOf.delete(restored)
      }
      if (earlier.length > 0) shares.tasksOf.set(owner, task.place.taskId)
      return earlier.length > 0
    }
    const evict = (owner: string) =>
      shares.evictions.get(owner) ??
      (shares.restored.has(owner)
        ? releaseHeld(owner).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning(
                    "A share kept for a Task from before the Gateway restarted could not be released from the VM.",
                    { placeRef, owner, cause: Cause.pretty(cause) },
                  ),
            ),
          )
        : Effect.void)
    const holdersOf = (owners: Iterable<string>) => [
      ...new Set(
        [...owners].flatMap((owner) => {
          const slot = shares.tasksOf.get(owner)
          return slot === undefined || slot === task.place.taskId
            ? []
            : [slot.split(PLACE_SLOT_SEPARATOR)[0] ?? slot]
        }),
      ),
    ]
    const shareOnce = (input_: {
      readonly owner: string
      readonly workspace: PlaceAttemptWorkspace
      readonly guestPackCopies: PlaceHostPreparation["guestPackCopies"]
    }) =>
      shareGate.withPermits(1)(
        Effect.gen(function* () {
          yield* copyGuestPacks(input_.guestPackCopies, "join")
          if (takeOverRestored(input_.owner)) yield* shares.record
          const own = appleFolderMounts(input_.workspace)
          const mine = yield* appleFolderShares(own, task.instanceFolder)
          const guestPlatform = template.manifest.guest.platform
          const held = shares.devices.flat()
          const reused: Array<AppleVirtualizationSharedDirectory> = []
          const inside: Array<AppleVirtualizationSharedDirectory> = []
          const fresh: Array<AppleVirtualizationSharedDirectory> = []
          const conflicting = new Set<string>()
          let overlaps = false
          const conflictWith = (shared: AppleVirtualizationSharedDirectory) => {
            for (const owner of shares.owners.get(appleShareOwnerKey(shared)) ??
              [])
              if (owner !== input_.owner) conflicting.add(owner)
          }
          for (const directory of mine) {
            const covering = held.find((shared) =>
              shareCovers(shared, directory),
            )
            if (covering !== undefined) {
              if (covering.hostPath === directory.hostPath)
                reused.push(covering)
              else inside.push(covering)
              continue
            }
            const same = held.find(
              (shared) => shared.hostPath === directory.hostPath,
            )
            if (same !== undefined) {
              fresh.push(directory)
              continue
            }
            const parent = held.find((shared) =>
              directory.hostPath.startsWith(`${shared.hostPath}/`),
            )
            if (parent !== undefined) {
              if (guestPlatform === "macos") {
                overlaps = true
                conflictWith(parent)
              } else {
                fresh.push(directory)
              }
              continue
            }
            const covered = held.filter((shared) =>
              shared.hostPath.startsWith(`${directory.hostPath}/`),
            )
            if (covered.length === 0) {
              fresh.push(directory)
              continue
            }
            if (
              guestPlatform === "macos" &&
              directory.readOnly &&
              covered.some((shared) => !shared.readOnly)
            ) {
              overlaps = true
              for (const shared of covered)
                if (!shared.readOnly) conflictWith(shared)
              continue
            }
            fresh.push(directory)
          }
          if (overlaps) {
            for (const owner of conflicting) yield* evict(owner)
            return {
              blocked:
                "a folder this Task shares with the VM overlaps one another Task in it still uses",
              requested: mine,
              holders: holdersOf(conflicting),
            }
          }
          const device = fresh.length > 0 ? freeShareDevice() : 0
          if (device === undefined) {
            const fewest = shares.devices
              .map((directories, device) => ({
                device,
                owners: new Set(
                  directories.flatMap((directory) => [
                    ...(shares.owners.get(appleShareOwnerKey(directory)) ?? []),
                  ]),
                ),
              }))
              .filter(({ device, owners }) => device > 0 && owners.size > 0)
              .toSorted(
                (left, right) => left.owners.size - right.owners.size,
              )[0]
            for (const owner of fewest?.owners ?? []) yield* evict(owner)
            return {
              blocked: "every share device of this VM is in use",
              requested: mine,
              holders: holdersOf(fewest?.owners ?? []),
            }
          }
          if (fresh.length > 0) yield* attachDevice(device, fresh)
          for (const directory of [...reused, ...inside, ...fresh])
            addOwner(directory, input_.owner)
          shares.mountsOf.set(input_.owner, own)
          yield* shares.record
          if (fresh.length > 0)
            yield* mountAppleShares({
              guestPlatform: template.manifest.guest.platform,
              shareDevices: shares.devices,
              fence,
              exchange,
              attach: (request) => attachThroughAppleRelay(machine)(request),
            })
          return { blocked: null, requested: mine, holders: [] }
        }),
      )
    const shareFolders = (input_: {
      readonly owner: string
      readonly workspace: PlaceAttemptWorkspace
      readonly guestPackCopies: PlaceHostPreparation["guestPackCopies"]
      readonly waits: boolean
    }) =>
      Effect.gen(function* () {
        const waitKey = task.place.taskId
        const deadline =
          (yield* Clock.currentTimeMillis) + Duration.toMillis(SHARE_WAIT)
        let outcome = yield* shareOnce(input_)
        if (outcome.blocked === null) {
          shares.waits.delete(waitKey)
          return
        }
        yield* Effect.logInfo("A Task's Folders wait for a share in its VM.", {
          placeRef,
          owner: input_.owner,
          reason: outcome.blocked,
          holders: outcome.holders,
          requested: outcome.requested.map(sharedPathOf),
          held: shares.devices.map((directories) =>
            directories.map(sharedPathOf),
          ),
        })
        if (!input_.waits)
          yield* Effect.fail(
            refused(
              `This Task cannot share its Folders with the VM: ${outcome.blocked}${heldBy(outcome.holders)}.`,
            ),
          )
        if (task.holdsWhileShared === true) {
          const statement = shareWaitStatement(outcome.blocked, outcome.holders)
          shares.waits.set(waitKey, statement)
          yield* Effect.fail(
            placeError({
              code: "provider_unavailable",
              retryable: true,
              message: statement,
            }),
          )
        }
        yield* Effect.gen(function* () {
          while (outcome.blocked !== null) {
            if ((yield* Clock.currentTimeMillis) >= deadline)
              yield* Effect.fail(
                refused(
                  `This Task could not share its Folders with the VM within 10 minutes: ${outcome.blocked}${heldBy(outcome.holders)}.`,
                ),
              )
            shares.waits.set(
              waitKey,
              shareWaitStatement(outcome.blocked, outcome.holders),
            )
            yield* Effect.sleep(SHARE_RETRY)
            outcome = yield* shareOnce(input_)
          }
        }).pipe(
          Effect.ensuring(Effect.sync(() => shares.waits.delete(waitKey))),
        )
      }).pipe(Effect.provide(services), Effect.mapError(failed))
    const releaseHeld = (owner: string) =>
      Effect.gen(function* () {
        const held = shares.mountsOf.delete(owner)
        const restored = shares.restored.delete(owner)
        if (!held && !restored) return
        for (const owners of shares.owners.values()) owners.delete(owner)
        shares.tasksOf.delete(owner)
        let freedDevices = 0
        let relink = false
        for (let device = shares.devices.length - 1; device >= 1; device -= 1) {
          const directories = shares.devices[device] ?? []
          if (directories.length === 0) continue
          const unused = directories.every(
            (directory) =>
              (shares.owners.get(appleShareOwnerKey(directory))?.size ?? 0) ===
              0,
          )
          if (!unused) continue
          const unmounted = yield* unmountAppleShareDevice({
            guestPlatform: template.manifest.guest.platform,
            device,
            directories,
            fence,
            exchange,
            attach: (request) => attachThroughAppleRelay(machine)(request),
          }).pipe(Effect.result)
          if (Result.isFailure(unmounted)) {
            yield* Effect.logWarning(
              "A share device no Task needs stays attached to the VM, since the VM could not unmount it; it is tried again when the next Task leaves.",
              { placeRef, device, message: unmounted.failure.message },
            )
            relink = true
            continue
          }
          const released = yield* machine
            .accepted({
              _tag: "release_shares",
              placeRef,
              shareDevice: device,
            })
            .pipe(Effect.result)
          if (Result.isFailure(released)) {
            yield* Effect.logInfo(
              "A Task's share device stays attached to the VM, since its broker cannot release it.",
              { placeRef, device, message: released.failure.message },
            )
            relink = true
            continue
          }
          shares.devices = shares.devices.map((held, index) =>
            index === device ? [] : held,
          )
          for (const directory of directories)
            shares.owners.delete(appleShareOwnerKey(directory))
          freedDevices += 1
        }
        if (freedDevices > 0 || relink)
          yield* mountAppleShares({
            guestPlatform: template.manifest.guest.platform,
            shareDevices: shares.devices,
            fence,
            exchange,
            attach: (request) => attachThroughAppleRelay(machine)(request),
          })
        yield* shares.record
        if (freedDevices > 0) {
          yield* shares.changed
        }
      }).pipe(Effect.provide(services))
    const releaseShares = (owner: string) =>
      shareGate
        .withPermits(1)(releaseHeld(owner))
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(
                  "A Task's shares could not all be released from the VM.",
                  { placeRef, owner, cause: Cause.pretty(cause) },
                ),
          ),
        )
    const unshare = (shareId: string) =>
      joined !== undefined && shareId === processRef
        ? releaseShares(processRef).pipe(Effect.ensuring(joined.left))
        : releaseShares(shareId)
    const mountBootShares = Effect.gen(function* () {
      const required = yield* appleFolderShares(
        appleFolderMounts(preparedWorkspace),
        preparation.disposableJob ? undefined : task.instanceFolder,
      )
      if (
        required.some(
          (directory) =>
            !shares.devices
              .flat()
              .some((admitted) => shareCovers(admitted, directory)),
        )
      )
        return yield* Effect.fail(
          refused(
            "Folder bindings changed after VM boot; a new place is required.",
          ),
        )
      return yield* mountAppleShares({
        guestPlatform: template.manifest.guest.platform,
        shareDevices: shares.devices,
        fence,
        exchange,
        attach: (request) => attachThroughAppleRelay(machine)(request),
      })
    }).pipe(Effect.provide(services), Effect.mapError(failed))
    if (joined !== undefined)
      yield* shareFolders({
        owner: processRef,
        workspace: preparedWorkspace,
        guestPackCopies: undefined,
        waits: true,
      }).pipe(Effect.onError(() => joined.left))
    yield* (
      joined === undefined
        ? mountBootShares
        : shares.gate.withPermits(1)(mountBootShares)
    ).pipe(
      Effect.onError(() =>
        joined === undefined ? Effect.void : unshare(processRef),
      ),
    )
    const endpoint = {
      path: machine.relaySocketPath,
      link: "local" as const,
    }
    const prepared: Types.Mutable<Omit<PlaceDriverPrepared, "shareId">> = {
      recoveryHandle: {
        kind: APPLE_TASK_PLACE_KIND,
        taskId: preparation.taskId,
        identity: preparation.identity,
        placeId: bindings.vmId,
      },
      value: {
        providerId: appleVirtualizationIdentityFor(
          template.manifest.guest.platform,
        ).providerId,
        machineIdentity: bindings.machine.machineIdentity,
      },
      environmentDigest: plan.environmentDigest,
      processId: processRef,
      target: {
        endpoint,
        fence,
        workspaceBase: EXEC_WORKSPACE_ROOT_BASE,
        maxFrameBytes: APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES,
        guestPlatform: template.manifest.guest.platform,
        ...(input.spareRuntime === undefined
          ? {}
          : { runtimeHandOff: input.spareRuntime }),
      },
      ...(preparation.disposableJob
        ? { disposableJob: preparation.disposableJob.reservationId }
        : { sharedHostFolder: task.instanceFolder }),
    }
    if (input.placeStart !== undefined) prepared.placeStart = input.placeStart
    if (machine.dialInstanceId !== undefined)
      prepared.instanceId = machine.dialInstanceId
    if (machine.networkCard !== undefined)
      prepared.networkCard = machine.networkCard
    const vm: ApplePreparedVm = {
      prepared:
        joined === undefined ? prepared : { ...prepared, shareId: processRef },
      endpoint,
      alive: machine.brokerAlive,
      close:
        joined !== undefined
          ? unshare(processRef)
          : Effect.suspend(() => saving).pipe(Effect.andThen(machine.release)),
      keepRunning: machine.keepRunning,
      share: ({ taskId, workspace, guestPackCopies }) =>
        shareFolders({
          owner: `with:${taskId}`,
          workspace,
          guestPackCopies,
          waits: false,
        }).pipe(Effect.as({ shareId: `with:${taskId}` })),
      unshare,
      sample: place.sample.pipe(
        Effect.flatMap((sample) =>
          Clock.currentTimeMillis.pipe(
            Effect.map(
              (at): PlaceResourceSample => ({
                processId: null,
                rssBytes: 0,
                cpuTimeMs: 0,
                processCount: sample.execServerChannelConnected ? 1 : 0,
                openFileCount: null,
                sampledAt: new Date(at).toISOString(),
              }),
            ),
          ),
        ),
        Effect.mapError(failed),
      ),
      copying: (copy) =>
        shareGate
          .withPermits(1)(whileVmCopying(copy))
          .pipe(Effect.ensuring(firstCopied)),
      initialFiles:
        joined === undefined ? undefined : shares.gate.withPermits(1),
      egressPortsHeld: joined?.egressPorts,
    }
    return vm
  }).pipe(Effect.mapError(failed))

const applePlaceStart = (
  start: PlaceStart | undefined,
  contact: ExecServerContact,
): PlaceStart | undefined => {
  return start === undefined && Object.keys(contact.start).length === 0
    ? undefined
    : { ...(start ?? { restored: false }), ...contact.start }
}

export type AppleTaskInput = Omit<PlaceHostPreparation, "content">

export function prepareAppleTaskPlace(
  input: AppleTaskInput & AppleTaskPlaceHost,
): Effect.Effect<ApplePreparedVm, PlaceError, AppleTaskPlaceServices> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope
    yield* requireAppleTemplateExecEgress({
      egress: input.preparationEgress ?? input.setup?.setupEgress,
      templateExecEgress: appleExecFeaturesBeforeContact(
        input.inspection.template.manifest,
      ).execEgress,
    })
    const preparedWorkspace = yield* Schema.decodeUnknownEffect(
      PlaceAttemptWorkspaceSchema,
    )(input.workspace)
    const preparation = input.preparation
    const plan = yield* planAppleMachine({
      host: input,
      profileFingerprint: input.binding.profileFingerprint,
      preparation,
      setupPlan: input.setup?.plan,
      artifact: input.artifact,
      guestPackCopyDigests: input.guestPackCopies?.map(
        (copy) => copy.copyDigest,
      ),
    })
    const placeRef = `task-place:${input.place.placeId}:g${input.place.generation}`
    const leaseId =
      plan.machineSaveRef === undefined
        ? `exec-lease:${(yield* digestJson(input.place)).slice(7)}`
        : `exec-lease:${plan.machineSaveRef}`
    const sharedMounts: Array<AppleFolderMount> = [
      ...appleFolderMounts(preparedWorkspace),
    ]
    const sharedDirectories = yield* appleFolderShares(
      sharedMounts,
      preparation.disposableJob ? undefined : input.instanceFolder,
    )
    if (
      preparation.disposableJob &&
      (sharedDirectories.length !== 0 ||
        plan.networkMode !== "none" ||
        input.setup !== undefined ||
        input.preparationEgress !== undefined ||
        input.guestPackCopies !== undefined)
    )
      return yield* refused("A disposable job needs a private, offline VM.")
    const start = (saved: AppleVirtualizationMachineSaveEntry | undefined) =>
      startAppleMachine({
        host: input,
        plan,
        place: input.place,
        artifact: input.artifact,
        workId: preparation.taskId,
        placeRef,
        leaseId,
        sharedDirectories,
        saved,
        ...(preparation.disposableJob
          ? {
              job: {
                reservationId: preparation.disposableJob.reservationId,
                expiresAtEpochMs: preparation.expiresAtEpochMs,
              },
            }
          : {
              owner: {
                taskId: preparation.taskId,
                identity: preparation.identity,
              },
            }),
        setup: {
          setup: input.setup,
          deadlineEpochMs: preparation.expiresAtEpochMs,
        },
      })
    const owner = {
      taskId: preparation.taskId,
      identity: preparation.identity,
    }
    const resumeScope = yield* Scope.fork(scope)
    const taken = preparation.disposableJob
      ? undefined
      : yield* resumeAppleMachine({
          host: input,
          plan,
          place: input.place,
          artifact: input.artifact,
          workId: preparation.taskId,
          placeRef,
          leaseId,
          sharedDirectories,
          saved: undefined,
          owner,
          setup: undefined,
        }).pipe(
          Scope.provide(resumeScope),
          Effect.catch((error) =>
            Scope.close(resumeScope, Exit.void).pipe(
              Effect.andThen(
                Effect.logWarning(
                  "The VM kept while the Gateway was away could not be taken back, so a new VM starts.",
                  failed(error).message,
                ),
              ),
              Effect.as(undefined),
            ),
          ),
        )
    if (taken !== undefined)
      return yield* takeAppleMachine({
        host: input,
        plan,
        machine: taken,
        task: input,
        preparedWorkspace,
        sharedMounts,
        shareDevices: [sharedDirectories],
        attachBootShares: Effect.void,
        saveMemory: false,
        placeStart: applePlaceStart({ restored: true }, taken.contact),
      })
    const holdScope = yield* Scope.fork(scope)
    const saved =
      plan.machineIdentity === undefined
        ? { _tag: "none" as const }
        : yield* input.cache.resolveMachine(plan.machineIdentity).pipe(
            Scope.provide(holdScope),
            Effect.catch((error) =>
              Effect.succeed({
                _tag: "unusable" as const,
                message: error.message,
              }),
            ),
          )
    const restoreScope = yield* Scope.fork(scope)
    const restored =
      saved._tag !== "saved"
        ? undefined
        : yield* start(saved.entry).pipe(
            Scope.provide(restoreScope),
            Effect.map((machine) => ({
              machine,
              failure: undefined,
              keptSave: false,
            })),
            Effect.catch((error) => {
              if (
                error instanceof PlaceError &&
                error.code === "resource_exhausted"
              )
                return Scope.close(restoreScope, Exit.void).pipe(
                  Effect.andThen(Scope.close(holdScope, Exit.void)),
                  Effect.andThen(Effect.fail(error)),
                )
              const locked = error instanceof AppleMachineRestoreLocked
              return Scope.close(restoreScope, Exit.void).pipe(
                Effect.andThen(
                  locked
                    ? Effect.void
                    : input.cache.discard(saved.entry.cacheRef),
                ),
                Effect.ignore,
                Effect.andThen(
                  Effect.logWarning(
                    locked
                      ? "This Mac is locked, so the VM could not restore its saved memory; it boots and the saved memory is kept."
                      : "The VM did not restore from its saved memory, so it boots instead.",
                    failed(error).message,
                  ),
                ),
                Effect.as({
                  machine: undefined,
                  failure: locked
                    ? APPLE_LOCKED_RESTORE_STATEMENT
                    : `The VM did not restore from the memory saved for its place, so it booted instead: ${failed(error).message}`,
                  keptSave: locked,
                }),
              )
            }),
          )
    yield* Scope.close(holdScope, Exit.void)
    const restoreFailure =
      saved._tag === "unusable"
        ? `The memory saved for this place could not be used, so the VM booted instead: ${saved.message}`
        : restored?.failure
    const machine =
      restored?.machine ??
      (yield* Effect.gen(function* () {
        const cold = yield* Scope.fork(scope)
        return yield* start(undefined).pipe(
          Scope.provide(cold),
          Effect.onError(() => Scope.close(cold, Exit.void)),
        )
      }))
    yield* requireAppleTemplateExecEgress({
      egress: input.preparationEgress ?? input.setup?.setupEgress,
      templateExecEgress: machine.execFeatures.execEgress,
    })
    return yield* takeAppleMachine({
      host: input,
      plan,
      machine,
      task: input,
      preparedWorkspace,
      sharedMounts,
      shareDevices: [sharedDirectories],
      attachBootShares:
        plan.machineIdentity === undefined
          ? Effect.void
          : machine
              .accepted({ _tag: "attach_shares", placeRef })
              .pipe(Effect.asVoid, Effect.mapError(failed)),
      saveMemory: restored?.keptSave !== true,
      placeStart: applePlaceStart(
        plan.machineIdentity === undefined
          ? undefined
          : restored?.machine !== undefined
            ? { restored: true }
            : restoreFailure === undefined
              ? { restored: false }
              : { restored: false, restoreFailure },
        machine.contact,
      ),
    })
  }).pipe(Effect.mapError(failed))
}

type AppleSpareFill = {
  readonly runtime: ExecHandedOverRuntime | undefined
}

const appleVmCopies = { running: 0, awaitingFirst: 0 }

const awaitingFirstVmCopy = Effect.gen(function* () {
  const awaiting = { pending: true }
  appleVmCopies.awaitingFirst += 1
  const copied = Effect.sync(() => {
    if (!awaiting.pending) return
    awaiting.pending = false
    appleVmCopies.awaitingFirst -= 1
  })
  yield* Effect.addFinalizer(() => copied)
  yield* copied.pipe(Effect.delay("2 minutes"), Effect.forkScoped)
  return copied
})

const whileVmCopying = <A, E, R>(copy: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      appleVmCopies.running += 1
    }),
    () => copy,
    () =>
      Effect.sync(() => {
        appleVmCopies.running -= 1
      }),
  )

const vmCopiesWaiting = () =>
  appleVmCopies.running > 0 || appleVmCopies.awaitingFirst > 0

const untilNoVmCopies = Effect.gen(function* () {
  while (vmCopiesWaiting()) yield* Effect.sleep("250 millis")
})

const untilVmCopyStarts = Effect.gen(function* () {
  while (!vmCopiesWaiting()) yield* Effect.sleep("250 millis")
})

const whileNoVmCopies = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    while (true) {
      yield* untilNoVmCopies
      const finished = yield* Effect.raceFirst(
        read.pipe(Effect.map(Option.some)),
        untilVmCopyStarts.pipe(Effect.as(Option.none<A>())),
      )
      if (Option.isSome(finished)) return finished.value
    }
  })

const prewarmAppleSpare = (input: {
  readonly machine: AppleMachine
  readonly spaceId: string
  readonly prewarm: PlaceSparePrewarm
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const folders = (yield* Effect.forEach(input.prewarm.folders, (folder) =>
        whileNoVmCopies(folder.contents).pipe(
          Effect.map((read) =>
            read === null
              ? []
              : [
                  {
                    folderId: folder.folderId,
                    contents: read.contents,
                    workingBytes: read.workingBytes,
                  },
                ],
          ),
        ),
      )).flat()
      const transfer = yield* makeExecWorkspaceTransfer({
        fence: input.machine.fence,
        workspaceBase: EXEC_WORKSPACE_ROOT_BASE,
        maxFrameBytes: APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES,
        exchange: (request) =>
          input.machine
            .exchange(request)
            .pipe(
              Effect.flatMap((response) =>
                requireExecWorkspaceResponse(request, response),
              ),
            ),
      }).pipe(Effect.provide(streamingHashLayer))
      return yield* transfer
        .keep(placeContentsStore(input.spaceId), folders, {
          content: input.prewarm.content.readChunk,
          pause: untilNoVmCopies,
        })
        .pipe(Effect.ensuring(transfer.close))
    }),
  )

const fillAppleSpare = (input: {
  readonly spare: PlaceHostSparePreparation & AppleTaskPlaceHost
  readonly machine: AppleMachine
  readonly placeRef: string
}) =>
  Effect.gen(function* () {
    const { template } = input.spare.inspection
    const { machine, placeRef } = input
    const guestPlatform = template.manifest.guest.platform
    const admission = input.spare.runtimeAdmission
    const runtime =
      admission === undefined
        ? undefined
        : yield* startExecSpareRuntime({
            fence: machine.fence,
            runtime: {
              processId: `${placeRef}:spare-runtime`,
              artifactDigest: input.spare.artifact.manifest.identity.sha256,
            },
            admission,
            launchExpiresAt: new Date(
              input.spare.preparation.expiresAtEpochMs,
            ).toISOString(),
            launch: execRuntimeGuestLaunch(guestPlatform),
            spawnTimeoutMs: (timeoutMs) =>
              appleGuestSpawnTimeoutForTemplate({
                timeoutMs,
                templateExecProcessDeadline:
                  machine.execFeatures.execProcessDeadline,
              }),
            exchange: (request: ExecProcessRequest) =>
              machine
                .exchange(request)
                .pipe(
                  Effect.flatMap((response) =>
                    requireExecProcessResponse(request, response),
                  ),
                ),
          })
    const filled: AppleSpareFill = { runtime }
    return filled
  }).pipe(
    Effect.mapError(failed),
    Effect.withSpan("AppleVirtualizationTaskPlace.fillSpare"),
  )

export type AppleSpareVm = {
  readonly claim: (
    task: AppleTaskInput,
  ) => Effect.Effect<ApplePreparedVm | null, PlaceError, Scope.Scope>
  readonly prewarm: (
    given: PlaceSparePrewarm,
  ) => Effect.Effect<PlaceSparePrewarmed | null, PlaceError>
  readonly target: PlaceDriverExecTarget
}

export function spareAppleTaskPlace(
  input: PlaceHostSparePreparation & AppleTaskPlaceHost,
): Effect.Effect<AppleSpareVm | null, PlaceError, AppleTaskPlaceServices> {
  return Effect.gen(function* () {
    const effectCrypto = yield* Crypto.Crypto
    const services =
      yield* Effect.context<Exclude<AppleTaskPlaceServices, Scope.Scope>>()
    const plan = yield* planAppleMachine({
      host: input,
      profileFingerprint: input.binding.profileFingerprint,
      preparation: input.preparation,
      setupPlan: input.setupPlan,
      artifact: input.artifact,
      guestPackCopyDigests: input.guestPackCopyDigests,
    })
    const machineIdentity = plan.machineIdentity
    if (machineIdentity === undefined || plan.machineSaveRef === undefined)
      return null
    const holdScope = yield* Scope.fork(yield* Effect.scope)
    const saved = yield* input.cache
      .resolveMachine(machineIdentity, {
        awaitSavingMs: APPLE_SPARE_AWAIT_SAVING_MS,
      })
      .pipe(
        Scope.provide(holdScope),
        Effect.orElseSucceed(() => ({ _tag: "none" as const })),
      )
    if (saved._tag !== "saved") {
      yield* Scope.close(holdScope, Exit.void)
      return null
    }
    const spareId = yield* effectCrypto.randomUUIDv4
    const place: PlaceHostPreparation["place"] = {
      schemaVersion: TASK_PLACE_SCHEMA_VERSION,
      placeId: `spare-place:${spareId}`,
      taskId: `spare:${spareId}`,
      generation: 1,
      fence: 1,
      workspaceIsolationOwner: "place_owned",
      providerId: input.binding.provider.providerId,
      profileId: input.binding.profileId,
      bindingFingerprint: yield* digestJson({ spare: spareId }),
    }
    const placeRef = `task-place:${place.placeId}:g${place.generation}`
    const machine = yield* startAppleMachine({
      host: input,
      plan,
      place,
      artifact: input.artifact,
      workId: place.taskId,
      placeRef,
      leaseId: `exec-lease:${plan.machineSaveRef}`,
      sharedDirectories: [],
      saved: saved.entry,
      setup: undefined,
    }).pipe(
      Effect.ensuring(Scope.close(holdScope, Exit.void)),
      Effect.catch((error) =>
        error instanceof AppleMachineRestoreLocked
          ? Effect.logInfo(
              "This Mac is locked, so no spare VM is restored from saved memory until it is unlocked.",
              error.message,
            ).pipe(Effect.as(null))
          : Effect.fail(error),
      ),
    )
    if (machine === null) return null
    const filled = yield* fillAppleSpare({
      spare: input,
      machine,
      placeRef,
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "This spare VM did not start its runtime ahead of a claim, so the Task that claims it starts the runtime itself.",
          cause.message,
        ).pipe(Effect.as<AppleSpareFill>({ runtime: undefined })),
      ),
    )
    const spareScope = yield* Effect.scope
    const claimed = yield* Ref.make(false)
    const claimedOnce = yield* Ref.make(false)
    const machineUse = yield* Semaphore.make(1)
    const prewarming = yield* Ref.make<
      Fiber.Fiber<PlaceSparePrewarmed, unknown> | undefined
    >(undefined)
    const prewarm: AppleSpareVm["prewarm"] = (given) =>
      Effect.gen(function* () {
        const running = yield* machineUse.withPermits(1)(
          Effect.gen(function* () {
            if (yield* Ref.get(claimed)) return undefined
            const fiber = yield* prewarmAppleSpare({
              machine,
              spaceId: input.preparation.spaceId,
              prewarm: given,
            }).pipe(Effect.provide(services), Effect.forkIn(spareScope))
            yield* Ref.set(prewarming, fiber)
            return fiber
          }),
        )
        if (running === undefined) return null
        const ended = yield* Fiber.await(running)
        yield* Ref.update(prewarming, (current) =>
          current === running ? undefined : current,
        )
        if (Exit.isSuccess(ended)) return ended.value
        if (Cause.hasInterruptsOnly(ended.cause)) return null
        return yield* Effect.fail(failed(Cause.squash(ended.cause)))
      })
    const claim: AppleSpareVm["claim"] = (task) =>
      Effect.gen(function* () {
        const sending = yield* machineUse.withPermits(1)(
          Ref.set(claimed, true).pipe(
            Effect.andThen(Ref.getAndSet(prewarming, undefined)),
          ),
        )
        if (sending !== undefined) yield* Fiber.interrupt(sending)
        yield* requireAppleTemplateExecEgress({
          egress: task.preparationEgress ?? task.setup?.setupEgress,
          templateExecEgress: appleExecFeaturesBeforeContact(
            input.inspection.template.manifest,
          ).execEgress,
        })
        const taskPlan = yield* planAppleMachine({
          host: input,
          profileFingerprint: task.binding.profileFingerprint,
          preparation: task.preparation,
          setupPlan: task.setup?.plan,
          artifact: task.artifact,
          guestPackCopyDigests: task.guestPackCopies?.map(
            (copy) => copy.copyDigest,
          ),
        })
        if (
          canonicalJson(taskPlan.machineIdentity ?? null) !==
            canonicalJson(machineIdentity) ||
          (yield* Ref.getAndSet(claimedOnce, true))
        )
          return null
        const transferred = yield* machine.place
          .transferLease({
            recordPending: (next) =>
              input.ledger.read(place.placeId).pipe(
                Effect.flatMap((parked) =>
                  parked === null
                    ? Effect.void
                    : input.ledger.record(place.placeId, {
                        ...parked,
                        pendingLease: next,
                      }),
                ),
              ),
          })
          .pipe(Effect.mapError((error) => refused(error.message)))
        const parked = yield* input.ledger
          .read(place.placeId)
          .pipe(Effect.orElseSucceed(() => null))
        if (parked !== null)
          yield* input.ledger.record(place.placeId, {
            ...Struct.omit(parked, ["pendingLease"]),
            lease: transferred,
            ...(parked.helper === undefined
              ? {}
              : {
                  helper: {
                    ...parked.helper,
                    owner: task.preparation.taskId,
                    ownerIdentity: task.preparation.identity,
                  },
                }),
          })
        const preparedWorkspace = yield* Schema.decodeUnknownEffect(
          PlaceAttemptWorkspaceSchema,
        )(task.workspace)
        if (machine.dialInstanceId === undefined)
          return yield* Effect.fail(
            refused(
              "This spare VM did not dial in to Outer, so it cannot be handed to a Task.",
            ),
          )
        const fence = yield* input.dialIn.rotate(machine.dialInstanceId)
        const contact = yield* fenceAppleMachine({
          machine,
          fence,
          placeRef,
          installs: true,
          reseed: true,
          pinned: taskPlan.execServer,
          guestPlatform: input.inspection.template.manifest.guest.platform,
        })
        const claimedFeatures = appleExecFeaturesOfContact({
          label: input.inspection.template.manifest,
          runsPinned: contact.runsPinned,
        })
        yield* requireAppleExecProcessDeadline(claimedFeatures)
        yield* requireAppleTemplateExecEgress({
          egress: task.preparationEgress ?? task.setup?.setupEgress,
          templateExecEgress: claimedFeatures.execEgress,
        })
        const setup = yield* makeApplePlacePreparation({
          setup: task.setup,
          plan: task.setup?.plan,
          launchId: placeRef,
          coldBoot: false,
          fromTemplate: false,
          execScripts: claimedFeatures.execScripts === EXEC_SCRIPT_CAPABILITY,
          deadlineEpochMs: task.preparation.expiresAtEpochMs,
          execServer: {
            fence,
            exchangeScript: (request: ExecScriptRequest) =>
              machine.exchange(request),
            exchangeEgress: (request: ExecEgressRequest) =>
              machine.exchange(request),
            attachScript: (request) =>
              attachThroughAppleRelay(machine)(request),
          },
          onSnapshot: restoredSetupSnapshot({
            host: input,
            plan,
            setup: task.setup,
            saved: saved.entry,
          }),
          installRuntime: Effect.void,
          capture: () => Effect.succeedNone,
          startTaskEgress: undefined,
          taskEgressEnvironment: [],
          runBoot: false,
        })
        yield* setup
        const sharedMounts: Array<AppleFolderMount> = [
          ...appleFolderMounts(preparedWorkspace),
        ]
        const sharedDirectories = yield* appleFolderShares(
          sharedMounts,
          task.instanceFolder,
        )
        const heldDevices: AppleShareDevices = [[]]
        return yield* takeAppleMachine({
          host: input,
          plan,
          machine: {
            ...machine,
            fence,
            contact,
            execFeatures: claimedFeatures,
          },
          task,
          preparedWorkspace,
          sharedMounts,
          shareDevices:
            sharedDirectories.length === 0
              ? heldDevices
              : [...heldDevices, sharedDirectories],
          attachBootShares:
            sharedDirectories.length === 0
              ? Effect.void
              : machine
                  .accepted({
                    _tag: "attach_shares",
                    placeRef,
                    shareDevice: heldDevices.length,
                    sharedDirectories,
                  })
                  .pipe(Effect.asVoid, Effect.mapError(failed)),
          saveMemory: false,
          placeStart: applePlaceStart({ restored: true }, contact),
          spareRuntime: filled.runtime,
        })
      }).pipe(
        Effect.provide(services),
        Effect.withSpan("AppleVirtualizationTaskPlace.claimSpare"),
        Effect.mapError(failed),
      )
    const target: PlaceDriverExecTarget = {
      endpoint: { path: machine.relaySocketPath, link: "local" },
      fence: machine.fence,
      workspaceBase: EXEC_WORKSPACE_ROOT_BASE,
      maxFrameBytes: APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES,
      guestPlatform: input.inspection.template.manifest.guest.platform,
      ...(filled.runtime === undefined
        ? {}
        : { runtimeHandOff: filled.runtime }),
    }
    return { claim, prewarm, target }
  }).pipe(Effect.mapError(failed))
}
