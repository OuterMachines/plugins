import { EXEC_WORKSPACE_ROOT_BASE } from "@outer/exec-server"
import { appleTemplateLabels } from "#apple-virtualization/template-labels"
import {
  makeMachineSaveRoom,
  PlaceDriver,
  PlaceDriverHost,
  placeError,
  placeErrorFromVisor,
  PlaceError,
  verifyVmSetupPlan,
  type ExecutionEnvironmentHostBrokerDriverAdmission,
  type PlaceDriverApi,
  type PlaceDriverEndpoint,
  type PlaceDriverExecTarget,
  type PlaceDriverPrepared,
  type PlaceDriverRequest,
  type PlaceVmSetup,
} from "@outer/services/place"
import { VisorError } from "@outermachines/visor/shared/errors"
import { canonicalJson } from "@outer/utils/canonical-json"
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Redacted,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
  type Types,
} from "effect"
import type { GatewayJsonValue } from "@outer/gate/contracts/common"
import {
  appleVirtualizationHostBrokerServices,
  makeAppleVirtualizationDriverParts,
} from "#apple-virtualization/host-broker"
import {
  appleVirtualizationLinuxIdentity,
  type AppleVirtualizationIdentity,
} from "#apple-virtualization/driver"
import { RuntimeExecutableTargetArtifacts } from "@outer/services/runtime-executable"
import { APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES } from "@outermachines/visor/apple/protocol"
import { appleGuestRuntimePackCacheIdentity } from "#apple-virtualization/host-invocation"
import { appleVirtualizationLaunchNetworkMode } from "@outermachines/visor/apple/protocol"
import { appleVirtualizationPlaceDiskBytes } from "#apple-virtualization/provider-configuration"
import type {
  AppleSpareVm,
  ApplePreparedVm,
  AppleTaskInput,
} from "#apple-virtualization/task-place"
import type {
  AppleSetupSectionsElsewhere,
  AppleVmSetup,
} from "#apple-virtualization/standing-place"
import {
  beginAppleVmSetupOnPlace,
  commitAppleVmSetupOnPlace,
} from "#apple-virtualization/vm-setup-prebuild"
import { appleVmSetupSnapshotKey } from "#apple-virtualization/vm-setup"
import {
  appleVirtualizationLinuxPlace,
  appleVirtualizationMacosPlace,
} from "#apple-virtualization/capability-report"

const APPLE_VM_DIAL_WAIT = Duration.minutes(3)

const refused = (message: string, cause?: unknown) =>
  placeError({ code: "validation_failed", message, cause })
const asPlaceError = (cause: unknown) =>
  cause instanceof PlaceError || cause instanceof VisorError
    ? placeErrorFromVisor(cause)
    : refused(cause instanceof Error ? cause.message : String(cause), cause)

const SNAPSHOT_MISSING =
  "This Space's VM setup snapshot is not on this Mac yet, so Outer builds it first."

type HeldPlace = {
  readonly scope: Scope.Closeable
  readonly vm: ApplePreparedVm
}

type HeldBuild = {
  readonly scope: Scope.Closeable
  readonly commit: (
    harnessInstalls: PlaceDriverRequest<"vmSetup.commit">["harnessInstalls"],
  ) => Effect.Effect<
    { readonly snapshotRef: string; readonly createdAtEpochMs: number },
    PlaceError
  >
  readonly endpoint: PlaceDriverEndpoint
  readonly alive: Effect.Effect<boolean>
}

type SectionsAsk = {
  readonly input: Parameters<AppleSetupSectionsElsewhere>[0]
  readonly answer: Deferred.Deferred<
    {
      readonly harnessInstalls: PlaceDriverRequest<"vmSetup.commit">["harnessInstalls"]
    },
    PlaceError
  >
}

type ElsewhereJob<A> = {
  readonly next: Effect.Effect<
    | { readonly kind: "done"; readonly value: A }
    | { readonly kind: "ask"; readonly ask: SectionsAsk },
    PlaceError
  >
  readonly stop: Effect.Effect<void>
}

const SETUP_STOPPED = placeError({
  code: "launch_failed",
  message: "Outer stopped this VM's setup before it finished.",
  retryable: true,
})

const withSectionsElsewhere = <A>(
  run: (elsewhere: AppleSetupSectionsElsewhere) => Effect.Effect<A, PlaceError>,
  scope: Scope.Scope,
) =>
  Effect.gen(function* () {
    const asks = yield* Queue.unbounded<SectionsAsk>()
    const answered = new Set<SectionsAsk>()
    const elsewhere: AppleSetupSectionsElsewhere = (input) =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<
          {
            readonly harnessInstalls: PlaceDriverRequest<"vmSetup.commit">["harnessInstalls"]
          },
          PlaceError
        >()
        const ask = { input, answer }
        answered.add(ask)
        yield* Queue.offer(asks, ask)
        return yield* Deferred.await(answer)
      })
    const fiber = yield* run(elsewhere).pipe(Effect.forkIn(scope))
    const job: ElsewhereJob<A> = {
      next: Effect.raceFirst(
        Fiber.join(fiber).pipe(
          Effect.map((value) => ({ kind: "done" as const, value })),
        ),
        Queue.take(asks).pipe(
          Effect.map((ask) => ({ kind: "ask" as const, ask })),
        ),
      ),
      stop: Effect.forEach(
        [...answered],
        (ask) => Deferred.fail(ask.answer, SETUP_STOPPED),
        { discard: true },
      ).pipe(Effect.andThen(Fiber.interrupt(fiber)), Effect.asVoid),
    }
    return job
  })

const taskOf = (
  request: PlaceDriverRequest<"prepare.boot">,
  sectionsElsewhere?: AppleSetupSectionsElsewhere,
  joinBuild: PlaceVmSetup["joinBuild"] = (_key, build) => build,
): AppleTaskInput => {
  const setup: AppleVmSetup | undefined =
    request.setup === undefined
      ? undefined
      : {
          plan: request.setup.plan,
          ownerPrincipalRef: request.setup.ownerPrincipalRef,
          report: () => Effect.void,
          joinBuild,
          snapshotMissing: Effect.fail(
            placeError({
              code: "provider_unavailable",
              message: SNAPSHOT_MISSING,
              retryable: true,
            }),
          ),
          ...(sectionsElsewhere === undefined ? {} : { sectionsElsewhere }),
        }
  const task: AppleTaskInput = {
    binding: request.binding,
    preparation: request.preparation,
    place: request.place,
    artifact: request.artifact,
    runtimeAdmission: request.runtimeAdmission,
    workspace: request.workspace,
    instanceFolder: request.instanceFolder,
    guestPackCopies: request.guestPackCopies,
    holdsWhileShared: request.holdsWhileShared,
    setup,
  }
  return task
}

export const makeAppleVirtualizationPlaceDriver = (
  guest: AppleVirtualizationIdentity,
) =>
  Layer.effect(
    PlaceDriver,
    Effect.gen(function* () {
      const host = yield* PlaceDriverHost
      const opening = host.opening
      const layerScope = yield* Effect.scope
      const keepsTaskVms = yield* Ref.make(true)
      const machineSaveRoom = yield* makeMachineSaveRoom
      const savesMachines = guest.guestPlatform === "linux"
      const guestPlace = savesMachines
        ? appleVirtualizationLinuxPlace
        : appleVirtualizationMacosPlace
      const openingArtifact = opening.artifact
      const admission: ExecutionEnvironmentHostBrokerDriverAdmission = {
        caller: {
          pluginId: opening.pluginId,
          pluginKey: opening.pluginKey,
          artifactFingerprint: opening.artifactFingerprint,
          artifactRoot: opening.artifactRoot,
          principalFingerprint: opening.principalFingerprint,
          computerId: opening.computerId,
          privateStateRoot: opening.privateStateRoot,
        },
        runtimePacks: opening.runtimePacks,
        executeRuntimePack: (request) =>
          host.executeRuntimePack({
            grantRef: request.grantRef,
            args: [...request.args],
            environment: { ...request.environment },
            timeoutMs: request.timeoutMs,
          }),
        credential: host.accountSecret.pipe(
          Effect.map(Option.map(Redacted.make)),
        ),
        sshClientKey: Effect.succeed(Option.none()),
      }
      const makeParts = makeAppleVirtualizationDriverParts(
        guest,
        savesMachines ? machineSaveRoom : undefined,
        opening.dataRoot,
        {
          mint: (instanceKey) => host.dialIn({ instanceKey }),
          connected: (instanceId) =>
            host
              .dialInConnected({
                instanceId,
                withinMs: Duration.toMillis(APPLE_VM_DIAL_WAIT),
              })
              .pipe(
                Effect.map((answer) => answer.fence),
                Effect.mapError((cause) =>
                  cause.code === "launch_failed"
                    ? placeError({
                        code: "launch_failed",
                        message: `This ${guest.guestPlatform === "linux" ? "Apple Linux" : "macOS"} VM started, but its exec server never connected to Outer within ${String(Duration.toSeconds(APPLE_VM_DIAL_WAIT))} seconds.`,
                        retryable: false,
                        cause,
                      })
                    : cause,
                ),
              ),
          rotate: (instanceId) =>
            host
              .rotateDialIn({ instanceId })
              .pipe(Effect.map((answer) => answer.fence)),
          end: (instanceId, reason) =>
            host.endDialIn({ instanceId, reason }).pipe(Effect.ignore),
          launched: (instanceId, processId) =>
            host.dialInLaunched({ instanceId, processId }),
          resume: (instanceKey) => host.resumeDialIn({ instanceKey }),
        },
        admission,
        Ref.get(keepsTaskVms),
      )
      const parts = yield* openingArtifact === undefined
        ? makeParts
        : makeParts.pipe(
            Effect.provideService(RuntimeExecutableTargetArtifacts, {
              describe: () => Effect.succeed(openingArtifact.manifest),
              resolve: () => Effect.succeed(openingArtifact),
            }),
          )
      const readinessChanged = host.emit({
        kind: "readiness-changed",
        placeId: guestPlace.placeId,
      })
      if (savesMachines)
        yield* machineSaveRoom.changes.pipe(
          Stream.runForEach(() => readinessChanged),
          Effect.forkIn(layerScope),
        )
      const inspect = parts.driver.inspect
      const inspected = yield* Ref.make(false)
      const inspectNow: Effect.Effect<GatewayJsonValue, PlaceError> =
        Effect.suspend(() =>
          inspect === undefined
            ? Effect.succeed<GatewayJsonValue>(null)
            : inspect(admission),
        ).pipe(Effect.tap(() => Ref.set(inspected, true)))
      const ready: Effect.Effect<void, PlaceError> = Ref.get(inspected).pipe(
        Effect.flatMap((done) =>
          done ? Effect.void : Effect.asVoid(inspectNow),
        ),
      )
      const place = parts.driver.place
      if (place === undefined)
        return yield* Effect.fail(refused("This Apple driver has no place."))
      const boots = new Map<string, HeldPlace>()
      const places = new Map<string, HeldPlace>()
      const spares = new Map<
        string,
        { readonly scope: Scope.Closeable; readonly spare: AppleSpareVm }
      >()
      const builds = new Map<string, HeldBuild>()
      let counter = 0
      const nextId = (prefix: string) => `${prefix}-${String(++counter)}`
      const handleKey = (handle: Schema.Json) => canonicalJson(handle)
      const placeOf = (handle: Schema.Json) =>
        Effect.suspend(() => {
          const found = places.get(handleKey(handle))
          return found === undefined
            ? Effect.fail(
                placeError({
                  code: "shutdown",
                  message: "This VM is no longer held by the Apple plugin.",
                }),
              )
            : Effect.succeed(found)
        })
      const shareKey = (handle: Schema.Json, shareId: string) =>
        `${handleKey(handle)}\n${shareId}`
      const remember = (held: HeldPlace) =>
        Effect.sync((): PlaceDriverPrepared => {
          const prepared = held.vm.prepared
          places.set(handleKey(prepared.recoveryHandle), held)
          return prepared.shareId === undefined
            ? prepared
            : {
                ...prepared,
                shareId: shareKey(prepared.recoveryHandle, prepared.shareId),
              }
        })
      const closeHeld = (held: HeldPlace) =>
        held.vm.close.pipe(Effect.andThen(Scope.close(held.scope, Exit.void)))
      const announceLeaving = (
        leaving: Effect.Effect<void> | undefined,
        prepared: PlaceDriverPrepared,
      ) =>
        leaving === undefined
          ? Effect.void
          : leaving.pipe(
              Effect.andThen(
                host.emit({
                  kind: "leaving",
                  recoveryHandle: prepared.recoveryHandle,
                }),
              ),
              Effect.forkIn(layerScope),
              Effect.asVoid,
            )
      const standing = place.standing
      const standingVms = parts.standing
      if (standing !== undefined)
        yield* standing.changes.pipe(
          Stream.runForEach(() =>
            host
              .emit({ kind: "standing-changed" })
              .pipe(
                Effect.andThen(savesMachines ? Effect.void : readinessChanged),
              ),
          ),
          Effect.forkIn(layerScope),
        )
      const joins = new Map<string, Semaphore.Semaphore>()
      const joinBuild: PlaceVmSetup["joinBuild"] = (key, build) =>
        Effect.suspend(() => {
          const found = joins.get(key) ?? Semaphore.makeUnsafe(1)
          joins.set(key, found)
          return found.withPermits(1)(build)
        })
      const pendingBoots = new Map<
        string,
        {
          readonly scope: Scope.Closeable
          readonly job: ElsewhereJob<{
            readonly vm: ApplePreparedVm
            readonly leaving: Effect.Effect<void> | undefined
          }>
          readonly ask: SectionsAsk
        }
      >()
      const standingBuilds = new Map<
        string,
        {
          readonly scope: Scope.Closeable
          readonly job: ElsewhereJob<void>
          readonly ready: Ref.Ref<
            | {
                readonly snapshotRef: string
                readonly createdAtEpochMs: number
              }
            | undefined
          >
          ask: SectionsAsk
        }
      >()
      const setupIdentity = (request: PlaceDriverRequest<"vmSetup.key">) =>
        Effect.gen(function* () {
          yield* ready
          const plan = yield* verifyVmSetupPlan(request.plan)
          const { inspection, caller } = yield* parts.inspectRetained({
            binding: request.binding,
          })
          const { configuration, template } = inspection
          const identity = appleGuestRuntimePackCacheIdentity({
            execPackCache: appleTemplateLabels(template.manifest).execPackCache,
            ownerFingerprint: caller.pluginId,
            templateBaseFingerprint: template.manifest.baseFingerprint,
            writableDiskBytes: appleVirtualizationPlaceDiskBytes({
              configuration,
            }),
            setup: appleVmSetupSnapshotKey({
              plan,
              ownerPrincipalRef: request.ownerPrincipalRef,
              networkMode: appleVirtualizationLaunchNetworkMode({
                networkPosture: request.networkPosture,
              }),
            }),
          })
          if (identity === undefined)
            return yield* Effect.fail(
              refused(
                "VM setup needs a sealed template that can save the setup snapshot.",
              ),
            )
          const cache = yield* parts.packCacheFor(
            configuration.privateStateRoot,
          )
          return {
            plan,
            inspection,
            identity,
            cache,
            key: yield* cache.ref(identity),
          }
        }).pipe(Effect.provide(parts.services), Effect.mapError(asPlaceError))
      const standingStep = (
        key: string,
        scope: Scope.Closeable,
        job: ElsewhereJob<void>,
        readyRef: Ref.Ref<
          | { readonly snapshotRef: string; readonly createdAtEpochMs: number }
          | undefined
        >,
      ) =>
        Effect.gen(function* () {
          const next = yield* job.next.pipe(
            Effect.onError(() =>
              Effect.sync(() => standingBuilds.delete(key)).pipe(
                Effect.andThen(job.stop),
                Effect.andThen(Scope.close(scope, Exit.void)),
              ),
            ),
          )
          if (next.kind === "ask") {
            const prior = standingBuilds.get(key)
            if (prior !== undefined && prior.scope !== scope) {
              yield* prior.job.stop.pipe(Effect.ignore)
              yield* Scope.close(prior.scope, Exit.void).pipe(Effect.ignore)
            }
            standingBuilds.set(key, {
              scope,
              job,
              ready: readyRef,
              ask: next.ask,
            })
            return { kind: "ask" as const, ask: next.ask }
          }
          standingBuilds.delete(key)
          yield* Scope.close(scope, Exit.void)
          const snapshot = yield* Ref.get(readyRef)
          if (snapshot === undefined)
            return yield* Effect.fail(
              placeError({
                code: "provider_unavailable",
                retryable: true,
                message:
                  "This Space has no running macOS VM with its setup yet, so its setup runs once one is up.",
              }),
            )
          return { kind: "ready" as const, snapshot }
        })
      const standingKey = (request: PlaceDriverRequest<"vmSetup.key">) =>
        `standing:${request.plan.spaceId}:${request.plan.planDigest}:${appleVirtualizationLaunchNetworkMode({ networkPosture: request.networkPosture })}`
      const standingBegin = (
        prebuild: NonNullable<typeof standingVms>["prebuild"],
        request: PlaceDriverRequest<"vmSetup.begin">,
      ) =>
        Effect.gen(function* () {
          yield* ready
          const existing = standingBuilds.get(request.key)
          const step =
            existing !== undefined
              ? { kind: "ask" as const, ask: existing.ask }
              : yield* Effect.gen(function* () {
                  const plan = yield* verifyVmSetupPlan(request.plan).pipe(
                    Effect.mapError(asPlaceError),
                  )
                  const scope = yield* Scope.make()
                  const readyRef = yield* Ref.make<
                    | {
                        readonly snapshotRef: string
                        readonly createdAtEpochMs: number
                      }
                    | undefined
                  >(undefined)
                  const job = yield* withSectionsElsewhere(
                    (elsewhere) =>
                      prebuild({
                        binding: request.binding,
                        setup: {
                          plan,
                          ownerPrincipalRef: request.ownerPrincipalRef,
                          joinBuild,
                          report: (outcome) =>
                            outcome._tag === "ready" &&
                            outcome.snapshotRef !== null
                              ? Ref.set(readyRef, {
                                  snapshotRef: outcome.snapshotRef,
                                  createdAtEpochMs: outcome.builtAtEpochMs,
                                })
                              : Effect.void,
                          sectionsElsewhere: elsewhere,
                        },
                        networkPosture: request.networkPosture,
                      }).pipe(Effect.mapError(asPlaceError)),
                    layerScope,
                  )
                  return yield* standingStep(request.key, scope, job, readyRef)
                })
          if (step.kind === "ready")
            return { kind: "ready" as const, snapshot: step.snapshot }
          return {
            kind: "build" as const,
            target: step.ask.input.target,
            deadlineEpochMs: step.ask.input.deadlineEpochMs,
          }
        }).pipe(Effect.provide(parts.services))
      const target = (
        endpoint: PlaceDriverEndpoint,
        fence: PlaceDriverExecTarget["fence"],
      ): PlaceDriverExecTarget => ({
        endpoint,
        fence,
        workspaceBase: EXEC_WORKSPACE_ROOT_BASE,
        maxFrameBytes: APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES,
        guestPlatform: guest.guestPlatform,
      })
      const api: Types.Mutable<PlaceDriverApi> = {
        inspect: () => inspectNow,
        capacity: (request) =>
          ready.pipe(Effect.andThen(place.capacity(request))),
        "prepare.boot": (request) =>
          Effect.gen(function* () {
            yield* ready
            const scope = yield* Scope.make()
            const job = yield* withSectionsElsewhere(
              (elsewhere) =>
                parts
                  .prepareVm(taskOf(request, elsewhere, joinBuild))
                  .pipe(Scope.provide(scope)),
              layerScope,
            )
            const next = yield* job.next.pipe(
              Effect.onError(() =>
                job.stop.pipe(Effect.andThen(Scope.close(scope, Exit.void))),
              ),
            )
            const bootId = nextId("boot")
            if (next.kind === "ask") {
              pendingBoots.set(bootId, { scope, job, ask: next.ask })
              return {
                bootId,
                setup: "needed" as const,
                target: next.ask.input.target,
              }
            }
            boots.set(bootId, { scope, vm: next.value.vm })
            yield* announceLeaving(next.value.leaving, next.value.vm.prepared)
            return {
              bootId,
              setup: "ready" as const,
              target: next.value.vm.prepared.target,
            }
          }),
        "prepare.setupDone": ({ bootId, harnessInstalls }) =>
          Effect.gen(function* () {
            const pending = pendingBoots.get(bootId)
            if (pending === undefined) return null
            pendingBoots.delete(bootId)
            yield* Deferred.succeed(pending.ask.answer, { harnessInstalls })
            const next = yield* pending.job.next.pipe(
              Effect.onError(() =>
                pending.job.stop.pipe(
                  Effect.andThen(Scope.close(pending.scope, Exit.void)),
                ),
              ),
            )
            if (next.kind === "ask") {
              yield* pending.job.stop
              yield* Scope.close(pending.scope, Exit.void)
              return yield* Effect.fail(
                refused("This VM asked for its setup twice in one start."),
              )
            }
            boots.set(bootId, { scope: pending.scope, vm: next.value.vm })
            yield* announceLeaving(next.value.leaving, next.value.vm.prepared)
            return null
          }),
        "provisioner.ready": () =>
          savesMachines
            ? machineSaveRoom.readiness
            : Effect.succeed({ ready: true as const }),
        "prepare.take": ({ bootId }) =>
          Effect.gen(function* () {
            const held = boots.get(bootId)
            if (held === undefined)
              return yield* Effect.fail(
                refused("That VM boot is no longer held."),
              )
            boots.delete(bootId)
            return yield* remember(held)
          }),
        "prepare.abort": ({ bootId }) =>
          Effect.suspend(() => {
            const held = boots.get(bootId)
            const pending = pendingBoots.get(bootId)
            boots.delete(bootId)
            pendingBoots.delete(bootId)
            return Effect.all(
              [
                held === undefined ? Effect.void : closeHeld(held),
                pending === undefined
                  ? Effect.void
                  : pending.job.stop.pipe(
                      Effect.andThen(Scope.close(pending.scope, Exit.void)),
                    ),
              ],
              { discard: true },
            )
          }).pipe(Effect.as(null)),
        close: ({ recoveryHandle }) =>
          Effect.suspend(() => {
            const key = handleKey(recoveryHandle)
            const held = places.get(key)
            places.delete(key)
            return held === undefined ? Effect.void : closeHeld(held)
          }).pipe(Effect.as(null)),
        release: (request) =>
          ready.pipe(Effect.andThen(place.release(request))),
        share: (request) =>
          placeOf(request.recoveryHandle).pipe(
            Effect.flatMap((held) =>
              held.vm.share({
                taskId: request.taskId,
                workspace: request.workspace,
                guestPackCopies: request.guestPackCopies,
              }),
            ),
            Effect.map((shared) => ({
              shareId: shareKey(request.recoveryHandle, shared.shareId),
            })),
          ),
        unshare: ({ shareId }) =>
          Effect.suspend(() => {
            const cut = shareId.lastIndexOf("\n")
            const key = shareId.slice(0, cut)
            const owner = shareId.slice(cut + 1)
            const held = places.get(key)
            if (held === undefined) return Effect.void
            if (held.vm.prepared.shareId !== owner)
              return held.vm.unshare(owner)
            places.delete(key)
            return held.vm
              .unshare(owner)
              .pipe(Effect.ensuring(Scope.close(held.scope, Exit.void)))
          }).pipe(Effect.as(null)),
        sample: ({ recoveryHandle }) =>
          placeOf(recoveryHandle).pipe(
            Effect.flatMap((held) => held.vm.sample),
          ),
        endpoint: ({ of }) =>
          Effect.gen(function* () {
            const alive = (
              found:
                | {
                    readonly endpoint: PlaceDriverEndpoint
                    readonly alive: Effect.Effect<boolean>
                  }
                | undefined,
            ) =>
              found === undefined
                ? Effect.succeed({ kind: "gone" as const })
                : found.alive.pipe(
                    Effect.map((up) =>
                      up
                        ? {
                            kind: "endpoint" as const,
                            endpoint: found.endpoint,
                          }
                        : { kind: "gone" as const },
                    ),
                  )
            if (of.kind === "prepared")
              return yield* alive(places.get(handleKey(of.recoveryHandle))?.vm)
            if (of.kind === "boot") {
              const pending = pendingBoots.get(of.bootId)
              if (pending !== undefined)
                return {
                  kind: "endpoint" as const,
                  endpoint: pending.ask.input.target.endpoint,
                }
              return yield* alive(boots.get(of.bootId)?.vm)
            }
            const standingBuild =
              of.kind === "build" ? standingBuilds.get(of.key) : undefined
            if (standingBuild !== undefined)
              return {
                kind: "endpoint" as const,
                endpoint: standingBuild.ask.input.target.endpoint,
              }
            if (of.kind === "build") return yield* alive(builds.get(of.key))
            const spare = spares.get(of.spareId)
            return spare === undefined
              ? { kind: "gone" as const }
              : {
                  kind: "endpoint" as const,
                  endpoint: spare.spare.target.endpoint,
                }
          }),
        spare: (request) =>
          Effect.gen(function* () {
            yield* ready
            const scope = yield* Scope.make()
            const spare = yield* parts.spareVm(request).pipe(
              Scope.provide(scope),
              Effect.onError(() => Scope.close(scope, Exit.void)),
            )
            if (spare === null) {
              yield* Scope.close(scope, Exit.void)
              return null
            }
            const spareId = nextId("spare")
            spares.set(spareId, { scope, spare })
            return { spareId, target: spare.target }
          }),
        "spare.claim": ({ spareId, preparation }) =>
          Effect.gen(function* () {
            const held = spares.get(spareId)
            if (held === undefined) return null
            if (yield* parts.keepsVmFor(preparation.preparation)) return null
            spares.delete(spareId)
            const vm = yield* held.spare.claim(taskOf(preparation)).pipe(
              Scope.provide(held.scope),
              Effect.onError(() => Scope.close(held.scope, Exit.void)),
            )
            if (vm === null) {
              yield* Scope.close(held.scope, Exit.void)
              return null
            }
            return yield* remember({ scope: held.scope, vm }).pipe(
              Effect.onError(() => Scope.close(held.scope, Exit.void)),
            )
          }),
        "spare.drop": ({ spareId }) =>
          Effect.suspend(() => {
            const held = spares.get(spareId)
            spares.delete(spareId)
            return held === undefined
              ? Effect.void
              : Scope.close(held.scope, Exit.void)
          }).pipe(Effect.as(null)),
        "vmSetup.key": (request) =>
          standingVms === undefined
            ? setupIdentity(request).pipe(Effect.map(({ key }) => ({ key })))
            : Effect.succeed({ key: standingKey(request) }),
        "vmSetup.begin": (request) =>
          Effect.gen(function* () {
            if (standingVms !== undefined)
              return yield* standingBegin(standingVms.prebuild, request)
            const found = yield* setupIdentity(request)
            const hit = yield* found.cache
              .peek(found.key)
              .pipe(Effect.orElseSucceed(() => Option.none()))
            if (Option.isSome(hit))
              return {
                kind: "ready" as const,
                snapshot: {
                  snapshotRef: found.key,
                  createdAtEpochMs: hit.value.createdAtEpochMs,
                },
              }
            const artifact = request.artifact
            const disposition = found.inspection.report.templates.find(
              (candidate) =>
                candidate._tag === "sealed" &&
                candidate.profileId ===
                  found.inspection.template.profile.profileId,
            )
            if (disposition?._tag !== "sealed")
              return yield* Effect.fail(
                refused("VM setup needs a sealed guest template."),
              )
            const scope = yield* Scope.make()
            const opened = yield* Effect.gen(function* () {
              const attachedDisk = yield* parts.attachedDiskFor({
                inspection: found.inspection,
                artifact,
              })
              const setupPlace = yield* parts.openVmSetupPlace({
                inspection: found.inspection,
                attachedDisk,
                restoreCompatibilityFingerprint:
                  disposition.restoreCompatibilityFingerprint,
                spaceId: found.plan.spaceId,
                planDigest: found.plan.planDigest,
                networkMode: appleVirtualizationLaunchNetworkMode({
                  networkPosture: request.networkPosture,
                }),
                artifact,
              })
              const fence = yield* beginAppleVmSetupOnPlace(setupPlace)
              return { ...setupPlace, fence }
            }).pipe(
              Scope.provide(scope),
              Effect.provide(parts.services),
              Effect.onError(() => Scope.close(scope, Exit.void)),
              Effect.mapError(asPlaceError),
            )
            const endpoint: PlaceDriverEndpoint = {
              path: opened.relaySocketPath,
              link: "local",
            }
            const priorBuild = builds.get(found.key)
            if (priorBuild !== undefined) {
              builds.delete(found.key)
              yield* Scope.close(priorBuild.scope, Exit.void).pipe(
                Effect.ignore,
              )
            }
            builds.set(found.key, {
              scope,
              endpoint,
              alive: opened.brokerAlive,
              commit: (harnessInstalls) =>
                commitAppleVmSetupOnPlace({
                  ...opened,
                  cache: found.cache,
                  identity: found.identity,
                  artifact,
                  harnessInstalls,
                }).pipe(
                  Effect.mapError(asPlaceError),
                  Effect.flatMap((published) =>
                    Option.isNone(published)
                      ? Effect.fail(
                          refused(
                            "VM setup finished but its snapshot was not saved; the next VM runs setup again.",
                          ),
                        )
                      : Effect.succeed({
                          snapshotRef: published.value.cacheRef,
                          createdAtEpochMs: published.value.createdAtEpochMs,
                        }),
                  ),
                ),
            })
            return {
              kind: "build" as const,
              target: target(endpoint, opened.fence),
              deadlineEpochMs: opened.deadlineEpochMs,
            }
          }),
        "vmSetup.commit": ({ key, harnessInstalls }) =>
          Effect.gen(function* () {
            const standingBuild = standingBuilds.get(key)
            if (standingBuild !== undefined) {
              standingBuilds.delete(key)
              yield* Deferred.succeed(standingBuild.ask.answer, {
                harnessInstalls,
              })
              const step = yield* standingStep(
                key,
                standingBuild.scope,
                standingBuild.job,
                standingBuild.ready,
              )
              if (step.kind === "ready") return step.snapshot
              return {
                snapshotRef: key,
                createdAtEpochMs: yield* Clock.currentTimeMillis,
                incomplete: true as const,
              }
            }
            const held = builds.get(key)
            if (held === undefined)
              return yield* Effect.fail(
                refused("That VM setup build is no longer held."),
              )
            builds.delete(key)
            return yield* held
              .commit(harnessInstalls)
              .pipe(Effect.ensuring(Scope.close(held.scope, Exit.void)))
          }),
        "vmSetup.abort": ({ key }) =>
          Effect.suspend(() => {
            const held = builds.get(key)
            const standingBuild = standingBuilds.get(key)
            builds.delete(key)
            standingBuilds.delete(key)
            return Effect.all(
              [
                held === undefined
                  ? Effect.void
                  : Scope.close(held.scope, Exit.void),
                standingBuild === undefined
                  ? Effect.void
                  : standingBuild.job.stop.pipe(
                      Effect.andThen(
                        Scope.close(standingBuild.scope, Exit.void),
                      ),
                    ),
              ],
              { discard: true },
            )
          }).pipe(Effect.as(null)),
        "vmSetup.snapshot": (request) => {
          const snapshot = parts.driver.vmSetup?.snapshot
          return snapshot === undefined
            ? Effect.succeed(null)
            : ready.pipe(Effect.andThen(snapshot(request)))
        },
        "vmSetup.attachedSpaces": (request) => {
          const attachedSpaces = parts.driver.vmSetup?.attachedSpaces
          return attachedSpaces === undefined
            ? Effect.succeed(null)
            : attachedSpaces(request).pipe(Effect.as(null))
        },
      }
      if (standing !== undefined) {
        api["standing.keep"] = (request) =>
          ready.pipe(Effect.andThen(standing.keep(request)))
        api["standing.reset"] = (request) =>
          ready.pipe(Effect.andThen(standing.reset(request)), Effect.as(null))
        api["standing.vms"] = (request) => standing.vms(request)
        api["standing.wait"] = (request) => standing.wait(request)
      }
      api.stopping = ({ how }) =>
        Ref.set(keepsTaskVms, how === "silent").pipe(Effect.as(null))
      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          [
            ...[...boots.values()].map((held) => closeHeld(held)),
            ...[...places.values()].map((held) =>
              Ref.get(keepsTaskVms).pipe(
                Effect.flatMap((keeps) =>
                  keeps && held.vm.prepared.disposableJob === undefined
                    ? held.vm.keepRunning.pipe(
                        Effect.andThen(Scope.close(held.scope, Exit.void)),
                      )
                    : closeHeld(held),
                ),
              ),
            ),
            ...[...spares.values()].map((held) =>
              Scope.close(held.scope, Exit.void),
            ),
            ...[...builds.values()].map((held) =>
              Scope.close(held.scope, Exit.void),
            ),
            ...[...pendingBoots.values(), ...standingBuilds.values()].map(
              (held) =>
                held.job.stop.pipe(
                  Effect.andThen(Scope.close(held.scope, Exit.void)),
                ),
            ),
          ],
          (closing) => closing,
          { discard: true },
        ),
      )
      return PlaceDriver.of(api)
    }),
  ).pipe(Layer.provide(appleVirtualizationHostBrokerServices))

export const appleVirtualizationLinuxPlaceDriver =
  makeAppleVirtualizationPlaceDriver(appleVirtualizationLinuxIdentity)
