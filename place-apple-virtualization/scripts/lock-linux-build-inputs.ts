import { Effect, Schema } from "effect"
import { lockAppleLinuxBuildInputs } from "#apple-virtualization/linux-template-build-inputs"
import * as BunServices from "@outer/utils/bun-services"

Effect.runPromise(
  Schema.decodeUnknownEffect(Schema.NonEmptyString)(process.argv[2]).pipe(
    Effect.flatMap(lockAppleLinuxBuildInputs),
    Effect.provide(BunServices.layer),
  ),
).catch((error: Error) => {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
})
