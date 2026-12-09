import { BunRuntime } from "@effect/platform-bun"
import { Effect } from "effect"
import { runPasswordsServer } from "#passwords/server"
import * as BunServices from "@outer/utils/bun-services"

const program = runPasswordsServer().pipe(
  Effect.scoped,
  Effect.provide(BunServices.layer),
)

BunRuntime.runMain(program)
