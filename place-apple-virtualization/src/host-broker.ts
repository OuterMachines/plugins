import {
  applePlaceOf,
  fenceAppleMachine,
  makeAppleMachineExchange,
  prepareAppleTaskPlace,
  spareAppleTaskPlace,
  type AppleDialInHost,
  type AppleTaskInput,
  AppleTaskPlaceRecoverySchema,
} from "#apple-virtualization/task-place"
import { appleVirtualizationDataRoot } from "#apple-virtualization/data-root"
import type { PlaceSize } from "@outer/gate/contracts/place-requirements"
import {
  PlaceError,
  placeError,
  verifyVmSetupPlan,
  type PlaceHostBrokerAdmission,
  type PlaceHostSpare,
  type PlaceHostSparePreparation,
  type ExecutionEnvironmentHostBrokerDriver,
  type PlaceHostValidatorBinding,
  type MachineSaveRoom,
} from "@outer/services/place"
import {
  EXEC_SCRIPT_CAPABILITY,
  type ExecServerFrame,
} from "@outer/exec-server"
import { nodeStreamingHashLayer } from "@outer/services/streaming-hash"
import {
  type AppleAttachedDisk,
  makeAppleAttachedDisks,
} from "#apple-virtualization/attached-disk"
import {
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Ref,
  Schema,
  Semaphore,
} from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import { ChildProcessSpawner } from "effect/process"
import {
  RuntimeExecutableTargetArtifacts,
  type RuntimeExecutableResolvedTargetArtifact,
} from "@outer/services/runtime-executable"
import {
  APPLE_VM_SETUP_DEADLINE_MARGIN_MS,
  APPLE_VM_SETUP_TEMPLATE_UNAVAILABLE_MESSAGE,
  appleVmSetupSnapshotKey,
} from "#apple-virtualization/vm-setup"
import { prebuildAppleVmSetupOnPlace } from "#apple-virtualization/vm-setup-prebuild"
import {
  APPLE_VIRTUALIZATION_GUEST_RUNTIME_TARGET,
  APPLE_VIRTUALIZATION_MACOS_GUEST_RUNTIME_TARGET,
} from "#apple-virtualization/guest-runtime-packs"
import { makeAppleVirtualizationPlace } from "#apple-virtualization/place-lifecycle"
import {
  appleGuestRuntimePackCacheIdentity,
  requireAppleTemplateExecEgress,
  appleExecFeaturesBeforeContact,
} from "#apple-virtualization/host-invocation"
import {
  makeAppleVirtualizationPackCache,
  type AppleVirtualizationPackCacheError,
  type AppleVirtualizationPackCacheApi,
  type AppleVirtualizationPackCacheHit,
  awaitAppleVirtualizationSeal,
} from "#apple-virtualization/pack-cache"
import { openAppleVirtualizationBrokerSession } from "#apple-virtualization/broker-client"
import {
  makeAppleParkedMachineLedger,
  openRecordedParkedMachine,
  releaseRecordedParkedMachines,
} from "#apple-virtualization/parked-ledger"
import { digestJson } from "#apple-virtualization/digest"
import { type AppleVirtualizationIdentity } from "#apple-virtualization/driver"
import {
  appleVirtualizationGuestProfile,
  APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
  APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
} from "#apple-virtualization/guest-profiles"
import {
  AppleVirtualizationHelperAttestationService,
  makeAppleVirtualizationHelperAttestationLayer,
} from "#apple-virtualization/helper-attestation"
import {
  type AppleVirtualizationNetworkMode,
  appleVirtualizationLaunchNetworkMode,
  APPLE_VIRTUALIZATION_EXEC_SERVER_DIAL_PORT,
  VIRTUALIZATION_GATEWAY_COMMITMENT_SCHEMA_VERSION,
} from "#apple-virtualization/helper-protocol"
import {
  AppleVirtualizationHelperObservationService,
  appleVirtualizationHelperObservationLive,
} from "#apple-virtualization/helper-observation"
import {
  type AppleVirtualizationLiveCapacity,
  AppleVirtualizationHostProbeService,
  appleVirtualizationHostProbeLive,
} from "#apple-virtualization/host-probe"
import { appleVirtualizationPlaceDiskBytes } from "#apple-virtualization/provider-configuration"
import {
  appleVirtualizationPlaceSize,
  makeAppleVirtualizationBrokerStartupConfiguration,
} from "#apple-virtualization/provider"
import { placeSizeWithinRange } from "@outer/gate/contracts/place-requirements"
import {
  inspectConfiguredAppleVirtualizationHost,
  makeAppleCapabilityTemplateSnapshots,
  makeAppleVirtualizationHostConfigurations,
  type AppleVirtualizationHostInspection,
} from "#apple-virtualization/host-inspection"
import {
  appleVmSetupHostBindsCaller,
  makeAppleVmSetupHostEnrollments,
} from "#apple-virtualization/vm-setup-host-enrollment"
import {
  APPLE_STANDING_VMS_PER_SPACE,
  makeAppleStandingVms,
} from "#apple-virtualization/standing-place"
import {
  AppleVirtualizationTemplateService,
  appleVirtualizationTemplateLive,
} from "#apple-virtualization/template"
import { TASK_PLACE_SCHEMA_VERSION } from "@outer/gate/contracts/place"
import * as Crypto from "@outer/utils/crypto"

const failure = (message: string) =>
  placeError({ code: "validation_failed", message })

const prebuildFailure = (cause: unknown) =>
  cause instanceof PlaceError
    ? cause
    : failure(
        `VM setup prebuild failed: ${cause instanceof Error ? cause.message.slice(0, 1024) : "unknown failure"}`,
      )

const APPLE_VM_SETUP_PREBUILD_LIFETIME_MS = 7_200_000

type PlaceDriverHooks = NonNullable<
  ExecutionEnvironmentHostBrokerDriver["place"]
>
type ApplePlaceDriverHooks = {
  -readonly [Key in keyof PlaceDriverHooks]: PlaceDriverHooks[Key]
}

type HostServices =
  | Crypto.Crypto
  | FileSystem
  | Path
  | ChildProcessSpawner.ChildProcessSpawner
  | AppleVirtualizationTemplateService
  | AppleVirtualizationHelperObservationService
  | AppleVirtualizationHostProbeService

export function appleNativePlaceSize(input: {
  readonly configuration: Parameters<
    typeof appleVirtualizationPlaceSize
  >[0]["configuration"]
  readonly capacity: Pick<
    AppleVirtualizationLiveCapacity,
    "placeSizes" | "hostBudget"
  >
  readonly requested: PlaceSize | undefined
}) {
  const size = appleVirtualizationPlaceSize({
    configuration: input.configuration,
    ...(input.requested ? { requested: input.requested } : {}),
  })
  if (
    input.requested !== undefined &&
    !placeSizeWithinRange({
      size: input.requested,
      range: input.capacity.placeSizes,
    })
  )
    return Effect.fail(
      placeError({
        code: "policy_refused",
        message:
          "vm_size_unavailable: the requested VM size is outside the host's advertised per-place range.",
      }),
    )
  if (
    size.memoryBytes > input.capacity.hostBudget.memoryBytes ||
    size.cpuCount > input.capacity.hostBudget.cpuCount
  )
    return Effect.fail(
      placeError({
        code: "resource_exhausted",
        message: `vm_size_exceeds_host: a ${String(size.cpuCount)} CPU / ${String(size.memoryBytes)} byte VM is larger than this host's whole VM budget of ${String(input.capacity.hostBudget.cpuCount)} CPU / ${String(input.capacity.hostBudget.memoryBytes)} bytes, so it can never start here.`,
        retryable: false,
      }),
    )
  return Effect.succeed(size)
}

export const makeAppleVirtualizationDriverParts = (
  guest: AppleVirtualizationIdentity,
  machineSaveRoom: MachineSaveRoom | undefined,
  dataRootOverride: string | undefined,
  dialIn: AppleDialInHost,
  ownAdmission: PlaceHostBrokerAdmission,
  keepsVms?: Effect.Effect<boolean>,
) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<HostServices>().pipe(
      Effect.map(
        Context.pick(
          Crypto.Crypto,
          FileSystem,
          Path,
          ChildProcessSpawner.ChildProcessSpawner,
          AppleVirtualizationTemplateService,
          AppleVirtualizationHelperObservationService,
          AppleVirtualizationHostProbeService,
        ),
      ),
    )
    const templates = yield* AppleVirtualizationTemplateService
    const capabilityTemplates =
      yield* makeAppleCapabilityTemplateSnapshots(templates)
    const observations = yield* AppleVirtualizationHelperObservationService
    const crypto = yield* Crypto.Crypto
    const targetArtifacts = yield* Effect.serviceOption(
      RuntimeExecutableTargetArtifacts,
    )
    const dataRoot =
      dataRootOverride ?? (yield* appleVirtualizationDataRoot).dataRoot
    const packCaches = yield* Ref.make(
      new Map<string, AppleVirtualizationPackCacheApi>(),
    )
    const packCacheFor = (privateStateRoot: string) =>
      Effect.gen(function* () {
        const existing = (yield* Ref.get(packCaches)).get(privateStateRoot)
        if (existing) return existing
        const created = yield* makeAppleVirtualizationPackCache({
          privateStateRoot,
          ...(machineSaveRoom === undefined ? {} : { machineSaveRoom }),
        }).pipe(Effect.provide(services))
        return yield* Ref.modify(packCaches, (current) => {
          const raced = current.get(privateStateRoot)
          return raced
            ? [raced, current]
            : [created, new Map(current).set(privateStateRoot, created)]
        })
      })
    const attachedDisks = yield* makeAppleAttachedDisks.pipe(
      Effect.provide(nodeStreamingHashLayer),
      Effect.provide(services),
    )
    const attachedDiskFor = (input: {
      readonly inspection: AppleVirtualizationHostInspection
      readonly artifact: RuntimeExecutableResolvedTargetArtifact
    }): Effect.Effect<AppleAttachedDisk, PlaceError> =>
      attachedDisks.forHost({
        privateStateRoot: input.inspection.configuration.privateStateRoot,
        artifact: input.artifact,
        guest: input.inspection.template.manifest.guest.platform,
      })
    const cacheMiss = (error: AppleVirtualizationPackCacheError) =>
      Effect.logWarning(
        "Apple guest runtime pack cache was bypassed.",
        error.message,
      ).pipe(Effect.as(Option.none<AppleVirtualizationPackCacheHit>()))
    const parkedLedger = yield* makeAppleParkedMachineLedger(
      dataRoot,
      guest.parkedFolder,
    )
    yield* releaseRecordedParkedMachines({
      ledger: parkedLedger,
      open: openRecordedParkedMachine({
        openSession: openAppleVirtualizationBrokerSession,
        observations,
      }),
    }).pipe(Effect.provide(services))
    const vmSetupHosts = yield* makeAppleVmSetupHostEnrollments(dataRoot)
    const configureHost =
      yield* makeAppleVirtualizationHostConfigurations(guest)
    const confirmationScope = yield* Effect.scope
    const confirmedTemplateRoots = yield* Ref.make(new Set<string>())
    const confirmTemplates = (
      configuration: AppleVirtualizationHostInspection["configuration"],
    ) =>
      Effect.gen(function* () {
        const roots = yield* Ref.modify(confirmedTemplateRoots, (current) => {
          const fresh = [
            configuration.templateRoots.linux,
            configuration.templateRoots.macos,
          ].flatMap((root) => (root && !current.has(root) ? [root] : []))
          return [fresh, new Set([...current, ...fresh])] as const
        })
        if (roots.length === 0) return
        yield* Effect.forkIn(
          Effect.forEach(roots, (root) => templates.confirmTrustedRoot(root), {
            discard: true,
          }).pipe(
            Effect.withSpan(
              "AppleVirtualizationHostInspection.confirmTemplate",
            ),
          ),
          confirmationScope,
        )
      })
    const makeAttachedDiskAhead = (
      inspection: AppleVirtualizationHostInspection,
    ) =>
      Option.isNone(targetArtifacts)
        ? Effect.void
        : Effect.forkIn(
            targetArtifacts.value
              .resolve(
                inspection.template.manifest.guest.platform === "macos"
                  ? APPLE_VIRTUALIZATION_MACOS_GUEST_RUNTIME_TARGET
                  : APPLE_VIRTUALIZATION_GUEST_RUNTIME_TARGET,
              )
              .pipe(
                Effect.flatMap((artifact) =>
                  attachedDiskFor({ inspection, artifact }),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning(
                    "Apple Virtualization could not make the read-only Outer disk ahead of the first VM.",
                    cause,
                  ),
                ),
              ),
            confirmationScope,
          ).pipe(Effect.asVoid)
    const inspectAppleVirtualizationHost = (
      admission: PlaceHostBrokerAdmission,
    ) =>
      configureHost(admission).pipe(
        Effect.withSpan("AppleVirtualizationHostInspection.configure"),
        Effect.tap((configuration) =>
          vmSetupHosts
            .retain({ caller: admission.caller, configuration })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning(
                  "Apple Virtualization could not retain this host session for background VM setup.",
                  error.message,
                ),
              ),
            ),
        ),
        Effect.flatMap(inspectConfiguredAppleVirtualizationHost),
        Effect.tap((inspection) => confirmTemplates(inspection.configuration)),
        Effect.tap((inspection) => makeAttachedDiskAhead(inspection)),
      )
    const inspectHost = (admission: PlaceHostBrokerAdmission) =>
      inspectAppleVirtualizationHost(admission).pipe(
        Effect.provideService(
          AppleVirtualizationTemplateService,
          capabilityTemplates,
        ),
        Effect.provide(services),
        Effect.mapError((cause) =>
          placeError({
            code: "provider_unavailable",
            message: cause.message,
            cause,
          }),
        ),
      )
    const hostInspections = yield* Semaphore.make(1)
    const enrollmentAfterInspection = (binding: PlaceHostValidatorBinding) =>
      hostInspections.withPermits(1)(
        Effect.gen(function* () {
          if (!appleVmSetupHostBindsCaller(ownAdmission.caller, binding))
            return yield* Effect.fail(
              placeError({
                code: "provider_unavailable",
                retryable: true,
                message: `This place names another build of ${binding.provider.providerId} or another computer than the one running here.`,
              }),
            )
          const raced = yield* vmSetupHosts.load(binding)
          if (Option.isSome(raced)) return raced.value
          yield* inspectHost(ownAdmission)
          const inspected = yield* vmSetupHosts.load(binding)
          if (Option.isSome(inspected)) return inspected.value
          return yield* Effect.fail(
            placeError({
              code: "provider_unavailable",
              retryable: true,
              message:
                "This Mac's VM host was inspected, but what VM setup reads of it could not be kept; the plugin's log says why.",
            }),
          )
        }),
      )
    const retainedEnrollment = (binding: PlaceHostValidatorBinding) =>
      vmSetupHosts
        .load(binding)
        .pipe(
          Effect.flatMap((held) =>
            Option.isSome(held)
              ? Effect.succeed(held.value)
              : enrollmentAfterInspection(binding),
          ),
        )
    const inspectRetainedAppleVirtualizationHost = (input: {
      readonly binding: PlaceHostValidatorBinding
    }) =>
      retainedEnrollment(input.binding).pipe(
        Effect.flatMap((enrollment) =>
          inspectConfiguredAppleVirtualizationHost(
            enrollment.configuration,
          ).pipe(
            Effect.map((inspection) => ({
              inspection,
              caller: enrollment.caller,
            })),
          ),
        ),
      )
    const capacityInspections = yield* Ref.make(
      new Map<
        string,
        {
          readonly at: number
          readonly inspected: Effect.Success<
            ReturnType<typeof inspectRetainedAppleVirtualizationHost>
          >
        }
      >(),
    )
    const stillFresh =
      (now: number) =>
      (entry: {
        readonly at: number
        readonly inspected: {
          readonly inspection: AppleVirtualizationHostInspection
        }
      }) =>
        now - entry.at <=
        entry.inspected.inspection.configuration.helperAttestationPolicy
          .maximumObservationAgeMs /
          2
    const inspectForPreparation = (
      input: Parameters<typeof inspectRetainedAppleVirtualizationHost>[0] & {
        readonly preparation: { readonly identity: string }
      },
    ) =>
      Effect.gen(function* () {
        const kept = yield* Ref.modify(capacityInspections, (current) => {
          const next = new Map(current)
          next.delete(input.preparation.identity)
          return [current.get(input.preparation.identity), next] as const
        })
        return kept !== undefined &&
          stillFresh(yield* Clock.currentTimeMillis)(kept)
          ? kept.inspected
          : yield* inspectRetainedAppleVirtualizationHost(input)
      })
    const vmSetupArtifact = (inspection: AppleVirtualizationHostInspection) =>
      Effect.gen(function* () {
        if (Option.isNone(targetArtifacts))
          return yield* Effect.fail(
            failure("The native guest runtime target artifact is unavailable."),
          )
        const artifact = yield* targetArtifacts.value
          .resolve(APPLE_VIRTUALIZATION_GUEST_RUNTIME_TARGET)
          .pipe(
            Effect.mapError(() =>
              failure(
                "The native guest runtime target artifact is unavailable.",
              ),
            ),
          )
        if (inspection.template.manifest.guest.platform !== "linux")
          return yield* Effect.fail(
            failure("VM setup runs only in a Linux VM."),
          )
        return {
          artifact,
          attachedDisk: yield* attachedDiskFor({ inspection, artifact }),
        }
      })
    const openVmSetupPlace = (input: {
      readonly inspection: AppleVirtualizationHostInspection
      readonly attachedDisk: AppleAttachedDisk
      readonly restoreCompatibilityFingerprint: string
      readonly spaceId: string
      readonly planDigest: string
      readonly networkMode: AppleVirtualizationNetworkMode
      readonly artifact: RuntimeExecutableResolvedTargetArtifact
      readonly snapshot?: AppleVirtualizationPackCacheHit
    }) =>
      Effect.gen(function* () {
        const {
          configuration,
          helperObservation,
          report,
          template,
          templateDiskDigest,
        } = input.inspection
        const { networkMode, snapshot } = input
        const nonce = (yield* crypto.randomUUIDv4)
          .replaceAll("-", "")
          .toLowerCase()
        const placeId = `vm-setup:${nonce}`
        const taskId = `vm-setup:${input.spaceId}`
        const launchId = `vm-setup-launch:${nonce}`
        const leaseId = `exec-lease:vm-setup:${nonce}`
        const now = yield* Clock.currentTimeMillis
        const bindingFingerprint = yield* digestJson({
          purpose: "outer.vm-setup-prebuild.v1",
          placeId,
          taskId,
          generation: 1,
          planDigest: input.planDigest,
        })
        const commitment = {
          schemaVersion: VIRTUALIZATION_GATEWAY_COMMITMENT_SCHEMA_VERSION,
          commitmentRef: `commitment:${launchId}`,
          issuer: "gateway_invocation_kernel" as const,
          gatewayInstanceRef: configuration.gatewayInstanceRef,
          placeId,
          workId: taskId,
          leaseRef: leaseId,
          generation: 1,
          highestCommittedFence: 1,
          placeBindingFingerprint: bindingFingerprint,
          issuedAtEpochMs: now,
          expiresAtEpochMs: now + APPLE_VM_SETUP_PREBUILD_LIFETIME_MS,
        }
        const gatewayCommitment = {
          ...commitment,
          commitmentFingerprint: yield* digestJson(commitment),
        }
        const bindings = {
          place: {
            schemaVersion: TASK_PLACE_SCHEMA_VERSION,
            placeId,
            workId: taskId,
            generation: 1,
            fence: 1,
            workspaceIsolationOwner: "place_owned" as const,
            providerId: guest.providerId,
            profileId: template.profile.profileId,
            bindingFingerprint,
          },
          machine: {
            restoreImageDigest:
              template.manifest.artifacts.baseDisk.sha256Digest,
            hardwareModelDigest:
              template.platformArtifactDigests.hardwareModelDigest,
            auxiliaryStorageDigest:
              template.platformArtifactDigests.auxiliaryStorageDigest,
            machineIdentity: `machine:${placeId}:g1`,
            helperArtifactDigest:
              configuration.helperAttestationPolicy
                .expectedHelperArtifactDigest,
            runtimeArtifactDigest: input.attachedDisk.sha256,
            diskGeneration: 1,
            diskStateDigest: snapshot?.diskStateDigest ?? templateDiskDigest,
            restoreCompatibilityFingerprint:
              input.restoreCompatibilityFingerprint,
            execServerChannel: {
              transport: "virtio_socket" as const,
              channelIdentity: `exec-server-channel:${placeId}:g1`,
              contextId: APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
              port: APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
            },
            ...(networkMode === "nat" ? { networkMode } : {}),
          },
          gatewayCommitment,
        }
        const dial = yield* dialIn.mint(placeId)
        yield* Effect.addFinalizer(() =>
          dialIn.end(dial.instanceId, "its VM setup ended"),
        )
        const session = yield* openAppleVirtualizationBrokerSession({
          helperPath: configuration.helperPath,
          startupConfiguration: {
            ...makeAppleVirtualizationBrokerStartupConfiguration({
              configuration,
              template,
              attachedDisk: input.attachedDisk,
              gatewayCommitment,
              placeSize: yield* appleNativePlaceSize({
                configuration,
                capacity: report.capacity,
                requested: undefined,
              }),
              hostMemoryBudgetBytes: report.capacity.hostBudget.memoryBytes,
            }),
            execServerDial: {
              port: APPLE_VIRTUALIZATION_EXEC_SERVER_DIAL_PORT,
              instanceId: dial.instanceId,
              credential: dial.credential,
              handoverSocketPath: dial.handoverSocketPath,
              notifySocketPath: dial.notifySocketPath,
            },
          },
        })
        const attestation =
          yield* AppleVirtualizationHelperAttestationService.pipe(
            Effect.provide(
              makeAppleVirtualizationHelperAttestationLayer(
                configuration.helperAttestationPolicy,
              ),
            ),
          )
        const observeHelper = yield* Effect.cachedWithTTL(
          observations.observe({
            helperPath: configuration.helperPath,
          }),
          configuration.helperAttestationPolicy.maximumObservationAgeMs / 2,
        )
        const place = yield* makeAppleVirtualizationPlace({
          session,
          bindings,
          helperObservation,
          observeHelper,
          attestation,
          ...(snapshot === undefined
            ? {}
            : { packCacheRef: snapshot.cacheRef }),
        })
        const placeRef = `vm-setup-place:${nonce}`
        const withCrypto = Effect.provideService(Crypto.Crypto, crypto)
        const machine = yield* makeAppleMachineExchange({
          session,
          bindings,
          attestation,
          observeHelper,
          guestPlatform: "linux",
          relaySocketPath: dial.relaySocketPath,
        })
        const accepted = (operation: Parameters<typeof machine.accepted>[0]) =>
          machine.accepted(operation).pipe(withCrypto)
        const exchange = (frame: ExecServerFrame, expectResponse = true) =>
          machine.exchange(frame, expectResponse).pipe(withCrypto)
        return {
          place,
          relaySocketPath: dial.relaySocketPath,
          brokerAlive: session.exited.pipe(Effect.map((exited) => !exited)),
          launchId,
          placeId,
          contact: Effect.gen(function* () {
            yield* accepted({ _tag: "prepare_place", placeRef })
            const fence = yield* dialIn.connected(dial.instanceId)
            yield* fenceAppleMachine({
              machine: { exchange },
              fence,
              placeRef,
              reseed: false,
              pinned: input.artifact.execServer,
              guestPlatform: "linux",
            })
            return fence
          }).pipe(withCrypto),
          exchange,
          exportDisk: (stagingRef: string, publishedRef: string) =>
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
              withCrypto,
            ),
          deadlineEpochMs:
            commitment.expiresAtEpochMs - APPLE_VM_SETUP_DEADLINE_MARGIN_MS,
        }
      })
    const standing =
      guest.guestPlatform === "macos" && Option.isSome(targetArtifacts)
        ? yield* makeAppleStandingVms({
            guest,
            dataRoot,
            host: (binding) =>
              inspectRetainedAppleVirtualizationHost({ binding }).pipe(
                Effect.map(({ inspection, caller }) => ({
                  inspection,
                  ownerFingerprint: caller.pluginId,
                })),
                Effect.provide(services),
                Effect.mapError((cause) =>
                  cause instanceof PlaceError ? cause : failure(cause.message),
                ),
              ),
            artifact: targetArtifacts.value
              .resolve(APPLE_VIRTUALIZATION_MACOS_GUEST_RUNTIME_TARGET)
              .pipe(
                Effect.mapError(() =>
                  failure(
                    "The native guest runtime target artifact is unavailable.",
                  ),
                ),
              ),
            attachedDisk: attachedDiskFor,
            cache: packCacheFor,
            ledger: parkedLedger,
            dialIn,
            keeps: keepsVms,
          }).pipe(Effect.provide(services))
        : undefined
    const spareVm = (input: PlaceHostSparePreparation) =>
      Effect.gen(function* () {
        const { inspection, caller } =
          yield* inspectRetainedAppleVirtualizationHost(input)
        return yield* spareAppleTaskPlace({
          ...input,
          inspection,
          ownerFingerprint: caller.pluginId,
          cache: yield* packCacheFor(inspection.configuration.privateStateRoot),
          ledger: parkedLedger,
          dialIn,
          attachedDisk: yield* attachedDiskFor({
            inspection,
            artifact: input.artifact,
          }),
        })
      }).pipe(
        Effect.provide(services),
        Effect.mapError((cause) =>
          cause instanceof PlaceError ? cause : failure(cause.message),
        ),
      )
    const prepareVm = (input: AppleTaskInput) =>
      Effect.gen(function* () {
        const { inspection, caller } = yield* inspectForPreparation(input)
        if (standing !== undefined)
          return yield* standing.attach({
            ...input,
            host: { inspection, ownerFingerprint: caller.pluginId },
            ledger: parkedLedger,
          })
        const vm = yield* prepareAppleTaskPlace({
          ...input,
          inspection,
          ownerFingerprint: caller.pluginId,
          cache: yield* packCacheFor(inspection.configuration.privateStateRoot),
          ledger: parkedLedger,
          dialIn,
          attachedDisk: yield* attachedDiskFor({
            inspection,
            artifact: input.artifact,
          }),
        })
        return { vm, leaving: undefined }
      }).pipe(
        Effect.provide(services),
        Effect.mapError((cause) =>
          cause instanceof PlaceError ? cause : failure(cause.message),
        ),
      )
    const spareFor: PlaceDriverHooks["spare"] = (input) =>
      Effect.gen(function* () {
        const spare = yield* spareVm(input)
        if (spare === null) return null
        const held: PlaceHostSpare = {
          claim: (task) =>
            spare.claim(task).pipe(
              Effect.flatMap((vm) =>
                vm === null ? Effect.succeed(null) : applePlaceOf(vm, task),
              ),
              Effect.provide(services),
            ),
          prewarm: spare.prewarm,
        }
        return held
      })
    const placeDriver: ApplePlaceDriverHooks = {
      capacity: (input) =>
        Effect.gen(function* () {
          const inspected = yield* inspectRetainedAppleVirtualizationHost(input)
          const at = yield* Clock.currentTimeMillis
          yield* Ref.update(
            capacityInspections,
            (current) =>
              new Map([
                ...[...current].filter(([, entry]) => stillFresh(at)(entry)),
                [input.preparation.identity, { at, inspected }],
              ]),
          )
          const { inspection } = inspected
          const size = yield* appleNativePlaceSize({
            configuration: inspection.configuration,
            capacity: inspection.report.capacity,
            requested: input.preparation.placeSize,
          })
          return {
            limit: inspection.report.capacity.hostBudget.memoryBytes,
            units: standing === undefined ? size.memoryBytes : 0,
          }
        }).pipe(
          Effect.provide(services),
          Effect.mapError((cause) =>
            cause instanceof PlaceError ? cause : failure(cause.message),
          ),
        ),
      prepare: (input) =>
        prepareVm(input).pipe(
          Effect.flatMap((attached) =>
            applePlaceOf(attached.vm, input, attached.leaving),
          ),
          Effect.provide(services),
        ),
      release: (input) =>
        Effect.gen(function* () {
          const handle = yield* Schema.decodeUnknownEffect(
            AppleTaskPlaceRecoverySchema,
          )(input.recoveryHandle)
          if (
            handle.taskId !== input.preparation.taskId ||
            handle.identity !== input.preparation.identity
          )
            yield* Effect.fail(
              failure("Prepared VM recovery changed its Task owner."),
            )
          const record = yield* parkedLedger.read(handle.placeId)
          if (record === null) return null
          if (record.helper !== undefined && input.returnsToTask === true) {
            yield* Effect.logInfo(
              "A VM kept running while the Gateway was away waits for its Task to take it back.",
              {
                placeId: handle.placeId,
                helperProcessId: record.helper.processId,
              },
            )
            return { kept: true as const }
          }
          const opened = yield* openRecordedParkedMachine({
            openSession: openAppleVirtualizationBrokerSession,
            observations,
          })(record).pipe(
            record.helper === undefined
              ? Effect.map(Option.some)
              : Effect.option,
          )
          if (Option.isNone(opened)) {
            yield* Effect.logInfo(
              "The helper of a VM kept while the Gateway was away has ended, so there is nothing left to release.",
              { placeId: handle.placeId },
            )
            yield* parkedLedger.forget(handle.placeId)
            return null
          }
          const machine = opened.value
          yield* machine.recover
          yield* machine.release
          yield* parkedLedger.forget(handle.placeId)
          return null
        }).pipe(
          Effect.scoped,
          Effect.provide(services),
          Effect.mapError((cause) =>
            cause instanceof PlaceError ? cause : failure(cause.message),
          ),
        ),
    }
    if (standing !== undefined)
      placeDriver.standing = {
        maximum: APPLE_STANDING_VMS_PER_SPACE,
        keep: standing.keep,
        reset: standing.reset,
        vms: standing.vms,
        wait: standing.wait,
        changes: standing.changes,
      }
    if (guest.guestPlatform !== "macos") placeDriver.spare = spareFor
    const driver: ExecutionEnvironmentHostBrokerDriver = {
      place: placeDriver,
      providerId: guest.providerId,
      validatorFingerprint: guest.driverFingerprint,
      inspect: inspectHost,
      attempt: Option.isSome(targetArtifacts)
        ? {
            execEgress: "brokered" as const,
            artifact: targetArtifacts.value
              .resolve(
                guest.guestPlatform === "macos"
                  ? APPLE_VIRTUALIZATION_MACOS_GUEST_RUNTIME_TARGET
                  : APPLE_VIRTUALIZATION_GUEST_RUNTIME_TARGET,
              )
              .pipe(
                Effect.mapError(() =>
                  failure(
                    "The native guest runtime target artifact is unavailable.",
                  ),
                ),
              ),
          }
        : undefined,
      vmSetup: {
        snapshot: ({ binding, snapshotRef, fit }) =>
          Effect.gen(function* () {
            if (standing !== undefined)
              return yield* standing.snapshot({
                snapshotRef,
                ...(fit === undefined
                  ? {}
                  : { planDigest: fit.plan.planDigest }),
              })
            const privateStateRoot = (yield* retainedEnrollment(binding))
              .configuration.privateStateRoot
            const cache = yield* packCacheFor(privateStateRoot)
            const fits =
              fit === undefined
                ? true
                : yield* Effect.gen(function* () {
                    const plan = yield* verifyVmSetupPlan(fit.plan)
                    const {
                      inspection: { configuration, template },
                      caller,
                    } = yield* inspectRetainedAppleVirtualizationHost({
                      binding,
                    })
                    const identity = appleGuestRuntimePackCacheIdentity({
                      execPackCache: template.manifest.execPackCache,
                      ownerFingerprint: caller.pluginId,
                      templateBaseFingerprint:
                        template.manifest.baseFingerprint,
                      writableDiskBytes: appleVirtualizationPlaceDiskBytes({
                        configuration,
                      }),
                      setup: appleVmSetupSnapshotKey({
                        plan,
                        ownerPrincipalRef: fit.ownerPrincipalRef,
                        networkMode: appleVirtualizationLaunchNetworkMode({
                          networkPosture: fit.networkPosture,
                        }),
                      }),
                    })
                    return (
                      identity !== undefined &&
                      (yield* cache.ref(identity)) === snapshotRef
                    )
                  }).pipe(
                    Effect.mapError((cause) =>
                      failure(
                        `VM setup snapshot could not be checked against this VM: ${cause.message}`,
                      ),
                    ),
                  )
            if (!fits) return null
            const entry = yield* cache
              .peek(snapshotRef)
              .pipe(
                Effect.mapError((cause) =>
                  failure(`VM setup snapshot is unreadable: ${cause.message}`),
                ),
              )
            return Option.isNone(entry)
              ? null
              : {
                  snapshotRef,
                  createdAtEpochMs: entry.value.createdAtEpochMs,
                }
          }).pipe(Effect.provide(services)),
        prebuild: ({ binding, setup, networkPosture }) =>
          Effect.gen(function* () {
            const plan = yield* verifyVmSetupPlan(setup.plan).pipe(
              Effect.mapError((cause) => failure(cause.message)),
            )
            if (standing !== undefined)
              return yield* standing.prebuild({
                binding,
                setup: { ...setup, plan },
                networkPosture,
              })
            const { inspection, caller } =
              yield* inspectRetainedAppleVirtualizationHost({ binding })
            const { configuration, report, template } = inspection
            const networkMode = appleVirtualizationLaunchNetworkMode({
              networkPosture,
            })
            if (networkMode === "nat" && report.capacity.networkMode !== "nat")
              return yield* Effect.fail(
                placeError({
                  code: "policy_refused",
                  message:
                    "VM setup for a direct-network Space needs Apple Virtualization direct network on this host.",
                }),
              )
            const templateDisposition = report.templates.find(
              (candidate) =>
                candidate._tag === "sealed" &&
                candidate.profileId === template.profile.profileId,
            )
            if (templateDisposition?._tag !== "sealed")
              return yield* Effect.fail(
                failure("VM setup prebuild requires a sealed guest template."),
              )
            const execFeatures = appleExecFeaturesBeforeContact(
              template.manifest,
            )
            yield* requireAppleTemplateExecEgress({
              egress: setup.setupEgress,
              templateExecEgress: execFeatures.execEgress,
            }).pipe(
              Effect.tapError((error) =>
                setup.report({
                  _tag: "unavailable",
                  planDigest: plan.planDigest,
                  message: error.message,
                }),
              ),
            )
            if (execFeatures.execScripts !== EXEC_SCRIPT_CAPABILITY) {
              yield* setup.report({
                _tag: "unavailable",
                planDigest: plan.planDigest,
                message: APPLE_VM_SETUP_TEMPLATE_UNAVAILABLE_MESSAGE,
              })
              return yield* Effect.fail(
                placeError({
                  code: "policy_refused",
                  message: APPLE_VM_SETUP_TEMPLATE_UNAVAILABLE_MESSAGE,
                }),
              )
            }
            const identity = appleGuestRuntimePackCacheIdentity({
              execPackCache: template.manifest.execPackCache,
              ownerFingerprint: caller.pluginId,
              templateBaseFingerprint: template.manifest.baseFingerprint,
              writableDiskBytes: appleVirtualizationPlaceDiskBytes({
                configuration,
              }),
              setup: appleVmSetupSnapshotKey({
                plan,
                ownerPrincipalRef: setup.ownerPrincipalRef,
                networkMode,
              }),
            })
            if (identity === undefined)
              return yield* Effect.fail(
                failure(
                  "VM setup prebuild requires a sealed template that can save the setup snapshot.",
                ),
              )
            const cache = yield* packCacheFor(configuration.privateStateRoot)
            return yield* setup.joinBuild(
              yield* cache.ref(identity),
              Effect.gen(function* () {
                const hit = yield* cache
                  .resolve(identity)
                  .pipe(
                    Effect.scoped,
                    Effect.catchTag(
                      "AppleVirtualizationPackCacheError",
                      cacheMiss,
                    ),
                  )
                if (Option.isSome(hit))
                  return yield* setup.report({
                    _tag: "ready",
                    planDigest: plan.planDigest,
                    snapshotRef: hit.value.cacheRef,
                    reused: true,
                    builtAtEpochMs: hit.value.createdAtEpochMs,
                    log: "",
                    logTruncated: false,
                  })
                const { artifact, attachedDisk } =
                  yield* vmSetupArtifact(inspection)
                const opened = yield* openVmSetupPlace({
                  inspection,
                  attachedDisk,
                  restoreCompatibilityFingerprint:
                    templateDisposition.restoreCompatibilityFingerprint,
                  spaceId: plan.spaceId,
                  planDigest: plan.planDigest,
                  networkMode,
                  artifact,
                })
                return yield* prebuildAppleVmSetupOnPlace({
                  ...opened,
                  artifact,
                  setup,
                  plan,
                  cache,
                  identity,
                })
              }).pipe(Effect.mapError(prebuildFailure)),
            )
          }).pipe(Effect.provide(services), Effect.mapError(prebuildFailure)),
      },
      accepts: (binding) =>
        binding.profileId ===
          appleVirtualizationGuestProfile(guest.guestPlatform).profileId &&
        binding.validatorFingerprint === guest.driverFingerprint &&
        binding.requirement.kind === "kernel_local" &&
        binding.requirement.independentFromProvider,
    }
    const keepsVmFor = (preparation: {
      readonly taskId: string
      readonly identity: string
    }) =>
      parkedLedger.drain.pipe(
        Effect.map((records) =>
          records.some(
            ({ value }) =>
              value.helper?.taskId === preparation.taskId &&
              value.helper.identity === preparation.identity,
          ),
        ),
        Effect.orElseSucceed(() => false),
      )
    return {
      driver,
      prepareVm,
      spareVm,
      keepsVmFor,
      inspectRetained: inspectRetainedAppleVirtualizationHost,
      openVmSetupPlace,
      packCacheFor,
      attachedDiskFor,
      standing,
      services,
    }
  })

export const appleVirtualizationHostBrokerServices = Layer.mergeAll(
  appleVirtualizationTemplateLive,
  appleVirtualizationHelperObservationLive,
  appleVirtualizationHostProbeLive,
)
