import { BunRuntime } from "@effect/platform-bun"
import { Effect, Schema } from "effect"
import { fetchFirecrackerReleaseServerBundle } from "#firecracker/release-server-bundle"
import * as BunServices from "@outer/utils/bun-services"

const ArgumentsSchema = Schema.Tuple([
  Schema.Literal("--packs"),
  Schema.String,
  Schema.Literal("--output"),
  Schema.String,
])

const program = Effect.gen(function* () {
  const [, packFeed, , output] = yield* Schema.decodeUnknownEffect(
    ArgumentsSchema,
  )(process.argv.slice(2)).pipe(
    Effect.mapError(
      () =>
        new Error(
          "usage: fetch:release-server --packs <address> --output <empty directory>",
        ),
    ),
  )
  const architecture = yield* Schema.decodeUnknownEffect(
    Schema.Literals(["arm64", "x64"]),
  )(process.arch)
  const bundle = yield* fetchFirecrackerReleaseServerBundle({
    packFeed,
    output,
    architecture,
    heldReleases: [],
  })
  return yield* Effect.sync(() =>
    process.stdout.write(`${JSON.stringify({ verified: true, ...bundle })}\n`),
  )
})

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
