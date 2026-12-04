import { BunRuntime } from "@effect/platform-bun"
import { Effect } from "effect"
import { runImageServer } from "#images/server"
import * as BunServices from "@outer/utils/bun-services"

BunRuntime.runMain(
  runImageServer().pipe(Effect.scoped, Effect.provide(BunServices.layer)),
)
