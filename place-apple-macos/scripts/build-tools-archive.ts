import { Effect, Schema } from "effect"
import { buildAppleMacosToolsArchive } from "#apple-macos/tools-pack"
import * as BunServices from "@outer/utils/bun-services"

const ArgumentsSchema = Schema.Struct({
  brokerPath: Schema.NonEmptyString,
  builderPath: Schema.NonEmptyString,
  networkPath: Schema.NonEmptyString,
  installerPath: Schema.NonEmptyString,
  outputRoot: Schema.NonEmptyString,
  sourceUrl: Schema.NonEmptyString,
})

const program = Effect.gen(function* () {
  const input = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(ArgumentsSchema),
  )(process.argv[2])
  const report = yield* buildAppleMacosToolsArchive(input)
  yield* Effect.sync(() =>
    process.stdout.write(
      `${JSON.stringify({ archivePath: report.archivePath, archiveSha256: report.archiveSha256 })}\n`,
    ),
  )
})

Effect.runPromise(program.pipe(Effect.provide(BunServices.layer))).catch(
  (error: Error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  },
)
