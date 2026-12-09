import { BunRuntime } from "@effect/platform-bun"
import { Console, Effect, Schema } from "effect"
import { Path } from "effect/Path"
import {
  buildInit,
  visorKernel,
  visorKernelPin,
} from "@outermachines/visor/api/assets"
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
} from "@outermachines/visor/firecracker/guest-image"
import { FileSystem } from "effect/FileSystem"
import * as BunServices from "@outer/utils/bun-services"
import { firecrackerGuestRecipe } from "#firecracker/guest-recipe"

const ArchitectureSchema = Schema.Literals(["arm64", "x64"])
type Architecture = typeof ArchitectureSchema.Type

const INIT_MAXIMUM_BYTES = 67_108_864

const decodeArchitecture = (value: string | undefined) =>
  Schema.decodeUnknownEffect(ArchitectureSchema)(value)

const outerRecipe = (architecture: Architecture) =>
  Effect.gen(function* () {
    const path = yield* Path
    const kernel = yield* visorKernelPin({
      hypervisor: "firecracker",
      architecture,
    })
    const initPath = yield* buildInit({
      home: path.join(import.meta.dir, "..", ".build", "visor-init"),
      architecture,
    })
    const init = yield* hashManagedGuestFile(initPath, INIT_MAXIMUM_BYTES)
    return firecrackerGuestRecipe({
      kernel: {
        sha256: kernel.sha256,
        bytes: kernel.bytes,
        artifactRef: `visor-kernel-${kernel.target}-${kernel.version}`,
        version: kernel.version,
      },
      init: { kind: "visor-init", path: initPath, ...init },
    })
  })

const usage = new ManagedGuestImageError({
  code: "invalid_input",
  message:
    "Usage: build:managed-guest-image --inputs <request.json> [--architecture arm64|x64] | --container-inputs arm64|x64 | --kernel arm64|x64",
})

const program = Effect.gen(function* () {
  const arguments_ = process.argv.slice(2)
  if (arguments_.length === 2 && arguments_[0] === "--container-inputs") {
    const architecture = yield* decodeArchitecture(arguments_[1])
    return yield* Console.log(
      JSON.stringify({
        containerInputs: managedGuestContainerInputsDigest(
          architecture,
          yield* outerRecipe(architecture),
        ),
      }),
    )
  }
  if (arguments_.length === 2 && arguments_[0] === "--kernel") {
    const kernel = yield* visorKernel({
      hypervisor: "firecracker",
      architecture: yield* decodeArchitecture(arguments_[1]),
    })
    return yield* Console.log(JSON.stringify({ kernelPath: kernel.path }))
  }
  const inputPath = arguments_[1]
  if (
    (arguments_.length !== 2 &&
      (arguments_.length !== 4 || arguments_[2] !== "--architecture")) ||
    arguments_[0] !== "--inputs" ||
    inputPath === undefined
  )
    return yield* Effect.fail(usage)
  const fs = yield* FileSystem
  const request = yield* readManagedGuestInputText(inputPath).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(ManagedGuestImageRequestSchema),
        { onExcessProperty: "error" },
      ),
    ),
  )
  const architecture = yield* decodeArchitecture(arguments_[3] ?? process.arch)
  const builder = yield* makeManagedGuestImageBuilder
  const manifest = yield* buildManagedGuestImage(request, {
    architecture,
    recipe: yield* outerRecipe(architecture),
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
