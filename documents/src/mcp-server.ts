import { BunRuntime } from "@effect/platform-bun"
import { Effect } from "effect"
import { runDocumentsServer } from "#documents/server"
import * as BunServices from "@outer/utils/bun-services"

BunRuntime.runMain(
  runDocumentsServer().pipe(Effect.scoped, Effect.provide(BunServices.layer)),
)
