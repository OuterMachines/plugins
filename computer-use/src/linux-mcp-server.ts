import { BunRuntime } from "@effect/platform-bun"
import { Effect, FileSystem } from "effect"
import { desktopCuaDriver } from "#computer-use/desktop-driver"
import { vmCuaDriver } from "#computer-use/vm-driver"
import { COMPUTER_USE_VM_INSTALL_ROOT } from "#computer-use/vm-setup"
import * as BunServices from "@outer/utils/bun-services"

const linuxCuaDriver = Effect.gen(function* () {
  const installedByVmSetup = yield* (yield* FileSystem.FileSystem)
    .exists(COMPUTER_USE_VM_INSTALL_ROOT)
    .pipe(Effect.orElseSucceed(() => false))
  return yield* installedByVmSetup ? vmCuaDriver : desktopCuaDriver
})

BunRuntime.runMain(
  linuxCuaDriver.pipe(Effect.scoped, Effect.provide(BunServices.layer)),
)
