import * as Crypto from "@outer/utils/crypto"
import { totalmem } from "node:os"
import {
  Clock,
  Deferred,
  Option,
  FileSystem,
  Effect,
  Layer,
  Schedule,
  Semaphore,
  Predicate,
  Schema,
} from "effect"
import { EXEC_WORKSPACE_ROOT_BASE } from "@outer/exec-server"
import {
  PlaceDriver,
  PlaceDriverHost,
  placeError,
  verifyVmSetupPlan,
  type PlaceDriverRequest,
  type PlaceDriverReply,
  type PlaceDriverPrepared,
  type PlaceDriverExecTarget,
} from "@outer/services/place"
import {
  EXEC_COMMAND_PROTOCOL_VERSION,
  EXEC_FENCE_PROTOCOL_VERSION,
  type ExecFenceMetadata,
} from "@outermachines/visor/agent/protocol"
import { requireExecResponseEpoch } from "@outermachines/visor/agent/fence"
import {
  asExecServerError,
  attachExecServerProcess,
  exchangeExecServer,
  EXEC_SERVER_FRAME_BYTES,
} from "@outermachines/visor/agent/socket-client"
import {
  makeVmSetupSectionLog,
  runVmSetupSections,
} from "@outer/exec-server/vm-setup-sections"
import { vmSetupSectionLabel } from "@outer/gate/contracts/vm-setup"
import { randomUUIDv4 } from "@outermachines/visor/shared/crypto"
import {
  providerId,
  profileId,
  unavailable,
  fingerprint,
} from "#smolvm/identity"
import {
  cpus,
  diskGiB,
  digest,
  image,
  inspection,
  memoryMiB,
} from "#smolvm/report"
import {
  makeEngine,
  smolvmJobRuntimeRoot,
  smolvmTaskRuntimeRoot,
  supportedRelease,
} from "#smolvm/engine"

const refused = (message: string) =>
  Effect.fail(placeError({ code: "admission_refused", message }))
const checkJob = (preparation: PlaceDriverRequest<"capacity">["preparation"]) =>
  Effect.gen(function* () {
    const job = preparation.disposableJob
    if (!job) return
    const { resources } = job
    if (
      preparation.networkPosture !== "locked" ||
      resources.cpuMillis !== cpus * 1000 ||
      resources.memoryBytes !== memoryMiB * 1024 ** 2 ||
      resources.storageBytes > diskGiB * 1024 ** 3 ||
      resources.concurrentAttempts !== 1 ||
      preparation.expiresAtEpochMs <= (yield* Clock.currentTimeMillis)
    )
      yield* refused(
        "The reservation does not fit a private, offline SmolVM guest.",
      )
  })
const admit = (
  path: string,
  id: string,
  expected: string,
  installed?: ExecFenceMetadata,
) =>
  Effect.gen(function* () {
    const fence: ExecFenceMetadata = installed ?? {
      protocol: EXEC_FENCE_PROTOCOL_VERSION,
      leaseId: id,
      epoch: 1,
      tokenHash: yield* digest(yield* randomUUIDv4),
    }
    const commandId = "admit:" + id
    const request = {
      protocol: EXEC_COMMAND_PROTOCOL_VERSION,
      commandId,
      action: "admit",
      leaseId: fence.leaseId,
      epoch: fence.epoch,
      hostTimeUnixMs: yield* Clock.currentTimeMillis,
    } as const
    const answer = yield* exchangeExecServer(
      path,
      request,
      installed ? [] : [fence],
    ).pipe(Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 40 }))
    const response = yield* requireExecResponseEpoch(fence, answer)
    if (
      response.commandId !== commandId ||
      response.execServerDigest !== expected
    )
      return yield* Effect.fail(
        unavailable(
          "The SmolVM guest did not confirm its exec server identity.",
        ),
      )
    const target: PlaceDriverExecTarget = {
      endpoint: { path, link: "local" },
      fence,
      workspaceBase: EXEC_WORKSPACE_ROOT_BASE,
      maxFrameBytes: EXEC_SERVER_FRAME_BYTES,
      guestPlatform: "linux",
      runtimeRoot: installed ? smolvmJobRuntimeRoot : smolvmTaskRuntimeRoot,
    }
    return target
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.mapError((cause) =>
      unavailable(`SmolVM guest connection failed. ${cause.message}`, cause),
    ),
  )

type Fit = Omit<PlaceDriverRequest<"vmSetup.key">, "binding">
const digestSetup = (fit: Fit) =>
  Effect.gen(function* () {
    const plan = yield* verifyVmSetupPlan(fit.plan).pipe(
      Effect.mapError((cause) => unavailable(cause.message, cause)),
    )
    return yield* digest(
      JSON.stringify([
        image,
        fit.ownerPrincipalRef,
        fit.networkPosture,
        plan.planDigest,
      ]),
    )
  })
const setupName = (key: string) => "setup-" + key.slice(7, 39)

export const smolvmPlaceDriver = Layer.effect(
  PlaceDriver,
  Effect.gen(function* () {
    const host = yield* PlaceDriverHost
    const { opening } = host
    const scope = yield* Effect.scope
    const crypto = yield* Crypto.Crypto
    const keyFor = (fit: Fit) =>
      digestSetup(fit).pipe(Effect.provideService(Crypto.Crypto, crypto))
    const release = supportedRelease(process.platform, process.arch)
    const fs = yield* FileSystem.FileSystem
    const kvm =
      process.platform !== "linux" ||
      (yield* fs
        .access("/dev/kvm", { readable: true, writable: true })
        .pipe(Effect.isSuccess))
    if (!release || !kvm) {
      const reason =
        "SmolVM needs Apple silicon or Linux arm64 or x64 with KVM."
      return PlaceDriver.of({
        inspect: () => Effect.fail(unavailable(reason)),
        "provisioner.ready": () => Effect.succeed({ ready: false, reason }),
      })
    }
    const engine = yield* makeEngine(opening.privateStateRoot, release)
    const lock = yield* Semaphore.make(1)
    const prepared = new Map<string, PlaceDriverPrepared>()
    const pending = new Set<string>()
    const snapshots = new Map<string, PlaceDriverReply<"vmSetup.commit">>()
    const builds = new Map<string, PlaceDriverExecTarget>()
    const deadlines = new Map<string, Deferred.Deferred<void>>()
    const endJob = (instanceId: string) =>
      host
        .endDialIn({ instanceId, reason: "The disposable SmolVM job ended." })
        .pipe(Effect.ignore)
    let initialized = false
    let running = false
    const ensure = (
      artifact?: PlaceDriverRequest<"prepare.boot">["artifact"],
    ) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          if (!initialized) {
            yield* engine.initialize
            initialized = true
          }
          if (running || !artifact) return
          yield* engine.create(artifact)
          running = true
        }),
      )
    const stop = lock.withPermits(1)(
      Effect.gen(function* () {
        for (const done of deadlines.values())
          yield* Deferred.succeed(done, undefined)
        deadlines.clear()
        yield* engine.clean.pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              for (const value of prepared.values())
                if (value.instanceId) yield* endJob(value.instanceId)
            }),
          ),
        )
        initialized = false
        running = false
        builds.clear()
        snapshots.clear()
        pending.clear()
        prepared.clear()
        return null
      }),
    )
    yield* Effect.addFinalizer(() => stop.pipe(Effect.ignore))
    const drop = (id: Schema.Json) =>
      lock
        .withPermits(1)(
          Effect.gen(function* () {
            if (!Predicate.isString(id)) return null
            const value = prepared.get(id)
            if (!value) return null
            yield* engine
              .remove(id)
              .pipe(
                Effect.ensuring(
                  value.instanceId ? endJob(value.instanceId) : Effect.void,
                ),
              )
            const done = deadlines.get(id)
            if (done) yield* Deferred.succeed(done, undefined)
            deadlines.delete(id)
            pending.delete(id)
            prepared.delete(id)
            return null
          }),
        )
        .pipe(Effect.uninterruptible)
    return PlaceDriver.of({
      inspect: () =>
        inspection(opening, release === "linux-x86_64" ? "x64" : "arm64"),
      "provisioner.ready": () => Effect.succeed({ ready: true }),
      "provisioner.built": () => Effect.succeed(true),
      capacity: ({ preparation }) =>
        checkJob(preparation).pipe(
          Effect.as({
            limit: totalmem(),
            units: memoryMiB * 1024 ** 2,
            active: 4,
          }),
        ),
      "vmSetup.key": (fit) => keyFor(fit).pipe(Effect.map((key) => ({ key }))),
      "vmSetup.begin": (input) =>
        Effect.gen(function* () {
          const { key, artifact } = input
          if (
            key !== (yield* keyFor(input)) ||
            input.networkPosture === "direct"
          )
            return yield* Effect.fail(
              unavailable("The SmolVM setup plan or network policy changed."),
            )
          yield* ensure(artifact)
          const snapshot = snapshots.get(key)
          if (snapshot) return { kind: "ready" as const, snapshot }
          if (builds.has(key))
            return yield* Effect.fail(
              unavailable("This SmolVM setup is already running."),
            )
          const id = setupName(key)
          return yield* Effect.gen(function* () {
            const path = yield* engine.boot(
              id,
              artifact.execServer.executablePath,
            )
            const target = yield* admit(path, id, artifact.execServer.sha256)
            builds.set(key, target)
            return {
              kind: "build" as const,
              target,
              deadlineEpochMs: (yield* Clock.currentTimeMillis) + 900000,
            }
          }).pipe(Effect.onError(() => engine.remove(id).pipe(Effect.ignore)))
        }),
      "vmSetup.commit": ({ key }) =>
        Effect.gen(function* () {
          if (!builds.has(key))
            return yield* Effect.fail(
              unavailable("No SmolVM setup is running for this plan."),
            )
          yield* engine.seal(setupName(key))
          const snapshot = {
            snapshotRef: key,
            createdAtEpochMs: yield* Clock.currentTimeMillis,
          }
          builds.delete(key)
          snapshots.set(key, snapshot)
          return snapshot
        }),
      "vmSetup.abort": ({ key }) =>
        Effect.gen(function* () {
          if (builds.delete(key)) yield* engine.remove(setupName(key))
          return null
        }),
      "vmSetup.snapshot": ({ snapshotRef, fit }) =>
        Effect.gen(function* () {
          if (fit && snapshotRef !== (yield* keyFor(fit))) return null
          return snapshots.get(snapshotRef) ?? null
        }),
      "vmSetup.attachedSpaces": () => Effect.succeed(null),
      "prepare.boot": (input) =>
        Effect.gen(function* () {
          const { binding, preparation, place, artifact } = input
          if (
            binding.provider.providerId !== providerId ||
            binding.profileId !== profileId ||
            binding.validatorFingerprint !== fingerprint ||
            preparation.placeId !== "smolvm" ||
            preparation.profileFingerprint !== binding.profileFingerprint
          )
            return yield* Effect.fail(
              unavailable("The requested Place does not match SmolVM."),
            )
          if (
            preparation.networkPosture === "direct" ||
            input.guestPackCopies?.length
          )
            return yield* Effect.fail(
              unavailable(
                "SmolVM requires brokered networking and a base Linux workspace.",
              ),
            )
          const job = preparation.disposableJob
          yield* checkJob(preparation)
          if (
            job &&
            (input.setup ||
              input.guestPackCopies ||
              input.holdsWhileShared ||
              input.workspace.logicalWorkspaces.length ||
              input.workspace.hostBinding.mounts.length)
          )
            return yield* refused(
              "A disposable SmolVM job cannot share a workspace or use Space setup.",
            )
          yield* ensure(job ? undefined : artifact)
          const setupKey = input.setup?.plan.setupSections.length
            ? yield* keyFor(input.setup)
            : undefined
          if (setupKey && !snapshots.has(setupKey))
            return yield* Effect.fail(
              unavailable("This Space’s SmolVM setup is no longer available."),
            )
          const id =
            "outer-" +
            (yield* randomUUIDv4.pipe(
              Effect.mapError((cause) => unavailable(cause.message, cause)),
            ))
          const environmentDigest = yield* digest(
            [
              image,
              binding.profileFingerprint,
              setupKey,
              ...(job ? [job.reservationId] : []),
              artifact.execServer.sha256,
            ].join("/"),
          )
          const dial = job
            ? yield* host.dialIn({
                instanceKey: job.reservationId,
                jobSocket: true,
              })
            : undefined
          return yield* Effect.gen(function* () {
            const server = artifact.execServer
            const target = dial
              ? yield* Effect.gen(function* () {
                  yield* engine.bootJob(
                    id,
                    artifact,
                    dial,
                    preparation.expiresAtEpochMs,
                    host.dialInLaunched,
                  )
                  const { fence } = yield* host.dialInConnected({
                    instanceId: dial.instanceId,
                    withinMs: 15000,
                  })
                  return yield* admit(
                    dial.relaySocketPath,
                    id,
                    server.sha256,
                    fence,
                  )
                })
              : yield* admit(
                  yield* engine.boot(
                    id,
                    server.executablePath,
                    setupKey ? setupName(setupKey) : undefined,
                  ),
                  id,
                  server.sha256,
                )
            if (job) {
              const remaining =
                preparation.expiresAtEpochMs - (yield* Clock.currentTimeMillis)
              if (remaining <= 0)
                return yield* refused("The SmolVM job expired during boot.")
              const done = yield* Deferred.make<void>()
              deadlines.set(id, done)
              yield* Deferred.await(done).pipe(
                Effect.timeoutOption(remaining),
                Effect.flatMap((ended) =>
                  Option.isNone(ended)
                    ? drop(id).pipe(Effect.ignore)
                    : Effect.void,
                ),
                Effect.forkIn(scope),
              )
            }
            prepared.set(id, {
              ...(job && dial
                ? {
                    disposableJob: job.reservationId,
                    instanceId: dial.instanceId,
                  }
                : {}),
              recoveryHandle: id,
              value: {
                providerId,
                placeId: place.placeId,
                generation: place.generation,
              },
              environmentDigest,
              processId: `task-place:${place.placeId}:g${String(place.generation)}`,
              target,
            })
            pending.add(id)
            const bootSections = input.setup?.plan.bootSections ?? []
            if (!dial && bootSections.length > 0) {
              const asError = (cause: unknown): Error =>
                cause instanceof Error
                  ? cause
                  : asExecServerError("SmolVM boot section failed.")(cause)
              const log = makeVmSetupSectionLog([])
              const execEndpoint = target.endpoint.path
              const exchange = (
                request: Parameters<typeof exchangeExecServer>[1],
              ) =>
                exchangeExecServer(execEndpoint, request).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
                  Effect.mapError(asError),
                )
              const booted = yield* runVmSetupSections({
                sections: bootSections,
                execServer: {
                  fence: {
                    leaseId: target.fence.leaseId,
                    epoch: target.fence.epoch,
                  },
                  exchangeScript: exchange,
                  exchangeEgress: exchange,
                  attachScript: (request) =>
                    attachExecServerProcess(execEndpoint, request).pipe(
                      Effect.map((attached) => ({
                        ...attached,
                        output: attached.output.pipe(Effect.mapError(asError)),
                      })),
                      Effect.mapError(asError),
                    ),
                },
                log,
                processIdPrefix: `boot:${id}`,
                sectionTimeoutMs: 120_000,
                deadlineEpochMs: preparation.expiresAtEpochMs,
              }).pipe(
                Effect.mapError((cause) =>
                  unavailable(
                    `SmolVM boot section failed: ${cause.message}`,
                    cause,
                  ),
                ),
              )
              if (booted._tag !== "completed") {
                const detail = log.finish().log.trim().slice(-2048)
                return yield* Effect.fail(
                  unavailable(
                    `vm_boot_failed: ${vmSetupSectionLabel(booted.section)} ${booted.section.timedOut ? "timed out" : `exited with ${String(booted.section.exitCode)}`}.${detail ? `\n${detail}` : ""}`,
                  ),
                )
              }
            }
            return { bootId: id, setup: "ready" as const, target }
          }).pipe(
            Effect.onError(() =>
              engine
                .remove(id)
                .pipe(
                  Effect.ignore,
                  Effect.ensuring(dial ? endJob(dial.instanceId) : Effect.void),
                ),
            ),
          )
        }),
      "prepare.take": ({ bootId }) =>
        Effect.gen(function* () {
          const value = prepared.get(bootId)
          if (!value || !pending.delete(bootId))
            return yield* Effect.fail(
              unavailable("SmolVM boot is no longer pending."),
            )
          return value
        }),
      "prepare.abort": ({ bootId }) =>
        pending.has(bootId) ? drop(bootId) : Effect.succeed(null),
      endpoint: ({ of }) =>
        Effect.sync(() => {
          if (of.kind === "build") {
            const build = builds.get(of.key)
            return build
              ? { kind: "endpoint" as const, endpoint: build.endpoint }
              : { kind: "gone" as const }
          }
          const id =
            of.kind === "prepared"
              ? of.recoveryHandle
              : of.kind === "boot"
                ? of.bootId
                : null
          const vm = Predicate.isString(id) ? prepared.get(id) : undefined
          return vm
            ? { kind: "endpoint" as const, endpoint: vm.target.endpoint }
            : { kind: "gone" as const }
        }),
      share: ({ recoveryHandle, taskId }) =>
        Predicate.isString(recoveryHandle) &&
        prepared.has(recoveryHandle) &&
        !prepared.get(recoveryHandle)?.disposableJob
          ? Effect.succeed({ shareId: taskId })
          : refused("Only a running SmolVM Task can be shared."),
      unshare: () => Effect.succeed(null),
      close: ({ recoveryHandle }) => drop(recoveryHandle),
      release: ({ recoveryHandle }) => drop(recoveryHandle),
      stopping: () => stop,
    })
  }),
)
