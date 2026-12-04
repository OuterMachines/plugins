import { BunRuntime } from "@effect/platform-bun"
import { Console, Effect, Schema } from "effect"
import {
  buildManagedGuestImage,
  hashManagedGuestFile,
  managedGuestContainerInputsDigest,
  readManagedGuestInputText,
  ManagedGuestImageHasher,
  makeManagedGuestImageBuilder,
  ManagedGuestImageBuilder,
  ManagedGuestImageError,
  ManagedGuestImageRequestSchema,
} from "#firecracker/managed-guest-image"
import { FileSystem } from "effect/FileSystem"
import * as BunServices from "@outer/utils/bun-services"

const ArchitectureSchema = Schema.Literals(["arm64", "x64"])

const program = Effect.gen(function* () {
  const arguments_ = process.argv.slice(2)
  if (arguments_.length === 2 && arguments_[0] === "--container-inputs")
    return yield* Console.log(
      JSON.stringify({
        containerInputs: managedGuestContainerInputsDigest(
          yield* Schema.decodeUnknownEffect(ArchitectureSchema)(arguments_[1]),
        ),
      }),
    )
  const inputPath = arguments_[1]
  if (
    (arguments_.length !== 2 &&
      (arguments_.length !== 4 || arguments_[2] !== "--architecture")) ||
    arguments_[0] !== "--inputs" ||
    inputPath === undefined
  )
    return yield* Effect.fail(
      new ManagedGuestImageError({
        code: "invalid_input",
        message:
          "Usage: build:managed-guest-image --inputs <request.json> [--architecture arm64|x64] | --container-inputs arm64|x64",
      }),
    )
  const fs = yield* FileSystem
  const request = yield* readManagedGuestInputText(inputPath).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(ManagedGuestImageRequestSchema),
        { onExcessProperty: "error" },
      ),
    ),
  )
  const architecture = yield* Schema.decodeUnknownEffect(ArchitectureSchema)(
    arguments_[3] ?? process.arch,
  )
  const builder = yield* makeManagedGuestImageBuilder
  const manifest = yield* buildManagedGuestImage(request, {
    architecture,
  }).pipe(
    Effect.provideService(ManagedGuestImageBuilder, builder),
    Effect.provideService(ManagedGuestImageHasher, {
      hash: (filePath, maximumBytes) =>
        hashManagedGuestFile(filePath, maximumBytes).pipe(
          Effect.provideService(FileSystem, fs),
        ),
    }),
  )
  return yield* Console.log(
    JSON.stringify({ outputRoot: request.outputRoot, manifest }),
  )
})

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
