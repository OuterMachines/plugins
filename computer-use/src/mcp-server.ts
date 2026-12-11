import { BunRuntime } from "@effect/platform-bun"
import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { Effect, Fiber, FileSystem, Option, Path, Stream } from "effect"
import {
  CUA_DRIVER_APP_ENV,
  CUA_DRIVER_VERSION_ENV,
  cuaDriverAppLaunch,
} from "#computer-use/driver-app"
import {
  type DriverLaunch,
  DriverProxyError,
  runDriverProxy,
} from "#computer-use/driver-proxy"
import {
  cuaDriverOwnerKey,
  makeDriverOwners,
} from "#computer-use/driver-owners"
import { cuaDriverSocketPath } from "#computer-use/driver-socket"
import {
  guestDesktopDriverLaunch,
  runsAsGuestRunner,
} from "#computer-use/guest-desktop"
import * as BunServices from "@outer/utils/bun-services"

const forwardedEnvironment = ["HOME", "TMPDIR", "LANG"] as const

const MAC_SOCKET_PATH_MAX_BYTES = 103

const macAccountLookup = (input: {
  readonly purpose: string
  readonly command: string
  readonly args: ReadonlyArray<string>
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const environmentProjection = yield* makeExplicitProcessEnvironment({
        purpose: input.purpose,
        environment: {},
      })
      const lookup = yield* spawnProjectedCommand(
        makeProjectedCommand(input.command, [...input.args], {
          environmentProjection,
          stdin: "ignore",
        }),
      )
      const stdout = yield* Stream.mkString(
        Stream.decodeText(lookup.stdout),
      ).pipe(Effect.forkScoped)
      yield* Stream.runDrain(lookup.stderr)
      const exitCode = Number(yield* lookup.exitCode)
      const answer = (yield* Fiber.join(stdout)).trim()
      return exitCode === 0 ? Option.some(answer) : Option.none<string>()
    }),
  ).pipe(Effect.orElseSucceed(() => Option.none<string>()))

const isAbsolute = (folder: string) => folder.startsWith("/")

const macUserTemporaryFolder = macAccountLookup({
  purpose: "the lookup of this Mac account's temporary folder",
  command: "/usr/bin/getconf",
  args: ["DARWIN_USER_TEMP_DIR"],
}).pipe(Effect.map(Option.filter(isAbsolute)))

const macAccountHome = macAccountLookup({
  purpose: "the lookup of this Mac account's home folder",
  command: "/usr/bin/id",
  args: ["-P"],
}).pipe(
  Effect.map(
    Option.flatMap((account) =>
      Option.fromNullishOr(account.split(":").at(-2)),
    ),
  ),
  Effect.map(Option.filter(isAbsolute)),
)

function refusedLaunch(socket: string, message: string): DriverLaunch {
  return {
    socket,
    version: "unavailable",
    startDaemon: Effect.fail(new DriverProxyError({ message })),
    backend: { command: "/usr/bin/false", args: [], env: {} },
    requestPermissions: Effect.void,
  }
}

const thisMacLaunch = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* macAccountHome
  const socket = cuaDriverSocketPath(
    Option.getOrElse(yield* macUserTemporaryFolder, () => process.env.TMPDIR),
    yield* cuaDriverOwnerKey(home),
  )
  const socketBytes = new TextEncoder().encode(socket).length
  if (socketBytes > MAC_SOCKET_PATH_MAX_BYTES)
    return refusedLaunch(
      socket,
      `The computer-use driver's socket path is ${socketBytes} bytes, and macOS takes at most ${MAC_SOCKET_PATH_MAX_BYTES}, so the driver cannot listen at ${socket}.`,
    )
  yield* fileSystem.makeDirectory(path.dirname(socket), {
    recursive: true,
    mode: 0o700,
  })
  const app = process.env[CUA_DRIVER_APP_ENV]?.trim()
  const version = process.env[CUA_DRIVER_VERSION_ENV]?.trim()
  const environment = {
    ...Object.fromEntries(
      forwardedEnvironment.flatMap((name) => {
        const value = process.env[name]
        return value === undefined ? [] : [[name, value] as const]
      }),
    ),
    ...Option.match(home, {
      onNone: () => ({}),
      onSome: (folder) => ({ HOME: folder }),
    }),
  }
  if (app && version)
    return {
      ...cuaDriverAppLaunch({
        app,
        version,
        socket,
        directory: path.dirname(socket),
        environment,
      }),
      owners: yield* makeDriverOwners({ socket }),
    }
  return refusedLaunch(
    socket,
    "The pinned Cua Driver is not ready on this computer, so computer use is unavailable.",
  )
})

const program = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem
  const launch = runsAsGuestRunner()
    ? yield* guestDesktopDriverLaunch
    : yield* thisMacLaunch
  yield* runDriverProxy(launch).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        if (launch.owners === undefined || (yield* launch.owners.ownsDaemon)) {
          yield* fileSystem.remove(launch.socket).pipe(Effect.ignore)
        }
      }),
    ),
  )
}).pipe(Effect.scoped, Effect.provide(BunServices.layer))

BunRuntime.runMain(program)
