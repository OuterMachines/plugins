import type { PlaceSize } from "@outer/gate/contracts/place-requirements"
import {
  AppleVirtualizationProviderConfigurationSchema,
  appleVirtualizationPlaceDiskBytes,
  type AppleVirtualizationProviderConfiguration,
} from "#apple-virtualization/provider-configuration"
import {
  AppleVirtualizationHostInspectionSchema,
  type AppleVirtualizationHostInspection,
} from "#apple-virtualization/host-inspection"
import {
  configureAppleVirtualizationFromRuntimePack,
  type AppleVirtualizationRuntimePackContext,
} from "#apple-virtualization/runtime-pack"
import {
  type PlaceCapabilityReport,
  type PlaceError,
  type PlaceProviderApi,
  PlaceProvider,
  placeError,
} from "@outer/services/place"
import { Clock, Effect, Exit, Layer, Ref, Schema, Scope } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import type { ChildProcessSpawner } from "effect/process"
import {
  type AppleVirtualizationComputerProbeReport,
  makeAppleVirtualizationCapabilityReport,
  probeAppleVirtualizationComputer,
} from "#apple-virtualization/capability-report"
import { canonicalJson } from "@outermachines/visor/apple/digest"
import {
  type AppleVirtualizationIdentity,
  appleVirtualizationIdentityOfProvider,
  appleVirtualizationLinuxIdentity,
} from "#apple-virtualization/driver"
import {
  APPLE_VIRTUALIZATION_BROKER_HARD_MAXIMUM_FRAME_BYTES,
  APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
  APPLE_VIRTUALIZATION_RUNTIME_MAXIMUM_RETAINED_NONCES,
  type AppleVirtualizationBrokerStartupConfiguration,
  appleVirtualizationNetworkModes,
  VIRTUALIZATION_BROKER_STARTUP_SCHEMA_VERSION,
} from "@outermachines/visor/apple/protocol"
import type { AppleLease } from "@outermachines/visor/apple/lease"
import {
  appleVirtualizationHelperObservationLive,
  observeAppleVirtualizationHelper,
} from "@outermachines/visor/apple/helper-observation"
import {
  AppleVirtualizationHostProbeService,
  appleVirtualizationHostProbeLive,
} from "@outermachines/visor/apple/host-probe"
import {
  type AppleVirtualizationSealedTemplate,
  AppleVirtualizationTemplateService,
} from "@outermachines/visor/apple/template"
import {
  APPLE_OUTER_NAMES,
  appleVirtualizationTemplateLive,
} from "#apple-virtualization/template-labels"
import * as Crypto from "@outer/utils/crypto"

export const APPLE_VIRTUALIZATION_PROBE_FRESHNESS_MS = 60_000

export {
  AppleVirtualizationProviderConfigurationSchema,
  type AppleVirtualizationProviderConfiguration,
} from "#apple-virtualization/provider-configuration"

export class AppleVirtualizationProviderError extends Schema.TaggedError<AppleVirtualizationProviderError>()(
  "AppleVirtualizationProviderError",
  {
    code: Schema.Literals(["configuration_invalid"]),
    message: Schema.String,
  },
) {}

export type AppleVirtualizationProviderBoundaryValue = Schema.Schema.Type<
  typeof Schema.Unknown
>

type ProviderServices =
  | AppleVirtualizationHostProbeService
  | AppleVirtualizationTemplateService
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem
  | Path

interface ProbeSnapshot {
  readonly report: AppleVirtualizationComputerProbeReport
  readonly capabilities: PlaceCapabilityReport
  readonly observedAtEpochMs: number
}

const decodeConfiguration = Schema.decodeUnknownEffect(
  AppleVirtualizationProviderConfigurationSchema,
  { onExcessProperty: "error" },
)

const providerUnavailable = (
  message: string,
  cause?: AppleVirtualizationProviderBoundaryValue,
) =>
  placeError({
    code: "provider_unavailable",
    message,
    retryable: true,
    cause,
  })

const validationFailed = (
  message: string,
  cause?: AppleVirtualizationProviderBoundaryValue,
) => placeError({ code: "validation_failed", message, cause })

export function appleVirtualizationPlaceSize(input: {
  readonly configuration: Pick<
    AppleVirtualizationProviderConfiguration,
    "capacityPolicy"
  >
  readonly requested?: PlaceSize
}): PlaceSize {
  return (
    input.requested ?? {
      cpuCount: input.configuration.capacityPolicy.perPlace.cpuCount,
      memoryBytes: input.configuration.capacityPolicy.perPlace.memoryBytes,
    }
  )
}

export function makeAppleVirtualizationBrokerStartupConfiguration(input: {
  readonly configuration: AppleVirtualizationProviderConfiguration
  readonly template: Pick<
    AppleVirtualizationSealedTemplate,
    "brokerGuestProfile"
  >
  readonly vmId: string
  readonly lease: AppleLease
  readonly placeSize?: PlaceSize
  readonly writableDiskBytes?: number
  readonly hostMemoryBudgetBytes?: number
  readonly sharedDirectories?: AppleVirtualizationBrokerStartupConfiguration["sharedDirectories"]
  readonly attachedDisk?: { readonly path: string; readonly sha256: string }
}): AppleVirtualizationBrokerStartupConfiguration {
  const policy = input.configuration.helperAttestationPolicy
  const capacity = input.configuration.capacityPolicy
  const size = appleVirtualizationPlaceSize({
    configuration: input.configuration,
    ...(input.placeSize ? { requested: input.placeSize } : {}),
  })
  return {
    schemaVersion: VIRTUALIZATION_BROKER_STARTUP_SCHEMA_VERSION,
    protocolVersion: APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
    privateStateRoot: input.configuration.privateStateRoot,
    ...(input.sharedDirectories?.length
      ? { sharedDirectories: input.sharedDirectories }
      : {}),
    guestProfile:
      input.attachedDisk !== undefined
        ? {
            ...input.template.brokerGuestProfile,
            attachedDisk: {
              path: input.attachedDisk.path,
              sha256Digest: input.attachedDisk.sha256,
            },
          }
        : input.template.brokerGuestProfile,
    networkModes: appleVirtualizationNetworkModes(capacity.networkMode),
    capacity: {
      minimumFreeDiskBytes: capacity.hostReserve.diskBytes,
      cpuCount: size.cpuCount,
      memoryBytes: size.memoryBytes,
      writableDiskBytes:
        input.writableDiskBytes ??
        appleVirtualizationPlaceDiskBytes({
          configuration: input.configuration,
        }),
      maximumFrameBytes: APPLE_VIRTUALIZATION_BROKER_HARD_MAXIMUM_FRAME_BYTES,
      maximumInFlightOperations: 4,
      maximumRetainedNonces:
        APPLE_VIRTUALIZATION_RUNTIME_MAXIMUM_RETAINED_NONCES,
      ...(input.hostMemoryBudgetBytes === undefined
        ? {}
        : { hostMemoryBudgetBytes: input.hostMemoryBudgetBytes }),
      defaultPlaceCpuCount: capacity.perPlace.cpuCount,
      defaultPlaceMemoryBytes: capacity.perPlace.memoryBytes,
    },
    vmId: input.vmId,
    lease: input.lease,
    helperRequirement: {
      expectedHelperArtifactDigest: policy.expectedHelperArtifactDigest,
      maximumAttestationAgeMs: policy.maximumObservationAgeMs,
      maximumFutureSkewMs: policy.maximumFutureSkewMs,
    },
    maximumRequestLifetimeMs: 30_000,
    maximumFutureSkewMs: 5_000,
    names: APPLE_OUTER_NAMES,
  }
}

export function makeAppleVirtualizationPlaceProvider(input: {
  readonly configuration: AppleVirtualizationProviderBoundaryValue
  readonly helperObservation: AppleVirtualizationProviderBoundaryValue
  readonly inspection?: Effect.Effect<
    AppleVirtualizationHostInspection,
    PlaceError
  >
}): Effect.Effect<
  PlaceProviderApi,
  AppleVirtualizationProviderError,
  ProviderServices | Scope.Scope
> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope
    const configuration = yield* decodeConfiguration(input.configuration).pipe(
      Effect.mapError(
        () =>
          new AppleVirtualizationProviderError({
            code: "configuration_invalid",
            message:
              "Apple Virtualization provider configuration failed strict decoding.",
          }),
      ),
    )
    const services = yield* Effect.context<ProviderServices>()
    const latestProbe = yield* Ref.make<ProbeSnapshot | null>(null)

    const inspectHost = input.inspection?.pipe(
      Effect.flatMap((snapshot) =>
        canonicalJson(snapshot.configuration) === canonicalJson(configuration)
          ? Effect.succeed(snapshot)
          : Effect.fail(
              validationFailed(
                "Native host configuration changed after provider construction.",
              ),
            ),
      ),
    )
    const probe = Effect.gen(function* () {
      const report = inspectHost
        ? (yield* inspectHost).report
        : yield* probeAppleVirtualizationComputer({
            configuration: {
              schemaVersion: configuration.schemaVersion,
              providerId: configuration.providerId,
              gatewayInstanceRef: configuration.gatewayInstanceRef,
              privateStateRoot: configuration.privateStateRoot,
              helperPath: configuration.helperPath,
              helperAttestationPolicy: configuration.helperAttestationPolicy,
              templateRoots: configuration.templateRoots,
              capacityPolicy: configuration.capacityPolicy,
            },
            helperObservation: input.helperObservation,
          }).pipe(
            Effect.mapError((error) =>
              providerUnavailable(error.message, error),
            ),
          )
      const observedAtEpochMs = yield* Clock.currentTimeMillis
      const capabilities = yield* makeAppleVirtualizationCapabilityReport({
        report,
        computer: { computerId: configuration.computerId },
        validatorFingerprint: appleVirtualizationIdentityOfProvider(
          configuration.providerId,
        ).driverFingerprint,
        reportedAt: new Date(observedAtEpochMs).toISOString(),
      })
      const snapshot: ProbeSnapshot = {
        report,
        capabilities,
        observedAtEpochMs,
      }
      yield* Ref.set(latestProbe, snapshot)
      return snapshot
    }).pipe(Effect.provide(services))

    const refreshing = yield* Ref.make(false)
    const capabilities: PlaceProviderApi["capabilities"] = Effect.gen(
      function* () {
        const cached = yield* Ref.get(latestProbe)
        const ageMs =
          (yield* Clock.currentTimeMillis) - (cached?.observedAtEpochMs ?? 0)
        if (cached === null || ageMs > APPLE_VIRTUALIZATION_PROBE_FRESHNESS_MS)
          return (yield* probe).capabilities
        if (
          ageMs > APPLE_VIRTUALIZATION_PROBE_FRESHNESS_MS / 2 &&
          !(yield* Ref.getAndSet(refreshing, true))
        )
          yield* probe.pipe(
            Effect.ignore,
            Effect.ensuring(Ref.set(refreshing, false)),
            Effect.forkIn(scope),
          )
        return cached.capabilities
      },
    )

    return PlaceProvider.of({ capabilities })
  })
}

/**
 * A provider that truthfully refuses every operation with one typed reason.
 * Used when the computer configuration or helper observation is absent so the
 * plugin still satisfies the protocol contract without claiming capability.
 */
export function makeUnavailableAppleVirtualizationProvider(
  message: string,
): PlaceProviderApi {
  const refuse = Effect.fail(providerUnavailable(message))
  return PlaceProvider.of({ capabilities: refuse })
}

/**
 * The slice of the plugin runtime context this provider reads. Computer
 * configuration arrives as the provider's service settings (or the resolved
 * config); everything else the provider needs is observed live.
 */
export type AppleVirtualizationProviderRuntimeContext =
  AppleVirtualizationRuntimePackContext & {
    readonly config?: AppleVirtualizationProviderBoundaryValue
    readonly serviceSettings?: AppleVirtualizationProviderBoundaryValue
  }

/**
 * Cheap host gate for provider listing: only Apple-silicon macOS can host
 * the Virtualization framework. Admission still requires the live probe.
 */
export function resolveAppleVirtualizationProviderState() {
  const eligibleHost = process.platform === "darwin" && process.arch === "arm64"
  return eligibleHost
    ? { available: true }
    : {
        available: false,
        reason: "Apple Virtualization requires an Apple-silicon macOS host.",
      }
}

/**
 * Build the `PlaceProvider` for this computer from the plugin
 * runtime context. A missing or malformed configuration, or a helper that
 * cannot be observed, yields a provider that refuses every operation with
 * `provider_unavailable` rather than a startup failure, so the plugin never
 * claims capability it lacks. The plugin runtime supplies the platform
 * services (file system, path, crypto, process spawner).
 */
export const appleVirtualizationPlaceLayerFor =
  (identity: AppleVirtualizationIdentity) =>
  (context: AppleVirtualizationProviderRuntimeContext) =>
    Layer.effect(
      PlaceProvider,
      Effect.gen(function* () {
        const inspectProvider = context.hostControl?.place?.inspectProvider
        if (inspectProvider) {
          const inspection = yield* Effect.cachedWithTTL(
            Effect.tryPromise({
              try: () => inspectProvider({ providerId: identity.providerId }),
              catch: (cause) =>
                providerUnavailable(
                  cause instanceof Error
                    ? cause.message
                    : "Trusted native host inspection failed.",
                  cause,
                ),
            }).pipe(
              Effect.flatMap((value) =>
                Schema.decodeUnknownEffect(
                  AppleVirtualizationHostInspectionSchema,
                  { onExcessProperty: "error" },
                )(value).pipe(
                  Effect.mapError((cause) =>
                    providerUnavailable(
                      "Trusted native host inspection was invalid.",
                      cause,
                    ),
                  ),
                ),
              ),
            ),
            APPLE_VIRTUALIZATION_PROBE_FRESHNESS_MS / 2,
          )
          return yield* Effect.gen(function* () {
            const snapshot = yield* inspection
            return yield* makeAppleVirtualizationPlaceProvider({
              configuration: snapshot.configuration,
              helperObservation: snapshot.helperObservation,
              inspection,
            })
          }).pipe(
            Effect.catch((error) =>
              Effect.succeed(
                makeUnavailableAppleVirtualizationProvider(error.message),
              ),
            ),
          )
        }
        const rawConfiguration =
          context.config ?? context.serviceSettings ?? null
        const decoded =
          rawConfiguration === null
            ? yield* configureAppleVirtualizationFromRuntimePack(
                context,
                identity,
              ).pipe(
                Effect.mapError((error) => new Error(error.message)),
                Effect.exit,
              )
            : yield* decodeConfiguration(rawConfiguration).pipe(
                Effect.mapError((error) => new Error(error.message)),
                Effect.exit,
              )
        if (decoded._tag === "Failure") {
          const error = Exit.findErrorOption(decoded)
          return makeUnavailableAppleVirtualizationProvider(
            error._tag === "Some" && error.value instanceof Error
              ? error.value.message
              : "Apple Virtualization provider configuration is unavailable.",
          )
        }
        const observed = yield* observeAppleVirtualizationHelper({
          helperPath: decoded.value.helperPath,
        }).pipe(
          Effect.provide(appleVirtualizationHelperObservationLive),
          Effect.exit,
        )
        if (observed._tag === "Failure") {
          const failure = Exit.findErrorOption(observed)
          return makeUnavailableAppleVirtualizationProvider(
            failure._tag === "Some"
              ? failure.value.message
              : "Apple Virtualization broker helper could not be observed.",
          )
        }
        return yield* makeAppleVirtualizationPlaceProvider({
          configuration: decoded.value,
          helperObservation: observed.value,
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              makeUnavailableAppleVirtualizationProvider(error.message),
            ),
          ),
        )
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            appleVirtualizationHostProbeLive,
            appleVirtualizationTemplateLive,
          ),
        ),
      ),
    )

export const createAppleVirtualizationPlaceLayer =
  appleVirtualizationPlaceLayerFor(appleVirtualizationLinuxIdentity)
