import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { Effect, FileSystem, Option } from "effect"
import {
  COMPUTER_USE_VM_DRIVER,
  COMPUTER_USE_VM_ENVIRONMENT,
  COMPUTER_USE_VM_SOCKET,
} from "#computer-use/vm-setup"

const ACCOUNTS_FILE = "/etc/passwd"
const RUN_AS_ACCOUNT = "/usr/sbin/runuser"

type DriverAccount = {
  readonly name: string
  readonly home: string
}

const accountWithUid = (accounts: string, uid: number) =>
  Option.fromNullishOr(
    accounts
      .split("\n")
      .map((line) => line.split(":"))
      .find((fields) => fields.length >= 7 && fields[2] === String(uid)),
  ).pipe(
    Option.map(
      (fields): DriverAccount => ({
        name: fields[0] ?? "",
        home: fields[5] ?? "",
      }),
    ),
    Option.filter((account) => account.name !== "" && account.home !== ""),
  )

const daemonAccount = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem
  const ownUid = process.getuid?.()
  if (ownUid !== 0) return Option.none<DriverAccount>()
  const socketUid = yield* fileSystem.stat(COMPUTER_USE_VM_SOCKET).pipe(
    Effect.map((info) => info.uid),
    Effect.orElseSucceed(() => Option.none<number>()),
  )
  if (Option.isNone(socketUid) || socketUid.value === ownUid)
    return Option.none<DriverAccount>()
  const accounts = yield* fileSystem
    .readFileString(ACCOUNTS_FILE)
    .pipe(Effect.orElseSucceed(() => ""))
  return accountWithUid(accounts, socketUid.value)
})

export const vmCuaDriver = Effect.gen(function* () {
  const account = yield* daemonAccount
  const driverArgs = ["mcp", "--socket", COMPUTER_USE_VM_SOCKET]
  const environmentProjection = yield* makeExplicitProcessEnvironment({
    purpose: "the computer-use driver in a VM",
    environment: {
      ...process.env,
      ...COMPUTER_USE_VM_ENVIRONMENT,
      ...Option.match(account, {
        onNone: () => ({}),
        onSome: ({ name, home }) => ({ HOME: home, USER: name, LOGNAME: name }),
      }),
    },
  })
  const { command, args } = Option.match(account, {
    onNone: () => ({ command: COMPUTER_USE_VM_DRIVER, args: driverArgs }),
    onSome: ({ name }) => ({
      command: RUN_AS_ACCOUNT,
      args: ["-u", name, "--", COMPUTER_USE_VM_DRIVER, ...driverArgs],
    }),
  })
  const driver = yield* spawnProjectedCommand(
    makeProjectedCommand(command, args, {
      environmentProjection,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }),
  )
  yield* driver.exitCode
})
