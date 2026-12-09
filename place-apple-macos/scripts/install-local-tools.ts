import { Config, Effect, Schema } from "effect"
import { Path } from "effect/Path"
import {
  APPLE_MACOS_TOOLS_PACK_ID,
  stageAppleMacosTools,
  writeAppleMacosToolsLocalProvision,
} from "#apple-macos/tools-pack"
import * as BunServices from "@outer/utils/bun-services"

const ArgumentsSchema = Schema.Struct({
  brokerPath: Schema.NonEmptyString,
  builderPath: Schema.NonEmptyString,
  networkPath: Schema.NonEmptyString,
  installerPath: Schema.NonEmptyString,
  toolsRoot: Schema.NonEmptyString,
})

const program = Effect.gen(function* () {
  const path = yield* Path
  const input = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(ArgumentsSchema),
  )(process.argv[2])
  const home = (yield* Config.String("HOME")).trim()
  yield* stageAppleMacosTools(input)
  const provisionPath = path.join(
    home,
    "Library",
    "Application Support",
    "Outer",
    "runtime-packs",
    "provisions",
    `${APPLE_MACOS_TOOLS_PACK_ID}.json`,
  )
  yield* writeAppleMacosToolsLocalProvision({
    toolsRoot: input.toolsRoot,
    provisionPath,
  })
  yield* Effect.sync(() =>
    process.stdout.write(
      `${JSON.stringify({ event: "tools_installed", toolsRoot: input.toolsRoot, provisionPath })}\n`,
    ),
  )
})

Effect.runPromise(program.pipe(Effect.provide(BunServices.layer))).catch(
  (error: Error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  },
)
