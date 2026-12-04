import {
  EXEC_EGRESS_PROXY_PORT,
  EXEC_WORKSPACE_ROOT_BASE,
  makeVmSetupSectionLog,
  runExecScript,
  runVmSetupSections,
  withVmSetupEgress,
  writeVmSetupHarnessInstalls,
  type ExecEgressRequest,
  type ExecFenceMetadata,
  type ExecScriptRequest,
  type ExecServerFrame,
  type VmSetupExecServer,
} from "@outer/exec-server"
import {
  PlaceAttemptWorkspaceSchema,
  PlaceError,
  placeError,
  vmSetupPackageCacheProxy,
  type PlaceGuestPackCopy,
  type PlaceHostValidatorBinding,
  type PlaceHostPreparation,
  type PlaceStandingSpace,
  type PlaceDriverExecTarget,
  type PlaceStandingVm,
  type PlaceVmSetup,
  type VmSetupPlan,
} from "@outer/services/place"
import type { RuntimeExecutableResolvedTargetArtifact } from "@outer/services/runtime-executable"
import { TASK_PLACE_SCHEMA_VERSION } from "@outer/gate/contracts/place"
import { EXEC_COMMAND_PROTOCOL_VERSION } from "@outer/place-kernel/exec-server-host-protocol"
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  PubSub,
  Schema,
  Scope,
  Semaphore,
  Stream,
  Struct,
} from "effect"
import { ChildProcessSpawner } from "effect/process"
import * as Crypto from "@outer/utils/crypto"
import {
  APPLE_VIRTUALIZATION_MACOS_BROKER_EXCHANGE_DEADLINE,
  openAppleVirtualizationBrokerSession,
} from "#apple-virtualization/broker-client"
import type { AppleAttachedDisk } from "#apple-virtualization/attached-disk"
import {
  canonicalJson,
  digestJson,
  digestText,
} from "#apple-virtualization/digest"
import type { AppleVirtualizationIdentity } from "#apple-virtualization/driver"
import {
  APPLE_MACOS_GUEST_EXEC_RUNTIME_ROOT,
  copyAppleGuestPacks,
} from "#apple-virtualization/guest-pack-copies"
import {
  APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
  APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
} from "#apple-virtualization/guest-profiles"
import {
  AppleVirtualizationHelperAttestationService,
  makeAppleVirtualizationHelperAttestationLayer,
} from "#apple-virtualization/helper-attestation"
import { AppleVirtualizationHelperObservationService } from "#apple-virtualization/helper-observation"
import {
  type AppleVirtualizationNetworkMode,
  AppleVirtualizationNetworkModeSchema,
  AppleVirtualizationSharedDirectorySchema,
  appleVirtualizationLaunchNetworkMode,
  VIRTUALIZATION_GATEWAY_COMMITMENT_SCHEMA_VERSION,
} from "#apple-virtualization/helper-protocol"
import type { AppleVirtualizationHostInspection } from "#apple-virtualization/host-inspection"
import {
  appleExecFeaturesOfContact,
  requireAppleExecProcessDeadline,
  requireAppleTemplateExecEgress,
  appleExecFeaturesBeforeContact,
} from "#apple-virtualization/host-invocation"
import type { AppleVirtualizationPackCacheApi } from "#apple-virtualization/pack-cache"
import {
  APPLE_PARKED_MACHINE_SCHEMA_VERSION,
  AppleParkedMachineRecordSchema,
  openRecordedParkedMachine,
  type AppleParkedMachineLedger,
  type AppleParkedMachineRecord,
} from "#apple-virtualization/parked-ledger"
import {
  type AppleVirtualizationPlaceApi,
  makeAppleVirtualizationPlace,
} from "#apple-virtualization/place-lifecycle"
import {
  appleVirtualizationPlaceSize,
  makeAppleVirtualizationBrokerStartupConfiguration,
} from "#apple-virtualization/provider"
import {
  attachThroughAppleRelay,
  type AppleDialInHost,
  type AppleMachine,
  type AppleMachineShares,
  failed,
  fenceAppleMachine,
  makeAppleMachineExchange,
  planAppleMachine,
  refused,
  takeAppleMachine,
  type ApplePreparedVm,
  type AppleTaskInput,
} from "#apple-virtualization/task-place"

export type AppleSetupSectionsElsewhere = (input: {
  readonly target: PlaceDriverExecTarget
  readonly processIdPrefix: string
  readonly deadlineEpochMs: number
}) => Effect.Effect<
  { readonly harnessInstalls: VmSetupHarnessInstalls },
  PlaceError
>

type VmSetupHarnessInstalls = Parameters<
  typeof writeVmSetupHarnessInstalls
>[0]["installs"]

export type AppleVmSetup = PlaceVmSetup & {
  readonly sectionsElsewhere?: AppleSetupSectionsElsewhere
}

export type AppleStandingAttached = {
  readonly vm: ApplePreparedVm
  readonly leaving: Effect.Effect<void>
}
import { APPLE_VM_SETUP_SECTION_TIMEOUT_MS } from "#apple-virtualization/vm-setup"
import {
  APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES,
  APPLE_VIRTUALIZATION_EXEC_SERVER_DIAL_PORT,
} from "#apple-virtualization/helper-protocol"
import type { AppleFolderMount } from "#apple-virtualization/folder-shares"

export const APPLE_STANDING_VMS_PER_SPACE = 2

const STANDING_VM_SCHEMA_VERSION = "outer.apple-standing-vm.v1" as const
const STANDING_SETUP_SNAPSHOT_PREFIX = "standing-setup:"
const STANDING_BOOT_WAIT = Duration.minutes(5)
const STANDING_SETUP_LIFETIME_MS = 2 * 60 * 60_000
const STANDING_SHUTDOWN_GRACE = Duration.seconds(10)

const quiesceStandingMachine = <E>(input: {
  readonly place: AppleVirtualizationPlaceApi
  readonly exchange: (
    frame: ExecServerFrame,
  ) => Effect.Effect<Schema.Json | null, E>
  readonly placeRef: string
  readonly fence: ExecFenceMetadata
  readonly commandId: string
}) =>
  input
    .exchange({
      protocol: EXEC_COMMAND_PROTOCOL_VERSION,
      commandId: input.commandId,
      action: "quiesce",
      leaseId: input.fence.leaseId,
      epoch: input.fence.epoch,
    })
    .pipe(
      Effect.andThen(input.place.quiesce(input.placeRef)),
      Effect.timeout(STANDING_SHUTDOWN_GRACE),
      Effect.ignore,
    )
const STANDING_BOOT_CLEANUP_TIMEOUT_MS = 60_000
const STANDING_STARTING_STATEMENT =
  "this Space's macOS VM is starting; its Tasks start in it as soon as it is up, about 20 seconds after it starts"
const STANDING_DRAINING_STATEMENT =
  "this VM shuts down and its disk is deleted once the Tasks running in it finish, since the Space now keeps one VM; new Tasks go to its other VM"
const STANDING_MAKING_STATEMENT =
  "this Space's macOS VM is being made from this Mac's macOS image; its Tasks start in it as soon as it is up"
const STANDING_IMAGE_MOVED_STATEMENT =
  "This Space's macOS VM was made from a macOS image this Mac no longer has, so it cannot start. Choose Reset this VM to make it again from the current image."

const Sha256 = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))

const AppleStandingVmRecordSchema = Schema.Struct({
  schemaVersion: Schema.Literal(STANDING_VM_SCHEMA_VERSION),
  vmId: Schema.NonEmptyString,
  spaceId: Schema.NonEmptyString,
  spaceName: Schema.String,
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  placeId: Schema.NonEmptyString,
  workId: Schema.NonEmptyString,
  leaseId: Schema.NonEmptyString,
  epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  profileId: Schema.NonEmptyString,
  bindingFingerprint: Sha256,
  networkMode: AppleVirtualizationNetworkModeSchema,
  machine: Schema.Struct({
    restoreImageDigest: Sha256,
    hardwareModelDigest: Sha256,
    auxiliaryStorageDigest: Sha256,
    restoreCompatibilityFingerprint: Sha256,
    runtimeArtifactDigest: Sha256,
    diskStateDigest: Sha256,
    machineIdentity: Schema.NonEmptyString,
  }),
  createdAtEpochMs: Schema.Int,
  appliedPlanDigest: Schema.NullOr(Schema.String),
  kept: Schema.optional(AppleParkedMachineRecordSchema),
  keptShares: Schema.optional(
    Schema.Struct({
      devices: Schema.Array(
        Schema.Array(AppleVirtualizationSharedDirectorySchema),
      ),
      owners: Schema.Array(
        Schema.Tuple([Schema.String, Schema.Array(Schema.String)]),
      ),
      tasks: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    }),
  ),
})
type AppleStandingVmRecord = typeof AppleStandingVmRecordSchema.Type

const imageMovedFrom = (
  record: AppleStandingVmRecord,
  inspection: AppleVirtualizationHostInspection,
) =>
  inspection.template.manifest.artifacts.baseDisk.sha256Digest !==
    record.machine.restoreImageDigest ||
  inspection.template.platformArtifactDigests.hardwareModelDigest !==
    record.machine.hardwareModelDigest

const decodeRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AppleStandingVmRecordSchema),
  { onExcessProperty: "error" },
)

type RunningStandingVm = {
  readonly machine: AppleMachine
  readonly shares: AppleMachineShares
  readonly egressPorts: Set<number>
  readonly attachedDisk: AppleAttachedDisk
  readonly exited: Effect.Effect<boolean>
}

type StandingVm = {
  readonly vmId: string
  record: AppleStandingVmRecord
  state: PlaceStandingVm["state"]
  statement: string | undefined
  ready: Deferred.Deferred<RunningStandingVm, PlaceError>
  scope: Scope.Closeable | undefined
  running: RunningStandingVm | undefined
  tasks: number
  leaving: boolean
  draining: boolean
  drain: Deferred.Deferred<void>
  holdsSlot: boolean
  slotRefused: boolean
  needsReset: boolean
  readonly gate: Semaphore.Semaphore
}

type StandingSnapshot = {
  snapshotRef: string
  createdAtEpochMs: number
  incomplete?: true
}

export type AppleStandingHost = {
  readonly inspection: AppleVirtualizationHostInspection
  readonly ownerFingerprint: string
}

type StandingServices =
  | FileSystem.FileSystem
  | Path.Path
  | Crypto.Crypto
  | ChildProcessSpawner.ChildProcessSpawner
  | AppleVirtualizationHelperObservationService

const standingSnapshotRef = (vmKey: string, planDigest: string) =>
  `${STANDING_SETUP_SNAPSHOT_PREFIX}${vmKey}:${planDigest}`

const standingSnapshotParts = (snapshotRef: string) => {
  if (!snapshotRef.startsWith(STANDING_SETUP_SNAPSHOT_PREFIX)) return null
  const rest = snapshotRef.slice(STANDING_SETUP_SNAPSHOT_PREFIX.length)
  const split = rest.indexOf(":")
  return split <= 0
    ? null
    : { spaceKey: rest.slice(0, split), planDigest: rest.slice(split + 1) }
}

const quoted = (name: string) => `“${name}”`

export const appleStandingSlotsTakenStatement = (input: {
  readonly ownHolders: ReadonlyArray<string>
  readonly maximum: number
}) => {
  const own = input.ownHolders.slice(0, input.maximum)
  const others = input.maximum - own.length
  const spaces = [...new Set(own)]
  const vmsOf = (name: string) => own.filter((held) => held === name).length
  const ownWords =
    spaces.length === 1 && own.length > 1
      ? `the ${String(own.length)} VMs Outer runs for the Space ${spaces[0]}`
      : spaces
          .map((name) =>
            vmsOf(name) > 1
              ? `the ${String(vmsOf(name))} VMs Outer runs for the Space ${name}`
              : `the VM Outer runs for the Space ${name}`,
          )
          .join(" and ")
  const holders =
    others <= 0
      ? ownWords
      : own.length === 0
        ? others === 1
          ? "one in another app"
          : "both in another app"
        : `${ownWords}, and one in another app`
  const remedy =
    own.length === 0
      ? "Stop a macOS VM in that app to run this one."
      : others > 0
        ? "Stop the other app's macOS VM, or remove the macOS VM from the Space named here, to run this one."
        : spaces.length === 1
          ? "Set that Space to one VM, or remove the macOS VM from it, to run this one."
          : "Remove the macOS VM from one of those Spaces to run this one."
  return `This Mac already runs ${String(input.maximum)} macOS VMs, the most macOS allows: ${holders}. ${remedy}`
}

export const makeAppleStandingVms = (input: {
  readonly guest: AppleVirtualizationIdentity
  readonly dataRoot: string
  readonly host: (
    binding: PlaceHostValidatorBinding,
  ) => Effect.Effect<AppleStandingHost, PlaceError>
  readonly artifact: Effect.Effect<
    RuntimeExecutableResolvedTargetArtifact,
    PlaceError
  >
  readonly attachedDisk: (input: {
    readonly inspection: AppleVirtualizationHostInspection
    readonly artifact: RuntimeExecutableResolvedTargetArtifact
  }) => Effect.Effect<AppleAttachedDisk, PlaceError>
  readonly cache: (
    privateStateRoot: string,
  ) => Effect.Effect<AppleVirtualizationPackCacheApi, PlaceError>
  readonly ledger: AppleParkedMachineLedger
  readonly dialIn: AppleDialInHost
  readonly keeps?: Effect.Effect<boolean> | undefined
}) =>
  Effect.gen(function* () {
    const services = (yield* Effect.context<StandingServices>()).pipe(
      Context.pick(
        FileSystem.FileSystem,
        Path.Path,
        Crypto.Crypto,
        ChildProcessSpawner.ChildProcessSpawner,
        AppleVirtualizationHelperObservationService,
      ),
    )
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const crypto = yield* Crypto.Crypto
    const observations = yield* AppleVirtualizationHelperObservationService
    const ownerScope = yield* Effect.scope
    const root = path.join(
      input.dataRoot,
      "standing-vms",
      input.guest.parkedFolder,
    )
    const vms = new Map<string, StandingVm>()
    const lastVmOf = new Map<string, string>()
    const packsOf = new Map<string, ReadonlyArray<PlaceGuestPackCopy>>()
    let packCopies = 0
    let keeping = false
    const unlessKept = (step: Effect.Effect<void>) =>
      Effect.suspend(() => (keeping ? Effect.void : step))
    const reconcile = yield* Semaphore.make(1)
    const changed = yield* PubSub.sliding<void>(16)
    const announce = PubSub.publish(changed, undefined).pipe(Effect.asVoid)
    let binding: PlaceHostValidatorBinding | undefined
    let kept: ReadonlySet<string> | undefined
    const keepsSpace = (spaceId: string) =>
      kept === undefined || kept.has(spaceId)
    const bound = (seen: PlaceHostValidatorBinding) =>
      Effect.sync(() => {
        binding = seen
      })
    const hostNow = Effect.suspend(() =>
      binding === undefined
        ? Effect.fail(
            placeError({
              code: "provider_unavailable",
              retryable: true,
              message:
                "This Mac's macOS VM has not been inspected yet, so a Space's VM cannot start; it starts at the next check.",
            }),
          )
        : input.host(binding),
    )

    const recordFile = (vmId: string) => path.join(root, `${vmId}.json`)
    const writeRecord = (record: AppleStandingVmRecord) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 })
          const file = recordFile(record.vmId)
          const temporary = `${file}.${yield* crypto.randomUUIDv4}.pending`
          yield* Effect.addFinalizer(() =>
            fs.remove(temporary, { force: true }).pipe(Effect.ignore),
          )
          const handle = yield* fs.open(temporary, { flag: "wx", mode: 0o600 })
          yield* handle.writeAll(
            new TextEncoder().encode(canonicalJson(record)),
          )
          yield* handle.sync
          yield* fs.rename(temporary, file)
        }),
      ).pipe(
        Effect.mapError((cause) =>
          refused(
            `The record of this Space's macOS VM could not be written: ${cause.message}`,
            cause,
          ),
        ),
      )
    const forgetRecord = (vmId: string) =>
      fs.remove(recordFile(vmId), { force: true }).pipe(Effect.ignore)

    const liveOf = (record: AppleStandingVmRecord) =>
      Effect.gen(function* () {
        const gate = yield* Semaphore.make(1)
        return yield* Effect.sync(() => {
          const existing = vms.get(record.vmId)
          if (existing !== undefined) return existing
          const created: StandingVm = {
            vmId: record.vmId,
            record,
            state: "stopped",
            statement: undefined,
            ready: Deferred.makeUnsafe<RunningStandingVm, PlaceError>(),
            scope: undefined,
            running: undefined,
            tasks: 0,
            leaving: false,
            draining: false,
            drain: Deferred.makeUnsafe<void>(),
            holdsSlot: false,
            slotRefused: false,
            needsReset: false,
            gate,
          }
          vms.set(record.vmId, created)
          return created
        })
      })

    if (yield* fs.exists(root).pipe(Effect.orElseSucceed(() => false)))
      for (const name of yield* fs
        .readDirectory(root)
        .pipe(Effect.orElseSucceed(() => [])))
        if (name.endsWith(".json"))
          yield* fs.readFileString(path.join(root, name)).pipe(
            Effect.flatMap(decodeRecord),
            Effect.flatMap(liveOf),
            Effect.catch(() =>
              Effect.logWarning(
                "Apple Virtualization left aside a record of a Space's macOS VM it could not read.",
                { file: path.join(root, name) },
              ),
            ),
          )

    const spaceKeyOf = (spaceId: string) =>
      digestText(spaceId).pipe(Effect.map((digest) => digest.slice(7, 23)))
    const vmIdOf = (spaceId: string, index: number) =>
      spaceKeyOf(spaceId).pipe(
        Effect.map((key) => `${key}-${String(index + 1)}`),
      )

    const createRecord = (space: {
      readonly spaceId: string
      readonly spaceName: string
      readonly index: number
      readonly networkMode: AppleVirtualizationNetworkMode
      readonly host: AppleStandingHost
    }) =>
      Effect.gen(function* () {
        const { template, templateDiskDigest, report } = space.host.inspection
        const disposition = report.templates.find(
          (candidate) =>
            candidate._tag === "sealed" &&
            candidate.profileId === template.profile.profileId,
        )
        if (disposition?._tag !== "sealed")
          return yield* Effect.fail(
            refused(
              "This Mac's macOS VM image is not sealed, so a VM for this Space cannot be made yet.",
            ),
          )
        const vmId = yield* vmIdOf(space.spaceId, space.index)
        const placeId = `standing-vm:${vmId}`
        const workId = `standing-vm:${space.spaceId}`
        const nonce = (yield* crypto.randomUUIDv4).replaceAll("-", "")
        const record: AppleStandingVmRecord = {
          schemaVersion: STANDING_VM_SCHEMA_VERSION,
          vmId,
          spaceId: space.spaceId,
          spaceName: space.spaceName,
          index: space.index,
          placeId,
          workId,
          leaseId: `exec-lease:standing-vm:${vmId}:${nonce}`,
          epoch: 0,
          profileId: template.profile.profileId,
          bindingFingerprint: yield* digestJson({
            purpose: "outer.apple-standing-vm.v1",
            placeId,
            workId,
            nonce,
          }),
          networkMode: space.networkMode,
          machine: {
            restoreImageDigest:
              template.manifest.artifacts.baseDisk.sha256Digest,
            hardwareModelDigest:
              template.platformArtifactDigests.hardwareModelDigest,
            auxiliaryStorageDigest:
              template.platformArtifactDigests.auxiliaryStorageDigest,
            restoreCompatibilityFingerprint:
              disposition.restoreCompatibilityFingerprint,
            runtimeArtifactDigest: yield* digestJson({
              purpose: "outer.apple-standing-vm.runtime.v1",
              placeId,
              nonce,
            }),
            diskStateDigest: templateDiskDigest,
            machineIdentity: `machine:${placeId}`,
          },
          createdAtEpochMs: yield* Clock.currentTimeMillis,
          appliedPlanDigest: null,
        }
        yield* writeRecord(record)
        return record
      })

    const holdersOtherThan = (vmId: string) =>
      [...vms.values()]
        .filter((vm) => vm.vmId !== vmId && vm.holdsSlot)
        .map((vm) => quoted(vm.record.spaceName || vm.record.spaceId))

    const runningOf = (
      vm: StandingVm,
      machine: AppleMachine,
      attachedDisk: AppleAttachedDisk,
      exited: Effect.Effect<boolean>,
      keptShares?: AppleStandingVmRecord["keptShares"],
    ) =>
      Effect.gen(function* () {
        return {
          machine,
          shares: {
            devices:
              keptShares === undefined
                ? [[]]
                : keptShares.devices.map((directories) => [...directories]),
            mounts: [],
            gate: yield* Semaphore.make(1),
            owners: new Map<string, Set<string>>(
              keptShares?.owners.map(([hostPath, owners]) => [
                hostPath,
                new Set(owners),
              ]) ?? [],
            ),
            mountsOf: new Map<string, ReadonlyArray<AppleFolderMount>>(),
            evictions: new Map<string, Effect.Effect<void>>(),
            waits: new Map<string, string>(),
            changed: announce,
            tasksOf: new Map(keptShares?.tasks ?? []),
            restored: new Set(
              keptShares?.owners.flatMap(([, owners]) => owners) ?? [],
            ),
            record: keepShares(vm),
          },
          egressPorts: new Set([EXEC_EGRESS_PROXY_PORT]),
          attachedDisk,
          exited,
        } satisfies RunningStandingVm
      })

    const forgetKept = (vm: StandingVm) =>
      Effect.suspend(() => {
        vm.record = Struct.omit(vm.record, ["kept", "keptShares"])
        return writeRecord(vm.record)
      })

    const endKept = (vm: StandingVm, kept: AppleParkedMachineRecord) =>
      Effect.scoped(
        openRecordedParkedMachine({
          openSession: openAppleVirtualizationBrokerSession,
          observations,
        })(kept).pipe(
          Effect.flatMap((machine) =>
            machine.recover.pipe(Effect.andThen(machine.release)),
          ),
        ),
      ).pipe(Effect.ignore, Effect.andThen(forgetKept(vm)))

    const takeKept = (
      vm: StandingVm,
      scope: Scope.Closeable,
      host: AppleStandingHost,
      artifact: RuntimeExecutableResolvedTargetArtifact,
      attachedDisk: AppleAttachedDisk,
    ) =>
      Effect.gen(function* () {
        const kept = vm.record.kept
        const helper = kept?.helper
        const dialIn = input.dialIn
        if (kept === undefined || helper === undefined) return undefined
        const resumed = yield* dialIn
          .resume(helper.instanceKey)
          .pipe(Effect.orElseSucceed(() => null))
        const opened =
          resumed === null
            ? Option.none()
            : yield* openAppleVirtualizationBrokerSession({
                helperPath: kept.configuration.helperPath,
                startupConfiguration: kept.startup,
                controlSocketPath: helper.controlSocketPath,
                reattachDigest: helper.startupDigest,
                exchangeDeadline:
                  APPLE_VIRTUALIZATION_MACOS_BROKER_EXCHANGE_DEADLINE,
              }).pipe(Scope.provide(scope), Effect.option)
        if (resumed === null || Option.isNone(opened)) {
          if (resumed !== null)
            yield* dialIn.end(resumed.instanceId, "its VM's helper has ended")
          yield* endKept(vm, kept)
          yield* Effect.logInfo(
            "A Space's macOS VM kept while the Gateway was away could not be taken back, so it starts again.",
            { vmId: vm.vmId, helperProcessId: helper.processId },
          )
          return undefined
        }
        const session = opened.value
        yield* Scope.addFinalizer(
          scope,
          unlessKept(dialIn.end(resumed.instanceId, "its VM ended")),
        )
        const bindings = kept.bindings
        const placeRef = `task-place:${vm.record.placeId}:g1`
        const attestation =
          yield* AppleVirtualizationHelperAttestationService.pipe(
            Effect.provide(
              makeAppleVirtualizationHelperAttestationLayer(
                kept.configuration.helperAttestationPolicy,
              ),
            ),
          )
        const observeHelper = yield* Effect.cachedWithTTL(
          observations.observe({ helperPath: kept.configuration.helperPath }),
          kept.configuration.helperAttestationPolicy.maximumObservationAgeMs /
            2,
        )
        const place = yield* makeAppleVirtualizationPlace({
          session,
          bindings,
          helperObservation: yield* observeHelper,
          observeHelper,
          attestation,
        })
        yield* Scope.addFinalizer(
          scope,
          unlessKept(
            place.release.pipe(
              Effect.ignore,
              Effect.andThen(forgetKept(vm).pipe(Effect.ignore)),
            ),
          ),
        )
        const exchanges = yield* makeAppleMachineExchange({
          session,
          bindings,
          attestation,
          observeHelper,
          guestPlatform: "macos",
          relaySocketPath: resumed.relaySocketPath,
        })
        const booted = helper.execServerDigest ?? artifact.execServer.sha256
        const contact = yield* fenceAppleMachine({
          machine: exchanges,
          fence: resumed.fence,
          placeRef,
          reseed: false,
          pinned: { ...artifact.execServer, sha256: booted },
          guestPlatform: "macos",
        })
        const execFeatures = appleExecFeaturesOfContact({
          label: host.inspection.template.manifest,
          runsPinned: contact.runsPinned,
        })
        yield* requireAppleExecProcessDeadline(execFeatures)
        yield* Scope.addFinalizer(
          scope,
          unlessKept(
            quiesceStandingMachine({
              place,
              exchange: exchanges.exchange,
              placeRef,
              fence: resumed.fence,
              commandId: `${placeRef}:quiesce:${String(vm.record.epoch)}:${resumed.instanceId}`,
            }),
          ),
        )
        vm.record = {
          ...vm.record,
          kept: {
            ...kept,
            helper: { ...helper, instanceId: resumed.instanceId },
          },
        }
        yield* writeRecord(vm.record)
        vm.holdsSlot = true
        yield* Effect.logInfo(
          "A Space's macOS VM that kept running while the Gateway was away is taken back, with its work.",
          {
            vmId: vm.vmId,
            helperProcessId: helper.processId,
            instanceId: resumed.instanceId,
            ...(booted === artifact.execServer.sha256
              ? {}
              : { execServerDigest: booted }),
          },
        )
        const machine: AppleMachine = {
          bindings,
          startup: kept.startup,
          place,
          release: place.release.pipe(Effect.asVoid, Effect.ignore),
          submit: exchanges.submit,
          accepted: exchanges.accepted,
          exchange: exchanges.exchange,
          relaySocketPath: resumed.relaySocketPath,
          brokerAlive: session.exited.pipe(Effect.map((exited) => !exited)),
          networkCard: session.networkCard,
          keepRunning: Effect.void,
          relayExchange: exchanges.relayExchange,
          placeRef,
          processRef: placeRef,
          dialInstanceId: resumed.instanceId,
          fence: resumed.fence,
          contact,
          execFeatures,
          diskRuntime: artifact.manifest,
        }
        return yield* runningOf(
          vm,
          machine,
          attachedDisk,
          session.exited,
          vm.record.keptShares,
        )
      })

    const keepShares = (vm: StandingVm) =>
      Effect.suspend(() => {
        const running = vm.running
        if (running === undefined || vm.record.kept === undefined)
          return Effect.void
        vm.record = {
          ...vm.record,
          keptShares: {
            devices: running.shares.devices,
            owners: [...running.shares.owners].map(
              ([hostPath, owners]) => [hostPath, [...owners]] as const,
            ),
            tasks: [...running.shares.tasksOf],
          },
        }
        return writeRecord(vm.record)
      }).pipe(Effect.ignore)

    const bootIn = (vm: StandingVm, scope: Scope.Closeable) =>
      Effect.gen(function* () {
        const host = yield* hostNow
        const { configuration, report, template, helperObservation } =
          host.inspection
        const record = vm.record
        if (imageMovedFrom(record, host.inspection))
          return yield* Effect.fail(refused(STANDING_IMAGE_MOVED_STATEMENT))
        const artifact = yield* input.artifact
        const attachedDisk = yield* input.attachedDisk({
          inspection: host.inspection,
          artifact,
        })
        const taken = yield* takeKept(vm, scope, host, artifact, attachedDisk)
        if (taken !== undefined) return taken
        const kept = vm.record.kept
        if (kept !== undefined) yield* endKept(vm, kept)
        const booted: AppleStandingVmRecord = {
          ...vm.record,
          epoch: vm.record.epoch + 1,
        }
        yield* writeRecord(booted)
        vm.record = booted
        const placeRef = `task-place:${record.placeId}:g1`
        const now = yield* Clock.currentTimeMillis
        const commitment = {
          schemaVersion: VIRTUALIZATION_GATEWAY_COMMITMENT_SCHEMA_VERSION,
          commitmentRef: `commitment:${placeRef}:${String(booted.epoch)}`,
          issuer: "gateway_invocation_kernel" as const,
          gatewayInstanceRef: configuration.gatewayInstanceRef,
          placeId: record.placeId,
          workId: record.workId,
          leaseRef: record.leaseId,
          generation: 1,
          highestCommittedFence: 1,
          placeBindingFingerprint: record.bindingFingerprint,
          issuedAtEpochMs: now,
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        }
        const bindings = {
          place: {
            schemaVersion: TASK_PLACE_SCHEMA_VERSION,
            placeId: record.placeId,
            workId: record.workId,
            generation: 1,
            fence: 1,
            workspaceIsolationOwner: "place_owned" as const,
            providerId: input.guest.providerId,
            profileId: record.profileId,
            bindingFingerprint: record.bindingFingerprint,
          },
          gatewayCommitment: {
            ...commitment,
            commitmentFingerprint: yield* digestJson(commitment),
          },
          machine: {
            restoreImageDigest: record.machine.restoreImageDigest,
            hardwareModelDigest: record.machine.hardwareModelDigest,
            auxiliaryStorageDigest: record.machine.auxiliaryStorageDigest,
            machineIdentity: record.machine.machineIdentity,
            helperArtifactDigest:
              configuration.helperAttestationPolicy
                .expectedHelperArtifactDigest,
            runtimeArtifactDigest: record.machine.runtimeArtifactDigest,
            diskGeneration: 1,
            diskStateDigest: record.machine.diskStateDigest,
            restoreCompatibilityFingerprint:
              record.machine.restoreCompatibilityFingerprint,
            execServerChannel: {
              transport: "virtio_socket" as const,
              channelIdentity: `exec-server-channel:${placeRef}`,
              contextId: APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
              port: APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
            },
            ...(record.networkMode === "nat"
              ? { networkMode: record.networkMode }
              : {}),
          },
        }
        const startup = makeAppleVirtualizationBrokerStartupConfiguration({
          attachedDisk,
          configuration,
          template,
          gatewayCommitment: bindings.gatewayCommitment,
          placeSize: appleVirtualizationPlaceSize({ configuration }),
          hostMemoryBudgetBytes: report.capacity.hostBudget.memoryBytes,
        })
        const dialIn = input.dialIn
        const instanceKey = `vm:standing:${vm.vmId}`
        const dial = yield* dialIn.mint(instanceKey)
        yield* Scope.addFinalizer(
          scope,
          unlessKept(dialIn.end(dial.instanceId, "its VM ended")),
        )
        const relaySocketPath = dial.relaySocketPath
        const controlSocketPath = path.join(
          path.dirname(dial.notifySocketPath),
          `c${dial.instanceId}`,
        )
        const session = yield* openAppleVirtualizationBrokerSession({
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
          exchangeDeadline: APPLE_VIRTUALIZATION_MACOS_BROKER_EXCHANGE_DEADLINE,
        }).pipe(Scope.provide(scope))
        if (session.helperProcessId !== undefined) {
          yield* dialIn.launched(dial.instanceId, session.helperProcessId)
          vm.record = {
            ...vm.record,
            kept: {
              schemaVersion: APPLE_PARKED_MACHINE_SCHEMA_VERSION,
              configuration,
              startup,
              bindings,
              helper: {
                processId: session.helperProcessId,
                controlSocketPath,
                instanceId: dial.instanceId,
                instanceKey,
                startupDigest: session.startupDigest,
                execServerDigest: artifact.execServer.sha256,
              },
            },
          }
          yield* writeRecord(vm.record)
        }
        const attestation =
          yield* AppleVirtualizationHelperAttestationService.pipe(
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
        const place = yield* makeAppleVirtualizationPlace({
          session,
          bindings,
          helperObservation,
          observeHelper,
          attestation,
        })
        const exchanges = yield* makeAppleMachineExchange({
          session,
          bindings,
          attestation,
          observeHelper,
          guestPlatform: "macos",
          relaySocketPath,
        })
        yield* place.allocate
        yield* Scope.addFinalizer(
          scope,
          unlessKept(
            place.release.pipe(
              Effect.ignore,
              Effect.andThen(forgetKept(vm).pipe(Effect.ignore)),
            ),
          ),
        )
        const prepared = yield* exchanges.submit({
          _tag: "prepare_place",
          placeRef,
        })
        if (prepared.result._tag !== "accepted")
          return yield* Effect.fail(
            prepared.result._tag === "refused" &&
              prepared.result.code === "capacity_exhausted"
              ? placeError({
                  code: "resource_exhausted",
                  retryable: true,
                  message: appleStandingSlotsTakenStatement({
                    ownHolders: holdersOtherThan(vm.vmId),
                    maximum: APPLE_STANDING_VMS_PER_SPACE,
                  }),
                })
              : refused(
                  `This Space's macOS VM could not start: ${prepared.result.message}`,
                ),
          )
        vm.holdsSlot = true
        const fence = yield* dialIn.connected(dial.instanceId)
        const contact = yield* fenceAppleMachine({
          machine: exchanges,
          fence,
          placeRef,
          reseed: false,
          pinned: artifact.execServer,
          guestPlatform: "macos",
        })
        const execFeatures = appleExecFeaturesOfContact({
          label: template.manifest,
          runsPinned: contact.runsPinned,
        })
        yield* requireAppleExecProcessDeadline(execFeatures)
        const relay = {
          relaySocketPath,
          brokerAlive: session.exited.pipe(Effect.map((exited) => !exited)),
          networkCard: session.networkCard,
        }
        const cleanup = yield* runExecScript({
          fence,
          processId: `${placeRef}:boot-cleanup:${String(booted.epoch)}`,
          script: `rm -rf -- '${EXEC_WORKSPACE_ROOT_BASE}' && mkdir -p -- '${EXEC_WORKSPACE_ROOT_BASE}'\n`,
          timeoutMs: STANDING_BOOT_CLEANUP_TIMEOUT_MS,
          exchange: (request: ExecScriptRequest) => exchanges.exchange(request),
          attach: (request) => attachThroughAppleRelay(relay)(request),
          onOutput: () => Effect.void,
        })
        if (cleanup.timedOut || cleanup.exitCode !== 0)
          yield* Effect.logWarning(
            "A Space's macOS VM could not clear the Task copies left from before it started; they stay on its disk.",
            { vmId: vm.vmId, exitCode: cleanup.exitCode },
          )
        yield* Scope.addFinalizer(
          scope,
          unlessKept(
            quiesceStandingMachine({
              place,
              exchange: exchanges.exchange,
              placeRef,
              fence,
              commandId: `${placeRef}:quiesce:${String(booted.epoch)}`,
            }),
          ),
        )
        const machine: AppleMachine = {
          bindings,
          startup,
          place,
          release: place.release.pipe(Effect.asVoid, Effect.ignore),
          submit: exchanges.submit,
          accepted: exchanges.accepted,
          exchange: exchanges.exchange,
          relaySocketPath,
          brokerAlive: relay.brokerAlive,
          networkCard: session.networkCard,
          keepRunning: Effect.void,
          relayExchange: exchanges.relayExchange,
          placeRef,
          processRef: placeRef,
          dialInstanceId: dial?.instanceId,
          fence,
          contact,
          execFeatures,
          diskRuntime: artifact.manifest,
        }
        return yield* runningOf(vm, machine, attachedDisk, session.exited)
      }).pipe(
        Effect.provide(services),
        Effect.mapError(failed),
        Effect.withSpan("AppleVirtualizationStandingVm.boot", {
          attributes: { vmId: vm.vmId },
        }),
      )

    const copyKnownPacks = (
      vm: StandingVm,
      running: RunningStandingVm,
      copies: ReadonlyArray<PlaceGuestPackCopy>,
    ) =>
      Effect.suspend(() =>
        copyAppleGuestPacks({
          copies,
          fence: running.machine.fence,
          processIdPrefix: `${running.machine.placeRef}:guest-pack:standing:${String(vm.record.epoch)}:${String(++packCopies)}`,
          runtimeRoot: APPLE_MACOS_GUEST_EXEC_RUNTIME_ROOT,
          exchange: (frame) => running.machine.exchange(frame),
          attach: (request) =>
            attachThroughAppleRelay(running.machine)(request),
        }),
      ).pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          Effect.logWarning(
            "The runtime packs this Space's Tasks use were not copied into its macOS VM ahead of them, so each Task copies what it needs.",
            {
              code: "standing_vm_packs_not_copied",
              vmId: vm.vmId,
              spaceId: vm.record.spaceId,
              message: error.message,
            },
          ),
        ),
        Effect.provide(services),
        Effect.withSpan("AppleVirtualizationStandingVm.copyGuestPacks", {
          attributes: { vmId: vm.vmId },
        }),
      )

    const packsAhead = (vm: StandingVm, running: RunningStandingVm) =>
      Effect.suspend(() => {
        const known = packsOf.get(vm.record.spaceId)
        return known === undefined || vm.draining
          ? Effect.void
          : copyKnownPacks(vm, running, known)
      })

    const rememberPacks = (
      from: StandingVm,
      copies: ReadonlyArray<PlaceGuestPackCopy> | undefined,
    ) =>
      Effect.sync(() => {
        if (copies !== undefined && copies.length > 0)
          packsOf.set(from.record.spaceId, copies)
      })

    const claimBoot = (vm: StandingVm) =>
      Effect.sync(() => {
        if (vm.leaving || vm.state === "running" || vm.state === "starting")
          return false
        if (Deferred.isDoneUnsafe(vm.ready))
          vm.ready = Deferred.makeUnsafe<RunningStandingVm, PlaceError>()
        vm.state = "starting"
        vm.statement =
          vm.record.epoch === 0
            ? STANDING_MAKING_STATEMENT
            : STANDING_STARTING_STATEMENT
        return true
      })

    const stillRunning = (running: RunningStandingVm) =>
      Effect.gen(function* () {
        if (yield* running.exited) return false
        const seen = yield* running.machine.place.observe.pipe(Effect.option)
        return Option.isNone(seen) || seen.value.state === "active"
      })

    const restartedWhenStopped = (vm: StandingVm, running: RunningStandingVm) =>
      Effect.gen(function* () {
        while (yield* stillRunning(running)) yield* Effect.sleep("5 seconds")
        const scope = yield* Effect.sync(() => {
          if (vm.running !== running) return undefined
          vm.running = undefined
          vm.holdsSlot = false
          vm.state = "stopped"
          vm.statement =
            "this Space's macOS VM stopped on its own and is starting again"
          const held = vm.scope
          vm.scope = undefined
          return held
        })
        if (scope === undefined) return
        yield* Effect.logWarning(
          "A Space's macOS VM stopped on its own, so it starts again.",
          {
            code: "standing_vm_exited",
            vmId: vm.vmId,
            spaceId: vm.record.spaceId,
          },
        )
        yield* announce
        yield* startInBackground(vm)
        yield* Scope.close(scope, Exit.void)
      })

    const bootClaimed = (vm: StandingVm) =>
      vm.gate.withPermits(1)(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          vm.scope = scope
          const started = yield* bootIn(vm, scope).pipe(Effect.exit)
          if (Exit.isSuccess(started)) {
            yield* packsAhead(vm, started.value)
            vm.running = started.value
            vm.state = "running"
            vm.statement = undefined
            yield* Deferred.succeed(vm.ready, started.value)
            yield* announce
            yield* restartedWhenStopped(vm, started.value).pipe(
              Effect.forkIn(scope),
            )
            yield* Effect.logInfo("A Space's macOS VM is running.", {
              code: "standing_vm_running",
              vmId: vm.vmId,
              spaceId: vm.record.spaceId,
              epoch: vm.record.epoch,
            })
            return
          }
          yield* Scope.close(scope, Exit.void)
          vm.scope = undefined
          vm.holdsSlot = false
          const error = Option.getOrElse(Exit.findErrorOption(started), () =>
            refused("This Space's macOS VM could not start."),
          )
          vm.state = "failed"
          vm.slotRefused = error.code === "resource_exhausted"
          vm.statement = error.message
          yield* Deferred.fail(vm.ready, error)
          yield* announce
          yield* Effect.logWarning("A Space's macOS VM could not start.", {
            code: "standing_vm_failed",
            vmId: vm.vmId,
            spaceId: vm.record.spaceId,
            message: error.message,
          })
        }),
      )

    const heldForReset = (vm: StandingVm) =>
      Effect.gen(function* () {
        if (vm.leaving || vm.state === "running" || vm.state === "starting")
          return false
        const host = yield* hostNow.pipe(Effect.option)
        if (
          Option.isNone(host) ||
          !imageMovedFrom(vm.record, host.value.inspection)
        )
          return false
        const told = vm.needsReset && vm.state === "failed"
        vm.needsReset = true
        vm.state = "failed"
        vm.slotRefused = false
        vm.statement = STANDING_IMAGE_MOVED_STATEMENT
        if (Deferred.isDoneUnsafe(vm.ready))
          vm.ready = Deferred.makeUnsafe<RunningStandingVm, PlaceError>()
        yield* Deferred.fail(vm.ready, refused(STANDING_IMAGE_MOVED_STATEMENT))
        if (!told) {
          yield* announce
          yield* Effect.logWarning(
            "A Space's macOS VM was made from a macOS image this Mac no longer has, so it waits for a reset.",
            {
              code: "standing_vm_needs_reset",
              vmId: vm.vmId,
              spaceId: vm.record.spaceId,
            },
          )
        }
        return true
      })

    const startInBackground = (vm: StandingVm): Effect.Effect<void> =>
      heldForReset(vm).pipe(
        Effect.flatMap((held) =>
          held ? Effect.succeed(false) : claimBoot(vm),
        ),
        Effect.flatMap((claimed) =>
          claimed
            ? bootClaimed(vm).pipe(Effect.forkIn(ownerScope), Effect.asVoid)
            : Effect.void,
        ),
      )

    const releaseDisk = (vm: StandingVm) =>
      Effect.gen(function* () {
        const running = vm.running
        if (running !== undefined) {
          yield* running.machine.place.release
          return
        }
        const host = yield* hostNow
        const { configuration } = host.inspection
        const artifact = yield* input.artifact
        const attachedDisk = yield* input.attachedDisk({
          inspection: host.inspection,
          artifact,
        })
        yield* Effect.scoped(
          Effect.gen(function* () {
            const placeRef = `task-place:${vm.record.placeId}:g1`
            const now = yield* Clock.currentTimeMillis
            const commitment = {
              schemaVersion: VIRTUALIZATION_GATEWAY_COMMITMENT_SCHEMA_VERSION,
              commitmentRef: `commitment:${placeRef}:release`,
              issuer: "gateway_invocation_kernel" as const,
              gatewayInstanceRef: configuration.gatewayInstanceRef,
              placeId: vm.record.placeId,
              workId: vm.record.workId,
              leaseRef: vm.record.leaseId,
              generation: 1,
              highestCommittedFence: 1,
              placeBindingFingerprint: vm.record.bindingFingerprint,
              issuedAtEpochMs: now,
              expiresAtEpochMs: now + 600_000,
            }
            const bindings = {
              place: {
                schemaVersion: TASK_PLACE_SCHEMA_VERSION,
                placeId: vm.record.placeId,
                workId: vm.record.workId,
                generation: 1,
                fence: 1,
                workspaceIsolationOwner: "place_owned" as const,
                providerId: input.guest.providerId,
                profileId: vm.record.profileId,
                bindingFingerprint: vm.record.bindingFingerprint,
              },
              gatewayCommitment: {
                ...commitment,
                commitmentFingerprint: yield* digestJson(commitment),
              },
              machine: {
                ...vm.record.machine,
                helperArtifactDigest:
                  configuration.helperAttestationPolicy
                    .expectedHelperArtifactDigest,
                diskGeneration: 1,
                execServerChannel: {
                  transport: "virtio_socket" as const,
                  channelIdentity: `exec-server-channel:${placeRef}`,
                  contextId: APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
                  port: APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
                },
                ...(vm.record.networkMode === "nat"
                  ? { networkMode: vm.record.networkMode }
                  : {}),
              },
            }
            const session = yield* openAppleVirtualizationBrokerSession({
              helperPath: configuration.helperPath,
              startupConfiguration:
                makeAppleVirtualizationBrokerStartupConfiguration({
                  attachedDisk,
                  configuration,
                  template: host.inspection.template,
                  gatewayCommitment: bindings.gatewayCommitment,
                  placeSize: appleVirtualizationPlaceSize({ configuration }),
                  hostMemoryBudgetBytes:
                    host.inspection.report.capacity.hostBudget.memoryBytes,
                }),
            })
            const attestation =
              yield* AppleVirtualizationHelperAttestationService.pipe(
                Effect.provide(
                  makeAppleVirtualizationHelperAttestationLayer(
                    configuration.helperAttestationPolicy,
                  ),
                ),
              )
            const observe = observations.observe({
              helperPath: configuration.helperPath,
            })
            const place = yield* makeAppleVirtualizationPlace({
              session,
              bindings,
              helperObservation: yield* observe,
              observeHelper: observe,
              attestation,
            })
            yield* place.release
          }),
        )
      }).pipe(Effect.provide(services), Effect.mapError(failed))

    const remove = (vm: StandingVm) =>
      vm.gate.withPermits(1)(
        Effect.gen(function* () {
          vm.leaving = true
          if (!Deferred.isDoneUnsafe(vm.ready))
            yield* Deferred.fail(
              vm.ready,
              placeError({
                code: "provider_unavailable",
                retryable: true,
                message: "This Space's macOS VM was removed.",
              }),
            )
          yield* releaseDisk(vm).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "The disk of a Space's macOS VM could not be deleted; its record is kept so it is deleted at the next try.",
                { vmId: vm.vmId, message: error.message },
              ).pipe(Effect.andThen(Effect.fail(error))),
            ),
          )
          const scope = vm.scope
          vm.scope = undefined
          vm.running = undefined
          vm.holdsSlot = false
          vm.state = "stopped"
          if (scope !== undefined) yield* Scope.close(scope, Exit.void)
          yield* forgetRecord(vm.vmId)
          vms.delete(vm.vmId)
          for (const [taskKey, vmId] of lastVmOf)
            if (vmId === vm.vmId) lastVmOf.delete(taskKey)
          yield* announce
          for (const waiting of vms.values())
            if (waiting.state === "failed" && waiting.slotRefused)
              yield* startInBackground(waiting)
          yield* Effect.logInfo(
            "A Space's macOS VM was shut down and its disk deleted.",
            {
              code: "standing_vm_removed",
              vmId: vm.vmId,
              spaceId: vm.record.spaceId,
            },
          )
        }),
      )

    const ofSpace = (spaceId: string) =>
      [...vms.values()]
        .filter((vm) => vm.record.spaceId === spaceId && !vm.leaving)
        .toSorted((left, right) => left.record.index - right.record.index)
    const everyOfSpace = (spaceId: string) =>
      [...vms.values()].filter((vm) => vm.record.spaceId === spaceId)

    const ensureVms = (space: {
      readonly spaceId: string
      readonly spaceName: string
      readonly count: number
      readonly networkMode: AppleVirtualizationNetworkMode
    }) =>
      Effect.gen(function* () {
        const held = ofSpace(space.spaceId)
        for (const vm of held)
          if (vm.record.spaceName !== space.spaceName) {
            vm.record = { ...vm.record, spaceName: space.spaceName }
            yield* writeRecord(vm.record)
          }
        const wanted = Math.min(
          Math.max(space.count, 1),
          APPLE_STANDING_VMS_PER_SPACE,
        )
        const made: Array<StandingVm> = []
        for (let index = 0; index < wanted; index += 1) {
          const found =
            held.find((vm) => vm.record.index === index) ??
            vms.get(yield* vmIdOf(space.spaceId, index))
          if (found !== undefined) {
            found.leaving = false
            if (found.draining) {
              found.draining = false
              found.drain = Deferred.makeUnsafe<void>()
              found.statement = undefined
              yield* announce
            }
            made.push(found)
            continue
          }
          const host = yield* hostNow
          made.push(
            yield* liveOf(
              yield* createRecord({
                spaceId: space.spaceId,
                spaceName: space.spaceName,
                index,
                networkMode: space.networkMode,
                host,
              }),
            ),
          )
        }
        let started = false
        for (const vm of made)
          if (vm.state === "stopped" || vm.state === "failed") {
            started = true
            yield* startInBackground(vm)
          }
        for (const vm of everyOfSpace(space.spaceId))
          if (vm.record.index >= wanted) yield* drainVm(vm)
        return { made, started }
      })

    const drainVm = (vm: StandingVm) =>
      vm.tasks === 0 || vm.state !== "running"
        ? remove(vm).pipe(Effect.ignore)
        : Effect.gen(function* () {
            if (vm.draining) return
            vm.draining = true
            vm.statement = STANDING_DRAINING_STATEMENT
            yield* Deferred.succeed(vm.drain, undefined)
            yield* announce
            yield* Effect.logInfo(
              "A Space's macOS VM above its VM count shuts down once the Tasks running in it finish.",
              {
                code: "standing_vm_draining",
                vmId: vm.vmId,
                spaceId: vm.record.spaceId,
                tasks: vm.tasks,
              },
            )
          })

    const networkModeOf = (space: PlaceStandingSpace) =>
      appleVirtualizationLaunchNetworkMode({
        networkPosture: space.networkPosture,
      })

    const keep = (input_: {
      readonly binding: PlaceHostValidatorBinding
      readonly spaces: ReadonlyArray<PlaceStandingSpace>
    }) =>
      reconcile.withPermits(1)(
        Effect.gen(function* () {
          yield* bound(input_.binding)
          const spaces = input_.spaces
          kept = new Set(spaces.map((space) => space.spaceId))
          const wanted = new Map(spaces.map((space) => [space.spaceId, space]))
          const unwanted = Array.from(vms.values()).filter(
            (vm) => !wanted.has(vm.record.spaceId),
          )
          for (const vm of unwanted) yield* remove(vm).pipe(Effect.ignore)
          const started: Array<string> = []
          for (const space of spaces) {
            const ensured = yield* ensureVms({
              spaceId: space.spaceId,
              spaceName: space.spaceName,
              count: space.count,
              networkMode: networkModeOf(space),
            }).pipe(
              Effect.catch((error) =>
                Effect.logWarning(
                  "A Space's macOS VM could not be kept running; it is tried again at the next change or check.",
                  { spaceId: space.spaceId, message: error.message },
                ).pipe(Effect.as(null)),
              ),
            )
            if (ensured?.started === true) started.push(space.spaceId)
          }
          return started
        }),
      )

    const reset = (input_: {
      readonly binding: PlaceHostValidatorBinding
      readonly space: PlaceStandingSpace
    }) =>
      reconcile.withPermits(1)(
        Effect.gen(function* () {
          yield* bound(input_.binding)
          const space = input_.space
          for (const vm of everyOfSpace(space.spaceId)) yield* remove(vm)
          yield* ensureVms({
            spaceId: space.spaceId,
            spaceName: space.spaceName,
            count: space.count,
            networkMode: networkModeOf(space),
          })
        }),
      )

    const vmsOf = (input_: { readonly spaceId: string }) =>
      Effect.sync(() =>
        ofSpace(input_.spaceId).map(
          (vm): PlaceStandingVm => ({
            state: vm.state,
            tasks: vm.tasks,
            ...(vm.statement === undefined
              ? {}
              : {
                  statement: `${vm.statement.charAt(0).toUpperCase()}${vm.statement.slice(1)}`,
                }),
          }),
        ),
      )

    const leastBusy = (
      candidates: ReadonlyArray<StandingVm>,
      planDigest: string | undefined,
      taskKey: string,
    ) =>
      Effect.sync(() => {
        const usable = candidates.filter(
          (vm) =>
            vm.state === "running" && vm.running !== undefined && !vm.draining,
        )
        const setUp =
          planDigest === undefined
            ? usable
            : usable.filter((vm) => vm.record.appliedPlanDigest === planDigest)
        const pool = setUp.length > 0 ? setUp : usable
        const last = lastVmOf.get(taskKey)
        const picked =
          pool.find((vm) => vm.vmId === last) ??
          pool.toSorted((left, right) => left.tasks - right.tasks)[0]
        if (picked?.running === undefined) return undefined
        lastVmOf.set(taskKey, picked.vmId)
        picked.tasks += 1
        return { vm: picked, running: picked.running }
      })

    const runningFor = (
      preparation: PlaceHostPreparation["preparation"],
      planDigest: string | undefined,
      taskKey: string,
    ) =>
      Effect.gen(function* () {
        const spaceId = preparation.spaceId
        let candidates = ofSpace(spaceId)
        if (candidates.length === 0 && keepsSpace(spaceId))
          candidates = (yield* ensureVms({
            spaceId,
            spaceName: spaceId,
            count: 1,
            networkMode: appleVirtualizationLaunchNetworkMode(preparation),
          }).pipe(reconcile.withPermits(1))).made
        const chosen = yield* leastBusy(candidates, planDigest, taskKey)
        if (chosen !== undefined) return chosen
        if (keepsSpace(spaceId)) {
          for (const vm of candidates)
            if (vm.state === "stopped" || vm.state === "failed")
              yield* startInBackground(vm)
          const coming = candidates.filter((vm) => vm.state === "starting")
          if (coming.length > 0) {
            yield* Effect.raceAll(
              coming.map((vm) => Deferred.await(vm.ready)),
            ).pipe(Effect.timeout(STANDING_BOOT_WAIT), Effect.exit)
            const started = yield* leastBusy(
              ofSpace(spaceId),
              planDigest,
              taskKey,
            )
            if (started !== undefined) return started
          }
        }
        const held = ofSpace(spaceId)
        if (held.length > 0 && held.every((vm) => vm.needsReset))
          return yield* Effect.fail(refused(STANDING_IMAGE_MOVED_STATEMENT))
        return yield* Effect.fail(
          placeError({
            code: "provider_unavailable",
            retryable: true,
            message: waitStatement(ofSpace(spaceId)),
          }),
        )
      })

    const waitStatement = (candidates: ReadonlyArray<StandingVm>) => {
      const failed = candidates.find(
        (vm) => vm.state === "failed" && vm.statement !== undefined,
      )
      const starting = candidates.find((vm) => vm.state === "starting")
      return (
        starting?.statement ??
        failed?.statement ??
        (candidates.length === 0
          ? STANDING_MAKING_STATEMENT
          : STANDING_STARTING_STATEMENT)
      )
    }

    const waitFor = (input_: {
      readonly spaceId: string
      readonly taskId?: string | undefined
    }) =>
      Effect.sync(() => {
        const candidates = ofSpace(input_.spaceId)
        const taskId = input_.taskId
        const shareWait =
          taskId === undefined
            ? undefined
            : candidates
                .map((vm) => vm.running?.shares.waits.get(taskId))
                .find((statement) => statement !== undefined)
        if (shareWait !== undefined) return shareWait
        return candidates.some((vm) => vm.state === "running" && !vm.draining)
          ? null
          : waitStatement(candidates)
      })

    const setupExecServer = (machine: AppleMachine): VmSetupExecServer => ({
      fence: machine.fence,
      exchangeScript: (request: ExecScriptRequest) => machine.exchange(request),
      exchangeEgress: (request: ExecEgressRequest) => machine.exchange(request),
      attachScript: (request) => attachThroughAppleRelay(machine)(request),
    })

    const servedElsewhere = (vm: StandingVm, planDigest: string) =>
      ofSpace(vm.record.spaceId).some(
        (other) =>
          other !== vm &&
          !other.draining &&
          other.record.appliedPlanDigest === planDigest,
      )

    const applySetup = (
      vm: StandingVm,
      running: RunningStandingVm,
      given: AppleVmSetup,
    ) => {
      const plan = given.plan
      const quiet = servedElsewhere(vm, plan.planDigest)
      const setup: AppleVmSetup = quiet
        ? { ...given, report: () => Effect.void }
        : given
      return setup.joinBuild(
        `standing-setup:${vm.vmId}:${String(vm.record.epoch)}:${plan.planDigest}`,
        Effect.gen(function* () {
          if (vm.record.appliedPlanDigest === plan.planDigest)
            return yield* Effect.void
          const execServer = setupExecServer(running.machine)
          const deadlineEpochMs =
            (yield* Clock.currentTimeMillis) + STANDING_SETUP_LIFETIME_MS
          yield* setup.report({
            _tag: "building",
            planDigest: plan.planDigest,
            snapshotRef: null,
          })
          const log = makeVmSetupSectionLog(
            setup.setupEgress?.environment ?? [],
          )
          const processIdPrefix = `setup:${running.machine.placeRef}:${String(vm.record.epoch)}`
          const elsewhere = given.sectionsElsewhere
          const outcome =
            elsewhere === undefined
              ? yield* withVmSetupEgress({
                  egress: setup.setupEgress,
                  execServer,
                  commandPrefix: `setup:${running.machine.placeRef}`,
                  run: runVmSetupSections({
                    packageCacheProxy: vmSetupPackageCacheProxy(
                      setup.setupEgress,
                    ),
                    sections: plan.setupSections,
                    execServer,
                    log,
                    processIdPrefix,
                    sectionTimeoutMs: APPLE_VM_SETUP_SECTION_TIMEOUT_MS,
                    deadlineEpochMs,
                  }),
                })
              : yield* elsewhere({
                  target: {
                    endpoint: {
                      path: running.machine.relaySocketPath,
                      link: "local",
                    },
                    fence: running.machine.fence,
                    workspaceBase: EXEC_WORKSPACE_ROOT_BASE,
                    maxFrameBytes: APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES,
                    guestPlatform: "macos",
                  },
                  processIdPrefix,
                  deadlineEpochMs,
                }).pipe(
                  Effect.map((ran) => ({
                    _tag: "completed" as const,
                    harnessInstalls: ran.harnessInstalls,
                  })),
                )
          if (outcome._tag !== "completed") {
            yield* outcome._tag === "deadline"
              ? setup.report({
                  _tag: "aborted",
                  planDigest: plan.planDigest,
                  message:
                    "This Space's setup was still running in its macOS VM after 2 hours, so it was stopped.",
                  ...log.finish(),
                })
              : setup.report({
                  _tag: "failed",
                  planDigest: plan.planDigest,
                  section: outcome.section,
                  ...log.finish(),
                })
            return yield* Effect.fail(
              placeError({
                code: "launch_failed",
                message: quiet
                  ? "This Space's setup failed in this VM, so the Space's Tasks run in its other VM until the setup is fixed."
                  : `This Space's setup failed in its macOS VM, so its Tasks do not run there until the setup is fixed.`,
              }),
            )
          }
          yield* writeVmSetupHarnessInstalls({
            execServer,
            processId: `harness-installs:${running.machine.placeRef}:${String(vm.record.epoch)}`,
            planDigest: plan.planDigest,
            installs: outcome.harnessInstalls,
            deadlineEpochMs,
          })
          vm.record = { ...vm.record, appliedPlanDigest: plan.planDigest }
          yield* writeRecord(vm.record)
          if (vm.state === "running" && !vm.draining) vm.statement = undefined
          return yield* setup.report({
            _tag: "ready",
            planDigest: plan.planDigest,
            snapshotRef: standingSnapshotRef(
              yield* spaceKeyOf(vm.record.spaceId),
              plan.planDigest,
            ),
            reused: false,
            builtAtEpochMs: yield* Clock.currentTimeMillis,
            ...log.finish(),
          })
        }).pipe(Effect.mapError(failed)),
      )
    }

    const prebuild = (prebuilt: {
      readonly binding: PlaceHostValidatorBinding
      readonly setup: AppleVmSetup
      readonly networkPosture: PlaceStandingSpace["networkPosture"]
    }) =>
      Effect.gen(function* () {
        yield* bound(prebuilt.binding)
        const setup = prebuilt.setup
        const plan: VmSetupPlan = setup.plan
        const held = ofSpace(plan.spaceId)
        if (held.length === 0 && !keepsSpace(plan.spaceId))
          return yield* Effect.fail(
            placeError({
              code: "provider_unavailable",
              retryable: true,
              message:
                "This Space keeps no macOS VM on this Mac yet, so its setup did not run; it runs once the VM is made.",
            }),
          )
        const candidates =
          held.length > 0
            ? held
            : (yield* ensureVms({
                spaceId: plan.spaceId,
                spaceName: plan.spaceId,
                count: 1,
                networkMode: appleVirtualizationLaunchNetworkMode({
                  networkPosture: prebuilt.networkPosture,
                }),
              }).pipe(reconcile.withPermits(1))).made
        for (const vm of candidates) {
          if (vm.draining || vm.record.appliedPlanDigest === plan.planDigest)
            continue
          const quiet = servedElsewhere(vm, plan.planDigest)
          if (vm.state === "stopped" || vm.state === "failed")
            yield* startInBackground(vm)
          const booted = Deferred.await(vm.ready).pipe(
            Effect.timeoutOrElse({
              duration: STANDING_BOOT_WAIT,
              orElse: () =>
                Effect.fail(
                  placeError({
                    code: "provider_unavailable",
                    retryable: true,
                    message:
                      "This Space's macOS VM did not finish starting within 5 minutes, so its setup did not run.",
                  }),
                ),
            }),
          )
          if (quiet) {
            yield* booted.pipe(
              Effect.flatMap((running) => applySetup(vm, running, setup)),
              Effect.catch((error) =>
                Effect.logWarning(
                  "The Space's setup did not run in one of its macOS VMs, so its Tasks run in its other VM.",
                  {
                    code: "standing_vm_setup_failed",
                    vmId: vm.vmId,
                    spaceId: vm.record.spaceId,
                    message: error.message,
                  },
                ).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      if (vm.state === "running") vm.statement = error.message
                    }),
                  ),
                ),
              ),
            )
            continue
          }
          const running = yield* booted.pipe(
            Effect.tapError((error) =>
              setup.report({
                _tag: "unavailable",
                planDigest: plan.planDigest,
                message: error.message,
              }),
            ),
          )
          yield* applySetup(vm, running, setup)
        }
        const serving = candidates.filter(
          (vm) =>
            !vm.draining && vm.record.appliedPlanDigest === plan.planDigest,
        )
        if (serving.length > 0)
          yield* setup.report({
            _tag: "ready",
            planDigest: plan.planDigest,
            snapshotRef: standingSnapshotRef(
              yield* spaceKeyOf(plan.spaceId),
              plan.planDigest,
            ),
            reused: true,
            builtAtEpochMs: Math.min(
              ...serving.map((vm) => vm.record.createdAtEpochMs),
            ),
            log: "",
            logTruncated: false,
          })
        return yield* Effect.void
      })

    const snapshot = (input_: {
      readonly snapshotRef: string
      readonly planDigest?: string
    }) =>
      Effect.sync(() => {
        const parts = standingSnapshotParts(input_.snapshotRef)
        if (
          parts === null ||
          (input_.planDigest !== undefined &&
            input_.planDigest !== parts.planDigest)
        )
          return null
        const held = [...vms.values()].filter(
          (vm) =>
            !vm.leaving &&
            !vm.draining &&
            !(vm.state === "failed" && vm.slotRefused) &&
            vm.vmId.startsWith(`${parts.spaceKey}-`),
        )
        const applied = held.filter(
          (vm) => vm.record.appliedPlanDigest === parts.planDigest,
        )
        if (applied.length === 0) return null
        const found: StandingSnapshot = {
          snapshotRef: input_.snapshotRef,
          createdAtEpochMs: Math.min(
            ...applied.map((vm) => vm.record.createdAtEpochMs),
          ),
        }
        if (applied.length < held.length) found.incomplete = true
        return found
      })

    const attach = (
      task: AppleTaskInput & {
        readonly host: AppleStandingHost
        readonly ledger: AppleParkedMachineLedger
      },
    ): Effect.Effect<
      AppleStandingAttached,
      PlaceError,
      Scope.Scope | StandingServices
    > =>
      Effect.gen(function* () {
        yield* bound(task.binding)
        const preparedWorkspace = yield* Schema.decodeUnknownEffect(
          PlaceAttemptWorkspaceSchema,
        )(task.workspace)
        const { vm, running } = yield* runningFor(
          task.preparation,
          task.setup !== undefined && task.setup.plan.setupSections.length > 0
            ? task.setup.plan.planDigest
            : undefined,
          task.place.taskId,
        )
        const drain = vm.drain
        const processRef = `standing-task:${task.place.placeId}:g${String(task.place.generation)}`
        const evicted = Deferred.makeUnsafe<void>()
        running.shares.evictions.set(
          processRef,
          Deferred.succeed(evicted, undefined).pipe(Effect.asVoid),
        )
        let counted = true
        const left = Effect.suspend(() => {
          if (!counted) return Effect.void
          counted = false
          running.shares.evictions.delete(processRef)
          vm.tasks = Math.max(0, vm.tasks - 1)
          return vm.draining && vm.tasks === 0
            ? remove(vm).pipe(
                Effect.ignore,
                Effect.provide(services),
                Effect.forkIn(ownerScope),
                Effect.asVoid,
              )
            : Effect.void
        })
        return yield* Effect.gen(function* () {
          const wantedMode = appleVirtualizationLaunchNetworkMode(
            task.preparation,
          )
          if (wantedMode !== vm.record.networkMode)
            return yield* Effect.fail(
              placeError({
                code: "policy_refused",
                message:
                  vm.record.networkMode === "nat"
                    ? "This Space's macOS VM was made with a network of its own, and the Space's network setting no longer allows that. Choose Reset this VM to make it again with this setting."
                    : "This Space's macOS VM was made to reach the web through Outer, and the Space's network setting now asks for a network of its own. Choose Reset this VM to make it again with this setting.",
              }),
            )
          if (
            task.setup !== undefined &&
            task.setup.plan.setupSections.length > 0 &&
            vm.record.appliedPlanDigest !== task.setup.plan.planDigest
          )
            yield* applySetup(vm, running, task.setup)
          yield* requireAppleTemplateExecEgress({
            egress: task.preparationEgress ?? task.setup?.setupEgress,
            templateExecEgress: appleExecFeaturesBeforeContact(
              task.host.inspection.template.manifest,
            ).execEgress,
          })
          const cache = yield* input.cache(
            task.host.inspection.configuration.privateStateRoot,
          )
          const host = {
            inspection: task.host.inspection,
            ownerFingerprint: task.host.ownerFingerprint,
            cache,
            ledger: task.ledger,
            attachedDisk: running.attachedDisk,
            dialIn: input.dialIn,
          }
          const plan = yield* planAppleMachine({
            host,
            profileFingerprint: task.binding.profileFingerprint,
            preparation: task.preparation,
            setupPlan: task.setup?.plan,
            artifact: task.artifact,
            guestPackCopyDigests: task.guestPackCopies?.map(
              (copy) => copy.copyDigest,
            ),
          })
          return yield* takeAppleMachine({
            host,
            plan,
            machine: running.machine,
            task,
            preparedWorkspace,
            sharedMounts: running.shares.mounts,
            shareDevices: running.shares.devices,
            attachBootShares: Effect.void,
            placeStart: undefined,
            saveMemory: false,
            joined: {
              processRef,
              shares: running.shares,
              egressPorts: running.egressPorts,
              left,
            },
          }).pipe(
            Effect.tap(() => rememberPacks(vm, task.guestPackCopies)),
            Effect.map(
              (vm): AppleStandingAttached => ({
                vm,
                leaving: Effect.raceFirst(
                  Deferred.await(drain),
                  Deferred.await(evicted),
                ),
              }),
            ),
          )
        }).pipe(Effect.onError(() => left))
      }).pipe(Effect.mapError(failed))

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        keeping = input.keeps === undefined ? false : yield* input.keeps
        if (keeping)
          yield* Effect.forEach([...vms.values()], keepShares, {
            discard: true,
          })
        if (keeping)
          yield* Effect.logInfo(
            "The Gateway stopped without quitting, so each Space's macOS VM keeps running for the next Gateway to take back.",
            { vms: [...vms.values()].filter((vm) => vm.running).length },
          )
      }).pipe(
        Effect.andThen(
          Effect.forEach(
            [...vms.values()],
            (vm) =>
              vm.scope === undefined
                ? Effect.void
                : Scope.close(vm.scope, Exit.void),
            { discard: true, concurrency: "unbounded" },
          ),
        ),
      ),
    )

    const provided = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(services))
    return {
      keep: (input_: Parameters<typeof keep>[0]) => provided(keep(input_)),
      reset: (input_: Parameters<typeof reset>[0]) =>
        provided(reset(input_)).pipe(Effect.mapError(failed)),
      vms: vmsOf,
      attach: (task: Parameters<typeof attach>[0]) => provided(attach(task)),
      prebuild: (input_: Parameters<typeof prebuild>[0]) =>
        provided(prebuild(input_)),
      snapshot,
      wait: waitFor,
      changes: Stream.fromPubSub(changed),
    }
  })

export type AppleStandingVmsApi = Effect.Success<
  ReturnType<typeof makeAppleStandingVms>
>
