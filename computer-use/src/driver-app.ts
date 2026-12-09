import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import type {
  PluginRuntimePackEntrypoint,
  PluginUserRuntimeContext,
} from "@outer/authoring"
import { Effect, FileSystem, Option, type PlatformError, Schema } from "effect"
import {
  CUA_DRIVER_ENTRYPOINT,
  CUA_DRIVER_PACK_ID,
  CUA_DRIVER_QUIET_ASSIGNMENTS,
  CUA_DRIVER_QUIET_ENVIRONMENT,
  CUA_DRIVER_VERSION,
} from "#computer-use/driver-pack"
import { type DriverLaunch, DriverProxyError } from "#computer-use/driver-proxy"
import { CUA_DRIVER_PROGRAM_ENV } from "#computer-use/driver-socket"
import * as Crypto from "@outer/utils/crypto"

export const CUA_DRIVER_APP_ENV = "OUTER_CUA_DRIVER_APP"
export const CUA_DRIVER_VERSION_ENV = "OUTER_CUA_DRIVER_VERSION"

export const cuaDriverChildEnvironment = {
  names: [],
  fixed: CUA_DRIVER_QUIET_ENVIRONMENT,
} as const

const APP_EXECUTABLE_SUFFIX = "/CuaDriver.app/Contents/MacOS/cua-driver"

const McpConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    mcpServers: Schema.Struct({
      "cua-driver": Schema.Struct({ command: Schema.String }),
    }),
  }),
)

const LINUX_PROGRAM_SUFFIX = `/${CUA_DRIVER_ENTRYPOINT}`

function cuaDriverCommandFromMcpConfig(stdout: string) {
  return Schema.decodeUnknownOption(McpConfigSchema)(stdout.trim()).pipe(
    Option.map((config) => config.mcpServers["cua-driver"].command),
  )
}

function cuaDriverAppFromMcpConfig(stdout: string): Option.Option<string> {
  return cuaDriverCommandFromMcpConfig(stdout).pipe(
    Option.filter((command) => command.endsWith(APP_EXECUTABLE_SUFFIX)),
    Option.map((command) =>
      command.slice(0, command.length - "/Contents/MacOS/cua-driver".length),
    ),
  )
}

function cuaDriverProgramFromMcpConfig(stdout: string): Option.Option<string> {
  return cuaDriverCommandFromMcpConfig(stdout).pipe(
    Option.filter(
      (command) =>
        command.startsWith("/") &&
        command.endsWith(LINUX_PROGRAM_SUFFIX) &&
        !command.endsWith(APP_EXECUTABLE_SUFFIX),
    ),
  )
}

function driverLocation(
  platform: "darwin" | "linux",
  stdout: string,
): Option.Option<Record<string, string>> {
  return platform === "darwin"
    ? cuaDriverAppFromMcpConfig(stdout).pipe(
        Option.map((app) => ({ [CUA_DRIVER_APP_ENV]: app })),
      )
    : cuaDriverProgramFromMcpConfig(stdout).pipe(
        Option.map((program) => ({ [CUA_DRIVER_PROGRAM_ENV]: program })),
      )
}

function pinnedDriverPack(
  runtime: PluginUserRuntimeContext,
): PluginRuntimePackEntrypoint | undefined {
  const pack = runtime.runtimePacks[CUA_DRIVER_PACK_ID]
  return pack?.entrypoint === CUA_DRIVER_ENTRYPOINT &&
    pack.version === CUA_DRIVER_VERSION
    ? pack
    : undefined
}

export async function resolveCuaDriverConfig(
  runtime: PluginUserRuntimeContext,
) {
  const platform = process.platform
  if (platform !== "darwin" && platform !== "linux") return {}
  const computer = platform === "darwin" ? "this Mac" : "this computer"
  const pack = pinnedDriverPack(runtime)
  if (pack === undefined) {
    runtime.logger.warn(
      `The pinned Cua Driver ${CUA_DRIVER_VERSION} runtime pack has not been admitted, so computer use is unavailable on ${computer}.`,
    )
    return {}
  }
  const result = await runtime.hostControl.runtimePack.execute({
    grantRef: pack.grantRef,
    args: ["mcp-config"],
    environment: {},
    timeoutMs: 10_000,
  })
  const location = driverLocation(
    platform,
    Buffer.from(result.stdoutBase64, "base64").toString("utf8"),
  )
  if (result.status !== 0 || Option.isNone(location)) {
    runtime.logger.warn(
      platform === "darwin"
        ? "The pinned Cua Driver did not report its signed app bundle, so computer use is unavailable on this Mac."
        : "The pinned Cua Driver did not report its program, so computer use is unavailable on this computer.",
    )
    return {}
  }
  return {
    env: {
      ...location.value,
      [CUA_DRIVER_VERSION_ENV]: CUA_DRIVER_VERSION,
    },
  }
}

const PERMISSIONS_HOST_ARGUMENT = "__permissions-host-request"
const PROBE_DIRECT_CAPTURE_ARGUMENT = "--probe-direct-capture"
const PERMISSIONS_RESULT_PREFIX = "cua-driver-permissions-"
const PERMISSIONS_RESULT_POLL = "100 millis"

const decodePermissionsResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
)

const permissionsAnswered = (
  fileSystem: FileSystem.FileSystem,
  result: string,
): Effect.Effect<void, PlatformError.PlatformError> =>
  fileSystem
    .readFileString(result)
    .pipe(
      Effect.flatMap((answer) =>
        Option.isSome(decodePermissionsResult(answer))
          ? Effect.void
          : Effect.sleep(PERMISSIONS_RESULT_POLL).pipe(
              Effect.andThen(permissionsAnswered(fileSystem, result)),
            ),
      ),
    )

function requestCuaPermissions(input: {
  readonly app: string
  readonly directory: string
  readonly environment: Readonly<Record<string, string>>
}) {
  return Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem
      const environmentProjection = yield* makeExplicitProcessEnvironment({
        purpose: "Cua Driver's permission request",
        environment: { ...process.env, ...input.environment },
      })
      const nonce = yield* (yield* Crypto.Crypto).randomUUIDv4
      const result = `${input.directory}/${PERMISSIONS_RESULT_PREFIX}${nonce}.json`
      yield* Effect.acquireRelease(
        fileSystem.writeFileString(result, "", { mode: 0o600 }),
        () => fileSystem.remove(result).pipe(Effect.ignore),
      )
      const host = yield* spawnProjectedCommand(
        makeProjectedCommand(
          "/usr/bin/open",
          [
            "-n",
            "-W",
            "-g",
            "--env",
            `TMPDIR=${input.directory}`,
            ...CUA_DRIVER_QUIET_ASSIGNMENTS.flatMap((assignment) => [
              "--env",
              assignment,
            ]),
            input.app,
            "--args",
            PERMISSIONS_HOST_ARGUMENT,
            PROBE_DIRECT_CAPTURE_ARGUMENT,
            "--result-file",
            result,
          ],
          {
            environmentProjection,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          },
        ),
      )
      const exit = yield* Effect.raceFirst(
        host.exitCode.pipe(Effect.map(Option.some)),
        permissionsAnswered(fileSystem, result).pipe(Effect.as(Option.none())),
      )
      if (Option.isSome(exit) && exit.value !== 0)
        return yield* new DriverProxyError({
          message: `Opening Cua Driver to ask macOS exited with status ${exit.value}.`,
        })
      const answered = yield* fileSystem.readFileString(result)
      if (Option.isNone(decodePermissionsResult(answered)))
        return yield* new DriverProxyError({
          message: "Cua Driver did not say whether it asked macOS.",
        })
      return answered
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "1 minute",
      orElse: () =>
        Effect.fail(
          new DriverProxyError({
            message: "Cua Driver did not ask macOS within a minute.",
          }),
        ),
    }),
    Effect.mapError((cause) =>
      cause instanceof DriverProxyError
        ? cause
        : new DriverProxyError({
            message: `Cua Driver could not ask macOS: ${cause.message}`,
          }),
    ),
  )
}

export function cuaDriverAppLaunch(input: {
  readonly app: string
  readonly version: string
  readonly socket: string
  readonly directory: string
  readonly environment: Readonly<Record<string, string>>
}): DriverLaunch {
  return {
    socket: input.socket,
    version: input.version,
    startDaemon: Effect.gen(function* () {
      const environmentProjection = yield* makeExplicitProcessEnvironment({
        purpose: "Cua Driver",
        environment: input.environment,
      }).pipe(
        Effect.mapError(
          (cause) => new DriverProxyError({ message: cause.message }),
        ),
      )
      const exit = yield* Effect.scoped(
        spawnProjectedCommand(
          makeProjectedCommand(
            "/usr/bin/open",
            [
              "-n",
              "-g",
              ...CUA_DRIVER_QUIET_ASSIGNMENTS.flatMap((assignment) => [
                "--env",
                assignment,
              ]),
              input.app,
              "--args",
              "serve",
              "--socket",
              input.socket,
              "--no-permissions-gate",
            ],
            { environmentProjection },
          ),
        ).pipe(Effect.flatMap((handle) => handle.exitCode)),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new DriverProxyError({
              message: `The signed Cua Driver app could not be opened: ${cause.message}`,
            }),
        ),
      )
      if (exit !== 0)
        yield* new DriverProxyError({
          message: `Opening the signed Cua Driver app exited with status ${exit}.`,
        })
    }),
    requestPermissions: requestCuaPermissions({
      app: input.app,
      directory: input.directory,
      environment: input.environment,
    }),
    backend: {
      command: `${input.app}/Contents/MacOS/cua-driver`,
      args: ["mcp", "--socket", input.socket],
      env: {
        ...input.environment,
        CUA_DRIVER_EMBEDDED: "1",
        ...CUA_DRIVER_QUIET_ENVIRONMENT,
      },
    },
  }
}
