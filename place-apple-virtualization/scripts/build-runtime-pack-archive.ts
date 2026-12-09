import { Effect, Layer, Schema } from "effect"
import { buildAppleVirtualizationRuntimePackArchive } from "#apple-virtualization/runtime-pack-release"
import { appleVirtualizationTemplateLive } from "#apple-virtualization/template-labels"
import { appleVirtualizationHelperObservationLive } from "@outermachines/visor/apple/helper-observation"
import * as BunServices from "@outer/utils/bun-services"

const ArgumentsSchema = Schema.Struct({
  templateRoot: Schema.NonEmptyString,
  helperPath: Schema.NonEmptyString,
  networkPath: Schema.NonEmptyString,
  installerPath: Schema.NonEmptyString,
  outputRoot: Schema.NonEmptyString,
  candidate: Schema.Boolean,
  sourceUrl: Schema.optional(Schema.String),
  localRelease: Schema.optional(
    Schema.Struct({
      releaseRoot: Schema.NonEmptyString,
      provisionPath: Schema.NonEmptyString,
    }),
  ),
})
const program = Effect.gen(function* () {
  const input = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(ArgumentsSchema),
  )(process.argv[2])
  const result = yield* buildAppleVirtualizationRuntimePackArchive(input)
  yield* Effect.sync(() =>
    process.stdout.write(
      `${JSON.stringify({ archivePath: result.archivePath, archiveBytes: result.archiveBytes, archiveSha256: result.archiveSha256, releaseReady: result.releaseReady })}\n`,
    ),
  )
})
Effect.runPromise(
  program.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        appleVirtualizationTemplateLive,
        appleVirtualizationHelperObservationLive,
      ).pipe(Layer.provideMerge(BunServices.layer)),
    ),
  ),
).catch((error: Error) => {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
})
