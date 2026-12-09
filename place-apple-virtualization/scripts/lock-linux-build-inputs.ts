import { Effect, Schema } from "effect"
import { lockAppleLinuxBuildInputs } from "@outermachines/visor/apple/linux-template/inputs"
import * as BunServices from "@outer/utils/bun-services"
import { APPLE_LINUX_EXTRA_INPUT_ROOTS } from "#apple-virtualization/linux-template"

Effect.runPromise(
  Schema.decodeUnknownEffect(Schema.NonEmptyString)(process.argv[2]).pipe(
    Effect.flatMap((inputsRoot) =>
      lockAppleLinuxBuildInputs(inputsRoot, APPLE_LINUX_EXTRA_INPUT_ROOTS),
    ),
    Effect.provide(BunServices.layer),
  ),
).catch((error: Error) => {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
})
