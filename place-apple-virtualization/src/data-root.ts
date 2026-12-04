import { SubstrateLeaseService } from "@outer/gate/substrate"
import { Config, Effect, Option } from "effect"
import { Path } from "effect/Path"

export const appleVirtualizationDataRoot = Effect.gen(function* () {
  const path = yield* Path
  const lease = yield* Effect.serviceOption(SubstrateLeaseService)
  const configuredDataRoot = (yield* Config.String(
    "OUTER_SHARED_DATA_DIR",
  ).pipe(Config.withDefault(""))).trim()
  const configuredRuntimeRoot = (yield* Config.String(
    "OUTER_RUNTIME_ROOT",
  ).pipe(Config.withDefault(""))).trim()
  const configuredDatabase = (yield* Config.String(
    "OUTER_GATEWAY_SQLITE_PATH",
  ).pipe(Config.withDefault(""))).trim()
  const runtimeRoot =
    configuredRuntimeRoot ||
    (configuredDatabase
      ? `${configuredDatabase}.runtime`
      : path.resolve(".outer"))
  return {
    dataRoot:
      Option.getOrUndefined(lease)?.hold.identityRoot ??
      (configuredDataRoot || path.join(runtimeRoot, "data")),
    configured:
      Option.isSome(lease) ||
      configuredDataRoot !== "" ||
      configuredRuntimeRoot !== "" ||
      configuredDatabase !== "",
  }
})
