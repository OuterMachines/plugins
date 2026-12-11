import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import type { PlatformError } from "effect/PlatformError"
import {
  Config,
  Data,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Redacted,
  Schedule,
  Stream,
} from "effect"

const SSH_LAST_WORDS_CHARACTERS = 300

export const exeSshLastWords = (stderr: string) => {
  const line = stderr
    .split(/\r?\n/u)
    .map((candidate) => candidate.trim())
    .filter(
      (candidate) =>
        candidate !== "" && !candidate.startsWith("Warning: Permanently added"),
    )
    .at(-1)
  return line === undefined ? null : line.slice(0, SSH_LAST_WORDS_CHARACTERS)
}

export class ExeExecTransportError extends Data.TaggedError(
  "ExeExecTransportError",
)<{
  readonly message: string
}> {}

const failure = (message: string) => new ExeExecTransportError({ message })

const exeVmHost = (vmName: string) => `${vmName}.exe.xyz`

const sshEnvironment = Effect.gen(function* () {
  const read = (name: string) =>
    Config.option(Config.String(name)).pipe(Effect.map(Option.getOrUndefined))
  return yield* makeRuntimeExecutableEnvironmentProjection({
    projectionClass: "confinement_provider_host",
    managedPlatform: {
      HOME: yield* read("HOME"),
      USER: yield* read("USER"),
      PATH:
        (yield* read("PATH")) ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      LANG: "C",
    },
  })
}).pipe(
  Effect.mapError(() => failure("The ssh environment could not be prepared.")),
)

export type ExeFrontDoorKey = {
  readonly privateKey: Redacted.Redacted
  readonly publicKey: string
}

export type ExeFrontDoor = {
  readonly ssh: string
  readonly knownHosts: (vmName: string) => string
  readonly key: Effect.Effect<ExeFrontDoorKey, ExeExecTransportError>
}

type ExeSshAgent = {
  readonly socket: string
  readonly identity: string
}

const SSH_AGENT_READY_DEADLINE = Duration.seconds(5)
const SSH_ADD_UNREACHABLE = 2

export const openExeSshAgent = (door: ExeFrontDoor) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const key = yield* door.key
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: "outer-exe-ssh-" })
      .pipe(
        Effect.mapError(() =>
          failure("The ssh agent's private folder could not be made."),
        ),
      )
    const agent: ExeSshAgent = {
      socket: path.join(directory, "agent.sock"),
      identity: path.join(directory, "outer.pub"),
    }
    yield* fs
      .writeFileString(agent.identity, `${key.publicKey}\n`)
      .pipe(
        Effect.mapError(() =>
          failure("The ssh agent's public key could not be written."),
        ),
      )
    const environmentProjection = yield* sshEnvironment
    const running = yield* spawnProjectedCommand(
      makeProjectedCommand("ssh-agent", ["-D", "-a", agent.socket], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        environmentProjection,
      }),
    ).pipe(Effect.mapError(() => failure("ssh-agent could not start.")))
    yield* Effect.addFinalizer(() => running.kill().pipe(Effect.ignore))
    const add = spawnProjectedCommand(
      makeProjectedCommand(
        "env",
        [`SSH_AUTH_SOCK=${agent.socket}`, "ssh-add", "-q", "-"],
        {
          stdin: Stream.make(
            new TextEncoder().encode(Redacted.value(key.privateKey)),
          ),
          stdout: "ignore",
          stderr: "ignore",
          environmentProjection,
        },
      ),
    ).pipe(
      Effect.flatMap((handle) => handle.exitCode),
      Effect.scoped,
      Effect.mapError(() => failure("ssh-add could not start.")),
    )
    const added = yield* add.pipe(
      Effect.repeat({
        until: (exitCode) => exitCode !== SSH_ADD_UNREACHABLE,
        schedule: Schedule.spaced("20 millis"),
      }),
      Effect.timeoutOrElse({
        duration: SSH_AGENT_READY_DEADLINE,
        orElse: () =>
          Effect.fail(failure("ssh-agent did not answer within 5 seconds.")),
      }),
    )
    if (added !== 0)
      return yield* failure(
        `ssh-add refused this computer's exe.dev key (exit ${String(added)}).`,
      )
    return agent
  })

const SSH_OUTPUT_MAX_BYTES = 2 * 1024 * 1024
const SSH_COMMAND_TIMEOUT = Duration.minutes(15)

const quoteSshOptionPath = (label: string, value: string) => {
  if (/[\r\n"]/u.test(value))
    throw new Error(`Unsafe ${label} path for OpenSSH option.`)
  return `"${value}"`
}

const sshArguments = (
  door: ExeFrontDoor,
  agent: ExeSshAgent,
  vmName: string,
  command: string,
  forward?: { readonly localPort: number; readonly remotePort: number },
) => [
  "-T",
  "-F",
  "/dev/null",
  "-o",
  "BatchMode=yes",
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  `IdentityFile=${quoteSshOptionPath("IdentityFile", agent.identity)}`,
  "-o",
  `IdentityAgent=${quoteSshOptionPath("IdentityAgent", agent.socket)}`,
  "-o",
  "StrictHostKeyChecking=accept-new",
  "-o",
  `UserKnownHostsFile=${quoteSshOptionPath("UserKnownHostsFile", door.knownHosts(vmName))}`,
  "-o",
  "ConnectTimeout=20",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=3",
  ...(forward === undefined
    ? []
    : [
        "-o",
        "ExitOnForwardFailure=yes",
        "-R",
        `127.0.0.1:${forward.remotePort}:127.0.0.1:${forward.localPort}`,
      ]),
  "--",
  exeVmHost(vmName),
  command,
]

type BoundedStreamState = {
  readonly chunks: Array<Uint8Array>
  total: number
  truncated: boolean
}

const collectBoundedText = (
  stream: Stream.Stream<Uint8Array, PlatformError>,
  maxBytes: number,
) =>
  Stream.runFold(
    stream,
    (): BoundedStreamState => ({ chunks: [], total: 0, truncated: false }),
    (state, chunk) => {
      if (state.total >= maxBytes) {
        state.truncated = true
        return state
      }
      const remaining = maxBytes - state.total
      if (chunk.byteLength <= remaining) {
        state.chunks.push(chunk)
        state.total += chunk.byteLength
        return state
      }
      state.chunks.push(chunk.subarray(0, remaining))
      state.total = maxBytes
      state.truncated = true
      return state
    },
  ).pipe(
    Effect.map((state) => {
      const combined = new Uint8Array(state.total)
      let offset = 0
      for (const chunk of state.chunks) {
        combined.set(chunk, offset)
        offset += chunk.byteLength
      }
      return new TextDecoder().decode(combined)
    }),
  )

export const runOnExeVm = (input: {
  readonly forward?: { readonly localPort: number; readonly remotePort: number }
  readonly door: ExeFrontDoor
  readonly agent: ExeSshAgent
  readonly vmName: string
  readonly command: string
  readonly stdin: Stream.Stream<Uint8Array, PlatformError>
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawnProjectedCommand(
        makeProjectedCommand(
          input.door.ssh,
          sshArguments(
            input.door,
            input.agent,
            input.vmName,
            input.command,
            input.forward,
          ),
          {
            stdin: input.stdin,
            stdout: "pipe",
            stderr: "pipe",
            environmentProjection: yield* sshEnvironment,
          },
        ),
      ).pipe(
        Effect.mapError(() =>
          failure(`ssh to ${exeVmHost(input.vmName)} could not start.`),
        ),
      )
      const [stdout, stderr] = yield* Effect.all(
        [
          collectBoundedText(handle.stdout, SSH_OUTPUT_MAX_BYTES).pipe(
            Effect.mapError(() =>
              failure(`ssh to ${exeVmHost(input.vmName)} did not answer.`),
            ),
          ),
          collectBoundedText(handle.stderr, SSH_OUTPUT_MAX_BYTES).pipe(
            Effect.orElseSucceed(() => ""),
          ),
        ],
        { concurrency: "unbounded" },
      )
      const exitCode = yield* handle.exitCode.pipe(
        Effect.mapError(() =>
          failure(`ssh to ${exeVmHost(input.vmName)} did not finish.`),
        ),
      )
      return { exitCode, stdout, stderr }
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: SSH_COMMAND_TIMEOUT,
      orElse: () =>
        Effect.fail(failure(`ssh to ${exeVmHost(input.vmName)} timed out.`)),
    }),
  )
