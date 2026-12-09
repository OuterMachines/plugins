import { Effect, Schema } from "effect"
import { Path } from "effect/Path"
import {
  AppleVirtualizationRuntimePackRequestSchema,
  configureInstalledAppleVirtualizationRuntimePack,
  encodeAppleVirtualizationRuntimePackRefusal,
} from "#apple-virtualization/runtime-pack"
import { appleVirtualizationTemplateRemembering } from "@outermachines/visor/apple/template"
import {
  APPLE_OUTER_GENERIC_PLATFORM_LABEL,
  checkAppleTemplateLabels,
} from "#apple-virtualization/template-labels"
import * as BunServices from "@outer/utils/bun-services"

const program = Effect.gen(function* () {
  const path = yield* Path
  const command = process.argv[2]
  if (command !== "configure")
    yield* Effect.fail(new Error("Expected the configure command."))
  const request = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(AppleVirtualizationRuntimePackRequestSchema),
  )(process.argv[3])
  const configuration = yield* configureInstalledAppleVirtualizationRuntimePack(
    { releaseRoot: path.dirname(process.execPath), request },
  ).pipe(
    Effect.provide(
      appleVirtualizationTemplateRemembering(
        path.join(request.privateStateRoot, "template-digests.json"),
        checkAppleTemplateLabels,
        APPLE_OUTER_GENERIC_PLATFORM_LABEL,
      ),
    ),
    Effect.tapError((error) =>
      encodeAppleVirtualizationRuntimePackRefusal(error).pipe(
        Effect.flatMap((refusal) =>
          Effect.sync(() => process.stdout.write(`${refusal}\n`)),
        ),
        Effect.ignore,
      ),
    ),
  )
  yield* Effect.sync(() =>
    process.stdout.write(`${JSON.stringify(configuration)}\n`),
  )
})
Effect.runPromise(program.pipe(Effect.provide(BunServices.layer))).catch(
  (error: Error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  },
)
