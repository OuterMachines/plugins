import relayProvision from "#browse-packs/browse-relay.json"
import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import {
  Data,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Ref,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import { ChildProcessSpawner } from "effect/process"
import { createServer } from "node:net"

const PREFERRED_RELAY_PORT = 19986
const RELAY_START_WITHIN = Duration.seconds(15)
const STORE_EXTENSION_ID = "mfnicocicmmlkpjnaffgihfjhdgjkdjg"
export const STORE_URL = `https://chromewebstore.google.com/detail/${STORE_EXTENSION_ID}`
export const UNPACKED_VERSION = relayProvision.version
export const UNPACKED_URL = `https://github.com/anomalyco/browse/releases/download/v${UNPACKED_VERSION}/browse-extension-${UNPACKED_VERSION}.zip`

export class RelayError extends Data.TaggedError("RelayError")<{
  readonly message: string
}> {}

type RelayOptions = {
  readonly folder: string
  readonly program: string
  readonly extensionIds: ReadonlyArray<string>
}

const ToolOutputSchema = Schema.Struct({
  content: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  isError: Schema.optional(Schema.Boolean),
})
export type ToolOutput = Schema.Schema.Type<typeof ToolOutputSchema>

const BrowserSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  connected: Schema.optional(Schema.Boolean),
})

const TargetSchema = Schema.Struct({
  tab: Schema.Union([Schema.Number, Schema.String]),
  url: Schema.optional(Schema.String),
  browser: Schema.optional(Schema.String),
  group: Schema.optional(Schema.NullOr(Schema.String)),
})

const StatusSchema = Schema.Struct({
  connected: Schema.Boolean,
  browsers: Schema.Array(BrowserSchema),
  targets: Schema.optional(Schema.Array(TargetSchema)),
  nextStep: Schema.optional(Schema.NullOr(Schema.String)),
})

const PairedSchema = Schema.Record(
  Schema.String,
  Schema.Struct({
    id: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
  }),
)

const VersionSchema = Schema.Struct({
  version: Schema.String,
  instanceId: Schema.String,
})

const PortSchema = Schema.fromJsonString(Schema.Struct({ port: Schema.Int }))

const failure = (message: string) => (cause: unknown) =>
  new RelayError({
    message: `${message}: ${cause instanceof Error ? cause.message : String(cause)}`,
  })

const freePort = Effect.callback<number, RelayError>((resume) => {
  const server = createServer()
  server.once("error", (cause) =>
    resume(Effect.fail(failure("No free port for the relay")(cause))),
  )
  server.listen(0, "127.0.0.1", () => {
    const address = server.address()
    const port =
      typeof address === "object" && address !== null ? address.port : 0
    server.close(() => resume(Effect.succeed(port)))
  })
})

const portIsFree = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const server = createServer()
    server.once("error", () => resume(Effect.succeed(false)))
    server.listen(port, "127.0.0.1", () =>
      server.close(() => resume(Effect.succeed(true))),
    )
  })

export function makeRelay(options: RelayOptions) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const home = path.join(options.folder, "browse")
    const portFile = path.join(options.folder, "relay-port.json")
    yield* fs.makeDirectory(home, { recursive: true, mode: 0o700 })
    yield* fs.makeDirectory(path.join(options.folder, "files"), {
      recursive: true,
      mode: 0o700,
    })
    const stored = yield* fs.readFileString(portFile).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(PortSchema)),
      Effect.map((decoded) => Option.some(decoded.port)),
      Effect.orElseSucceed(() => Option.none<number>()),
    )
    const port = Option.isSome(stored)
      ? stored.value
      : (yield* portIsFree(PREFERRED_RELAY_PORT))
        ? PREFERRED_RELAY_PORT
        : yield* freePort
    if (Option.isNone(stored))
      yield* fs
        .writeFileString(portFile, JSON.stringify({ port }))
        .pipe(Effect.mapError(failure("The relay's port could not be kept")))
    const base = `http://127.0.0.1:${String(port)}`
    const environment = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: options.folder,
      LANG: "C.UTF-8",
      OPENCODE_BROWSER_HOME: home,
      OPENCODE_BROWSER_FILE_ROOTS: path.join(options.folder, "files"),
      OPENCODE_BROWSER_PORT: String(port),
      OPENCODE_BROWSER_AUTO_UPDATE: "off",
      OPENCODE_BROWSER_UPDATE_CHECK: "0",
      OPENCODE_BROWSER_AUTOSTART: "0",
      OPENCODE_BROWSER_TOOLS: "plain",
      ...(options.extensionIds.length === 0
        ? {}
        : {
            OPENCODE_BROWSER_EXTENSION_ORIGINS: options.extensionIds
              .map((id) => `chrome-extension://${id}`)
              .join(","),
          }),
    }
    const scope = yield* Effect.scope
    const running = yield* Ref.make(Option.none<Scope.Closeable>())
    const ensureLock = yield* Semaphore.make(1)

    const version = Effect.tryPromise({
      try: () =>
        fetch(`${base}/version`, { signal: AbortSignal.timeout(1_000) }).then(
          (response) => response.json(),
        ),
      catch: failure("The relay did not answer"),
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(VersionSchema)),
      Effect.option,
    )

    const run = (args: ReadonlyArray<string>) =>
      makeExplicitProcessEnvironment({
        purpose: "Browse's relay",
        environment,
      }).pipe(
        Effect.flatMap((environmentProjection) =>
          spawnProjectedCommand(
            makeProjectedCommand(options.program, [...args], {
              environmentProjection,
              stdin: "ignore",
            }),
          ),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError(failure("Browse's relay could not start")),
      )

    const ensure = ensureLock.withPermits(1)(
      Effect.gen(function* () {
        if (Option.isSome(yield* version)) return
        const previous = yield* Ref.get(running)
        if (Option.isSome(previous)) {
          yield* Ref.set(running, Option.none())
          yield* Scope.close(previous.value, Exit.void)
        }
        const child = yield* Scope.fork(scope)
        yield* Effect.gen(function* () {
          const handle = yield* run(["serve"]).pipe(Scope.provide(child))
          yield* Stream.runDrain(handle.all).pipe(
            Effect.ignore,
            Effect.forkIn(child),
          )
          yield* Ref.set(running, Option.some(child))
          yield* version.pipe(
            Effect.flatMap((answered) =>
              Option.isSome(answered)
                ? Effect.void
                : Effect.fail(new RelayError({ message: "not yet" })),
            ),
            Effect.retry(Schedule.spaced("100 millis")),
            Effect.timeoutOrElse({
              duration: RELAY_START_WITHIN,
              orElse: () =>
                Effect.fail(
                  new RelayError({
                    message: `Browse's relay did not start on port ${String(port)} within ${Duration.format(RELAY_START_WITHIN)}.`,
                  }),
                ),
            }),
          )
        }).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : Ref.update(running, (current) =>
                  Option.isSome(current) && current.value === child
                    ? Option.none()
                    : current,
                ).pipe(Effect.andThen(Scope.close(child, exit))),
          ),
        )
      }),
    )

    const token = fs.readFileString(path.join(home, "relay-token")).pipe(
      Effect.map((text) => text.trim()),
      Effect.mapError(failure("The relay's token could not be read")),
    )

    const request = (
      method: "GET" | "POST",
      route: string,
      body: unknown,
      signal?: AbortSignal,
      call?: string,
    ) =>
      Effect.gen(function* () {
        yield* ensure
        const bearer = yield* token
        const response = yield* Effect.tryPromise({
          try: (interrupt) =>
            fetch(`${base}${route}`, {
              method,
              signal: signal ?? interrupt,
              headers: {
                Authorization: `Bearer ${bearer}`,
                "OpenCode-Browser-Client": "outer",
                "Content-Type": "application/json",
                ...(call === undefined
                  ? {}
                  : { "OpenCode-Browser-Call": call }),
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
          catch: failure("Browse's relay did not answer"),
        })
        const answered: unknown = yield* Effect.tryPromise({
          try: () => response.json(),
          catch: failure("Browse's relay answered with something unreadable"),
        })
        if (!response.ok)
          return yield* new RelayError({
            message: Schema.decodeUnknownOption(
              Schema.Struct({ error: Schema.String }),
            )(answered).pipe(
              Option.map((refused) => refused.error),
              Option.getOrElse(
                () => `Browse's relay answered ${String(response.status)}.`,
              ),
            ),
          })
        return answered
      })

    const status = request("GET", "/extension/status", undefined).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(StatusSchema)),
      Effect.mapError(failure("Browse's relay status could not be read")),
    )

    const paired = fs.readFileString(path.join(home, "browsers.json")).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(PairedSchema)),
      ),
      Effect.map((record) =>
        Object.values(record).flatMap((entry) =>
          entry.id === undefined
            ? []
            : [{ id: entry.id, name: entry.name ?? entry.id }],
        ),
      ),
      Effect.orElseSucceed(() => []),
    )

    const callTool = (
      name: string,
      args: Readonly<Record<string, Schema.Json>>,
      call: string,
      signal?: AbortSignal,
    ) =>
      request(
        "POST",
        "/tools/call",
        { name, arguments: args },
        signal,
        call,
      ).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ToolOutputSchema)),
        Effect.mapError(failure(`${name} did not finish`)),
      )

    const cancel = (call: string) =>
      request("POST", "/tools/cancel", { call }).pipe(Effect.ignore)

    const pair = Effect.gen(function* () {
      yield* ensure
      const handle = yield* run(["pair", "--wait-seconds", "0"])
      const printed = yield* Stream.mkString(
        Stream.decodeText(handle.stdout),
      ).pipe(
        Effect.mapError(failure("Browse's pairing code could not be read")),
      )
      yield* handle.exitCode.pipe(Effect.ignore)
      const code = /Pairing code: (\S+)/u.exec(printed)?.[1]
      if (code === undefined)
        return yield* new RelayError({
          message: "Browse's relay gave no pairing code.",
        })
      return { code, address: `localhost:${String(port)}` }
    }).pipe(Effect.scoped)

    return { port, status, paired, callTool, cancel, pair, ensure }
  })
}
