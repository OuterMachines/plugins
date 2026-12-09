import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { hostDesktopSession } from "@outer/services/host-process"
import { Data, Effect, Option } from "effect"
import { CUA_DRIVER_QUIET_ENVIRONMENT } from "#computer-use/driver-pack"
import { CUA_DRIVER_PROGRAM_ENV } from "#computer-use/driver-socket"

class DesktopDriverError extends Data.TaggedError("DesktopDriverError")<{
  readonly message: string
}> {}

export const desktopCuaDriver = Effect.gen(function* () {
  const program = process.env[CUA_DRIVER_PROGRAM_ENV]?.trim()
  if (!program)
    return yield* new DesktopDriverError({
      message:
        "The pinned Cua Driver is not ready on this computer, so computer use is unavailable.",
    })
  const uid = process.getuid?.()
  const session =
    uid === undefined ? Option.none() : yield* hostDesktopSession(uid)
  if (Option.isNone(session))
    return yield* new DesktopDriverError({
      message:
        "No desktop is running for this computer's account, so computer use has no screen here.",
    })
  const desktop = session.value.variables
  const environmentProjection = yield* makeExplicitProcessEnvironment({
    purpose: "the computer-use driver on this computer's desktop",
    environment: {
      ...process.env,
      ...desktop,
      ...(desktop.WAYLAND_DISPLAY === undefined
        ? {}
        : { CUA_DRIVER_RS_ENABLE_WAYLAND: "1" }),
      ...CUA_DRIVER_QUIET_ENVIRONMENT,
    },
  })
  const driver = yield* spawnProjectedCommand(
    makeProjectedCommand(program, ["mcp"], {
      environmentProjection,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }),
  )
  return yield* driver.exitCode.pipe(Effect.asVoid)
})
