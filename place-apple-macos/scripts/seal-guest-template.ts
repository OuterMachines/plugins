import { Effect, Layer, Schema } from "effect"
import { appleVirtualizationHelperObservationLive } from "@outermachines/visor/apple/helper-observation"
import {
  installAppleMacosLocalRelease,
  sealAppleMacosTemplate,
} from "#apple-macos/template-build"
import { appleVirtualizationTemplateLive } from "@outer/plugin-place-apple-virtualization/shared/template-labels"
import * as BunServices from "@outer/utils/bun-services"

const ArgumentsSchema = Schema.Struct({
  templateRoot: Schema.NonEmptyString,
  restoreImageBuild: Schema.NonEmptyString,
  helperPath: Schema.NonEmptyString,
  installerPath: Schema.NonEmptyString,
  releaseRoot: Schema.NonEmptyString,
  provisionPath: Schema.NonEmptyString,
  networkPath: Schema.NonEmptyString,
})

const program = Effect.gen(function* () {
  const input = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(ArgumentsSchema),
  )(process.argv[2])
  const sealed = yield* sealAppleMacosTemplate(input)
  yield* Effect.sync(() =>
    process.stdout.write(
      `${JSON.stringify({ event: "sealed", templateId: sealed.manifest.templateId, sealFingerprint: sealed.manifest.sealFingerprint })}\n`,
    ),
  )
  const installed = yield* installAppleMacosLocalRelease(input)
  yield* Effect.sync(() =>
    process.stdout.write(
      `${JSON.stringify({ event: "release_installed", releaseRoot: input.releaseRoot, files: installed.files.length })}\n`,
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
