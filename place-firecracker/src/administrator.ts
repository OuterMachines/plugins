import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import { spawnBunProcessSync } from "@outer/process-environment/native"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import {
  FirecrackerBrokerRequestOptionsSchema,
  makeFirecrackerBrokerInstallRequest,
} from "@outermachines/visor/firecracker/install-request"
import { installFirecrackerPrivilegedBroker } from "@outermachines/visor/firecracker/install"
import { fetchFirecrackerReleaseServerBundle } from "#firecracker/release-server-bundle"
import { FIRECRACKER_WHEN_IDLE_FLAG } from "#firecracker/installed-part"
import * as BunServices from "@outer/utils/bun-services"
import { firecrackerInstallCaller } from "#firecracker/install-caller"
import { requireFirecrackerGuestInit } from "#firecracker/provider-service"
import {
  FIRECRACKER_BROKER_REQUEST_DEFAULTS,
  OUTER_FIRECRACKER_INSTALL_LAYOUT,
} from "#firecracker/install-layout"

export const FIRECRACKER_BROKER_SERVICE = "outer-firecracker-broker"
const BUNDLES_ROOT = "/var/lib/outer-firecracker/bundles"
const RELEASES_ROOT = "/opt/outer-firecracker/releases"

const keptOnlyByRoot = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const info = yield* fs.stat(directory)
    return (
      info.type === "Directory" &&
      Option.getOrUndefined(info.uid) === 0 &&
      (info.mode & 0o022) === 0 &&
      (yield* fs.realPath(directory)) === directory
    )
  }).pipe(Effect.orElseSucceed(() => false))

const installedReleases = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  for (
    let current = RELEASES_ROOT;
    current !== "/";
    current = path.dirname(current)
  )
    if (!(yield* keptOnlyByRoot(current))) return []
  const names = yield* fs
    .readDirectory(RELEASES_ROOT)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  return yield* Effect.filter(
    names
      .filter((name) => /^[a-f0-9]{64}$/u.test(name))
      .sort()
      .map((name) => path.join(RELEASES_ROOT, name)),
    keptOnlyByRoot,
  )
})

const ArgumentsSchema = Schema.Union([
  Schema.Tuple([
    Schema.Literal("install"),
    Schema.Literal("--packs"),
    Schema.String,
    Schema.Literal("--gateway-root"),
    Schema.String,
  ]),
  Schema.Tuple([
    Schema.Literal("install"),
    Schema.Literal("--packs"),
    Schema.String,
    Schema.Literal("--gateway-root"),
    Schema.String,
    Schema.Literal(FIRECRACKER_WHEN_IDLE_FLAG),
  ]),
])

export const FIRECRACKER_INSTALL_USAGE =
  "usage: outer provision firecracker install --packs <address> --gateway-root <the Gateway's runtime root> [--when-idle]"

export const installFirecrackerFromReleaseServer = (input: {
  readonly packFeed: string
  readonly gatewayRoot: string
  readonly whenIdle: boolean
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (process.platform !== "linux" || process.getuid?.() !== 0)
      return yield* Effect.fail(
        new Error(
          "Firecracker is set up as root on Linux: run sudo outer provision firecracker install --packs <address> --gateway-root <the Gateway's runtime root>.",
        ),
      )
    const architecture = yield* Schema.decodeUnknownEffect(
      Schema.Literals(["arm64", "x64"]),
    )(process.arch)
    const output = path.join(
      BUNDLES_ROOT,
      new Date().toISOString().replace(/\D/gu, ""),
    )
    return yield* Effect.acquireUseRelease(
      fs
        .makeDirectory(output, { recursive: true, mode: 0o755 })
        .pipe(Effect.as(output)),
      (bundleRoot) =>
        Effect.gen(function* () {
          const bundle = yield* fetchFirecrackerReleaseServerBundle({
            packFeed: input.packFeed,
            output: bundleRoot,
            architecture,
            heldReleases: yield* installedReleases,
          })
          if (
            bundle.firecrackerRelease === null ||
            bundle.firecrackerReleaseArchive === null
          )
            return yield* Effect.fail(
              new Error(
                "The release server lists no Firecracker release for this computer.",
              ),
            )
          const options = yield* Schema.decodeUnknownEffect(
            FirecrackerBrokerRequestOptionsSchema,
            { onExcessProperty: "error" },
          )({
            ...FIRECRACKER_BROKER_REQUEST_DEFAULTS,
            image: bundle.image,
            firecrackerRelease: bundle.firecrackerRelease,
            firecrackerReleaseArchive: bundle.firecrackerReleaseArchive,
            brokerExecutable: bundle.broker,
            workerExecutable: bundle.worker,
            ...(bundle.network === undefined
              ? {}
              : { networkExecutable: bundle.network }),
            packVersion: bundle.pluginVersion,
          })
          const installer = yield* firecrackerInstallCaller({
            gatewayRoot: input.gatewayRoot,
            packVersion: options.packVersion,
          })
          const request = yield* makeFirecrackerBrokerInstallRequest(
            options,
            installer.caller,
            OUTER_FIRECRACKER_INSTALL_LAYOUT,
          )
          yield* requireFirecrackerGuestInit(request.configuration.vms)
          yield* fs.makeDirectory(path.dirname(options.request), {
            recursive: true,
            mode: 0o755,
          })
          yield* fs.writeFileString(
            options.request,
            `${JSON.stringify(request, null, 2)}\n`,
            { mode: 0o644 },
          )
          const installed = yield* installFirecrackerPrivilegedBroker(request, {
            layout: OUTER_FIRECRACKER_INSTALL_LAYOUT,
            whenIdle: input.whenIdle,
          })
          const started = spawnBunProcessSync({
            cmd: ["systemctl", "start", FIRECRACKER_BROKER_SERVICE],
            env: Effect.runSync(
              makeExplicitProcessEnvironment({
                purpose: "the Firecracker release server",
                environment: process.env,
              }),
            ),
          })
          if (started.exitCode !== 0)
            return yield* Effect.fail(
              new Error(
                `The Firecracker broker was installed but ${FIRECRACKER_BROKER_SERVICE} did not start.`,
              ),
            )
          return { architecture, bundle, installed }
        }),
      (bundleRoot) =>
        fs
          .remove(bundleRoot, { recursive: true, force: true })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `The Firecracker release bundle at ${bundleRoot} was not removed: ${error.message}`,
              ),
            ),
          ),
    )
  })

const runFirecrackerCommand = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const decoded = yield* Schema.decodeUnknownEffect(ArgumentsSchema)(
      argv,
    ).pipe(Effect.mapError(() => new Error(FIRECRACKER_INSTALL_USAGE)))
    const result = yield* installFirecrackerFromReleaseServer({
      packFeed: decoded[2],
      gatewayRoot: decoded[4],
      whenIdle: decoded.length === 6,
    })
    return yield* Effect.sync(() =>
      process.stdout.write(`${JSON.stringify({ done: true, ...result })}\n`),
    )
  })

export const firecrackerAdministrator = (argv: ReadonlyArray<string>) =>
  runFirecrackerCommand(argv).pipe(
    Effect.provide(BunServices.layer),
    Effect.mapError((cause) =>
      cause instanceof Error ? cause : new Error(String(cause)),
    ),
  )
