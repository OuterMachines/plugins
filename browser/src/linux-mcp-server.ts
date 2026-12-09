import { BunRuntime } from "@effect/platform-bun"
import { Effect, FileSystem } from "effect"
import { hostBrowserServer } from "#browser/host-server"
import { vmBrowserServer } from "#browser/vm-server"
import { BROWSER_VM_CHROME } from "#browser/vm-setup"
import * as BunServices from "@outer/utils/bun-services"

const linuxBrowserServer = Effect.gen(function* () {
  const installedByVmSetup = yield* (yield* FileSystem.FileSystem)
    .exists(BROWSER_VM_CHROME)
    .pipe(Effect.orElseSucceed(() => false))
  return yield* installedByVmSetup ? vmBrowserServer : hostBrowserServer
})

BunRuntime.runMain(
  linuxBrowserServer.pipe(Effect.scoped, Effect.provide(BunServices.layer)),
)
