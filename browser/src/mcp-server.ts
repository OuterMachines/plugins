import { BunRuntime } from "@effect/platform-bun"
import { Effect } from "effect"
import { hostBrowserServer } from "#browser/host-server"
import * as BunServices from "@outer/utils/bun-services"

BunRuntime.runMain(
  hostBrowserServer.pipe(Effect.scoped, Effect.provide(BunServices.layer)),
)
