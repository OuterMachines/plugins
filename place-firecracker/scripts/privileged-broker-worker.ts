import { BunRuntime } from "@effect/platform-bun"
import { Effect, Logger } from "effect"
import { runFirecrackerPrivilegedWorker } from "#firecracker/privileged-broker-worker"
import * as BunServices from "@outer/utils/bun-services"

BunRuntime.runMain(
  runFirecrackerPrivilegedWorker.pipe(
    Effect.tapCause((cause) => Effect.logError(cause)),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.provide(BunServices.layer),
  ),
  { disableErrorReporting: true },
)
