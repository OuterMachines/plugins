import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  makeHostProcessEnvironment,
  projectHostProcessEnvironment,
} from "@outer/process-environment/host"

const BROKER_GO_TOOLCHAIN = "go1.27.3"

const ArgumentsSchema = Schema.Tuple([
  Schema.Literal("--architecture"),
  Schema.Literals(["arm64", "x64"]),
  Schema.Literal("--output"),
  Schema.String,
])

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const [, architecture, , output] = yield* Schema.decodeUnknownEffect(
    ArgumentsSchema,
  )(process.argv.slice(2)).pipe(
    Effect.mapError(
      () =>
        new Error(
          "usage: build:privileged-broker --architecture <arm64|x64> --output <file>",
        ),
    ),
  )
  const target = path.resolve(output)
  yield* fs.makeDirectory(path.dirname(target), { recursive: true })
  const environment = yield* makeHostProcessEnvironment({
    purpose: "artifact_builder",
    managedPlatform: process.env,
  }).pipe(Effect.flatMap(projectHostProcessEnvironment))
  const code = yield* spawner.exitCode(
    ChildProcess.make(
      "go",
      ["build", "-trimpath", "-buildvcs=false", "-o", target, "."],
      {
        cwd: path.resolve(import.meta.dir, "..", "native", "broker"),
        env: {
          ...environment,
          GOENV: "off",
          GO111MODULE: "on",
          GOTOOLCHAIN: BROKER_GO_TOOLCHAIN,
          GOOS: "linux",
          GOARCH: architecture === "x64" ? "amd64" : "arm64",
          CGO_ENABLED: "0",
        },
        extendEnv: false,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  )
  if (code !== 0)
    return yield* Effect.fail(
      new Error(
        `Building the Firecracker privileged broker for ${architecture} failed with exit code ${String(code)}.`,
      ),
    )
  return yield* Effect.void
})

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
