import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { Effect, Fiber, FileSystem, Option, Path, Schema, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  CUA_DRIVER_SOCKET_DIRECTORY,
  CUA_DRIVER_SOCKET_PREFIX,
  CUA_DRIVER_SOCKET_SUFFIX,
} from "#computer-use/driver-socket"
import * as Crypto from "@outer/utils/crypto"

const PROCESS_TABLE = "/bin/ps"
const DAEMON_COMMAND_MARKER = "/Contents/MacOS/cua-driver serve --socket "
const OWNER_RECORD_SUFFIX = ".owner"
const DAEMON_LOCK_SUFFIX = ".lock"
const LEGACY_OWNER_COMMAND_MARKER = "mcp-server"
const OWNER_KEY_HEX_LENGTH = 16
const STOP_POLLS = 40
const STOP_POLL = "50 millis"

type ListedProcess = { readonly pid: number; readonly command: string }

const OwnerRecordSchema = Schema.Struct({
  pid: Schema.Int,
  command: Schema.String,
})
const decodeOwnerRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(OwnerRecordSchema),
)

export type DriverOwners = {
  readonly claim: Effect.Effect<void>
  readonly sweep: (keep: Option.Option<number>) => Effect.Effect<number>
  readonly ownsDaemon: Effect.Effect<boolean>
}

export const cuaDriverOwnerKey = (driverHome: Option.Option<string>) =>
  Effect.gen(function* () {
    const ownerFolder =
      process.env.TMPDIR?.trim() ||
      process.env.HOME?.trim() ||
      String(process.pid)
    const digest = yield* (yield* Crypto.Crypto).digest(
      "SHA-256",
      new TextEncoder().encode(
        [ownerFolder, ...Option.toArray(driverHome)].join("\n"),
      ),
    )
    return Buffer.from(digest).toString("hex").slice(0, OWNER_KEY_HEX_LENGTH)
  })

const processTable = Effect.scoped(
  Effect.gen(function* () {
    const environmentProjection = yield* makeExplicitProcessEnvironment({
      purpose: "the list of this computer's processes",
      environment: {},
    })
    const listing = yield* spawnProjectedCommand(
      makeProjectedCommand(PROCESS_TABLE, ["-axww", "-o", "pid=,command="], {
        environmentProjection,
        stdin: "ignore",
      }),
    )
    const stdout = yield* Stream.mkString(
      Stream.decodeText(listing.stdout),
    ).pipe(Effect.forkScoped)
    yield* Stream.runDrain(listing.stderr)
    const exitCode = Number(yield* listing.exitCode)
    const text = yield* Fiber.join(stdout)
    if (exitCode !== 0) return Option.none<ReadonlyArray<ListedProcess>>()
    return Option.some(
      text.split("\n").flatMap((line): ReadonlyArray<ListedProcess> => {
        const listed = /^\s*(\d+)\s+(.*)$/u.exec(line)
        return listed === null
          ? []
          : [{ pid: Number(listed[1]), command: listed[2] ?? "" }]
      }),
    )
  }),
).pipe(Effect.orElseSucceed(() => Option.none<ReadonlyArray<ListedProcess>>()))

function daemonSocket(command: string) {
  const at = command.indexOf(DAEMON_COMMAND_MARKER)
  if (at < 0) return Option.none<string>()
  const socket = command.slice(at + DAEMON_COMMAND_MARKER.length).split(" ")[0]
  return socket === undefined || !socket.startsWith("/")
    ? Option.none<string>()
    : Option.some(socket)
}

function processAlive(pid: number) {
  return Effect.try(() => process.kill(pid, 0)).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )
}

function signal(pid: number, name: "SIGTERM" | "SIGKILL") {
  return Effect.try(() => process.kill(pid, name)).pipe(Effect.ignore)
}

const stopProcess = (pid: number) =>
  Effect.gen(function* () {
    yield* signal(pid, "SIGTERM")
    for (let poll = 0; poll < STOP_POLLS; poll += 1) {
      if (!(yield* processAlive(pid))) return
      yield* Effect.sleep(STOP_POLL)
    }
    yield* signal(pid, "SIGKILL")
  })

export const makeDriverOwners = (input: {
  readonly socket: string
  readonly ownerRecordDirectory?: string
}): Effect.Effect<
  DriverOwners,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const context =
      yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
    const directory = path.dirname(input.socket)
    const ownerRecordOf = (socket: string) =>
      input.ownerRecordDirectory === undefined
        ? `${socket}${OWNER_RECORD_SUFFIX}`
        : path.join(
            input.ownerRecordDirectory,
            `${path.basename(socket)}${OWNER_RECORD_SUFFIX}`,
          )

    const readOwner = (socket: string) =>
      fileSystem.readFileString(ownerRecordOf(socket)).pipe(
        Effect.map(decodeOwnerRecord),
        Effect.orElseSucceed(() =>
          Option.none<typeof OwnerRecordSchema.Type>(),
        ),
      )

    const ours = (socket: string) => {
      const name = path.basename(socket)
      const folder = path.dirname(socket)
      return (
        name.startsWith(CUA_DRIVER_SOCKET_PREFIX) &&
        name.endsWith(CUA_DRIVER_SOCKET_SUFFIX) &&
        (folder === directory ||
          path.basename(folder) === CUA_DRIVER_SOCKET_DIRECTORY)
      )
    }

    const ownerAlive = (socket: string, table: ReadonlyArray<ListedProcess>) =>
      Effect.gen(function* () {
        const owner = yield* readOwner(socket)
        if (Option.isSome(owner))
          return table.some(
            (listed) =>
              listed.pid === owner.value.pid &&
              (owner.value.command === "" ||
                listed.command === owner.value.command),
          )
        const legacy = new RegExp(
          `^${CUA_DRIVER_SOCKET_PREFIX}(\\d+)\\${CUA_DRIVER_SOCKET_SUFFIX}$`,
          "u",
        ).exec(path.basename(socket))
        if (legacy === null) return false
        const pid = Number(legacy[1])
        return table.some(
          (listed) =>
            listed.pid === pid &&
            listed.command.includes(LEGACY_OWNER_COMMAND_MARKER),
        )
      })

    const forget = (socket: string) =>
      Effect.forEach(
        [socket, ownerRecordOf(socket), `${socket}${DAEMON_LOCK_SUFFIX}`],
        (file) => fileSystem.remove(file).pipe(Effect.ignore),
        { discard: true },
      )

    const claim = Effect.gen(function* () {
      const table = yield* processTable
      const command = Option.match(table, {
        onNone: () => "",
        onSome: (listed) =>
          listed.find((entry) => entry.pid === process.pid)?.command ?? "",
      })
      yield* fileSystem.writeFileString(
        ownerRecordOf(input.socket),
        JSON.stringify({ pid: process.pid, command }),
        { mode: 0o600 },
      )
    }).pipe(Effect.ignore, Effect.provideContext(context))

    const sweep = (keep: Option.Option<number>) =>
      Effect.gen(function* () {
        const table = yield* processTable
        if (Option.isNone(table)) return 0
        let stopped = 0
        for (const listed of table.value) {
          const socket = daemonSocket(listed.command)
          if (Option.isNone(socket) || !ours(socket.value)) continue
          if (socket.value === input.socket) {
            if (Option.isNone(keep) || keep.value === listed.pid) continue
            yield* stopProcess(listed.pid)
            stopped += 1
            continue
          }
          if (yield* ownerAlive(socket.value, table.value)) continue
          yield* stopProcess(listed.pid)
          yield* forget(socket.value)
          stopped += 1
        }
        return stopped
      }).pipe(Effect.provideContext(context))

    const ownsDaemon = readOwner(input.socket).pipe(
      Effect.map((owner) =>
        Option.match(owner, {
          onNone: () => true,
          onSome: (record) => record.pid === process.pid,
        }),
      ),
    )

    return { claim, sweep, ownsDaemon }
  })
