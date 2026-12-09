import {
  CHANNEL_STDIO,
  placeOf,
  type Spawner,
  SpawnRefused,
} from "@outermachines/terminals/spawn"
import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import { spawnBunProcess } from "@outer/process-environment/native"
import { Effect, Exit, Option } from "effect"

export const outerSpawner: Spawner = (request) => {
  const cmd = [...request.cmd]
  const made = Effect.runSyncExit(
    makeExplicitProcessEnvironment({
      purpose: request.purpose,
      environment: request.env,
    }),
  )
  if (Exit.isFailure(made))
    throw new SpawnRefused({
      message: Exit.findErrorOption(made).pipe(
        Option.match({
          onNone: () => "The terminal's environment could not be made.",
          onSome: (error) => error.message,
        }),
      ),
    })
  const env = made.value
  if (request.terminal === undefined)
    return spawnBunProcess({
      cmd,
      env,
      ...placeOf(request),
      stdin: request.stdin ?? "ignore",
      stdout: "ignore",
      stderr: "ignore",
    })
  return spawnBunProcess({
    cmd,
    env,
    ...placeOf(request),
    terminal: request.terminal,
    ...(request.channels === true ? { stdio: [...CHANNEL_STDIO] } : {}),
  })
}
