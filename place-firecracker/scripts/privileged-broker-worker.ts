import { BunRuntime } from "@effect/platform-bun"
import { Effect, FileSystem, Logger, Path, Schema } from "effect"
import { runFirecrackerPrivilegedWorker } from "@outermachines/visor/firecracker/worker"
import type { FirecrackerVmError } from "@outermachines/visor/firecracker/vms"
import { PlaceCapabilityReportSchema } from "@outer/services/place"
import * as BunServices from "@outer/utils/bun-services"
import {
  FIRECRACKER_PROVIDER_BRIDGE_PATH,
  FIRECRACKER_PROVIDER_BRIDGE_SCHEMA_VERSION,
  FirecrackerProviderBridgeSchema,
} from "#firecracker/privileged-provider-bridge"
import { firecrackerCapabilityReport } from "#firecracker/provider-service"

const writeProviderBridge = (
  hostCheck: Effect.Effect<Schema.Json, FirecrackerVmError>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* hostCheck.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(PlaceCapabilityReportSchema, {
          onExcessProperty: "error",
        }),
      ),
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
  })

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return yield* runFirecrackerPrivilegedWorker({
    hostCheck: firecrackerCapabilityReport,
    started: (hostCheck) =>
      writeProviderBridge(hostCheck).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
  })
})

BunRuntime.runMain(
  program.pipe(
    Effect.tapCause((cause) => Effect.logError(cause)),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.provide(BunServices.layer),
  ),
  { disableErrorReporting: true },
)
