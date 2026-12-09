import { BunRuntime } from "@effect/platform-bun"
import { Effect, FileSystem, Path } from "effect"
import * as BunServices from "@outer/utils/bun-services"

const SCRIPTS = [
  "gateway-entrypoint.sh",
  "gateway-network.sh",
  "gateway-ready.sh",
  "gateway-update.sh",
]

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const pluginRoot = path.resolve(import.meta.dirname, "..")
  const repositoryRoot = path.resolve(pluginRoot, "..", "..", "..")
  const drifted: Array<string> = []
  for (const name of SCRIPTS) {
    const source = yield* fs.readFileString(
      path.join(repositoryRoot, "infra", "gateway", name),
    )
    const copy = yield* fs.readFileString(
      path.join(pluginRoot, "assets", "hosted", name),
    )
    if (source !== copy) drifted.push(name)
  }
  yield* drifted.length > 0
    ? Effect.fail(
        new Error(
          `The exe.dev plugin installs its own copies of the hosted Gateway's scripts on a computer made from exe.dev's image, and these differ from infra/gateway: ${drifted.join(", ")}. Copy each from infra/gateway to capabilities/plugins/fleet-computer-exe/assets/hosted.`,
        ),
      )
    : Effect.log(
        "The exe.dev plugin's hosted Gateway scripts match infra/gateway.",
      )
})

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
