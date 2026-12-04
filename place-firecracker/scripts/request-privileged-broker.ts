import { BunRuntime } from "@effect/platform-bun"
import { Console, Effect, FileSystem, Path, Schema, Stdio } from "effect"
import {
  FIRECRACKER_BROKER_REQUEST_DEFAULTS,
  FirecrackerBrokerRequestOptionsSchema,
  makeFirecrackerBrokerInstallRequest,
} from "#firecracker/privileged-broker-request"
import { FirecrackerPrivilegedBrokerError } from "#firecracker/privileged-broker-protocol"
import * as BunServices from "@outer/utils/bun-services"

const flags = [
  ["--gateway-root", "gatewayRoot"],
  ["--image", "image"],
  ["--firecracker-release", "firecrackerRelease"],
  ["--request", "request"],
  ["--broker", "brokerExecutable"],
  ["--worker", "workerExecutable"],
  ["--network", "networkExecutable"],
  ["--jailer-uid-base", "jailerUidBase"],
  ["--jailer-gid-base", "jailerGidBase"],
  ["--cgroup-root", "cgroupRoot"],
  ["--state-root", "stateRoot"],
] as const

const usage = new FirecrackerPrivilegedBrokerError({
  code: "arguments",
  message: `Usage: request-privileged-broker --gateway-root <Gateway runtime root> --image <managed guest image> --firecracker-release <release-v<version>-<architecture>>, and optionally ${flags
    .slice(3)
    .map(([flag]) => flag)
    .join(
      ", ",
    )}; defaults: ${JSON.stringify(FIRECRACKER_BROKER_REQUEST_DEFAULTS)}`,
})

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* stdio.args
  const given = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const flag = flags.find(([name]) => name === args[index])
    const value = args[index + 1]
    if (flag === undefined || value === undefined) return yield* usage
    given.set(flag[1], value)
  }
  const pluginRoot = path.dirname(
    path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))),
  )
  const plugin = yield* fs
    .readFileString(path.join(pluginRoot, "package.json"))
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
        ),
      ),
    )
  const options = yield* Schema.decodeUnknownEffect(
    FirecrackerBrokerRequestOptionsSchema,
    { onExcessProperty: "error" },
  )({
    ...FIRECRACKER_BROKER_REQUEST_DEFAULTS,
    brokerExecutable: path.join(pluginRoot, "dist", "privileged-broker"),
    workerExecutable: path.join(pluginRoot, "dist", "privileged-worker"),
    packVersion: plugin.version,
    ...Object.fromEntries(given),
  }).pipe(Effect.mapError(() => usage))
  const request = yield* makeFirecrackerBrokerInstallRequest(options)
  yield* fs.makeDirectory(path.dirname(options.request), {
    recursive: true,
    mode: 0o755,
  })
  yield* fs.writeFileString(
    options.request,
    `${JSON.stringify(request, null, 2)}\n`,
    { mode: 0o644 },
  )
  return yield* Console.log(
    JSON.stringify({
      request: options.request,
      computerId: request.configuration.provider.computerId,
      releaseRoot: request.configuration.locator.releaseRoot,
      files: request.files.length,
    }),
  )
})

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
