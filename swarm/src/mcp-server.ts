import { BunRuntime } from "@effect/platform-bun"
import * as BunServices from "@outer/utils/bun-services"
import * as NodeCrypto from "@outer/utils/node-crypto"
import { Effect } from "effect"
import { runSwarmServer } from "#swarm/server"

BunRuntime.runMain(
  runSwarmServer().pipe(
    Effect.scoped,
    Effect.provide(NodeCrypto.layer),
    Effect.provide(BunServices.layer),
  ),
)
