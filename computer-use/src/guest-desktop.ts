import { BunSocket } from "@effect/platform-bun"
import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import {
  RUNTIME_PACK_GUEST_COPY_RECORD_ROOT,
  RuntimePackGuestCopyRecordSchema,
  runtimePackGuestCopyDirectory,
} from "@outer/gate/contracts/runtime-packs"
import {
  Deferred,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  Stream,
} from "effect"
import {
  CUA_DRIVER_APP_PATH,
  CUA_DRIVER_PACK_ID,
  CUA_DRIVER_QUIET_ASSIGNMENTS,
  CUA_DRIVER_VERSION,
} from "#computer-use/driver-pack"
import {
  cuaDriverOwnerKey,
  makeDriverOwners,
} from "#computer-use/driver-owners"
import { type DriverLaunch, DriverProxyError } from "#computer-use/driver-proxy"
import {
  CUA_DRIVER_SOCKET_PREFIX,
  CUA_DRIVER_SOCKET_SUFFIX,
  cuaDriverSocketPath,
} from "#computer-use/driver-socket"
import { runSocketString } from "@outer/utils/socket"

const CONSOLE_DEVICE = "/dev/console"
const DESKTOP_RUNNER_SOCKET_PREFIX = "/private/tmp/outer-desktop-"
const DRIVER_SOCKET_PARENT_DIRECTORY = "/private/var/run/outer-computer-use"
const DRIVER_OWNER_RECORD_DIRECTORY =
  "/private/var/run/outer-computer-use-owners"
const DESKTOP_RUNNER_PROGRAM = "/usr/local/libexec/outer/outer-desktop-runner"
const DESKTOP_RUNNER_LABEL = "ai.outer.desktop-runner"
const DESKTOP_RUNNER_POLL = "100 millis"
const DESKTOP_RUNNER_POLLS = 50
const LAUNCH_IN_SESSION = "/bin/launchctl"
const RUN_AS = "/usr/bin/sudo"
const SOCKET_CLIENT = "/usr/bin/nc"
const APP_EXECUTABLE = "Contents/MacOS/cua-driver"

const decodeCopyRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(RuntimePackGuestCopyRecordSchema),
)

export function runsAsGuestRunner() {
  return process.platform === "darwin" && process.getuid?.() === 0
}

const copiedDriverApp = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fileSystem
    .readDirectory(RUNTIME_PACK_GUEST_COPY_RECORD_ROOT)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const record = decodeCopyRecord(
      yield* fileSystem
        .readFileString(path.join(RUNTIME_PACK_GUEST_COPY_RECORD_ROOT, name))
        .pipe(Effect.orElseSucceed(() => "")),
    )
    if (
      Option.isNone(record) ||
      record.value.packId !== CUA_DRIVER_PACK_ID ||
      record.value.version !== CUA_DRIVER_VERSION
    )
      continue
    const app = path.join(
      runtimePackGuestCopyDirectory(record.value.copyDigest),
      CUA_DRIVER_APP_PATH,
    )
    if (
      yield* fileSystem
        .exists(path.join(app, APP_EXECUTABLE))
        .pipe(Effect.orElseSucceed(() => false))
    )
      return Option.some(app)
  }
  return Option.none<string>()
})

const desktopUser = Effect.gen(function* () {
  const device = yield* (yield* FileSystem.FileSystem)
    .stat(CONSOLE_DEVICE)
    .pipe(Effect.option)
  return Option.flatMap(device, (info) => info.uid).pipe(
    Option.filter((uid) => uid !== 0),
  )
})

const notReady = (message: string): DriverLaunch => ({
  socket: cuaDriverSocketPath(process.env.TMPDIR, String(process.pid)),
  version: "unavailable",
  startDaemon: Effect.fail(new DriverProxyError({ message })),
  backend: { command: "/usr/bin/false", args: [], env: {} },
  requestPermissions: Effect.fail(new DriverProxyError({ message })),
})

const DesktopRunnerReplySchema = Schema.Struct({
  pid: Schema.optional(Schema.Int),
  error: Schema.optional(Schema.String),
})
const decodeDesktopRunnerReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(DesktopRunnerReplySchema),
)

const askDesktopRunner = (runner: string, argv: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* BunSocket.makeNet({
        path: runner,
        openTimeout: "2 seconds",
      })
      const { write } = yield* connection.writer
      const answered = yield* Deferred.make<string>()
      let received = ""
      yield* runSocketString(
        connection,
        (chunk) => {
          received += chunk
          const end = received.indexOf("\n")
          return end < 0
            ? Effect.void
            : Deferred.succeed(answered, received.slice(0, end))
        },
        {
          onOpen: write(`${JSON.stringify({ argv })}\n`).pipe(Effect.ignore),
          endSucceeds: true,
        },
      ).pipe(
        Effect.ensuring(Deferred.succeed(answered, received)),
        Effect.forkScoped,
      )
      return yield* Deferred.await(answered)
    }),
  ).pipe(
    Effect.timeoutOption("5 seconds"),
    Effect.flatMap((answer) => {
      const reply = Option.flatMap(answer, decodeDesktopRunnerReply)
      if (Option.isNone(reply))
        return Effect.fail(
          new DriverProxyError({
            message: "This macOS VM's desktop runner did not answer.",
          }),
        )
      return reply.value.pid === undefined
        ? Effect.fail(
            new DriverProxyError({
              message: `This macOS VM's desktop runner did not start Cua Driver: ${reply.value.error ?? "it gave no reason"}`,
            }),
          )
        : Effect.void
    }),
  )

const exchangeAs = (uid: number, socket: string) => (request: Schema.Json) =>
  Effect.scoped(
    Effect.gen(function* () {
      const environmentProjection = yield* makeExplicitProcessEnvironment({
        purpose: "a message to Cua Driver on this macOS VM's desktop",
        environment: {},
      })
      const handle = yield* spawnProjectedCommand(
        makeProjectedCommand(
          "/bin/sh",
          [
            "-c",
            'printf "%s\\n" "$1" | "$2" -n -u "#$3" -- "$4" -U "$5"',
            "sh",
            JSON.stringify(request),
            RUN_AS,
            String(uid),
            SOCKET_CLIENT,
            socket,
          ],
          { environmentProjection },
        ),
      )
      return yield* handle.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runHead,
      )
    }),
  ).pipe(
    Effect.timeoutOption("3 seconds"),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none<string>()),
  )

const exists = (path: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    return yield* fileSystem
      .exists(path)
      .pipe(Effect.orElseSucceed(() => false))
  })

const desktopRunnerListening = (input: {
  readonly uid: number
  readonly runner: string
}) =>
  Effect.gen(function* () {
    if (yield* exists(input.runner)) return true
    if (!(yield* exists(DESKTOP_RUNNER_PROGRAM))) return false
    const environmentProjection = yield* makeExplicitProcessEnvironment({
      purpose: "this macOS VM's desktop runner",
      environment: {},
    })
    yield* Effect.scoped(
      spawnProjectedCommand(
        makeProjectedCommand(
          "/bin/sh",
          [
            "-c",
            '"$1" asuser "$2" "$3" -n -u "#$2" -- "$1" remove "$4" 2>/dev/null; "$1" asuser "$2" "$3" -n -u "#$2" -- "$1" submit -l "$4" -- "$5" desktop-runner',
            "sh",
            LAUNCH_IN_SESSION,
            String(input.uid),
            RUN_AS,
            DESKTOP_RUNNER_LABEL,
            DESKTOP_RUNNER_PROGRAM,
          ],
          { environmentProjection },
        ),
      ).pipe(Effect.flatMap((handle) => handle.exitCode)),
    )
    for (let waited = 0; waited < DESKTOP_RUNNER_POLLS; waited += 1) {
      if (yield* exists(input.runner)) return true
      yield* Effect.sleep(DESKTOP_RUNNER_POLL)
    }
    return false
  }).pipe(Effect.orElseSucceed(() => false))

export const guestDesktopDriverLaunch = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const app = yield* copiedDriverApp
  if (Option.isNone(app))
    return notReady(
      "Cua Driver was not copied into this macOS VM, so computer use is unavailable in it.",
    )
  const user = yield* desktopUser
  if (Option.isNone(user))
    return notReady(
      "No one is logged in to this macOS VM's desktop yet, so computer use has no screen in it. Try again in a minute.",
    )
  const uid = user.value
  const runner = `${DESKTOP_RUNNER_SOCKET_PREFIX}${String(uid)}.sock`
  if (!(yield* desktopRunnerListening({ uid, runner })))
    return notReady(
      "This Mac's macOS VM image has no desktop runner: it was set up before Outer let a Task see and use its desktop. Remove the macOS VM on the Computers page and set it up again to rebuild its image.",
    )
  yield* fileSystem.makeDirectory(DRIVER_SOCKET_PARENT_DIRECTORY, {
    recursive: true,
    mode: 0o755,
  })
  const parentInfo = yield* fileSystem.lstat(DRIVER_SOCKET_PARENT_DIRECTORY)
  if (parentInfo.type !== "Directory") {
    return notReady(
      "The computer-use socket parent directory is not a real directory.",
    )
  }
  const directory = path.join(DRIVER_SOCKET_PARENT_DIRECTORY, String(uid))
  const existingInfo = yield* fileSystem.lstat(directory).pipe(Effect.option)
  if (Option.isSome(existingInfo) && existingInfo.value.type !== "Directory") {
    return notReady(
      "The computer-use socket directory is not a real directory.",
    )
  }
  yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 })
  const dirInfo = yield* fileSystem.lstat(directory)
  if (dirInfo.type !== "Directory") {
    return notReady(
      "The computer-use socket directory is not a real directory.",
    )
  }
  yield* fileSystem.chown(directory, uid, 0)
  yield* fileSystem.chmod(directory, 0o700)
  yield* fileSystem.makeDirectory(DRIVER_OWNER_RECORD_DIRECTORY, {
    recursive: true,
    mode: 0o700,
  })
  yield* fileSystem.chmod(DRIVER_OWNER_RECORD_DIRECTORY, 0o700)
  const socket = path.join(
    directory,
    `${CUA_DRIVER_SOCKET_PREFIX}${yield* cuaDriverOwnerKey(Option.none())}${CUA_DRIVER_SOCKET_SUFFIX}`,
  )
  const program = path.join(app.value, APP_EXECUTABLE)
  const launch: DriverLaunch = {
    socket,
    version: CUA_DRIVER_VERSION,
    embedded: true,
    startDaemon: askDesktopRunner(runner, [
      "/usr/bin/env",
      "CUA_DRIVER_EMBEDDED=1",
      ...CUA_DRIVER_QUIET_ASSIGNMENTS,
      "CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT=1",
      program,
      "serve",
      "--socket",
      socket,
      "--no-permissions-gate",
    ]),
    exchange: exchangeAs(uid, socket),
    owners: yield* makeDriverOwners({
      socket,
      ownerRecordDirectory: DRIVER_OWNER_RECORD_DIRECTORY,
    }),
    requestPermissions: Effect.fail(
      new DriverProxyError({
        message:
          "macOS's permission prompts in a VM reach no one, so they are not shown.",
      }),
    ),
    backend: {
      command: RUN_AS,
      args: [
        "-n",
        "-u",
        `#${String(uid)}`,
        "--",
        "/usr/bin/env",
        "CUA_DRIVER_EMBEDDED=1",
        ...CUA_DRIVER_QUIET_ASSIGNMENTS,
        program,
        "mcp",
        "--socket",
        socket,
      ],
      env: {},
    },
    permissionsMissing: (listed) =>
      `Computer use needs macOS's ${listed} for this macOS VM's desktop runner, which its image does not grant, and no one can answer macOS's prompt inside a VM. Tell the person that this Mac's macOS VM image must be rebuilt: remove the macOS VM on the Computers page and set it up again.`,
  }
  return launch
})
