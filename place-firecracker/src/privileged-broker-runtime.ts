import { triggerSurfaceFingerprint } from "@outer/services/trigger"
import {
  recordFirecrackerWorker,
  recoverFirecrackerOwnedCell,
  scanFirecrackerUnsettledCells,
  settleFirecrackerCell,
} from "#firecracker/privileged-cell-recovery"
import {
  PlaceError,
  MACHINE_SAVE_ROOM_REFUSAL_CODE,
  machineSaveRoomNote,
  placeError,
} from "@outer/services/place"
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Path,
  Option,
  Ref,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  Scope,
} from "effect"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { firecrackerHostProcessEnvironment } from "#firecracker/host-process-environment"
import type { EnvironmentDigest, PlaceStart } from "@outer/gate/contracts/place"
import { availableVolumeBytes } from "@outer/services/object-store"
import { SPACE_VM_DISK_MAXIMUM_BYTES } from "@outer/gate/contracts/place-requirements"
import type { ExecFenceMetadata } from "@outer/exec-server/protocol"
import {
  type CellCustodianEndedVm,
  CellCustodian,
  makeCellCustodian,
  FIRECRACKER_CELL_CUSTODIAN_SCHEMA_VERSION,
} from "#firecracker/cell-custodian"
import { FirecrackerHostProbe } from "#firecracker/host-eligibility"
import {
  FirecrackerHostBroker,
  FirecrackerHostBrokerError,
  FirecrackerVmmResponseSchema,
  requireFirecrackerVmmSuccess,
  type FirecrackerCellTarget,
  type FirecrackerVmmCall,
} from "#firecracker/host-broker"
import {
  FIRECRACKER_NETWORK_CARD,
  FIRECRACKER_SETUP_UPLINK,
  FIRECRACKER_EGRESS_POLICY_SNAPSHOT_SCHEMA_VERSION,
} from "#firecracker/egress-route"
import {
  FIRECRACKER_MACHINE_MEMORY_JAIL_PATH,
  FIRECRACKER_MACHINE_SNAPSHOT_JAIL_PATH,
} from "#firecracker/boot-plan"
import {
  encodeLinuxCellRef,
  FIRECRACKER_CGROUP_MODE,
  LINUX_JAIL_LAYOUT,
  LINUX_CGROUP_FILES,
  LINUX_CGROUP_SUBTREE_CONTROLLERS,
  LinuxHostKernel,
  makeLinuxCellCustodianHost,
} from "#firecracker/linux-host-adapter"
import { makeLinuxHostKernel } from "#firecracker/linux-host-kernel"
import {
  LINUX_HOST_FACTS_DEFAULT_ROOTS,
  makeLinuxHostProbe,
} from "#firecracker/linux-host-facts"
import { makeFirecrackerHostBroker } from "#firecracker/linux-host-broker"
import {
  FIRECRACKER_PROVIDER_BRIDGE_PATH,
  FirecrackerProviderBridgeSchema,
  FIRECRACKER_PROVIDER_BRIDGE_SCHEMA_VERSION,
} from "#firecracker/privileged-provider-bridge"
import {
  FIRECRACKER_ACTIVE_CELL_LIMIT,
  firecrackerCellResources,
  makeFirecrackerPlace,
  FIRECRACKER_RETAINED_PLACE_LIMIT,
  firecrackerMachineIdentity,
} from "#firecracker/provider-service"
import {
  FirecrackerBrokerConfigurationSchema,
  FIRECRACKER_DIAL_LEASE_MS,
  FIRECRACKER_SETTLED_CELL_HOLD_MS,
  FirecrackerPrivilegedBrokerError,
  type FirecrackerBrokerConfiguration,
  type FirecrackerBrokerRequest,
} from "#firecracker/privileged-broker-protocol"
import { loadInstalledFirecrackerManagedImage } from "#firecracker/managed-image-runtime"
import { hashManagedGuestFile } from "#firecracker/managed-guest-image"
import { makeFirecrackerDialHost } from "#firecracker/worker-dial-host"
import {
  firecrackerOuterDriveRoot,
  makeFirecrackerOuterDriveStore,
  namedFirecrackerOuterFiles,
} from "#firecracker/outer-drive-store"
import {
  FIRECRACKER_MACHINE_SAVE_FREE_SPACE_FLOOR_BYTES,
  FirecrackerSetupSnapshotSpaceError,
  firecrackerMachineSaveKey,
  firecrackerSetupSnapshotRoot,
  makeFirecrackerSetupSnapshotStore,
  type FirecrackerMachineSaveIdentity,
} from "#firecracker/setup-snapshot-store"
import {
  isFirecrackerSetupOperation,
  makeFirecrackerSetupOperations,
} from "#firecracker/setup-operations"
import * as Crypto from "@outer/utils/crypto"
import { makeFirecrackerFolderImageStore } from "#firecracker/folder-image-store"
import {
  FIRECRACKER_FOLDER_DISK_BYTES,
  FIRECRACKER_FOLDER_PLACEHOLDER_BYTES,
  firecrackerFolderImageRoot,
  firecrackerFolderSlotDrive,
  firecrackerFolderSlotJailPath,
} from "#firecracker/folder-disk-layout"

const refused = (
  code: string,
  message = "Privileged Firecracker operation was refused.",
) =>
  new FirecrackerPrivilegedBrokerError({
    code,
    message,
  })

type FirecrackerFolderSlot = {
  readonly imageId: string | null
  serial: string | null
}

type PlaceCell = {
  readonly target: FirecrackerCellTarget
  readonly execFence: ExecFenceMetadata
  readonly release: Effect.Effect<void>
  readonly leaseExpiresAtEpochMs: number
  readonly ownerPrincipalRef: string
  readonly machineIdentity: FirecrackerMachineSaveIdentity
  readonly environmentDigest: EnvironmentDigest
  readonly saved: boolean
  readonly spare: boolean
  readonly gone: Deferred.Deferred<void>
  readonly folderSlots: Map<number, FirecrackerFolderSlot>
}

const FIRECRACKER_LEASE_CHECK_INTERVAL = "10 seconds"
const FIRECRACKER_DISK_GUARD_INTERVAL = "5 seconds"
const FIRECRACKER_DISK_GUARD_FLOOR_BYTES = 2_147_483_648
const FIRECRACKER_DISK_GUARD_RESUME_MARGIN_BYTES = 1_073_741_824
const FIRECRACKER_PREDECESSOR_POLL = "250 millis"
const FIRECRACKER_PREDECESSOR_WAIT = "2 minutes"

const priorCells = (count: number) =>
  count === 1 ? "1 VM cell" : `${String(count)} VM cells`

const FIRECRACKER_SPARE_AWAIT_SAVING_MS = 30_000

export const makeFirecrackerPrivilegedRuntime = (
  configuration: FirecrackerBrokerConfiguration,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const services = yield* Effect.context<
      | FileSystem.FileSystem
      | Path.Path
      | Crypto.Crypto
      | import("effect/process/ChildProcessSpawner").ChildProcessSpawner
      | Scope.Scope
    >()

    const config = yield* Schema.decodeUnknownEffect(
      FirecrackerBrokerConfigurationSchema,
      { onExcessProperty: "error" },
    )(configuration)
    if (process.platform !== "linux" || process.getuid?.() !== 0)
      return yield* Effect.fail(refused("privilege_required"))
    const predecessor = yield* recordFirecrackerWorker(config)
    const unsettled = yield* scanFirecrackerUnsettledCells(config)
    yield* fs.makeDirectory(config.host.cgroupRoot, { recursive: true })
    yield* fs.chmod(config.host.cgroupRoot, FIRECRACKER_CGROUP_MODE)
    yield* fs.writeFileString(
      path.join(config.host.cgroupRoot, LINUX_CGROUP_FILES.subtreeControl),
      LINUX_CGROUP_SUBTREE_CONTROLLERS,
    )
    yield* fs.makeDirectory(config.host.jailRootBase, {
      recursive: true,
      mode: 0o700,
    })
    for (
      let current = config.locator.releaseRoot;
      current !== "/";
      current = path.dirname(current)
    ) {
      const info = yield* fs.stat(current)
      if (
        (yield* fs.realPath(current)) !== current ||
        Option.getOrUndefined(info.uid) !== 0 ||
        (info.mode & 0o022) !== 0
      )
        return yield* Effect.fail(refused("release_owner"))
    }
    const manifestHash = yield* hashManagedGuestFile(
      path.join(config.locator.releaseRoot, "image", "manifest.json"),
      1_048_576,
    )
    if (manifestHash.sha256 !== config.locator.imageManifestSha256)
      return yield* Effect.fail(refused("image_manifest_changed"))
    const checkStartedAt = yield* Clock.currentTimeMillis
    const { image, readBytes } = yield* loadInstalledFirecrackerManagedImage(
      path.join(config.locator.releaseRoot, "image"),
      path.dirname(config.host.jailRootBase),
    )
    yield* Effect.logInfo(
      `The privileged Firecracker worker checked its VM image in ${String((yield* Clock.currentTimeMillis) - checkStartedAt)} ms${readBytes === 0 ? ": its files are unchanged since it last read them in full" : `, reading ${String(readBytes)} bytes`}.`,
    )
    if (
      !Schema.toEquivalence(
        FirecrackerBrokerConfigurationSchema.fields.provider.fields
          .managedImage,
      )(image, config.provider.managedImage)
    )
      return yield* Effect.fail(refused("installed_image_changed"))
    const kernel = yield* makeLinuxHostKernel(config.kernel)
    yield* kernel
      .detachSetupUplinks(null)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "The privileged Firecracker worker could not remove setup uplinks an earlier worker left; a setup VM whose uplink cannot be installed does not run.",
            cause.message,
          ),
        ),
      )
    const probe = yield* makeLinuxHostProbe({
      ...LINUX_HOST_FACTS_DEFAULT_ROOTS,
      platform: "linux",
      architecture: config.provider.runtimePack.architecture,
    })
    const host = yield* makeLinuxCellCustodianHost(config.host).pipe(
      Effect.provideService(LinuxHostKernel, kernel),
      Effect.provideService(FirecrackerHostProbe, probe),
    )
    const custodian = yield* makeCellCustodian(host, {
      maximumActivePlaceIdentities: FIRECRACKER_ACTIVE_CELL_LIMIT,
      maximumRetainedPlaceIdentities: FIRECRACKER_RETAINED_PLACE_LIMIT,
      settledIdentityHoldMs: FIRECRACKER_SETTLED_CELL_HOLD_MS,
    })
    const settling = yield* Semaphore.make(1)
    const settlePriorCells = settling.withPermits(1)(
      Effect.gen(function* () {
        if (unsettled.size === 0 || !(yield* predecessor.stopped)) return
        const startedAt = yield* Clock.currentTimeMillis
        const found = unsettled.size
        for (const name of unsettled) {
          const settled = yield* settleFirecrackerCell(
            config,
            name,
            host,
            kernel,
          ).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning(
                `The privileged Firecracker worker could not clear ${name}, a VM cell an earlier worker left, so no VM opens here until it is cleared.`,
                error.code,
              ).pipe(Effect.as(false)),
            ),
          )
          if (settled) unsettled.delete(name)
        }
        yield* Effect.logInfo(
          `The privileged Firecracker worker cleared ${String(found - unsettled.size)} of the ${priorCells(found)} an earlier worker left (their VM processes, cgroups, jails and network namespaces) in ${String((yield* Clock.currentTimeMillis) - startedAt)} ms.`,
        )
      }).pipe(Effect.provide(services)),
    )
    const requirePriorCellsSettled = Effect.gen(function* () {
      if (unsettled.size > 0) yield* settlePriorCells
      if (unsettled.size > 0)
        yield* Effect.fail(
          refused(
            "unsettled_prior_cells",
            (yield* predecessor.stopped)
              ? `Firecracker could not clear the ${priorCells(unsettled.size)} an earlier broker worker on this computer left, so no VM opens here; the next VM to open tries again.`
              : `An earlier Firecracker broker worker on this computer may still be running, so no VM opens here until it has stopped and the ${priorCells(unsettled.size)} it left are cleared.`,
          ),
        )
    })
    if (unsettled.size > 0) {
      if (!(yield* predecessor.stopped))
        yield* Effect.logWarning(
          predecessor.unreadable > 0
            ? `The privileged Firecracker worker could not read every record of the workers before it, so it leaves the ${priorCells(unsettled.size)} it found for the Gateway to release.`
            : `An earlier privileged Firecracker worker (pid ${predecessor.running.join(", ")}) is still running, so this worker leaves the ${priorCells(unsettled.size)} it found alone until it has stopped.`,
        )
      yield* Effect.forkScoped(
        predecessor.stopped.pipe(
          Effect.repeat({
            until: (stopped) => stopped,
            schedule: Schedule.spaced(FIRECRACKER_PREDECESSOR_POLL),
          }),
          Effect.timeoutOption(FIRECRACKER_PREDECESSOR_WAIT),
          Effect.andThen(settlePriorCells),
        ),
      )
    }
    const setupSnapshots = yield* makeFirecrackerSetupSnapshotStore({
      root: firecrackerSetupSnapshotRoot(path, config.host.jailRootBase),
      imageRootfsSha256: image.rootfs.sha256,
      diskBytes: SPACE_VM_DISK_MAXIMUM_BYTES,
    })
    const outerDrives = yield* makeFirecrackerOuterDriveStore({
      root: firecrackerOuterDriveRoot(path, config.host.jailRootBase),
      gatewayUid: config.locator.gatewayUid,
    })
    const folderImages = yield* makeFirecrackerFolderImageStore({
      root: firecrackerFolderImageRoot(path, config.host.jailRootBase),
    })
    const jailChroot = (target: FirecrackerCellTarget) =>
      path.join(
        config.host.jailRootBase,
        encodeLinuxCellRef(target.sliceRef),
        "firecracker",
        target.jailerId,
        "root",
      )
    const cells = yield* Semaphore.make(FIRECRACKER_ACTIVE_CELL_LIMIT)
    const saving = yield* Semaphore.make(1)
    const saveScope = yield* Scope.fork(yield* Effect.scope)
    const savesInFlight = yield* Ref.make(
      new Map<string, Deferred.Deferred<void>>(),
    )
    const recordedSave = <A, E, R>(
      identity: FirecrackerMachineSaveIdentity,
      save: Effect.Effect<A, E, R>,
    ) =>
      Effect.flatMap(firecrackerMachineSaveKey(identity), (key) =>
        Effect.acquireUseRelease(
          Deferred.make<void>().pipe(
            Effect.tap((done) =>
              Ref.update(savesInFlight, (current) =>
                new Map(current).set(key, done),
              ),
            ),
          ),
          () => save,
          (done) =>
            Ref.update(savesInFlight, (current) => {
              if (current.get(key) !== done) return current
              const next = new Map(current)
              next.delete(key)
              return next
            }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
        ),
      )
    const awaitSaveInFlight = (identity: FirecrackerMachineSaveIdentity) =>
      Effect.gen(function* () {
        const key = yield* firecrackerMachineSaveKey(identity)
        const pending = (yield* Ref.get(savesInFlight)).get(key)
        if (pending === undefined) return
        const startedAt = yield* Clock.currentTimeMillis
        const settled = yield* Deferred.await(pending).pipe(
          Effect.timeoutOption(
            Duration.millis(FIRECRACKER_SPARE_AWAIT_SAVING_MS),
          ),
        )
        const waitedMs = (yield* Clock.currentTimeMillis) - startedAt
        yield* Option.isSome(settled)
          ? Effect.logInfo(
              `A spare VM waited ${String(waitedMs)} ms for its place's memory save to finish.`,
            )
          : Effect.logWarning(
              `A spare VM stopped waiting for its place's memory save after ${String(waitedMs)} ms.`,
            )
      })
    const places = yield* Ref.make(new Map<string, PlaceCell>())
    const hostFreeBytes = availableVolumeBytes(config.host.jailRootBase).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.option,
    )
    const takeCell = (
      opener: "task" | "prebuild" | "spare",
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (yield* cells.takeIfAvailable(1)) return true
        if (opener === "spare") return false
        const oldest = yield* Ref.modify(places, (current) => {
          const found = [...current].find(([, cell]) => cell.spare)
          if (found === undefined) return [undefined, current] as const
          const next = new Map(current)
          next.delete(found[0])
          return [found, next] as const
        })
        if (oldest !== undefined) {
          yield* Effect.logInfo(
            `The spare Firecracker VM ${oldest[0]} gave way so that another VM could open.`,
          )
          yield* Deferred.succeed(oldest[1].gone, undefined)
          yield* oldest[1].release
          return yield* cells.takeIfAvailable(1)
        }
        if (opener === "prebuild" || !(yield* setupOperations.giveWay))
          return false
        return yield* cells.takeIfAvailable(1)
      })
    const withCell = <
      A extends { readonly release: Effect.Effect<void> },
      B,
      E,
      R,
      E2,
      R2,
    >(
      open: Effect.Effect<A, E, R>,
      use: (cell: A) => Effect.Effect<B, E2, R2>,
      opener: "task" | "prebuild" | "spare",
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const available = yield* hostFreeBytes
          if (
            Option.isSome(available) &&
            available.value < FIRECRACKER_DISK_GUARD_FLOOR_BYTES
          )
            return yield* Effect.fail(
              refused(
                "cells_full",
                `This computer has ${String(available.value)} bytes free, under the ${String(FIRECRACKER_DISK_GUARD_FLOOR_BYTES)} bytes Outer keeps free, so no Firecracker VM opens until space is freed.`,
              ),
            )
          if (!(yield* takeCell(opener)))
            return yield* Effect.fail(
              refused(
                "cells_full",
                `Every one of this broker's ${String(FIRECRACKER_ACTIVE_CELL_LIMIT)} Firecracker VM cells is in use, so no VM opens until one is released.`,
              ),
            )
          const opened = yield* restore(open).pipe(
            Effect.onError(() => cells.release(1)),
          )
          const cell = {
            ...opened,
            release: opened.release.pipe(Effect.ensuring(cells.release(1))),
          }
          return yield* restore(use(cell)).pipe(
            Effect.onError(() => cell.release),
          )
        }),
      )
    const vmm = (target: FirecrackerCellTarget, call: FirecrackerVmmCall) =>
      custodian
        .executeHostOperation({ target, command: { operation: "vmm", call } })
        .pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(FirecrackerVmmResponseSchema),
          ),
          Effect.flatMap((response) =>
            requireFirecrackerVmmSuccess(call.path, response),
          ),
        )
    const saveMachine = (input: {
      readonly target: FirecrackerCellTarget
      readonly execFence: ExecFenceMetadata
      readonly identity: FirecrackerMachineSaveIdentity
    }) =>
      Effect.gen(function* () {
        const resumed = yield* Deferred.make<void>()
        const roomRefusal = yield* Deferred.make<Option.Option<string>>()
        const exportMachine = (directory: string, part: "disk" | "state") =>
          custodian.executeHostOperation({
            target: input.target,
            command: { operation: "export_machine", directory, part },
          })
        const save = Effect.gen(function* () {
          if (
            (yield* setupSnapshots.takeMachine(input.identity))._tag === "saved"
          )
            return
          const writtenBytes =
            input.identity.memoryBytes +
            (yield* fs
              .stat(
                path.join(
                  jailChroot(input.target),
                  LINUX_JAIL_LAYOUT.privateDisk,
                ),
              )
              .pipe(
                Effect.map((info) =>
                  Option.match(info.blocks, {
                    onNone: () => input.identity.diskBytes,
                    onSome: (blocks) => Number(blocks) * 512,
                  }),
                ),
                Effect.orElseSucceed(() => input.identity.diskBytes),
              ))
          const requiredBytes =
            writtenBytes + FIRECRACKER_MACHINE_SAVE_FREE_SPACE_FLOOR_BYTES
          yield* setupSnapshots
            .makeMachineRoom({ identity: input.identity, writtenBytes })
            .pipe(
              Effect.tapError((cause) =>
                cause instanceof FirecrackerSetupSnapshotSpaceError &&
                cause.availableBytes < requiredBytes
                  ? Deferred.succeed(
                      roomRefusal,
                      Option.some(
                        machineSaveRoomNote({
                          availableBytes: cause.availableBytes,
                          requiredBytes,
                        }),
                      ),
                    )
                  : Effect.void,
              ),
            )
          yield* Deferred.succeed(roomRefusal, Option.none())
          const staging = yield* setupSnapshots.stageMachine
          yield* Effect.gen(function* () {
            yield* vmm(input.target, {
              method: "PATCH",
              path: "/vm",
              body: { state: "Paused" },
            })
            yield* Effect.gen(function* () {
              yield* vmm(input.target, {
                method: "PUT",
                path: "/snapshot/create",
                body: {
                  snapshot_type: "Full",
                  snapshot_path: FIRECRACKER_MACHINE_SNAPSHOT_JAIL_PATH,
                  mem_file_path: FIRECRACKER_MACHINE_MEMORY_JAIL_PATH,
                },
              })
              yield* exportMachine(staging, "disk")
            }).pipe(
              Effect.ensuring(
                vmm(input.target, {
                  method: "PATCH",
                  path: "/vm",
                  body: { state: "Resumed" },
                }).pipe(Effect.ignore),
              ),
            )
            yield* Deferred.succeed(resumed, undefined)
            yield* exportMachine(staging, "state")
          }).pipe(
            Effect.onError(() =>
              fs
                .remove(staging, { recursive: true, force: true })
                .pipe(Effect.ignore),
            ),
          )
          yield* setupSnapshots.publishMachine({
            identity: input.identity,
            staging,
            leaseId: input.execFence.leaseId,
            epoch: input.execFence.epoch,
            tokenHash: input.execFence.tokenHash,
          })
        })
        const publishing = yield* recordedSave(input.identity, save).pipe(
          saving.withPermitsIfAvailable(1),
          Effect.provide(services),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.logWarning(
                  "Firecracker did not save this VM's memory while another save was being written; the next launch boots.",
                ),
              onSome: () => Effect.void,
            }),
          ),
          Effect.catch((cause) =>
            Effect.logWarning(
              "Firecracker did not save this VM's memory; the next launch boots.",
              cause,
            ),
          ),
          Effect.ensuring(Deferred.succeed(resumed, undefined)),
          Effect.ensuring(Deferred.succeed(roomRefusal, Option.none())),
          Effect.forkIn(saveScope),
        )
        yield* Deferred.await(resumed)
        const refusedForRoom = yield* Deferred.await(roomRefusal)
        if (Option.isSome(refusedForRoom))
          return yield* Effect.fail(
            refused(MACHINE_SAVE_ROOM_REFUSAL_CODE, refusedForRoom.value),
          )
        return Fiber.await(publishing).pipe(Effect.asVoid)
      })
    let nextSlot = 1
    const opening = new Set<string>()
    const dialHost = makeFirecrackerDialHost()
    const dialTarget = (target: FirecrackerCellTarget) =>
      custodian
        .executeHostOperation({
          target,
          command: { operation: "dial_target" },
        })
        .pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Struct({
                socketPath: Schema.String.check(
                  Schema.isPattern(/^\/[^\0]*$/u),
                  Schema.isMaxLength(4_096),
                ),
                vmProcessId: Schema.Int.check(Schema.isGreaterThan(0)),
              }),
            ),
          ),
          Effect.mapError((cause) =>
            placeError({
              code: "launch_failed",
              message: `The VM's dial-in socket could not be named: ${cause.message}`,
              cause,
            }),
          ),
        )
    const reference = (target: FirecrackerCellTarget) => ({
      schemaVersion: FIRECRACKER_CELL_CUSTODIAN_SCHEMA_VERSION,
      placeId: target.placeId,
      generation: target.generation,
      fence: target.fence,
    })
    const verifyNetwork = (target: FirecrackerCellTarget, uplink: boolean) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* custodian.observe(reference(target))
          const name = encodeLinuxCellRef(target.sliceRef)
          const namespace = path.join(config.host.networkNamespaceRoot, name)
          if ((yield* fs.realPath(namespace)) !== namespace)
            return yield* Effect.fail(refused("network_namespace_changed"))
          const child = yield* spawnProjectedCommand(
            makeProjectedCommand(
              "/usr/sbin/ip",
              ["-n", name, "-j", "link", "show"],
              {
                stdin: "ignore",
                stdout: "pipe",
                stderr: "ignore",
                environmentProjection: yield* firecrackerHostProcessEnvironment,
              },
            ),
          )
          const [text, exit] = yield* Effect.all(
            [
              Stream.runFold(
                Stream.decodeText(child.stdout),
                () => "",
                (output, chunk) => (output + chunk).slice(0, 65537),
              ),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          )
          if (exit !== 0 || text.length > 65536)
            return yield* Effect.fail(refused("network_observation"))
          const links = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              Schema.Array(Schema.Struct({ ifname: Schema.String })),
            ),
          )(text)
          const allowed = uplink
            ? ["lo", "tap0", FIRECRACKER_SETUP_UPLINK.namespaceInterface]
            : [
                "lo",
                FIRECRACKER_NETWORK_CARD.guestDevice,
                FIRECRACKER_NETWORK_CARD.bridge,
                FIRECRACKER_NETWORK_CARD.device,
              ]
          if (
            links.length < 1 ||
            links.some((link) => !allowed.includes(link.ifname)) ||
            uplink !==
              links.some(
                (link) =>
                  link.ifname === FIRECRACKER_SETUP_UPLINK.namespaceInterface,
              )
          )
            return yield* Effect.fail(refused("direct_network_present"))
          return undefined
        }),
      ).pipe(
        Effect.provide(services),
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () => Effect.fail(refused("network_deadline")),
        }),
      )
    const brokerError = () =>
      new FirecrackerHostBrokerError({
        code: "network_operation_failed",
        operation: "deny_all_guest_network",
        message: "Owned guest network does not satisfy deny-all admission.",
      })
    const broker = makeFirecrackerHostBroker(custodian, {
      network: {
        applyRoute: (target, route) =>
          Effect.gen(function* () {
            if (
              route.policy.mode !== "deny_all" ||
              route.policy.allowedDomains.length !== 0 ||
              route.policy.allowedUdpCidrs.length !== 0
            )
              return yield* Effect.fail(brokerError())
            return yield* verifyNetwork(target, false)
          }).pipe(Effect.mapError(brokerError)),
        releaseRoute: (target) =>
          verifyNetwork(target, false).pipe(Effect.mapError(brokerError)),
        attachSetupUplink: (target, slotIndex) =>
          kernel
            .attachSetupUplink(
              path.join(
                config.host.networkNamespaceRoot,
                encodeLinuxCellRef(target.sliceRef),
              ),
              slotIndex,
            )
            .pipe(
              Effect.andThen(verifyNetwork(target, true)),
              Effect.mapError(
                (cause) =>
                  new FirecrackerHostBrokerError({
                    code: "network_operation_failed",
                    operation: "attach_setup_uplink",
                    message: cause.message,
                  }),
              ),
            ),
        detachSetupUplink: (slotIndex) =>
          kernel.detachSetupUplinks(slotIndex).pipe(
            Effect.mapError(
              (cause) =>
                new FirecrackerHostBrokerError({
                  code: "network_operation_failed",
                  operation: "detach_setup_uplink",
                  message: cause.message,
                }),
            ),
          ),
      },
    })
    const place = yield* makeFirecrackerPlace(config.provider).pipe(
      Effect.provideService(CellCustodian, custodian),
      Effect.provideService(FirecrackerHostProbe, probe),
      Effect.provideService(FirecrackerHostBroker, broker),
    )
    yield* place.capabilities.pipe(
      Effect.flatMap((capabilityReport) =>
        Effect.gen(function* () {
          const directory = path.dirname(FIRECRACKER_PROVIDER_BRIDGE_PATH)
          const staged = `${FIRECRACKER_PROVIDER_BRIDGE_PATH}.${String(process.pid)}`
          yield* fs.makeDirectory(directory, { recursive: true, mode: 0o755 })
          yield* fs.chmod(directory, 0o755)
          const bridge = yield* Schema.encodeEffect(
            Schema.fromJsonString(FirecrackerProviderBridgeSchema),
          )({
            schemaVersion: FIRECRACKER_PROVIDER_BRIDGE_SCHEMA_VERSION,
            capabilityReport,
          })
          yield* fs.writeFileString(staged, `${bridge}\n`, { mode: 0o644 })
          yield* fs.chmod(staged, 0o644)
          yield* fs.rename(staged, FIRECRACKER_PROVIDER_BRIDGE_PATH)
        }),
      ),
      Effect.catch((cause) =>
        fs
          .remove(FIRECRACKER_PROVIDER_BRIDGE_PATH, { force: true })
          .pipe(
            Effect.ignore,
            Effect.andThen(
              Effect.logWarning(
                "The privileged Firecracker worker could not write its provider file, so the Gateway reports Firecracker unavailable.",
                cause.message,
              ),
            ),
          ),
      ),
    )
    const setupOperations = yield* makeFirecrackerSetupOperations({
      store: setupSnapshots,
      boot: (buildId, prebuild, outerFiles) =>
        Effect.gen(function* () {
          yield* requirePriorCellsSettled
          let vmProcessId: number | undefined
          const outerDrive = yield* outerDrives.ensure(outerFiles)
          return yield* withCell(
            Effect.gen(function* () {
              if (nextSlot > 32767)
                return yield* Effect.fail(refused("slot_exhaustion"))
              const slotIndex = nextSlot
              nextSlot = slotIndex + 1
              const policy = {
                mode: "deny_all" as const,
                allowedDomains: [],
                allowedUdpCidrs: [],
              }
              const leaseId = `setup-lease:${buildId}`
              const booted = yield* place.setupCells.boot({
                dial: {
                  listen: ({ target, uid, gid }) =>
                    dialTarget(target).pipe(
                      Effect.tap((named) =>
                        Effect.sync(() => {
                          vmProcessId = named.vmProcessId
                        }),
                      ),
                      Effect.flatMap((named) =>
                        dialHost.listen({
                          target,
                          socketPath: named.socketPath,
                          uid,
                          gid,
                        }),
                      ),
                    ),
                },
                buildId,
                slotIndex,
                outerDrive,
                egressPolicy: {
                  schemaVersion:
                    FIRECRACKER_EGRESS_POLICY_SNAPSHOT_SCHEMA_VERSION,
                  policyRef: `firecracker-deny-all:setup-${buildId}`,
                  policyFingerprint: yield* triggerSurfaceFingerprint(policy),
                  foldedAt: new Date(
                    yield* Clock.currentTimeMillis,
                  ).toISOString(),
                  foldedAtAdmission: true,
                  ...policy,
                },
                execLease: {
                  leaseId,
                  tokenHash: yield* triggerSurfaceFingerprint({
                    leaseId,
                    nonce: yield* Effect.flatMap(
                      Crypto.Crypto,
                      (crypto) => crypto.randomUUIDv4,
                    ),
                  }),
                },
              })
              return {
                ...booted,
                vmProcessId,
                release: booted.release.pipe(
                  Effect.ensuring(dialHost.unlisten(booted.target)),
                ),
              }
            }),
            Effect.succeed,
            prebuild ? "prebuild" : "task",
          )
        }).pipe(Effect.provide(services)),
      pause: (target) =>
        broker.vmm
          .call(target, {
            method: "PATCH",
            path: "/vm",
            body: { state: "Paused" },
          })
          .pipe(
            Effect.flatMap((response) =>
              requireFirecrackerVmmSuccess("pause_setup_vm", response),
            ),
            Effect.asVoid,
          ),
      privateDisk: (target) =>
        path.join(
          config.host.jailRootBase,
          encodeLinuxCellRef(target.sliceRef),
          "firecracker",
          target.jailerId,
          "root",
          LINUX_JAIL_LAYOUT.privateDisk,
        ),
    })
    const releasePlace = (placeId: string) =>
      Ref.modify(places, (current) => {
        const next = new Map(current)
        next.delete(placeId)
        return [current.get(placeId), next] as const
      }).pipe(
        Effect.flatMap((cell) =>
          cell === undefined
            ? Effect.void
            : Deferred.succeed(cell.gone, undefined).pipe(
                Effect.andThen(cell.release),
              ),
        ),
      )
    const currentPlace = (operation: {
      readonly placeId: string
      readonly generation: number
    }) =>
      Ref.get(places).pipe(
        Effect.flatMap((current) => {
          const cell = current.get(operation.placeId)
          return cell === undefined ||
            cell.target.generation !== operation.generation
            ? Effect.fail(refused("stale_place"))
            : Effect.succeed(cell)
        }),
      )
    const releaseUnrenewed = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      for (const [placeId, cell] of yield* Ref.get(places)) {
        if (cell.leaseExpiresAtEpochMs > now) continue
        yield* Effect.logWarning(
          `The Gateway stopped renewing the lease on Firecracker place ${placeId}, so its VM is released.`,
        )
        yield* releasePlace(placeId)
      }
    })
    yield* Effect.forkScoped(
      releaseUnrenewed.pipe(
        Effect.repeat(Schedule.spaced(FIRECRACKER_LEASE_CHECK_INTERVAL)),
      ),
    )
    const releaseEnded = (ended: CellCustodianEndedVm) =>
      Effect.gen(function* () {
        const cell = yield* Ref.modify(places, (current) => {
          const found = current.get(ended.placeId)
          if (
            found === undefined ||
            found.target.generation !== ended.generation ||
            found.target.fence !== ended.fence
          )
            return [undefined, current] as const
          const next = new Map(current)
          next.delete(ended.placeId)
          return [found, next] as const
        })
        if (cell === undefined) return
        yield* Deferred.succeed(cell.gone, undefined)
        yield* Effect.logWarning(
          `The Firecracker VM of place ${ended.placeId} stopped on its own, as when it resets or powers off from inside, so its cell is released and the Gateway's next request for it is told the VM is gone.`,
        )
        yield* cell.release.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `The Firecracker VM of place ${ended.placeId} stopped on its own, and its cell was not released cleanly.`,
              Cause.pretty(cause),
            ),
          ),
          Effect.forkScoped,
        )
      })
    yield* Effect.forkScoped(
      Stream.runForEach(custodian.vmsEnded, releaseEnded),
    )
    const diskPaused = yield* Ref.make(new Set<string>())
    const guardDisk = Effect.gen(function* () {
      const available = yield* hostFreeBytes
      if (Option.isNone(available)) return
      const open = yield* Ref.get(places)
      if (available.value < FIRECRACKER_DISK_GUARD_FLOOR_BYTES) {
        const paused = yield* Ref.get(diskPaused)
        const next = new Set<string>()
        for (const [placeId, cell] of open) {
          const result = yield* vmm(cell.target, {
            method: "PATCH",
            path: "/vm",
            body: { state: "Paused" },
          }).pipe(Effect.exit)
          if (Exit.isSuccess(result) || paused.has(placeId)) next.add(placeId)
        }
        const newly = [...next].filter((placeId) => !paused.has(placeId))
        yield* Ref.set(diskPaused, next)
        if (newly.length > 0)
          yield* Effect.logWarning(
            `This computer has ${String(available.value)} bytes free, under the ${String(FIRECRACKER_DISK_GUARD_FLOOR_BYTES)} bytes Outer keeps free, so it paused ${String(newly.length)} Firecracker VM(s) until space is freed.`,
          )
        return
      }
      const paused = yield* Ref.get(diskPaused)
      if (
        paused.size === 0 ||
        available.value <
          FIRECRACKER_DISK_GUARD_FLOOR_BYTES +
            FIRECRACKER_DISK_GUARD_RESUME_MARGIN_BYTES
      )
        return
      yield* Ref.set(diskPaused, new Set())
      let resumed = 0
      for (const placeId of paused) {
        const cell = open.get(placeId)
        if (cell === undefined) continue
        const result = yield* vmm(cell.target, {
          method: "PATCH",
          path: "/vm",
          body: { state: "Resumed" },
        }).pipe(Effect.exit)
        if (Exit.isSuccess(result)) resumed += 1
        else
          yield* Effect.logWarning(
            `The Firecracker VM of place ${placeId}, paused for disk space, could not be resumed.`,
          )
      }
      if (resumed > 0)
        yield* Effect.logWarning(
          `This computer has ${String(available.value)} bytes free again, so Outer resumed ${String(resumed)} Firecracker VM(s) it paused for disk space.`,
        )
    })
    yield* Effect.forkScoped(
      guardDisk.pipe(
        Effect.repeat(Schedule.spaced(FIRECRACKER_DISK_GUARD_INTERVAL)),
      ),
    )
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        for (const placeId of (yield* Ref.get(places)).keys())
          yield* releasePlace(placeId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                `The Firecracker VM of place ${placeId} was not released cleanly as the privileged worker stopped; the next worker settles its cell before any VM opens.`,
                Cause.pretty(cause),
              ),
            ),
          )
      }).pipe(
        Effect.interruptible,
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () =>
            Ref.get(places).pipe(
              Effect.flatMap((left) =>
                Effect.logWarning(
                  `The privileged Firecracker worker stopped before it released every VM within 30 seconds; the next worker settles the cells of ${[...left.keys()].join(", ") || "the VM it was releasing"} before any VM opens.`,
                ),
              ),
            ),
        }),
      ),
    )
    return {
      execute: (
        operation: FirecrackerBrokerRequest["operation"],
        _peerProcessId?: number,
      ) =>
        Effect.gen(function* () {
          if (isFirecrackerSetupOperation(operation))
            return yield* operation.operation === "setup_commit"
              ? saving.withPermits(1)(setupOperations.execute(operation))
              : setupOperations.execute(operation)
          if (operation.operation === "capabilities")
            return yield* place.capabilities
          if (operation.operation === "outer_drive_ensure") {
            yield* outerDrives.ensure(namedFirecrackerOuterFiles(operation))
            return { ready: true }
          }
          if (operation.operation === "place_open") {
            yield* requirePriorCellsSettled
            if (
              (yield* Ref.get(places)).has(operation.placeId) ||
              opening.has(operation.placeId)
            )
              return yield* Effect.fail(refused("place_replay"))
            if (nextSlot > 32767)
              return yield* Effect.fail(refused("slot_exhaustion"))
            opening.add(operation.placeId)
            let vmProcessId: number | undefined
            const slotIndex = nextSlot
            nextSlot = slotIndex + 1
            const cellKey = `place:${operation.placeId}`
            return yield* Effect.gen(function* () {
              const policy = {
                mode: "deny_all" as const,
                allowedDomains: [],
                allowedUdpCidrs: [],
              }
              const setupDigest = operation.setup?.setupDigest ?? null
              const outerDrive = yield* outerDrives.ensure(
                namedFirecrackerOuterFiles(operation),
              )
              const resources = yield* firecrackerCellResources(
                operation.size,
                operation.diskBytes,
              )
              const machineIdentity = yield* firecrackerMachineIdentity({
                config: config.provider,
                ownerPrincipalRef: operation.ownerPrincipalRef,
                setupDigest,
                runtimeSha256: operation.runtimeSha256,
                execServerSha256: operation.execServerSha256,
                resources,
              })
              if (operation.spare === true)
                yield* awaitSaveInFlight(machineIdentity)
              const saved = yield* setupSnapshots
                .takeMachine(machineIdentity)
                .pipe(
                  Effect.catch((cause) =>
                    Effect.succeed({
                      _tag: "unusable" as const,
                      message: cause.message,
                    }),
                  ),
                )
              if (operation.spare === true && saved._tag !== "saved")
                return yield* Effect.fail(
                  refused(
                    "spare_unsaved",
                    "No memory save of this place exists for a spare VM to restore.",
                  ),
                )
              const open = (
                restore: Parameters<typeof place.placeCells.open>[0]["restore"],
              ) =>
                Effect.gen(function* () {
                  const egressPolicy = {
                    schemaVersion:
                      FIRECRACKER_EGRESS_POLICY_SNAPSHOT_SCHEMA_VERSION,
                    policyRef: `firecracker-deny-all:${cellKey}`,
                    policyFingerprint: yield* triggerSurfaceFingerprint(policy),
                    foldedAt: new Date(
                      yield* Clock.currentTimeMillis,
                    ).toISOString(),
                    foldedAtAdmission: true as const,
                    ...policy,
                  }
                  return yield* setupOperations.withLaunchDisk(
                    operation.setup,
                    (baseDisk) =>
                      place.placeCells.open({
                        identity: {
                          placeId: operation.placeId,
                          generation: operation.generation,
                          fence: operation.fence,
                        },
                        resources,
                        slotIndex,
                        egressPolicy,
                        execLease: operation.execLease,
                        baseDisk,
                        restore,
                        setupDigest,
                        execServerSha256: operation.execServerSha256,
                        outerDrive,
                        dial: {
                          listen: ({ target, uid, gid }) =>
                            dialTarget(target).pipe(
                              Effect.tap((named) =>
                                Effect.sync(() => {
                                  vmProcessId = named.vmProcessId
                                }),
                              ),
                              Effect.flatMap((named) =>
                                dialHost.listen({
                                  target,
                                  socketPath: named.socketPath,
                                  uid,
                                  gid,
                                }),
                              ),
                            ),
                        },
                      }),
                  )
                })
              return yield* withCell(
                saved._tag === "saved"
                  ? setupSnapshots.using(
                      saved.entry.key,
                      open({
                        disk: {
                          path: saved.diskPath,
                          sha256: saved.entry.disk.sha256,
                        },
                        snapshotPath: saved.snapshotPath,
                        memoryPath: saved.memoryPath,
                        leaseId: saved.entry.leaseId,
                        epoch: saved.entry.epoch,
                        tokenHash: saved.entry.tokenHash,
                      }),
                    )
                  : open(undefined),
                (cell) =>
                  Effect.gen(function* () {
                    const restored = cell.placeStart.restored
                    if (saved._tag === "saved" && !restored)
                      yield* setupSnapshots.discard(saved.entry.key)
                    if (operation.spare === true && !restored)
                      return yield* Effect.fail(
                        refused(
                          "spare_unrestored",
                          "The spare VM did not restore from its place's memory save.",
                        ),
                      )
                    const leaseExpiresAtEpochMs =
                      (yield* Clock.currentTimeMillis) +
                      FIRECRACKER_DIAL_LEASE_MS
                    const gone = yield* Deferred.make<void>()
                    yield* Ref.update(places, (current) =>
                      new Map(current).set(operation.placeId, {
                        target: cell.target,
                        execFence: cell.execFence,
                        release: cell.release.pipe(
                          Effect.ensuring(dialHost.unlisten(cell.target)),
                        ),
                        gone,
                        leaseExpiresAtEpochMs,
                        ownerPrincipalRef: operation.ownerPrincipalRef,
                        machineIdentity,
                        environmentDigest: cell.environmentDigest,
                        saved: restored,
                        spare: operation.spare === true,
                        folderSlots: new Map(),
                      }),
                    )
                    const placeStart: PlaceStart =
                      saved._tag === "unusable"
                        ? {
                            restored: false,
                            restoreFailure: `The memory saved for this place could not be used, so the VM booted instead: ${saved.message}`,
                          }
                        : cell.placeStart
                    return {
                      generation: cell.target.generation,
                      fence: cell.target.fence,
                      environmentDigest: cell.environmentDigest,
                      placeStart,
                      execFence: cell.execFence,
                      ...(vmProcessId === undefined ? {} : { vmProcessId }),
                    }
                  }),
                operation.spare === true ? "spare" : "task",
              )
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => opening.delete(operation.placeId)),
              ),
            )
          }
          if (operation.operation === "folder_disk_attach") {
            const cell = yield* currentPlace(operation)
            const holding = cell.folderSlots.get(operation.slot)
            if (holding !== undefined)
              return { attached: "taken" as const, serial: holding.serial }
            const image =
              operation.want === "fresh" || !folderImages.clones
                ? Option.none()
                : yield* folderImages.newest(
                    cell.ownerPrincipalRef,
                    operation.folderKey,
                  )
            if (
              !folderImages.clones ||
              (Option.isNone(image) && operation.want === "image")
            )
              return { attached: false }
            const slot: FirecrackerFolderSlot = {
              imageId: Option.isSome(image) ? image.value.record.imageId : null,
              serial: null,
            }
            cell.folderSlots.set(operation.slot, slot)
            const placed = yield* custodian
              .executeHostOperation({
                target: cell.target,
                command: {
                  operation: "folder_disk_place",
                  slot: operation.slot,
                  source: Option.isSome(image) ? image.value.path : null,
                  bytes: FIRECRACKER_FOLDER_DISK_BYTES,
                },
              })
              .pipe(
                Effect.flatMap(
                  Schema.decodeUnknownEffect(
                    Schema.Struct({ serial: Schema.String }),
                  ),
                ),
                Effect.tap((placed) =>
                  Effect.sync(() => {
                    slot.serial = placed.serial
                  }),
                ),
                Effect.tap(() =>
                  vmm(cell.target, {
                    method: "PATCH",
                    path: `/drives/${firecrackerFolderSlotDrive(operation.slot)}`,
                    body: {
                      drive_id: firecrackerFolderSlotDrive(operation.slot),
                      path_on_host: firecrackerFolderSlotJailPath(
                        operation.slot,
                      ),
                    },
                  }),
                ),
                Effect.onError(() =>
                  Effect.sync(() => cell.folderSlots.delete(operation.slot)),
                ),
              )
            return {
              attached: true,
              serial: placed.serial,
              image: Option.isSome(image)
                ? {
                    imageId: image.value.record.imageId,
                    label: image.value.record.label,
                  }
                : null,
            }
          }
          if (operation.operation === "folder_disk_release") {
            const cell = yield* currentPlace(operation)
            if (!cell.folderSlots.has(operation.slot)) return { released: true }
            yield* custodian.executeHostOperation({
              target: cell.target,
              command: {
                operation: "folder_disk_place",
                slot: operation.slot,
                source: null,
                bytes: FIRECRACKER_FOLDER_PLACEHOLDER_BYTES,
              },
            })
            yield* vmm(cell.target, {
              method: "PATCH",
              path: `/drives/${firecrackerFolderSlotDrive(operation.slot)}`,
              body: {
                drive_id: firecrackerFolderSlotDrive(operation.slot),
                path_on_host: firecrackerFolderSlotJailPath(operation.slot),
              },
            })
            cell.folderSlots.delete(operation.slot)
            return { released: true }
          }
          if (operation.operation === "folder_image_save") {
            const cell = yield* currentPlace(operation)
            if (!folderImages.clones)
              return {
                saved: false,
                reason: "this computer's disk cannot clone files",
              }
            if (!cell.folderSlots.has(operation.slot))
              return {
                saved: false,
                reason: "the VM's folder disk slot holds no disk",
              }
            const available = yield* hostFreeBytes
            if (
              Option.isSome(available) &&
              available.value < 2 * FIRECRACKER_DISK_GUARD_FLOOR_BYTES
            )
              return {
                saved: false,
                reason: `this computer has only ${String(available.value)} bytes free`,
              }
            const staging = yield* folderImages.stage
            yield* custodian
              .executeHostOperation({
                target: cell.target,
                command: {
                  operation: "folder_disk_export",
                  slot: operation.slot,
                  directory: staging,
                },
              })
              .pipe(
                Effect.onError(() =>
                  fs
                    .remove(staging, { recursive: true, force: true })
                    .pipe(Effect.ignore),
                ),
              )
            const kept = yield* folderImages.publish({
              ownerPrincipalRef: cell.ownerPrincipalRef,
              folderKey: operation.folderKey,
              staging,
              label: operation.label,
            })
            return {
              saved: true,
              imageId: kept.imageId,
              allocatedBytes: kept.allocatedBytes,
            }
          }
          if (operation.operation === "place_save") {
            const cell = yield* currentPlace(operation)
            const saving = yield* Ref.modify(places, (current) =>
              current.get(operation.placeId) !== cell ||
              cell.saved ||
              cell.spare ||
              cell.folderSlots.size > 0
                ? ([false, current] as const)
                : ([
                    true,
                    new Map(current).set(operation.placeId, {
                      ...cell,
                      saved: true,
                    }),
                  ] as const),
            )
            if (!saving)
              return yield* Effect.fail(
                refused(
                  "place_saved",
                  "This VM's memory is saved already, or it was restored from a save.",
                ),
              )
            const published = yield* saveMachine({
              target: cell.target,
              execFence: cell.execFence,
              identity: cell.machineIdentity,
            })
            yield* Ref.update(places, (current) => {
              const live = current.get(operation.placeId)
              return live?.target !== cell.target
                ? current
                : new Map(current).set(operation.placeId, {
                    ...live,
                    release: published.pipe(Effect.ensuring(live.release)),
                  })
            })
            return { saved: true }
          }
          if (operation.operation === "place_claim") {
            const cell = yield* currentPlace(operation)
            const claimed = yield* Ref.modify(places, (current) =>
              current.get(operation.placeId) !== cell ||
              !cell.spare ||
              cell.ownerPrincipalRef !== operation.ownerPrincipalRef
                ? ([false, current] as const)
                : ([
                    true,
                    new Map(current).set(operation.placeId, {
                      ...cell,
                      spare: false,
                    }),
                  ] as const),
            )
            if (!claimed)
              return yield* Effect.fail(
                refused(
                  "spare_refused",
                  "This VM is not a spare VM its owner can claim.",
                ),
              )
            return {
              generation: cell.target.generation,
              fence: cell.target.fence,
              environmentDigest: cell.environmentDigest,
              placeStart: { restored: true },
              execFence: cell.execFence,
            }
          }
          if (operation.operation === "place_list")
            return {
              places: [...(yield* Ref.get(places))].map(([placeId, cell]) => ({
                placeId,
                generation: cell.target.generation,
                fence: cell.target.fence,
                spare: cell.spare,
              })),
            }
          if (operation.operation === "place_release") {
            const live = (yield* Ref.get(places)).get(
              operation.reference.placeId,
            )
            if (
              live !== undefined &&
              live.target.generation === operation.reference.generation &&
              live.target.fence === operation.reference.fence
            ) {
              yield* releasePlace(operation.reference.placeId)
              return { released: true }
            }
            yield* place.placeCells.fence(operation.reference)
            const name = yield* settling.withPermits(1)(
              recoverFirecrackerOwnedCell(
                config,
                operation.reference,
                host,
                kernel,
              ),
            )
            unsettled.delete(name)
            return { released: true }
          }
          const cell = yield* currentPlace(operation)
          const whileHeld = <A, E, R>(held: Effect.Effect<A, E, R>) =>
            held.pipe(
              Effect.raceFirst(
                Deferred.await(cell.gone).pipe(
                  Effect.andThen(Effect.fail(refused("stale_place"))),
                ),
              ),
            )
          switch (operation.operation) {
            case "place_sample":
              return yield* whileHeld(broker.slice.sample(cell.target))
            case "place_network": {
              const networkNamespace = path.join(
                config.host.networkNamespaceRoot,
                encodeLinuxCellRef(cell.target.sliceRef),
              )
              yield* whileHeld(
                kernel
                  .attachNetworkCard(networkNamespace)
                  .pipe(Effect.andThen(verifyNetwork(cell.target, false))),
              )
              return { networkNamespace }
            }
            case "place_renew": {
              const leaseExpiresAtEpochMs =
                (yield* Clock.currentTimeMillis) + FIRECRACKER_DIAL_LEASE_MS
              yield* Ref.update(places, (current) =>
                current.get(operation.placeId) === cell
                  ? new Map(current).set(operation.placeId, {
                      ...cell,
                      leaseExpiresAtEpochMs,
                    })
                  : current,
              )
              return { leaseExpiresAtEpochMs }
            }
          }
          return yield* Effect.fail(refused("operation_unknown"))
        }).pipe(
          Effect.provide(services),
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
          Effect.mapError((error) =>
            error instanceof FirecrackerPrivilegedBrokerError
              ? error
              : refused(
                  error instanceof PlaceError ? error.code : "operation_failed",
                  error instanceof PlaceError ? error.message : undefined,
                ),
          ),
        ),
    }
  })
