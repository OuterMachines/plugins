import { BunRuntime } from "@effect/platform-bun"
import { Effect } from "effect"
import { runMemoryServer } from "#memory/server"
import * as BunServices from "@outer/utils/bun-services"

BunRuntime.runMain(
  runMemoryServer().pipe(Effect.scoped, Effect.provide(BunServices.layer)),
)
