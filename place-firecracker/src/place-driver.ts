import { EXEC_WORKSPACE_ROOT_BASE, fillExecSpare } from "@outer/exec-server"
import {
  requireExecRunResponse,
  reseedGuestEntropy,
  visorInitEntropyReseed,
} from "@outermachines/visor/agent/exec"
import { type ExecHandedOverRuntime } from "@outermachines/visor/agent/spare"
import {
  execAtCapacity,
  execRefusalAtCapacity,
  execServerRefusal,
  type ExecFenceMetadata,
  type ExecServerResponse,
  EXEC_COMMAND_PROTOCOL_VERSION,
} from "@outermachines/visor/agent/protocol"
import { requireExecResponseEpoch } from "@outermachines/visor/agent/fence"
import {
  attachExecServerProcess,
  dialExecServerSocket,
  exchangeExecServer,
} from "@outermachines/visor/agent/socket-client"
import {
  MACHINE_SAVE_ROOM_REFUSAL_CODE,
  PlaceCapabilityReportSchema,
  PlaceDriver,
  PlaceDriverHost,
  PlaceError,
  makeMachineSaveRoom,
  placeError,
  placeErrorFromVisor,
  type PlaceDriverExecTarget,
  type PlaceDriverPreparation,
  type PlaceDriverPrepared,
  type PlaceDriverRequest,
  type PlaceProvisionReadiness,
} from "@outer/services/place"
import { RuntimeExecutableIdentitySchema } from "@outer/services/runtime-executable"
import { localPlacesStopSilently } from "@outer/services/host-process"
import { VisorError } from "@outermachines/visor/shared/errors"
import { EXEC_SCRIPT_MAX_TIMEOUT_MS } from "@outermachines/visor/agent/script"
import { canonicalJson } from "@outer/utils/canonical-json"
import * as Crypto from "@outer/utils/crypto"
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  type Types,
} from "effect"
import * as Hex from "effect/encoding/Hex"
import {
  FIRECRACKER_DRIVER_FINGERPRINT,
  FIRECRACKER_PROVIDER_ID,
} from "#firecracker/driver"
import { FirecrackerSliceSampleSchema } from "@outermachines/visor/firecracker/host-broker"
import {
  FIRECRACKER_HOST_UNSUPPORTED,
  firecrackerHostRefusal,
  firecrackerHostSupported,
} from "@outermachines/visor/firecracker/host-architecture"
import {
  FIRECRACKER_ACTIVE_CELL_LIMIT,
  FIRECRACKER_CELL_RESOURCES,
  firecrackerCellResources,
  firecrackerMemoryReservationBytes,
} from "@outermachines/visor/firecracker/vms"
import { makeFirecrackerBrokerClient } from "@outermachines/visor/firecracker/client"
import {
  FIRECRACKER_BROKER_REQUEST_LIFETIME_MS,
  FIRECRACKER_VM_LEASE_MS,
  FirecrackerFolderDiskAttachedSchema,
  FirecrackerFolderImageSavedSchema,
  FirecrackerVmListedSchema,
  FirecrackerVmOpenedSchema,
  FirecrackerPrivilegedBrokerError,
  FirecrackerSetupSnapshotSummarySchema,
  FirecrackerSnapshotBegunSchema,
  type FirecrackerBrokerRequest,
  type FirecrackerLaunchSetup,
  type FirecrackerAgentFilesRequest,
} from "@outermachines/visor/firecracker/protocol"
import { firecrackerCapabilityProviderMatchesLaunch } from "#firecracker/privileged-provider-binding"
import {
  FIRECRACKER_LOCATOR_PATH,
  firecrackerBrokerMismatch,
  firecrackerProvisionReadiness,
  notInstalled,
  readFirecrackerInstalledImageForOuter,
  readFirecrackerLocator,
  type FirecrackerBrokerLocator,
} from "#firecracker/broker-readiness"
import { firecrackerReadinessChanges } from "@outermachines/visor/firecracker/liveness"
import { OUTER_FIRECRACKER_INSTALL_PATHS } from "#firecracker/install-layout"
import type { VmLease } from "@outermachines/visor/firecracker/lease"
import { FIRECRACKER_PROVIDER_BRIDGE_PATH } from "#firecracker/privileged-provider-bridge"
import {
  FIRECRACKER_WHEN_IDLE_FLAG,
  makeFirecrackerInstalledPart,
} from "#firecracker/installed-part"
import { FIRECRACKER_CELL_CUSTODIAN_SCHEMA_VERSION } from "@outermachines/visor/firecracker/cell-custodian"
import { makeFirecrackerNetworkCards } from "@outermachines/visor/firecracker/network-card"
import { makeFirecrackerOuterFiles } from "#firecracker/outer-files"
import {
  makeFirecrackerHeldRecord,
  type FirecrackerTakenDial,
} from "#firecracker/driver-held-record"
import {
  FirecrackerBootSectionFailed,
  runFirecrackerBootSections,
} from "@outermachines/visor/firecracker/snapshot-operations"
import {
  FIRECRACKER_PLACE_FRAME_MAX_BYTES,
  FIRECRACKER_VM_SETUP_DEADLINE_MARGIN_MS,
  SetupAbortSchema,
  decode,
  firecrackerLaunchSetup,
  firecrackerSetupSnapshotKeyOf,
  snapshotFirecrackerVmSetup,
  verifiedFirecrackerPlan,
} from "#firecracker/vm-setup-driver"
import { totalmem } from "node:os"

const FIRECRACKER_TASK_PLACE_KIND = "firecracker-task-place.v1" as const
const OUTER_EGRESS_REFUSAL_HEADER = "X-Outer-Broker-Refusal"
const OUTER_EGRESS_REFUSAL_SUBJECT = "the egress broker"
const FIRECRACKER_PLACE_ID = "firecracker"
const FIRECRACKER_REPLAY_SETTLE = Duration.millis(500)
const FIRECRACKER_SWEEP_SPACING = Duration.seconds(2)
const FIRECRACKER_SWEEP_WINDOW = Duration.millis(
  FIRECRACKER_BROKER_REQUEST_LIFETIME_MS + 10_000,
)

const FIRECRACKER_KEPT_UNTAKEN = Duration.minutes(16)
const FIRECRACKER_DIAL_WAIT = Duration.seconds(30)

const FIRECRACKER_PLACE_GONE =
  "This Task's Firecracker VM is gone: the root broker on this computer no longer holds it, as when the broker's worker restarts or the broker is updated, so the next call opens a new VM."

const RecoverySchema = Schema.Struct({
  kind: Schema.Literal(FIRECRACKER_TASK_PLACE_KIND),
  taskId: Schema.NonEmptyString,
  identity: Schema.NonEmptyString,
  reference: Schema.Struct({
    schemaVersion: Schema.Literal(FIRECRACKER_CELL_CUSTODIAN_SCHEMA_VERSION),
    placeId: Schema.NonEmptyString,
    generation: Schema.Int.check(Schema.isGreaterThan(0)),
    fence: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
})
type Reference = Schema.Schema.Type<typeof RecoverySchema>["reference"]
type Opened = Schema.Schema.Type<typeof FirecrackerVmOpenedSchema>
type Admitted = Opened & { readonly admitted: ExecServerResponse }

type BootSetup = {
  readonly kind: "setup"
  readonly buildId: string
  readonly key: string
  readonly planDigest: string
  readonly launch: FirecrackerLaunchSetup
  readonly execFence: ExecFenceMetadata
  readonly request: PlaceDriverPreparation
  readonly agentFiles: FirecrackerAgentFilesRequest
}

type BootOpen = {
  readonly kind: "open"
  readonly keptExecServerSha256?: string | undefined
  readonly request: PlaceDriverPreparation
  readonly opened: Admitted
  readonly reference: Reference
  readonly target: PlaceDriverExecTarget
}

type DialHeld = FirecrackerTakenDial & {
  readonly relaySocketPath: string
  readonly fence: ExecFenceMetadata
}

type SpareHeld = {
  readonly placeId: string
  readonly opened: Admitted
  readonly reference: Reference
  readonly namespace: string
  readonly request: PlaceDriverRequest<"spare">
  readonly setupDigest: string | undefined
  readonly runtime: ExecHandedOverRuntime | undefined
  claimed: boolean
}

type BuildHeld = {
  readonly buildId: string
  readonly namespace: string
  readonly planDigest: string
}

const strict = { onExcessProperty: "error" as const }

const refused = (message: string, cause?: unknown) =>
  placeError({ code: "validation_failed", message, cause })

const brokerFailure = (message: string) => (cause: unknown) => {
  if (cause instanceof PlaceError || cause instanceof VisorError)
    return placeErrorFromVisor(cause)
  if (
    cause instanceof FirecrackerPrivilegedBrokerError &&
    cause.code === "cells_full"
  )
    return placeError({
      code: "resource_exhausted",
      message: cause.message,
      retryable: true,
      cause,
    })
  if (
    cause instanceof FirecrackerPrivilegedBrokerError &&
    (cause.code === "stale_vm" || cause.code === "stale_lease")
  )
    return placeError({
      code: "shutdown",
      message: FIRECRACKER_PLACE_GONE,
      cause,
    })
  if (cause instanceof FirecrackerPrivilegedBrokerError) {
    const mismatch = firecrackerBrokerMismatch(cause)
    if (Option.isSome(mismatch))
      return placeError({
        code: "provider_unavailable",
        message: mismatch.value,
        retryable: true,
        cause,
      })
  }
  return placeError({
    code: "provider_unavailable",
    message: `${message}: ${cause instanceof Error ? cause.message.slice(0, 1024) : String(cause)}`,
    retryable: true,
    cause,
  })
}

const stale = (cause: unknown) =>
  cause instanceof FirecrackerPrivilegedBrokerError &&
  (cause.code === "stale_vm" ||
    cause.code === "stale_lease" ||
    cause.code === "setup_build_unknown")

type PlaceAtFence = {
  readonly placeId: string
  readonly generation: number
  readonly fence: number
}

const keyOf = (reference: { placeId: string; generation: number }) =>
  `${reference.placeId}#${String(reference.generation)}`

const replayed = (cause: unknown) =>
  cause instanceof FirecrackerPrivilegedBrokerError &&
  cause.code === "vm_replay"

const referenceOf = (listed: {
  readonly placeId: string
  readonly generation: number
  readonly fence: number
}): Reference => ({
  schemaVersion: FIRECRACKER_CELL_CUSTODIAN_SCHEMA_VERSION,
  placeId: listed.placeId,
  generation: listed.generation,
  fence: listed.fence,
})

const answeredAtCapacity = (command: Schema.Json) => (answer: Schema.Json) => {
  const refusal = execServerRefusal(answer)
  return Option.isSome(refusal) && execRefusalAtCapacity(refusal.value)
    ? Effect.fail(
        execAtCapacity(
          typeof command === "object" &&
            command !== null &&
            "action" in command &&
            typeof command.action === "string"
            ? command.action
            : "the request",
        ),
      )
    : Effect.succeed(answer)
}

const unsupportedDriver = (reason: string) =>
  PlaceDriver.of({
    inspect: () => Effect.succeed({ supported: false, reason }),
    "provisioner.ready": () => Effect.succeed({ ready: false, reason }),
  })

const makeFirecrackerDriver = Effect.gen(function* () {
  const host = yield* PlaceDriverHost
  const opening = host.opening
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const crypto = yield* Crypto.Crypto
  const services = Context.make(Crypto.Crypto, crypto).pipe(
    Context.add(FileSystem.FileSystem, fs),
    Context.add(Path.Path, path),
  )
  const layerScope = yield* Effect.scope
  const architecture = process.arch === "arm64" ? "arm64" : "x64"
  const located = yield* Ref.make(Option.none<FirecrackerBrokerLocator>())
  const locator = Effect.gen(function* () {
    const cached = yield* Ref.get(located)
    if (Option.isSome(cached)) return cached.value
    const read = yield* readFirecrackerLocator
    if (Option.isNone(read))
      return yield* Effect.fail(
        placeError({
          code: "provider_unavailable",
          message: notInstalled.reason,
        }),
      )
    yield* Ref.set(located, read)
    return read.value
  }).pipe(Effect.provideService(FileSystem.FileSystem, fs))
  const request = (operation: FirecrackerBrokerRequest["operation"]) =>
    locator.pipe(
      Effect.flatMap(makeFirecrackerBrokerClient),
      Effect.flatMap((client) => client.request(operation)),
      Effect.provide(services),
    )
  const decoded =
    <A, I>(schema: Schema.Codec<A, I>, message: string) =>
    (operation: FirecrackerBrokerRequest["operation"]) =>
      request(operation).pipe(
        Effect.flatMap(decode(schema)),
        Effect.mapError(brokerFailure(message)),
      )
  const leases = new Map<string, VmLease>()
  const leaseIfHeld = (reference: { placeId: string; generation: number }) => {
    const lease = leases.get(keyOf(reference))
    return lease === undefined ? {} : { lease }
  }
  const leasedRequest = (
    reference: { placeId: string; generation: number },
    operation: (lease: VmLease) => FirecrackerBrokerRequest["operation"],
  ) =>
    Effect.suspend(() => {
      const lease = leases.get(keyOf(reference))
      return lease === undefined
        ? Effect.fail(
            new FirecrackerPrivilegedBrokerError({
              code: "stale_lease",
              message: "This Gateway holds no lease on that Firecracker VM.",
            }),
          )
        : request(operation(lease))
    })
  const setupBroker = { request }
  const networkCards = yield* makeFirecrackerNetworkCards({
    privateStateRoot: opening.privateStateRoot,
    refusalHeader: OUTER_EGRESS_REFUSAL_HEADER,
    refusalSubject: OUTER_EGRESS_REFUSAL_SUBJECT,
    releaseRoot: locator.pipe(Effect.map((found) => found.releaseRoot)),
    handOver: (reference, socketPath) =>
      leasedRequest(reference, (lease) => ({
        operation: "vm_network",
        placeId: reference.placeId,
        generation: reference.generation,
        lease,
        socketPath,
      })).pipe(
        Effect.asVoid,
        Effect.mapError(
          brokerFailure("The broker did not hand this VM its network card"),
        ),
      ),
  }).pipe(Effect.provide(services))
  const image = locator.pipe(
    Effect.flatMap(readFirecrackerInstalledImageForOuter),
    Effect.provide(services),
    Effect.mapError(
      brokerFailure("The Firecracker VM image on this computer is unreadable"),
    ),
  )
  const outerFiles = yield* makeFirecrackerOuterFiles(opening.dataRoot)
  const saveRoom = yield* makeMachineSaveRoom
  const installedPart = yield* makeFirecrackerInstalledPart({
    locator: readFirecrackerLocator.pipe(
      Effect.orElseSucceed(() => Option.none<FirecrackerBrokerLocator>()),
      Effect.provideService(FileSystem.FileSystem, fs),
    ),
    architecture,
  })
  const cryptoFailed = brokerFailure("This computer's cryptography failed")
  const randomHex = (bytes: number) =>
    crypto.randomBytes(bytes).pipe(
      Effect.map((value) => Hex.encode(value)),
      Effect.mapError(cryptoFailed),
    )
  const boots = new Map<string, BootSetup | BootOpen>()
  const renewals = new Map<string, Fiber.Fiber<unknown>>()
  const leased = new Map<string, Reference>()
  const disposable = new Set<string>()
  const spares = new Map<string, SpareHeld>()
  const builds = new Map<string, BuildHeld>()
  let tracking = true
  const known = new Set<string>()
  const adopted = new Set<string>()
  const reopenFences = new Map<string, number>()
  const dials = new Map<string, DialHeld>()
  const keptDials = new Map<
    string,
    { reference: Reference; lease: VmLease; dial: FirecrackerTakenDial }
  >()
  const keepsTaskVms = yield* Ref.make(true)
  const buildDials = new Map<
    string,
    { readonly instanceId: string; readonly relaySocketPath: string }
  >()
  const endBuildDial = (buildId: string, reason: string) =>
    Effect.suspend(() => {
      const dial = buildDials.get(buildId)
      buildDials.delete(buildId)
      return dial === undefined
        ? Effect.void
        : host
            .endDialIn({ instanceId: dial.instanceId, reason })
            .pipe(Effect.ignore)
    })
  const endDial = (
    reference: { placeId: string; generation: number },
    reason: string,
  ) =>
    Effect.suspend(() => {
      const dial = dials.get(keyOf(reference))
      dials.delete(keyOf(reference))
      return dial === undefined
        ? Effect.void
        : host
            .endDialIn({ instanceId: dial.instanceId, reason })
            .pipe(Effect.ignore)
    }).pipe(Effect.ensuring(networkCards.end(reference)))
  const admitDialed = (input: {
    readonly relaySocketPath: string
    readonly fence: ExecFenceMetadata
    readonly placeId: string
    readonly installs?: true
  }) =>
    Effect.gen(function* () {
      const answer = yield* exchangeExecServer(
        input.relaySocketPath,
        {
          protocol: EXEC_COMMAND_PROTOCOL_VERSION,
          commandId: `admit:${input.placeId}:${String(input.fence.epoch)}`,
          action: "admit",
          leaseId: input.fence.leaseId,
          epoch: input.fence.epoch,
          hostTimeUnixMs: yield* Clock.currentTimeMillis,
        },
        input.installs === true ? [input.fence] : [],
      )
      return yield* requireExecResponseEpoch(input.fence, answer)
    }).pipe(
      Effect.mapError((cause) =>
        refused(
          `This Firecracker VM's exec server did not admit its Gateway: ${cause.message}`,
          cause,
        ),
      ),
    )
  const reseedDialed = (input: {
    readonly relaySocketPath: string
    readonly fence: ExecFenceMetadata
    readonly commandId: string
  }) =>
    reseedGuestEntropy({
      fence: input.fence,
      commandId: input.commandId,
      entropy: crypto.randomBytes(64),
      argv: visorInitEntropyReseed,
      run: (request) =>
        exchangeExecServer(input.relaySocketPath, request).pipe(
          Effect.flatMap((response) =>
            requireExecRunResponse({ request, response }),
          ),
        ),
    }).pipe(
      Effect.mapError((cause) =>
        refused(
          `This Firecracker VM, started from saved memory, did not take fresh entropy: ${cause.message}`,
          cause,
        ),
      ),
    )
  const quiesceDialed = (dial: DialHeld, placeId: string) =>
    exchangeExecServer(dial.relaySocketPath, {
      protocol: EXEC_COMMAND_PROTOCOL_VERSION,
      commandId: `flush:${placeId}:${String(dial.fence.epoch)}`,
      action: "quiesce",
      leaseId: dial.fence.leaseId,
      epoch: dial.fence.epoch,
    }).pipe(
      Effect.flatMap((answer) => requireExecResponseEpoch(dial.fence, answer)),
      Effect.asVoid,
    )
  const releasedCut = (listed: PlaceAtFence) =>
    Effect.sync(() => {
      const key = keyOf(listed)
      reopenFences.set(
        key,
        Math.max(reopenFences.get(key) ?? 0, listed.fence + 1),
      )
    })
  const fenceToOpen = (place: PlaceAtFence) =>
    Math.max(place.fence, reopenFences.get(keyOf(place)) ?? place.fence)
  const sweeping = yield* Semaphore.make(1)
  const held = yield* makeFirecrackerHeldRecord(opening.privateStateRoot)
  const claim = (placeId: string) =>
    sweeping.withPermits(1)(
      Effect.sync(() => {
        if (tracking) known.add(placeId)
      }),
    )

  const forget = (reference: Reference) =>
    Effect.suspend(() => {
      adopted.delete(keyOf(reference))
      leases.delete(keyOf(reference))
      return held.forget(reference.placeId)
    })
  const renewOnce = (reference: Reference) =>
    Effect.suspend(() => {
      const presented = leases.get(keyOf(reference))
      return leasedRequest(reference, (lease) => ({
        operation: "lease_renew",
        placeId: reference.placeId,
        generation: reference.generation,
        lease,
      })).pipe(
        Effect.catchIf(
          (cause) =>
            cause instanceof FirecrackerPrivilegedBrokerError &&
            cause.code === "stale_lease" &&
            presented !== undefined &&
            leases.get(keyOf(reference)) !== presented,
          () => Effect.void,
        ),
      )
    })
  const renew = (reference: Reference) =>
    renewOnce(reference).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        stale(cause)
          ? Effect.logWarning(
              "The privileged Firecracker broker no longer holds this VM, so its lease is not renewed again.",
              reference,
            ).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  leased.delete(keyOf(reference))
                  disposable.delete(keyOf(reference))
                }),
              ),
              Effect.andThen(forget(reference)),
              Effect.andThen(
                endDial(
                  reference,
                  "its Firecracker VM is gone from the broker",
                ),
              ),
              Effect.as(false),
            )
          : Effect.logWarning(
              "The privileged Firecracker broker did not renew this VM's lease.",
              cause instanceof Error ? cause.message : String(cause),
            ).pipe(Effect.as(true)),
      ),
      Effect.delay(Duration.millis(FIRECRACKER_VM_LEASE_MS / 4)),
      Effect.repeat({ while: (kept) => kept }),
      Effect.ensuring(
        Effect.sync(() => {
          renewals.delete(keyOf(reference))
        }),
      ),
    )
  const dropLease = (reference: Reference) =>
    Effect.suspend(() => {
      const fiber = renewals.get(keyOf(reference))
      renewals.delete(keyOf(reference))
      leased.delete(keyOf(reference))
      disposable.delete(keyOf(reference))
      return fiber === undefined ? Effect.void : Fiber.interrupt(fiber)
    })
  const releasePlace = (reference: Reference) =>
    dropLease(reference).pipe(
      Effect.andThen(networkCards.end(reference)),
      Effect.andThen(
        request({
          operation: "vm_delete",
          reference,
          ...leaseIfHeld(reference),
        }).pipe(
          Effect.mapError(
            brokerFailure(
              "The privileged Firecracker broker did not release the VM",
            ),
          ),
        ),
      ),
      Effect.ensuring(forget(reference)),
      Effect.ensuring(endDial(reference, "its Firecracker VM was released")),
      Effect.asVoid,
    )
  const holdLease = (reference: Reference, jobExpiresAt?: number) =>
    Effect.gen(function* () {
      const key = keyOf(reference)
      if (renewals.has(key)) return
      leased.set(key, reference)
      if (jobExpiresAt !== undefined) disposable.add(key)
      const renewing =
        jobExpiresAt === undefined
          ? renew(reference)
          : renew(reference).pipe(
              Effect.timeoutOption(
                Math.max(0, jobExpiresAt - (yield* Clock.currentTimeMillis)),
              ),
              Effect.flatMap((ended) => {
                if (Option.isSome(ended) || leased.get(key) !== reference)
                  return Effect.void
                renewals.delete(key)
                return releasePlace(reference).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "The expired job VM could not be released.",
                      error.message,
                    ),
                  ),
                )
              }),
            )
      const fiber = yield* Effect.forkIn(renewing, layerScope)
      renewals.set(key, fiber)
    })
  const dialedIn = (instanceId: string, vm: string) =>
    host
      .dialInConnected({
        instanceId,
        withinMs: Duration.toMillis(FIRECRACKER_DIAL_WAIT),
      })
      .pipe(
        Effect.mapError((cause) =>
          placeError({
            code: "launch_failed",
            message:
              cause.code === "launch_failed"
                ? `${vm} started, but its exec server never connected to Outer within ${String(Duration.toSeconds(FIRECRACKER_DIAL_WAIT))} seconds, so Outer ended that VM.`
                : `${vm} started, but Outer could not use its exec server, so Outer ended that VM: ${cause.message}`,
            retryable: false,
            cause,
          }),
        ),
      )
  const giveWayKept = Effect.suspend(() => {
    const first = keptDials.entries().next()
    if (first.done === true) return Effect.succeed(false)
    const [key, kept] = first.value
    keptDials.delete(key)
    return Effect.logInfo(
      "A VM kept for its Task to take back after a Gateway restart gave way, so that another VM could open.",
      { placeId: kept.reference.placeId, taskId: kept.dial.taskId },
    ).pipe(
      Effect.andThen(releasePlace(kept.reference).pipe(Effect.ignore)),
      Effect.as(true),
    )
  })
  const givingWayToKept = <A, E, R>(
    open: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    open.pipe(
      Effect.catchIf(
        (cause) =>
          cause instanceof FirecrackerPrivilegedBrokerError &&
          cause.code === "cells_full",
        (cause) =>
          giveWayKept.pipe(
            Effect.flatMap((gave) =>
              gave ? givingWayToKept(open) : Effect.fail(cause),
            ),
          ),
      ),
    )
  const takeOverCut = (place: {
    readonly placeId: string
    readonly generation: number
  }) =>
    Effect.gen(function* () {
      const { places } = yield* decoded(
        FirecrackerVmListedSchema,
        "The Firecracker broker did not list its VMs",
      )({ operation: "vm_list" })
      const listed = places.find(
        (candidate) => candidate.placeId === place.placeId,
      )
      if (listed === undefined) {
        yield* Effect.sleep(FIRECRACKER_REPLAY_SETTLE)
        return
      }
      const key = keyOf(listed)
      if (
        listed.generation > place.generation ||
        (renewals.has(key) && !adopted.has(key))
      )
        yield* refused(
          "The privileged Firecracker broker already holds a live VM for this Task place, so it was not opened again.",
        )
      yield* Effect.logInfo(
        "The Firecracker VM of a call cut when the place driver's process ended is released, so the retried call opens this Task place again.",
        { placeId: listed.placeId, generation: listed.generation },
      )
      yield* releasePlace(referenceOf(listed))
      yield* releasedCut(listed)
    })
  const openedOnce = (
    place: PlaceAtFence,
    operationAt: (
      fence: number,
    ) => Effect.Effect<
      Extract<
        FirecrackerBrokerRequest["operation"],
        { readonly operation: "vm_create" }
      >,
      PlaceError
    >,
    deadlineEpochMs: number,
  ): Effect.Effect<
    Schema.Json,
    FirecrackerPrivilegedBrokerError | PlaceError
  > =>
    Effect.suspend(() => operationAt(fenceToOpen(place))).pipe(
      Effect.flatMap((operation) =>
        request(operation).pipe(
          Effect.catchIf(replayed, (cause) =>
            Effect.gen(function* () {
              if ((yield* Clock.currentTimeMillis) >= deadlineEpochMs)
                return yield* Effect.fail(cause)
              yield* takeOverCut(operation)
              return yield* openedOnce(place, operationAt, deadlineEpochMs)
            }),
          ),
        ),
      ),
    )

  const endpointOf = (relaySocketPath: string) => ({
    path: relaySocketPath,
    link: "local" as const,
  })
  const targetOf = (input: {
    readonly relaySocketPath: string
    readonly fence: ExecFenceMetadata
    readonly runtime?: ExecHandedOverRuntime | undefined
  }): PlaceDriverExecTarget => ({
    endpoint: endpointOf(input.relaySocketPath),
    fence: input.fence,
    workspaceBase: EXEC_WORKSPACE_ROOT_BASE,
    maxFrameBytes: FIRECRACKER_PLACE_FRAME_MAX_BYTES,
    guestPlatform: "linux",
    ...(input.runtime === undefined ? {} : { runtimeHandOff: input.runtime }),
  })

  const requireProfile = (input: {
    readonly binding: PlaceDriverPreparation["binding"]
    readonly provider: PlaceDriverPreparation["preparation"]["provider"]
  }) =>
    Effect.gen(function* () {
      const report = yield* decoded(
        PlaceCapabilityReportSchema,
        "The Firecracker broker did not report its capabilities",
      )({ operation: "host_check" })
      const profile = report.profiles.find(
        (candidate) =>
          candidate.profileId === input.binding.profileId &&
          candidate.profileFingerprint === input.binding.profileFingerprint,
      )
      if (
        profile === undefined ||
        report.profiles.filter(
          (candidate) => candidate.profileId === input.binding.profileId,
        ).length !== 1 ||
        report.validatorFingerprint !== FIRECRACKER_DRIVER_FINGERPRINT ||
        !report.supportedCustodies.includes("validator_constructed") ||
        !firecrackerCapabilityProviderMatchesLaunch(
          report.provider,
          input.provider,
        )
      )
        return yield* refused(
          "Privileged host capabilities differ from the profile this Task place was placed on.",
        )
      return profile
    })
  const requireTaskProfile = (input: PlaceDriverPreparation) =>
    Effect.gen(function* () {
      const profile = yield* requireProfile({
        binding: input.binding,
        provider: input.preparation.provider,
      })
      const runtime = input.artifact.manifest.identity
      if (
        input.place.providerId !== FIRECRACKER_PROVIDER_ID ||
        input.place.profileId !== profile.profileId ||
        input.place.workspaceIsolationOwner !== "place_owned"
      )
        return yield* refused(
          "Privileged host capabilities differ from the profile this Task place was placed on.",
        )
      if (
        !Schema.toEquivalence(RuntimeExecutableIdentitySchema)(
          input.runtimeAdmission.parentExecutable,
          runtime,
        ) ||
        input.runtimeAdmission.artifactContentAddress !== runtime.sha256
      )
        return yield* refused(
          "The Task place's worker admission names another runtime than the Gateway's own.",
        )
      return profile
    })

  const launchOf = (input: {
    readonly plan: PlaceDriverRequest<"vmSetup.key">["plan"]
    readonly snapshotKey: string | null
  }) =>
    firecrackerLaunchSetup(input).pipe(
      Effect.provide(services),
      Effect.mapError(
        brokerFailure("The Firecracker VM setup could not be read"),
      ),
    )
  const snapshotKey = (input: {
    readonly plan: PlaceDriverRequest<"vmSetup.key">["plan"]
    readonly ownerPrincipalRef: string
  }) =>
    Effect.gen(function* () {
      const plan = yield* verifiedFirecrackerPlan(input.plan)
      const installed = yield* image
      const key = yield* firecrackerSetupSnapshotKeyOf({
        ownerPrincipalRef: input.ownerPrincipalRef,
        plan,
        image: {
          rootfsSha256: installed.rootfs.sha256,
          kernelSha256: installed.kernel.sha256,
        },
      })
      return { plan, key }
    }).pipe(
      Effect.provide(services),
      Effect.mapError(
        brokerFailure("The Firecracker VM setup could not be read"),
      ),
    )
  const snapshotOf = (snapshotRef: string) =>
    snapshotFirecrackerVmSetup({ broker: setupBroker, snapshotRef })
  const beginBuild = (input: {
    readonly key: string
    readonly prebuild: boolean
    readonly deadlineEpochMs: number
    readonly artifact: PlaceDriverPreparation["artifact"]
    readonly agentFiles: FirecrackerAgentFilesRequest
  }) =>
    Effect.gen(function* () {
      const buildId = yield* randomHex(16)
      if (!(yield* held.buildBegun(buildId)))
        return yield* placeError({
          code: "shutdown",
          message:
            "The Firecracker place driver is closing, so it begins no VM setup build.",
        })
      const dial = yield* host.dialIn({
        instanceKey: `vm-setup:${buildId}`,
      })
      buildDials.set(buildId, {
        instanceId: dial.instanceId,
        relaySocketPath: dial.relaySocketPath,
      })
      const abort = request({ operation: "snapshot_abort", buildId }).pipe(
        Effect.ignore,
        Effect.ensuring(held.buildEnded(buildId)),
        Effect.ensuring(endBuildDial(buildId, "its VM setup did not begin")),
      )
      const begun = yield* decoded(
        FirecrackerSnapshotBegunSchema,
        "Firecracker VM setup could not boot its VM",
      )({
        operation: "snapshot_begin",
        buildId,
        deadlineEpochMs: input.deadlineEpochMs,
        prebuild: input.prebuild,
        runtimeSha256: input.artifact.manifest.identity.sha256,
        execServerSha256: input.artifact.execServer.sha256,
        agentFiles: input.agentFiles,
        dial: {
          instanceId: dial.instanceId,
          credential: dial.credential,
          handoverSocketPath: dial.handoverSocketPath,
          notifySocketPath: dial.notifySocketPath,
        },
      }).pipe(Effect.onError(() => abort))
      const fence = yield* Effect.gen(function* () {
        if (begun.vmProcessId !== undefined)
          yield* host
            .dialInLaunched({
              instanceId: dial.instanceId,
              processId: begun.vmProcessId,
            })
            .pipe(Effect.ignore)
        const connected = yield* dialedIn(
          dial.instanceId,
          "The Firecracker VM that builds this place's setup",
        )
        yield* admitDialed({
          relaySocketPath: dial.relaySocketPath,
          fence: connected.fence,
          placeId: `setup-${buildId}`,
        })
        return connected.fence
      }).pipe(Effect.onError(() => abort))
      return {
        buildId,
        target: targetOf({
          relaySocketPath: dial.relaySocketPath,
          fence,
        }),
      }
    })
  const commitBuild = (input: {
    readonly buildId: string
    readonly key: string
    readonly namespace: string
    readonly planDigest: string
    readonly harnessInstalls: PlaceDriverRequest<"vmSetup.commit">["harnessInstalls"]
  }) =>
    decoded(
      FirecrackerSetupSnapshotSummarySchema,
      "Firecracker VM setup could not save its snapshot",
    )({
      operation: "snapshot_commit",
      buildId: input.buildId,
      key: input.key,
      namespace: input.namespace,
      planDigest: input.planDigest,
      metadata: input.harnessInstalls.map((install) => ({
        ...install,
      })),
    }).pipe(
      Effect.onError(() =>
        request({ operation: "snapshot_abort", buildId: input.buildId }).pipe(
          Effect.ignore,
        ),
      ),
      Effect.ensuring(held.buildEnded(input.buildId)),
      Effect.ensuring(endBuildDial(input.buildId, "its VM setup was saved")),
    )
  const abortBuild = (buildId: string) =>
    decoded(
      SetupAbortSchema,
      "Firecracker VM setup could not be stopped",
    )({ operation: "snapshot_abort", buildId }).pipe(
      Effect.ensuring(held.buildEnded(buildId)),
      Effect.ensuring(endBuildDial(buildId, "its VM setup was stopped")),
      Effect.asVoid,
    )

  const openPlace = (input: {
    readonly request: PlaceDriverPreparation
    readonly launch: FirecrackerLaunchSetup | undefined
    readonly agentFiles: FirecrackerAgentFilesRequest
  }) =>
    Effect.gen(function* () {
      const place = input.request.place
      yield* claim(place.placeId)
      const instanceKey =
        input.request.preparation.disposableJob?.reservationId ??
        `vm:task:${input.request.preparation.taskId}:${input.request.preparation.identity}`
      const dial = yield* host.dialIn({ instanceKey })
      const dialEnds = host
        .endDialIn({
          instanceId: dial.instanceId,
          reason: "its Firecracker VM did not open",
        })
        .pipe(Effect.ignore)
      const jobExpiresAt = input.request.preparation.disposableJob
        ? input.request.preparation.expiresAtEpochMs
        : undefined
      const deadlineEpochMs = Math.min(
        jobExpiresAt ?? Infinity,
        (yield* Clock.currentTimeMillis) +
          FIRECRACKER_BROKER_REQUEST_LIFETIME_MS,
      )
      const opened = yield* givingWayToKept(
        openedOnce(
          place,
          (fence) =>
            Effect.succeed({
              operation: "vm_create" as const,
              placeId: place.placeId,
              generation: place.generation,
              fence,
              namespace: canonicalJson(
                input.request.preparation.ownerPrincipal,
              ),
              size: input.request.preparation.placeSize,
              diskBytes: input.request.preparation.placeDiskBytes,
              setup: input.launch,
              runtimeSha256: input.request.artifact.manifest.identity.sha256,
              execServerSha256: input.request.artifact.execServer.sha256,
              agentFiles: input.agentFiles,
              dial: {
                instanceId: dial.instanceId,
                credential: dial.credential,
                handoverSocketPath: dial.handoverSocketPath,
                notifySocketPath: dial.notifySocketPath,
              },
            }),
          deadlineEpochMs,
        ),
      ).pipe(
        Effect.flatMap(decode(FirecrackerVmOpenedSchema)),
        Effect.mapError(
          brokerFailure("The Firecracker VM could not be opened"),
        ),
        Effect.onError(() => dialEnds),
      )
      const reference: Reference = {
        schemaVersion: FIRECRACKER_CELL_CUSTODIAN_SCHEMA_VERSION,
        placeId: place.placeId,
        generation: opened.generation,
        fence: opened.fence,
      }
      leases.set(keyOf(reference), opened.lease)
      if (opened.generation !== place.generation) {
        yield* releasePlace(reference).pipe(Effect.ignore)
        return yield* refused(
          "The privileged Firecracker broker opened a foreign place generation.",
        )
      }
      dials.set(keyOf(reference), {
        instanceKey,
        instanceId: dial.instanceId,
        taskId: input.request.preparation.taskId,
        identity: input.request.preparation.identity,
        environmentDigest: opened.environmentDigest,
        execServerSha256: input.request.artifact.execServer.sha256,
        relaySocketPath: dial.relaySocketPath,
        fence: opened.execFence,
      })
      yield* holdLease(reference, jobExpiresAt)
      return yield* Effect.gen(function* () {
        if (opened.vmProcessId !== undefined)
          yield* host
            .dialInLaunched({
              instanceId: dial.instanceId,
              processId: opened.vmProcessId,
            })
            .pipe(Effect.ignore)
        const { fence } = yield* dialedIn(
          dial.instanceId,
          "This Task's Firecracker VM",
        )
        const admitted = yield* admitDialed({
          relaySocketPath: dial.relaySocketPath,
          fence,
          placeId: place.placeId,
        })
        if (opened.start.restored)
          yield* reseedDialed({
            relaySocketPath: dial.relaySocketPath,
            fence,
            commandId: `${place.placeId}:entropy`,
          })
        else
          yield* runFirecrackerBootSections({
            sections: input.launch?.bootSections ?? [],
            fence: { leaseId: fence.leaseId, epoch: fence.epoch },
            processIdPrefix: `boot:task-place:${place.placeId}`,
            deadlineEpochMs: input.request.preparation.expiresAtEpochMs,
            exchange: (request) =>
              exchangeExecServer(dial.relaySocketPath, request).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
                Effect.mapError((cause) =>
                  refused(
                    `This Firecracker VM's exec server did not answer a boot section: ${cause.message}`,
                    cause,
                  ),
                ),
              ),
            attach: (request) =>
              attachExecServerProcess(
                dialExecServerSocket(dial.relaySocketPath),
                request,
                { stopsSilently: localPlacesStopSilently },
              ),
          }).pipe(
            Effect.mapError((error) =>
              error instanceof FirecrackerBootSectionFailed
                ? refused(
                    `A boot section of this Firecracker VM, ${error.failure.label}, ${error.failure.timedOut ? "timed out" : `exited with ${String(error.failure.exitCode)}`}.`,
                  )
                : refused(
                    `This Firecracker VM's boot sections did not run: ${error instanceof Error ? error.message : String(error)}`,
                    error,
                  ),
            ),
          )
        const held = dials.get(keyOf(reference))
        if (held !== undefined) dials.set(keyOf(reference), { ...held, fence })
        const boot: BootOpen = {
          kind: "open",
          request: input.request,
          opened: { ...opened, execFence: fence, admitted },
          reference,
          target: targetOf({
            relaySocketPath: dial.relaySocketPath,
            fence,
          }),
        }
        return boot
      }).pipe(Effect.onError(() => releasePlace(reference).pipe(Effect.ignore)))
    })

  const prepared = (input: {
    readonly request: PlaceDriverPreparation
    readonly opened: Admitted
    readonly reference: Reference
    readonly target: PlaceDriverExecTarget
  }): Effect.Effect<PlaceDriverPrepared> =>
    input.request.preparation.disposableJob
      ? Effect.succeed(preparedOf(input))
      : networkCards.ensure(input.reference).pipe(
          Effect.map((egressFile) => ({
            ...preparedOf(input),
            ...(Option.isSome(egressFile)
              ? { networkCard: { egressFile: egressFile.value } }
              : {}),
          })),
        )

  const preparedOf = (input: {
    readonly request: PlaceDriverPreparation
    readonly opened: Admitted
    readonly reference: Reference
    readonly target: PlaceDriverExecTarget
  }): PlaceDriverPrepared => {
    const prepared: Types.Mutable<PlaceDriverPrepared> = {
      recoveryHandle: {
        kind: FIRECRACKER_TASK_PLACE_KIND,
        taskId: input.request.preparation.taskId,
        identity: input.request.preparation.identity,
        reference: input.reference,
      },
      value: {
        providerId: FIRECRACKER_PROVIDER_ID,
        placeId: input.reference.placeId,
        generation: input.reference.generation,
      },
      environmentDigest: input.opened.environmentDigest,
      placeStart: input.opened.start,
      processId: `task-place:${input.request.place.placeId}:g${String(input.request.place.generation)}`,
      target: input.target,
    }
    const dial = dials.get(keyOf(input.reference))
    if (dial) prepared.instanceId = dial.instanceId
    const job = input.request.preparation.disposableJob
    if (job) prepared.disposableJob = job.reservationId
    return prepared
  }

  const requireExecServer = (
    opened: Admitted,
    execServerSha256: string,
  ): Effect.Effect<void, PlaceError> =>
    opened.admitted.execServerDigest === execServerSha256
      ? Effect.void
      : Effect.fail(
          refused(
            `This VM runs exec server ${opened.admitted.execServerDigest ?? "of no stated build"} instead of ${execServerSha256} from its read-only Outer drive, so it was not used.`,
          ),
        )

  const saveMachine = (reference: Reference) =>
    leasedRequest(reference, (lease) => ({
      operation: "vm_save",
      placeId: reference.placeId,
      generation: reference.generation,
      lease,
    })).pipe(
      Effect.andThen(saveRoom.found),
      Effect.catch((cause) =>
        (cause instanceof FirecrackerPrivilegedBrokerError &&
        cause.code === MACHINE_SAVE_ROOM_REFUSAL_CODE
          ? saveRoom.refused(
              `No spare VM waits ready on this computer, so each VM Task boots: the last VM to boot could not save its memory, since ${cause.message}. VMs save again once that much is free.`,
            )
          : Effect.void
        ).pipe(
          Effect.andThen(
            Effect.logWarning(
              "Firecracker did not save this VM's memory; the next VM Task boots.",
              cause instanceof Error ? cause.message : String(cause),
            ),
          ),
        ),
      ),
      Effect.asVoid,
    )

  const recoveryOf = (handle: Schema.Json) =>
    Schema.decodeUnknownEffect(
      RecoverySchema,
      strict,
    )(handle).pipe(
      Effect.mapError(() =>
        refused("This recovery handle is not a Firecracker Task place's."),
      ),
    )

  const relayOf = (
    of: PlaceDriverRequest<"endpoint">["of"],
  ): Effect.Effect<string | undefined, PlaceError> => {
    if (of.kind === "prepared")
      return recoveryOf(of.recoveryHandle).pipe(
        Effect.map(
          (handle) => dials.get(keyOf(handle.reference))?.relaySocketPath,
        ),
      )
    if (of.kind === "boot") {
      const boot = boots.get(of.bootId)
      return Effect.succeed(
        boot === undefined
          ? undefined
          : boot.kind === "setup"
            ? buildDials.get(boot.buildId)?.relaySocketPath
            : dials.get(keyOf(boot.reference))?.relaySocketPath,
      )
    }
    if (of.kind === "spare") {
      const spare = spares.get(of.spareId)
      return Effect.succeed(
        spare === undefined
          ? undefined
          : dials.get(keyOf(spare.reference))?.relaySocketPath,
      )
    }
    const build = builds.get(of.key)
    return Effect.succeed(
      build === undefined
        ? undefined
        : buildDials.get(build.buildId)?.relaySocketPath,
    )
  }

  const endBoot = (bootId: string) =>
    Effect.gen(function* () {
      const boot = boots.get(bootId)
      boots.delete(bootId)
      if (boot === undefined) return
      if (boot.kind === "setup")
        yield* abortBuild(boot.buildId).pipe(Effect.ignore)
      else yield* releasePlace(boot.reference).pipe(Effect.ignore)
    })

  const readiness: Effect.Effect<PlaceProvisionReadiness> =
    firecrackerProvisionReadiness(opening.computerId).pipe(
      Effect.provide(services),
      Effect.flatMap((ready) =>
        ready.ready
          ? saveRoom.readiness
          : Effect.succeed<PlaceProvisionReadiness>(ready),
      ),
    )

  yield* firecrackerReadinessChanges([
    FIRECRACKER_LOCATOR_PATH,
    OUTER_FIRECRACKER_INSTALL_PATHS.callerRecordPath,
    OUTER_FIRECRACKER_INSTALL_PATHS.socketPath,
    FIRECRACKER_PROVIDER_BRIDGE_PATH,
  ]).pipe(
    Stream.provideService(FileSystem.FileSystem, fs),
    Stream.provideService(Path.Path, path),
    Stream.tap(() => Ref.set(located, Option.none())),
    Stream.merge(saveRoom.changes),
    Stream.runForEach(() =>
      host.emit({ kind: "readiness-changed", placeId: FIRECRACKER_PLACE_ID }),
    ),
    Effect.ignore,
    Effect.forkIn(layerScope),
  )

  const sweep = (first: boolean) =>
    decoded(
      FirecrackerVmListedSchema,
      "The Firecracker broker did not list its VMs",
    )({ operation: "vm_list" }).pipe(
      Effect.flatMap(({ places }) =>
        Effect.gen(function* () {
          yield* Effect.forEach(
            places,
            (listed) =>
              sweeping.withPermits(1)(
                Effect.gen(function* () {
                  if (known.has(listed.placeId)) return
                  known.add(listed.placeId)
                  const reference = referenceOf(listed)
                  const takenLease = listed.spare
                    ? undefined
                    : held.takenLease(listed)
                  if (takenLease !== undefined) {
                    adopted.add(keyOf(listed))
                    leases.set(keyOf(listed), takenLease)
                    yield* holdLease(reference)
                    const dial = held.keptDial(listed)
                    if (dial !== undefined) {
                      keptDials.set(keyOf(listed), {
                        reference,
                        lease: takenLease,
                        dial,
                      })
                      yield* Effect.logInfo(
                        "The Firecracker place driver keeps a VM that dials in to the Gateway for its Task to take back.",
                        { placeId: listed.placeId, taskId: dial.taskId },
                      )
                      yield* Effect.sleep(FIRECRACKER_KEPT_UNTAKEN).pipe(
                        Effect.andThen(
                          Effect.suspend(() =>
                            keptDials.delete(keyOf(listed))
                              ? Effect.logInfo(
                                  "No Task took back its kept Firecracker VM within 16 minutes, so it is released.",
                                  { placeId: listed.placeId },
                                ).pipe(Effect.andThen(releasePlace(reference)))
                              : Effect.void,
                          ),
                        ),
                        Effect.ignore,
                        Effect.forkIn(layerScope),
                      )
                    }
                    return
                  }
                  yield* Effect.logInfo(
                    "The Firecracker place driver releases a VM no live Task of this Gateway took, left by its process before this one.",
                    {
                      placeId: listed.placeId,
                      generation: listed.generation,
                      spare: listed.spare,
                    },
                  )
                  yield* request({
                    operation: "vm_delete",
                    reference,
                  }).pipe(Effect.ignore)
                  if (!listed.spare) yield* releasedCut(listed)
                }),
              ),
            { discard: true },
          )
          if (first)
            yield* held.forgetUnlisted(
              new Set(places.map((listed) => listed.placeId)),
            )
        }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logDebug(
              "The Firecracker place driver could not list the broker's VMs to take back or release those its process before this one left.",
              cause,
            ),
      ),
    )

  yield* Effect.gen(function* () {
    yield* Effect.forEach(
      held.priorBuilds,
      (buildId) =>
        request({ operation: "snapshot_abort", buildId }).pipe(
          Effect.ignore,
          Effect.andThen(held.buildEnded(buildId)),
        ),
      { discard: true },
    )
    yield* sweep(true)
    yield* sweep(false).pipe(
      Effect.repeat(
        Schedule.spaced(FIRECRACKER_SWEEP_SPACING).pipe(
          Schedule.upTo({ duration: FIRECRACKER_SWEEP_WINDOW }),
        ),
      ),
    )
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        tracking = false
        known.clear()
      }),
    ),
    Effect.forkIn(layerScope),
  )

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* held.closeBuilds
      for (const bootId of boots.keys()) yield* endBoot(bootId)
      for (const [spareId, spare] of spares) {
        spares.delete(spareId)
        yield* releasePlace(spare.reference).pipe(Effect.ignore)
      }
      for (const build of builds.values())
        yield* abortBuild(build.buildId).pipe(Effect.ignore)
      builds.clear()
      for (const buildId of yield* held.openBuilds)
        yield* abortBuild(buildId).pipe(Effect.ignore)
      const keeps = yield* Ref.get(keepsTaskVms)
      for (const reference of leased.values()) {
        if (
          keeps &&
          !disposable.has(keyOf(reference)) &&
          (dials.has(keyOf(reference)) || keptDials.has(keyOf(reference)))
        )
          continue
        yield* releasePlace(reference).pipe(Effect.ignore)
      }
    }),
  )
  const keptFor = (preparation: PlaceDriverPreparation["preparation"]) =>
    [...keptDials.values()].find(
      (kept) =>
        kept.dial.taskId === preparation.taskId &&
        kept.dial.identity === preparation.identity,
    )
  const resumeKept = (input: PlaceDriverPreparation) =>
    Effect.gen(function* () {
      const found = keptFor(input.preparation)
      if (found === undefined) return Option.none<BootOpen>()
      keptDials.delete(keyOf(found.reference))
      const resumed = yield* host.resumeDialIn({
        instanceKey: found.dial.instanceKey,
      })
      if (resumed === null) {
        yield* Effect.logInfo(
          "A kept Firecracker VM's exec server did not come back to this Gateway, so the VM is released and the Task opens a new one.",
          { placeId: found.reference.placeId },
        )
        yield* releasePlace(found.reference).pipe(Effect.ignore)
        return Option.none<BootOpen>()
      }
      dials.set(keyOf(found.reference), {
        ...found.dial,
        instanceId: resumed.instanceId,
        relaySocketPath: resumed.relaySocketPath,
        fence: resumed.fence,
      })
      const admitted = yield* admitDialed({
        relaySocketPath: resumed.relaySocketPath,
        fence: resumed.fence,
        placeId: found.reference.placeId,
      }).pipe(
        Effect.onError(() => releasePlace(found.reference).pipe(Effect.ignore)),
      )
      yield* Effect.logInfo(
        "A Task took back the Firecracker VM a Gateway before this one left running.",
        { placeId: found.reference.placeId, taskId: found.dial.taskId },
      )
      const boot: BootOpen = {
        kind: "open",
        keptExecServerSha256: found.dial.execServerSha256,
        request: input,
        opened: {
          generation: found.reference.generation,
          fence: found.reference.fence,
          environmentDigest: Schema.decodeUnknownSync(
            FirecrackerVmOpenedSchema.fields.environmentDigest,
          )(found.dial.environmentDigest),
          start: { restored: false },
          execFence: resumed.fence,
          lease: found.lease,
          admitted,
        },
        reference: found.reference,
        target: targetOf({
          relaySocketPath: resumed.relaySocketPath,
          fence: resumed.fence,
        }),
      }
      return Option.some(boot)
    })

  const units = firecrackerMemoryReservationBytes(
    FIRECRACKER_CELL_RESOURCES.memoryBytes,
  )

  return PlaceDriver.of({
    inspect: () =>
      readiness.pipe(
        Effect.map((ready) => ({
          supported: true,
          providerId: FIRECRACKER_PROVIDER_ID,
          ready: ready.ready,
          ...(ready.ready ? {} : { reason: ready.reason }),
          placesHeld: renewals.size,
          spares: spares.size,
          boots: boots.size,
          builds: builds.size,
        })),
      ),
    capacity: ({ preparation }) =>
      locator.pipe(
        Effect.andThen(firecrackerCellResources(preparation.placeSize)),
        Effect.flatMap((resources) =>
          Effect.sync(() => ({
            limit: totalmem(),
            units: Math.max(
              units,
              firecrackerMemoryReservationBytes(resources.memoryBytes),
            ),
            active: FIRECRACKER_ACTIVE_CELL_LIMIT,
          })),
        ),
        Effect.mapError(brokerFailure("Firecracker's room could not be read")),
      ),
    "prepare.boot": (input) =>
      Effect.gen(function* () {
        const bootId = yield* randomHex(16)
        yield* requireTaskProfile(input)
        const kept = input.preparation.disposableJob
          ? Option.none<BootOpen>()
          : yield* resumeKept(input)
        if (Option.isSome(kept)) {
          boots.set(bootId, kept.value)
          return { bootId, setup: "ready" as const, target: kept.value.target }
        }
        const staged = yield* outerFiles
          .stage(input.artifact)
          .pipe(Effect.provide(services))
        const setup = input.setup
        if (setup !== undefined) {
          const { plan, key } = yield* snapshotKey(setup)
          if (plan.setupSections.length > 0) {
            const existing = yield* snapshotOf(key)
            if (existing === null) {
              const launch = yield* launchOf({
                plan,
                snapshotKey: key,
              })
              const build = yield* beginBuild({
                key,
                prebuild: false,
                deadlineEpochMs:
                  input.preparation.expiresAtEpochMs -
                  FIRECRACKER_VM_SETUP_DEADLINE_MARGIN_MS,
                artifact: input.artifact,
                agentFiles: staged,
              })
              boots.set(bootId, {
                kind: "setup",
                buildId: build.buildId,
                key,
                planDigest: plan.planDigest,
                launch,
                execFence: build.target.fence,
                request: input,
                agentFiles: staged,
              })
              return {
                bootId,
                setup: "needed" as const,
                target: build.target,
              }
            }
          }
        }
        const launch =
          setup === undefined
            ? undefined
            : yield* snapshotKey(setup).pipe(
                Effect.flatMap(({ plan, key }) =>
                  launchOf({
                    plan,
                    snapshotKey: plan.setupSections.length > 0 ? key : null,
                  }),
                ),
              )
        const boot = yield* openPlace({
          request: input,
          launch,
          agentFiles: staged,
        })
        boots.set(bootId, boot)
        return { bootId, setup: "ready" as const, target: boot.target }
      }),
    "prepare.setupDone": ({ bootId, harnessInstalls }) =>
      Effect.gen(function* () {
        const boot = boots.get(bootId)
        if (boot === undefined || boot.kind !== "setup")
          return yield* refused(
            "This Firecracker VM boot is not waiting for its setup.",
          )
        yield* commitBuild({
          buildId: boot.buildId,
          key: boot.key,
          namespace: canonicalJson(boot.request.preparation.ownerPrincipal),
          planDigest: boot.planDigest,
          harnessInstalls,
        }).pipe(Effect.onError(() => Effect.sync(() => boots.delete(bootId))))
        const opened = yield* openPlace({
          request: boot.request,
          launch: boot.launch,
          agentFiles: boot.agentFiles,
        }).pipe(Effect.onError(() => Effect.sync(() => boots.delete(bootId))))
        boots.set(bootId, opened)
        return null
      }),
    "prepare.take": ({ bootId }) =>
      Effect.gen(function* () {
        const boot = boots.get(bootId)
        if (boot === undefined || boot.kind !== "open")
          return yield* refused("This Firecracker VM boot is not ready.")
        boots.delete(bootId)
        return yield* Effect.gen(function* () {
          yield* requireExecServer(
            boot.opened,
            boot.keptExecServerSha256 ??
              boot.request.artifact.execServer.sha256,
          )
          const dial = dials.get(keyOf(boot.reference))
          if (dial === undefined)
            return yield* placeError({
              code: "shutdown",
              message: FIRECRACKER_PLACE_GONE,
            })
          if (
            !boot.opened.start.restored &&
            boot.keptExecServerSha256 === undefined
          )
            yield* quiesceDialed(dial, boot.reference.placeId).pipe(
              Effect.andThen(saveMachine(boot.reference)),
              Effect.catch((cause) =>
                Effect.logWarning(
                  "Firecracker did not save this VM's memory; the next VM Task boots.",
                  cause.message,
                ),
              ),
            )
          if (boot.request.preparation.disposableJob)
            return yield* prepared(boot)
          yield* held.take({
            ...boot.reference,
            lease: boot.opened.lease,
            dial: {
              instanceKey: dial.instanceKey,
              instanceId: dial.instanceId,
              taskId: dial.taskId,
              identity: dial.identity,
              environmentDigest: dial.environmentDigest,
              execServerSha256: dial.execServerSha256,
            },
          })
          return yield* prepared(boot)
        }).pipe(
          Effect.onError(() =>
            releasePlace(boot.reference).pipe(Effect.ignore),
          ),
        )
      }),
    "prepare.abort": ({ bootId }) => endBoot(bootId).pipe(Effect.as(null)),
    close: ({ recoveryHandle }) =>
      recoveryOf(recoveryHandle).pipe(
        Effect.flatMap((handle) => releasePlace(handle.reference)),
        Effect.as(null),
      ),
    release: ({ preparation, recoveryHandle, returnsToTask }) =>
      Effect.gen(function* () {
        const handle = yield* recoveryOf(recoveryHandle)
        if (
          handle.taskId !== preparation.taskId ||
          handle.identity !== preparation.identity
        )
          return yield* refused(
            "The Firecracker Task place's recovery changed its Task owner.",
          )
        if (
          returnsToTask === true &&
          (keptDials.has(keyOf(handle.reference)) ||
            held.keptDial(handle.reference) !== undefined)
        )
          return { kept: true as const }
        yield* releasePlace(handle.reference)
        return null
      }),
    "folderDisk.attach": ({ recoveryHandle, slot, folderKey, want }) =>
      Effect.gen(function* () {
        const handle = yield* recoveryOf(recoveryHandle)
        const attached = yield* leasedRequest(handle.reference, (lease) => ({
          operation: "disk_attach",
          placeId: handle.reference.placeId,
          generation: handle.reference.generation,
          lease,
          slot,
          folderKey,
          want,
        })).pipe(
          Effect.flatMap(decode(FirecrackerFolderDiskAttachedSchema)),
          Effect.mapError(
            brokerFailure("The VM's folder disk could not be attached"),
          ),
        )
        if (attached.attached === "taken")
          return {
            kind: "taken" as const,
            device:
              attached.serial === null
                ? null
                : { kind: "block" as const, serial: attached.serial },
          }
        return attached.attached
          ? {
              kind: "attached" as const,
              device: { kind: "block" as const, serial: attached.serial },
              image: attached.image,
            }
          : null
      }),
    "folderDisk.release": ({ recoveryHandle, slot }) =>
      Effect.gen(function* () {
        const handle = yield* recoveryOf(recoveryHandle)
        yield* leasedRequest(handle.reference, (lease) => ({
          operation: "disk_detach",
          placeId: handle.reference.placeId,
          generation: handle.reference.generation,
          lease,
          slot,
        })).pipe(
          Effect.catchIf(stale, () => Effect.void),
          Effect.mapError(
            brokerFailure("The VM's folder disk could not be let go"),
          ),
        )
        return null
      }),
    "folderImage.save": ({ recoveryHandle, slot, folderKey, label }) =>
      Effect.gen(function* () {
        const handle = yield* recoveryOf(recoveryHandle)
        const saved = yield* leasedRequest(handle.reference, (lease) => ({
          operation: "disk_save",
          placeId: handle.reference.placeId,
          generation: handle.reference.generation,
          lease,
          slot,
          folderKey,
          label,
        })).pipe(
          Effect.flatMap(decode(FirecrackerFolderImageSavedSchema)),
          Effect.mapError(
            brokerFailure("The Folder's disk image could not be saved"),
          ),
        )
        if (!saved.saved) {
          yield* Effect.logInfo(
            `The Folder's disk image was not saved: ${saved.reason}.`,
          )
          return null
        }
        return { imageId: saved.imageId, allocatedBytes: saved.allocatedBytes }
      }),
    stopping: ({ how }) =>
      Ref.set(keepsTaskVms, how === "silent").pipe(Effect.as(null)),
    sample: ({ recoveryHandle }) =>
      Effect.gen(function* () {
        const handle = yield* recoveryOf(recoveryHandle)
        const sample = yield* leasedRequest(handle.reference, (lease) => ({
          operation: "vm_sample",
          placeId: handle.reference.placeId,
          generation: handle.reference.generation,
          lease,
        })).pipe(
          Effect.flatMap(decode(FirecrackerSliceSampleSchema)),
          Effect.map(Option.some),
          Effect.catchIf(stale, () => Effect.succeed(Option.none())),
          Effect.mapError(brokerFailure("The VM could not be sampled")),
        )
        if (Option.isNone(sample)) return null
        const at = yield* Clock.currentTimeMillis
        return {
          processId: null,
          rssBytes: sample.value.rssBytes,
          cpuTimeMs: sample.value.cpuTimeMs,
          processCount: sample.value.processCount,
          openFileCount: null,
          sampledAt: new Date(at).toISOString(),
        }
      }),
    endpoint: ({ of }) =>
      relayOf(of).pipe(
        Effect.map((relaySocketPath) =>
          relaySocketPath === undefined
            ? { kind: "gone" as const }
            : {
                kind: "endpoint" as const,
                endpoint: endpointOf(relaySocketPath),
              },
        ),
      ),
    spare: (input) =>
      Effect.gen(function* () {
        yield* requireProfile({
          binding: input.binding,
          provider: input.preparation.provider,
        })
        const namespace = canonicalJson(input.preparation.ownerPrincipal)
        const launch =
          input.setupPlan === undefined
            ? undefined
            : yield* launchOf({
                plan: input.setupPlan,
                snapshotKey: null,
              })
        const staged = yield* outerFiles
          .stage(input.artifact)
          .pipe(Effect.provide(services))
        const spareId = yield* randomHex(16)
        const placeId = `place:spare-${spareId}`
        yield* claim(placeId)
        const instanceKey = `vm:spare:${spareId}`
        const dial = yield* host.dialIn({ instanceKey })
        const dialEnds = host
          .endDialIn({
            instanceId: dial.instanceId,
            reason: "its spare Firecracker VM did not open",
          })
          .pipe(Effect.ignore)
        const opened = yield* request({
          operation: "vm_create",
          placeId,
          generation: 1,
          fence: 1,
          namespace,
          size: input.preparation.placeSize,
          diskBytes: input.preparation.placeDiskBytes,
          setup: launch,
          runtimeSha256: input.artifact.manifest.identity.sha256,
          execServerSha256: input.artifact.execServer.sha256,
          agentFiles: staged,
          spare: true,
          dial: {
            instanceId: dial.instanceId,
            credential: dial.credential,
            handoverSocketPath: dial.handoverSocketPath,
            notifySocketPath: dial.notifySocketPath,
          },
        }).pipe(
          Effect.flatMap(decode(FirecrackerVmOpenedSchema)),
          Effect.map(Option.some),
          Effect.catchIf(
            (cause) =>
              cause instanceof FirecrackerPrivilegedBrokerError &&
              (cause.code === "spare_unsaved" ||
                cause.code === "spare_unrestored" ||
                cause.code === "cells_full"),
            () => Effect.succeed(Option.none<Opened>()),
          ),
          Effect.mapError(
            brokerFailure("The Firecracker spare VM could not be opened"),
          ),
          Effect.onError(() => dialEnds),
        )
        if (Option.isNone(opened)) {
          yield* dialEnds
          return null
        }
        const reference: Reference = {
          schemaVersion: FIRECRACKER_CELL_CUSTODIAN_SCHEMA_VERSION,
          placeId,
          generation: opened.value.generation,
          fence: opened.value.fence,
        }
        leases.set(keyOf(reference), opened.value.lease)
        dials.set(keyOf(reference), {
          instanceKey,
          instanceId: dial.instanceId,
          taskId: instanceKey,
          identity: instanceKey,
          environmentDigest: opened.value.environmentDigest,
          execServerSha256: input.artifact.execServer.sha256,
          relaySocketPath: dial.relaySocketPath,
          fence: opened.value.execFence,
        })
        yield* holdLease(reference)
        const dialed = yield* Effect.gen(function* () {
          if (opened.value.vmProcessId !== undefined)
            yield* host
              .dialInLaunched({
                instanceId: dial.instanceId,
                processId: opened.value.vmProcessId,
              })
              .pipe(Effect.ignore)
          const { fence } = yield* dialedIn(
            dial.instanceId,
            "A spare Firecracker VM",
          )
          const admitted = yield* admitDialed({
            relaySocketPath: dial.relaySocketPath,
            fence,
            placeId,
          })
          yield* reseedDialed({
            relaySocketPath: dial.relaySocketPath,
            fence,
            commandId: `${placeId}:entropy`,
          })
          const held = dials.get(keyOf(reference))
          if (held !== undefined)
            dials.set(keyOf(reference), { ...held, fence })
          return { fence, admitted }
        }).pipe(
          Effect.onError(() => releasePlace(reference).pipe(Effect.ignore)),
        )
        const handOff = yield* fillExecSpare({
          fence: dialed.fence,
          runtime: {
            processId: `task-place:${placeId}:spare-runtime`,
            artifactDigest: input.artifact.manifest.identity.sha256,
          },
          admission: input.runtimeAdmission,
          launchExpiresAt: new Date(
            input.preparation.expiresAtEpochMs,
          ).toISOString(),
          exchange: (command) =>
            exchangeExecServer(dial.relaySocketPath, command).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
              Effect.mapError((cause) =>
                refused(`The spare VM did not answer: ${cause.message}`, cause),
              ),
              Effect.flatMap(answeredAtCapacity(command)),
            ),
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "This spare Firecracker VM did not start its runtime ahead of a claim, so the Task that claims it starts the runtime itself.",
              cause.message,
            ).pipe(Effect.as({ runtime: undefined })),
          ),
          Effect.onError(() => releasePlace(reference).pipe(Effect.ignore)),
        )
        spares.set(spareId, {
          placeId,
          opened: {
            ...opened.value,
            execFence: dialed.fence,
            admitted: dialed.admitted,
          },
          reference,
          namespace,
          request: input,
          setupDigest: launch?.setupDigest,
          runtime: handOff.runtime,
          claimed: false,
        })
        return {
          spareId,
          target: targetOf({
            relaySocketPath: dial.relaySocketPath,
            fence: dialed.fence,
            runtime: handOff.runtime,
          }),
        }
      }),
    "spare.claim": ({ spareId, preparation: task }) =>
      Effect.gen(function* () {
        const spare = spares.get(spareId)
        if (spare === undefined || spare.claimed) return null
        if (keptFor(task.preparation) !== undefined) return null
        const taskLaunch =
          task.setup === undefined
            ? undefined
            : yield* launchOf({
                plan: task.setup.plan,
                snapshotKey: null,
              })
        if (
          canonicalJson(task.preparation.ownerPrincipal) !== spare.namespace ||
          canonicalJson(task.preparation.placeSize ?? null) !==
            canonicalJson(spare.request.preparation.placeSize ?? null) ||
          task.preparation.placeDiskBytes !==
            spare.request.preparation.placeDiskBytes ||
          task.artifact.manifest.identity.sha256 !==
            spare.request.artifact.manifest.identity.sha256 ||
          task.artifact.execServer.sha256 !==
            spare.request.artifact.execServer.sha256 ||
          taskLaunch?.setupDigest !== spare.setupDigest
        )
          return null
        yield* requireTaskProfile(task)
        if (task.setup !== undefined) {
          const { plan, key } = yield* snapshotKey(task.setup)
          if (
            plan.setupSections.length > 0 &&
            (yield* snapshotOf(key)) === null
          )
            return null
        }
        if (spare.claimed) return null
        spare.claimed = true
        spares.delete(spareId)
        const dial = dials.get(keyOf(spare.reference))
        if (dial === undefined) {
          yield* releasePlace(spare.reference).pipe(Effect.ignore)
          return null
        }
        const taken = yield* leasedRequest(spare.reference, (lease) => ({
          operation: "vm_claim",
          placeId: spare.placeId,
          generation: spare.opened.generation,
          lease,
          namespace: canonicalJson(task.preparation.ownerPrincipal),
        })).pipe(
          Effect.flatMap(decode(FirecrackerVmOpenedSchema)),
          Effect.mapError(brokerFailure("The spare VM could not be claimed")),
          Effect.tap((taken) =>
            Effect.sync(() => leases.set(keyOf(spare.reference), taken.lease)),
          ),
          Effect.onError(() =>
            releasePlace(spare.reference).pipe(Effect.ignore),
          ),
        )
        const { fence } = yield* host
          .rotateDialIn({ instanceId: dial.instanceId })
          .pipe(
            Effect.onError(() =>
              releasePlace(spare.reference).pipe(Effect.ignore),
            ),
          )
        const claimed = yield* admitDialed({
          relaySocketPath: dial.relaySocketPath,
          fence,
          placeId: spare.placeId,
          installs: true,
        }).pipe(
          Effect.map((admitted) => ({
            ...taken,
            execFence: fence,
            admitted,
          })),
          Effect.tap((claimed) =>
            requireExecServer(claimed, task.artifact.execServer.sha256),
          ),
          Effect.tap(() =>
            reseedDialed({
              relaySocketPath: dial.relaySocketPath,
              fence,
              commandId: `${spare.placeId}:claim:entropy`,
            }),
          ),
          Effect.onError(() =>
            releasePlace(spare.reference).pipe(Effect.ignore),
          ),
        )
        return yield* Effect.gen(function* () {
          const taskDial = {
            instanceKey: dial.instanceKey,
            instanceId: dial.instanceId,
            taskId: task.preparation.taskId,
            identity: task.preparation.identity,
            environmentDigest: dial.environmentDigest,
            execServerSha256: dial.execServerSha256,
          }
          dials.set(keyOf(spare.reference), { ...dial, ...taskDial, fence })
          yield* held.take({
            ...spare.reference,
            lease: taken.lease,
            dial: taskDial,
          })
          return yield* prepared({
            request: task,
            opened: claimed,
            reference: spare.reference,
            target: targetOf({
              relaySocketPath: dial.relaySocketPath,
              fence,
              runtime: spare.runtime,
            }),
          })
        }).pipe(
          Effect.onError(() =>
            releasePlace(spare.reference).pipe(Effect.ignore),
          ),
        )
      }),
    "spare.drop": ({ spareId }) =>
      Effect.gen(function* () {
        const spare = spares.get(spareId)
        spares.delete(spareId)
        if (spare !== undefined) yield* releasePlace(spare.reference)
        return null
      }),
    "vmSetup.key": (input) =>
      snapshotKey(input).pipe(Effect.map(({ key }) => ({ key }))),
    "vmSetup.begin": (input) =>
      Effect.gen(function* () {
        const { plan, key } = yield* snapshotKey(input)
        if (key !== input.key)
          return yield* refused(
            "This VM setup build's key is not the one Firecracker computes for its plan.",
          )
        const existing = yield* snapshotOf(key)
        if (existing !== null)
          return { kind: "ready" as const, snapshot: existing }
        const deadlineEpochMs =
          (yield* Clock.currentTimeMillis) + EXEC_SCRIPT_MAX_TIMEOUT_MS
        const build = yield* beginBuild({
          key,
          prebuild: true,
          deadlineEpochMs,
          artifact: input.artifact,
          agentFiles: yield* outerFiles
            .stage(input.artifact)
            .pipe(Effect.provide(services)),
        })
        const priorBuild = builds.get(key)
        if (priorBuild !== undefined) {
          builds.delete(key)
          yield* abortBuild(priorBuild.buildId).pipe(Effect.ignore)
        }
        builds.set(key, {
          buildId: build.buildId,
          namespace: input.ownerPrincipalRef,
          planDigest: plan.planDigest,
        })
        return {
          kind: "build" as const,
          target: build.target,
          deadlineEpochMs,
        }
      }),
    "vmSetup.commit": ({ key, harnessInstalls }) =>
      Effect.gen(function* () {
        const build = builds.get(key)
        if (build === undefined)
          return yield* refused("No Firecracker VM setup build holds this key.")
        builds.delete(key)
        const committed = yield* commitBuild({
          buildId: build.buildId,
          key,
          namespace: build.namespace,
          planDigest: build.planDigest,
          harnessInstalls,
        })
        return {
          snapshotRef: committed.snapshotRef,
          createdAtEpochMs: committed.createdAtEpochMs,
        }
      }),
    "vmSetup.abort": ({ key }) =>
      Effect.gen(function* () {
        const build = builds.get(key)
        builds.delete(key)
        if (build !== undefined) yield* abortBuild(build.buildId)
        return null
      }),
    "vmSetup.snapshot": ({ snapshotRef }) => snapshotOf(snapshotRef),
    "vmSetup.attachedSpaces": () => Effect.succeed(null),
    "provisioner.ready": () => readiness,
    "provisioner.installedPart": ({ packFeed }) =>
      installedPart({ packFeed }).pipe(Effect.provide(services)),
    "provisioner.administratorArguments": ({
      packFeed,
      gatewayRoot,
      whenIdle,
    }) =>
      Effect.succeed([
        "install",
        "--packs",
        packFeed,
        "--gateway-root",
        gatewayRoot,
        ...(whenIdle ? [FIRECRACKER_WHEN_IDLE_FLAG] : []),
      ]),
  })
})

export const firecrackerPlaceDriver = Layer.effect(
  PlaceDriver,
  Effect.gen(function* () {
    if (!firecrackerHostSupported(process.platform, process.arch))
      return unsupportedDriver(FIRECRACKER_HOST_UNSUPPORTED)
    const refusal = yield* firecrackerHostRefusal
    if (Option.isSome(refusal)) return unsupportedDriver(refusal.value)
    return yield* makeFirecrackerDriver
  }),
)
