import { BunRuntime } from "@effect/platform-bun"
import * as BunServices from "@outer/utils/bun-services"
import * as NodeCrypto from "@outer/utils/node-crypto"
import { Effect } from "effect"
import { runGoalsServer } from "#goals/server"

BunRuntime.runMain(
  runGoalsServer().pipe(
    Effect.scoped,
    Effect.provide(NodeCrypto.layer),
    Effect.provide(BunServices.layer),
  ),
)
