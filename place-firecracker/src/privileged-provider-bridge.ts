import { Effect, FileSystem, Layer, Option, Schema } from "effect"
import {
  PlaceProvider,
  PlaceCapabilityReportSchema,
  placeError,
} from "@outer/services/place"
import { firecrackerBrokerAnswer } from "@outermachines/visor/firecracker/liveness"
import { OUTER_FIRECRACKER_BROKER } from "#firecracker/install-layout"
import {
  FIRECRACKER_HOST_UNSUPPORTED,
  firecrackerHostRefusal,
  firecrackerHostSupported,
} from "@outermachines/visor/firecracker/host-architecture"

export const FIRECRACKER_PROVIDER_BRIDGE_SCHEMA_VERSION =
  "outer.firecracker-provider-bridge.v1" as const

const unavailable = (message: string) =>
  placeError({ code: "provider_unavailable", message })

const BRIDGE_UNAVAILABLE =
  "Managed Firecracker broker configuration is unavailable."

export const FIRECRACKER_PROVIDER_BRIDGE_PATH =
  "/run/outer-provider-config/firecracker.json"
export const FirecrackerProviderBridgeSchema = Schema.Struct({
  schemaVersion: Schema.Literal(FIRECRACKER_PROVIDER_BRIDGE_SCHEMA_VERSION),
  capabilityReport: PlaceCapabilityReportSchema,
})

const decodeBridge = Schema.decodeUnknownEffect(
  FirecrackerProviderBridgeSchema,
  { onExcessProperty: "error" },
)

const readLocalBridge = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(FIRECRACKER_PROVIDER_BRIDGE_PATH)))
    return Option.none<unknown>()
  return Option.some<unknown>(
    yield* fs
      .readFileString(FIRECRACKER_PROVIDER_BRIDGE_PATH)
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json)),
        ),
      ),
  )
}).pipe(Effect.orElseSucceed(() => Option.none<unknown>()))

export const createFirecrackerPlaceLayer = (context: {
  readonly config?: unknown
  readonly serviceSettings?: unknown
}) =>
  Layer.effect(
    PlaceProvider,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const given = context.config ?? context.serviceSettings
      const capabilities = Effect.gen(function* () {
        const refusal = yield* firecrackerHostRefusal
        if (Option.isSome(refusal))
          return yield* Effect.fail(unavailable(refusal.value))
        const local = yield* readLocalBridge
        const configured = yield* decodeBridge(
          Option.getOrElse(local, () => given),
        ).pipe(Effect.mapError(() => unavailable(BRIDGE_UNAVAILABLE)))
        if (Option.isSome(local)) {
          const answer = yield* firecrackerBrokerAnswer(
            OUTER_FIRECRACKER_BROKER,
          )
          if (!answer.answers)
            return yield* Effect.fail(unavailable(answer.reason))
        }
        return configured.capabilityReport
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs))
      return PlaceProvider.of({ capabilities })
    }),
  )

export const resolveFirecrackerProviderState = () =>
  firecrackerHostSupported(process.platform, process.arch)
    ? { available: true }
    : { available: false, reason: FIRECRACKER_HOST_UNSUPPORTED }
