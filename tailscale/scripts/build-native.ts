import { hashSidecarPayload } from "@outer/authoring/sidecar-payload"
import { Effect, FileSystem, Path } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  makeHostProcessEnvironment,
  projectHostProcessEnvironment,
} from "@outer/process-environment/host"
import * as BunServices from "@outer/utils/bun-services"

const helperName = "outer-tailnet"
const goToolchain = "go1.27.3"

const targets = [
  { platform: "darwin", architecture: "arm64", goArchitecture: "arm64" },
  { platform: "darwin", architecture: "x64", goArchitecture: "amd64" },
  { platform: "linux", architecture: "arm64", goArchitecture: "arm64" },
  { platform: "linux", architecture: "x64", goArchitecture: "amd64" },
] as const

const build = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = path.resolve(import.meta.dir, "..")
  const native = path.join(root, "native")
  const cache = path.join(root, ".cache")
  const output = path.join(cache, "native")
  yield* fs.makeDirectory(output, { recursive: true })
  const files = (yield* fs.readDirectory(native))
    .filter(
      (name) =>
        (name.endsWith(".go") && !name.endsWith("_test.go")) ||
        name === "go.mod" ||
        name === "go.sum",
    )
    .sort()
  const inputs = yield* Effect.forEach(files, (name) =>
    fs.readFileString(path.join(native, name)),
  )
  const environment = yield* makeHostProcessEnvironment({
    purpose: "artifact_builder",
    managedPlatform: process.env,
  }).pipe(Effect.flatMap(projectHostProcessEnvironment))
  const stamp = JSON.stringify({ toolchain: goToolchain, files, inputs })
  const sidecars = []
  for (const target of targets) {
    const name = `${helperName}-${target.platform}-${target.architecture}`
    const payloadSource = `.cache/native/${name}`
    const payloadRoot = path.join(output, name)
    yield* fs.makeDirectory(payloadRoot, { recursive: true })
    const executable = path.join(payloadRoot, helperName)
    const receipt = path.join(cache, `${name}.json`)
    const cached =
      (yield* fs.exists(executable)) &&
      (yield* fs.exists(receipt)) &&
      (yield* fs.readFileString(receipt)) === stamp
    if (!cached) {
      const code = yield* spawner.exitCode(
        ChildProcess.make(
          "go",
          [
            "build",
            "-trimpath",
            "-buildvcs=false",
            "-ldflags=-s -w",
            "-o",
            `${executable}.partial`,
            ".",
          ],
          {
            cwd: native,
            env: {
              ...environment,
              GOOS: target.platform,
              GOARCH: target.goArchitecture,
              CGO_ENABLED: "0",
              GOTOOLCHAIN: goToolchain,
            },
            extendEnv: false,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "inherit",
          },
        ),
      )
      if (code !== 0)
        return yield* Effect.fail(
          new Error(
            `Building the Tailscale network helper failed for ${name}.`,
          ),
        )
      yield* fs.rename(`${executable}.partial`, executable)
      yield* fs.chmod(executable, 0o755)
      yield* fs.writeFileString(receipt, stamp)
    }
    sidecars.push({
      id: name,
      kind: "network-option",
      ref: `dist/sidecars/${name}`,
      payloadSource,
      expectedHash: yield* hashSidecarPayload({
        fileSystem: fs,
        pathApi: path,
        filePath: payloadRoot,
      }),
      nativeHelper: {
        platform: target.platform,
        architectures: [target.architecture],
        executableRelativePath: helperName,
      },
    })
  }
  const manifest = path.join(root, "src", "native-helpers.json")
  const content = `${JSON.stringify(sidecars, null, 2)}\n`
  if (
    !(yield* fs.exists(manifest)) ||
    (yield* fs.readFileString(manifest)) !== content
  )
    yield* fs.writeFileString(manifest, content)
  return yield* Effect.void
})

if (import.meta.main)
  await Effect.runPromise(build.pipe(Effect.provide(BunServices.layer)))
