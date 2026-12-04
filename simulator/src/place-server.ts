import { BunRuntime } from "@effect/platform-bun"
import {
  APP_PLACE_CALL_META,
  APP_PLACE_DESCRIBE_METHOD,
  APP_PLACE_END_SESSION_METHOD,
  APP_PLACE_FILES_META,
  APP_PLACE_LIST_METHOD,
  APP_PLACE_PAIR_METHOD,
  AppPlaceRulesSchema,
} from "@outer/gate/contracts/app-place"
import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import {
  Clock,
  Data,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Queue,
  Ref,
  Schema,
  Scope,
  Stdio,
  Stream,
} from "effect"
import { ChildProcessSpawner } from "effect/process"
import * as Base64 from "effect/encoding/Base64"
import * as BunServices from "@outer/utils/bun-services"

const PLACE_PREFIX = "simulator-"
const LIST_FRESH_FOR = Duration.seconds(2)
const AGENT_CALL_WITHIN = Duration.minutes(10)
const BOOT_WITHIN = Duration.minutes(3)
const IOS_RUNTIME = "SimRuntime.iOS-"

class SimulatorError extends Data.TaggedError("SimulatorError")<{
  readonly message: string
}> {}

const JsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number])
type JsonRpcId = Schema.Schema.Type<typeof JsonRpcIdSchema>
type JsonObject = Schema.Schema.Type<typeof Schema.JsonObject>

const MessageSchema = Schema.Struct({
  id: Schema.optional(JsonRpcIdSchema),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.JsonObject),
})
const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(MessageSchema),
)

const AgentReplySchema = Schema.Struct({
  id: Schema.optional(JsonRpcIdSchema),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
})
const decodeAgentReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(AgentReplySchema),
)

const CallToolParamsSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.JsonObject),
  _meta: Schema.optional(
    Schema.Struct({
      [APP_PLACE_CALL_META]: Schema.optional(
        Schema.Struct({ place: Schema.String, rules: AppPlaceRulesSchema }),
      ),
    }),
  ),
})

const EndSessionParamsSchema = Schema.Struct({ session: Schema.String })

const ToolContentSchema = Schema.Struct({
  content: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  isError: Schema.optional(Schema.Boolean),
})

const SimctlDevicesSchema = Schema.Struct({
  devices: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        udid: Schema.String,
        name: Schema.String,
        state: Schema.String,
        isAvailable: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
})

const SimctlRuntimesSchema = Schema.Struct({
  runtimes: Schema.Array(
    Schema.Struct({ identifier: Schema.String, name: Schema.String }),
  ),
})

type Simulator = {
  readonly placeId: string
  readonly udid: string
  readonly name: string
  readonly booted: boolean
}

function argumentsOf(argv: ReadonlyArray<string>) {
  const one = (flag: string) =>
    argv.flatMap((value, index) => (argv[index - 1] === flag ? [value] : []))[0]
  const folder = one("--folder")
  const program = one("--program")
  const computer = one("--computer")
  if (folder === undefined || program === undefined || computer === undefined)
    throw new Error(
      "The simulator place server needs --folder, --program and --computer.",
    )
  return { folder, program, computer }
}

const slugOf = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")

const agentSessionOf = (session: string) =>
  `outer-${session.replaceAll(/[^A-Za-z0-9_-]+/gu, "-")}`.slice(0, 96)

const stringOf = (value: Schema.Json | undefined) =>
  typeof value === "string" && value.length > 0 ? value : undefined

const jsonObject = Schema.decodeUnknownSync(Schema.JsonObject)

const presentOnly = (
  entries: ReadonlyArray<readonly [string, Schema.Json | undefined]>,
): JsonObject =>
  jsonObject(
    Object.fromEntries(entries.filter((entry) => entry[1] !== undefined)),
  )

const textResult = (text: string, isError = false): JsonObject => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
})

const program = Effect.gen(function* () {
  const options = argumentsOf(process.argv.slice(2))
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const scope = yield* Effect.scope
  const agentHome = path.join(options.folder, "agent-device-home")
  const filesRoot = path.join(options.folder, "files")
  yield* fs.makeDirectory(agentHome, { recursive: true, mode: 0o700 })
  yield* fs.makeDirectory(filesRoot, { recursive: true, mode: 0o700 })

  const commandEnvironment = (home: string) => ({
    PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: home,
    LANG: "C.UTF-8",
    BUN_BE_BUN: "1",
    ...(process.env.DEVELOPER_DIR === undefined
      ? {}
      : { DEVELOPER_DIR: process.env.DEVELOPER_DIR }),
  })

  const run = (command: string, args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const environmentProjection = yield* makeExplicitProcessEnvironment({
          purpose: "the simulator place server's simctl",
          environment: commandEnvironment(process.env.HOME ?? options.folder),
        })
        const handle = yield* spawnProjectedCommand(
          makeProjectedCommand(command, [...args], {
            environmentProjection,
            stdin: "ignore",
          }),
        )
        const [stdout, stderr] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
          ],
          { concurrency: "unbounded" },
        )
        const exitCode = yield* handle.exitCode
        return { stdout, stderr, exitCode: Number(exitCode) }
      }),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError(
        (cause) =>
          new SimulatorError({
            message: `${command} ${args.join(" ")} could not run: ${cause.message}`,
          }),
      ),
    )

  const simctl = (args: ReadonlyArray<string>) =>
    run("/usr/bin/xcrun", ["simctl", ...args]).pipe(
      Effect.flatMap((ran) =>
        ran.exitCode === 0
          ? Effect.succeed(ran.stdout)
          : Effect.fail(
              new SimulatorError({
                message: `xcrun simctl ${args.join(" ")} failed: ${ran.stderr.trim() || `exit ${String(ran.exitCode)}`}`,
              }),
            ),
      ),
    )

  const listed = yield* Ref.make<{
    readonly at: number
    readonly simulators: ReadonlyArray<Simulator>
  } | null>(null)

  const readSimulators = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const held = yield* Ref.get(listed)
    if (held !== null && now - held.at < Duration.toMillis(LIST_FRESH_FOR))
      return held.simulators
    const [devicesText, runtimesText] = yield* Effect.all(
      [
        simctl(["list", "devices", "available", "-j"]),
        simctl(["list", "runtimes", "-j"]),
      ],
      { concurrency: "unbounded" },
    )
    const devices = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(SimctlDevicesSchema),
    )(devicesText).pipe(
      Effect.mapError(
        () =>
          new SimulatorError({
            message: "simctl's device list was unreadable.",
          }),
      ),
    )
    const runtimes = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(SimctlRuntimesSchema),
    )(runtimesText).pipe(Effect.orElseSucceed(() => ({ runtimes: [] })))
    const runtimeName = (identifier: string) =>
      runtimes.runtimes.find((runtime) => runtime.identifier === identifier)
        ?.name ??
      identifier
        .slice(identifier.indexOf(IOS_RUNTIME) + 10)
        .replaceAll("-", ".")
    const simulators = Object.entries(devices.devices)
      .filter(([runtime]) => runtime.includes(IOS_RUNTIME))
      .flatMap(([runtime, entries]) =>
        entries
          .filter((entry) => entry.isAvailable !== false)
          .map(
            (entry): Simulator => ({
              placeId: `${PLACE_PREFIX}${slugOf(entry.name)}-${entry.udid.slice(0, 8).toLowerCase()}`,
              udid: entry.udid,
              name: `${entry.name} (${runtimeName(runtime)})`,
              booted: entry.state === "Booted",
            }),
          ),
      )
      .toSorted(
        (left, right) =>
          Number(right.booted) - Number(left.booted) ||
          left.name.localeCompare(right.name),
      )
    yield* Ref.set(listed, { at: now, simulators })
    return simulators
  })

  const bootedHere = new Set<string>()
  const sessionDevices = new Map<string, Set<string>>()

  const ensureBooted = (simulator: Simulator) =>
    simulator.booted
      ? Effect.void
      : Effect.gen(function* () {
          yield* simctl(["boot", simulator.udid]).pipe(
            Effect.catch((failure) =>
              failure.message.includes("Booted")
                ? Effect.void
                : Effect.fail(failure),
            ),
          )
          bootedHere.add(simulator.udid)
          yield* simctl(["bootstatus", simulator.udid, "-b"]).pipe(
            Effect.timeoutOrElse({
              duration: BOOT_WITHIN,
              orElse: () =>
                Effect.fail(
                  new SimulatorError({
                    message: `${simulator.name} did not finish booting within ${Duration.format(BOOT_WITHIN)}.`,
                  }),
                ),
            }),
          )
          yield* Ref.set(listed, null)
        })

  const agentInput = yield* Queue.unbounded<string>()
  const agentWaiting = new Map<
    string,
    Deferred.Deferred<Schema.Json, SimulatorError>
  >()
  const agentNext = yield* Ref.make(1)
  const agentStarted = yield* Ref.make(
    Option.none<Effect.Effect<void, SimulatorError>>(),
  )

  const agentLine = (line: string) =>
    Effect.gen(function* () {
      const reply = decodeAgentReply(line)
      if (Option.isNone(reply) || reply.value.id === undefined) return
      const key = String(reply.value.id)
      const waiting = agentWaiting.get(key)
      if (waiting === undefined) return
      agentWaiting.delete(key)
      yield* reply.value.error === undefined
        ? Deferred.succeed(waiting, reply.value.result ?? null)
        : Deferred.fail(
            waiting,
            new SimulatorError({ message: reply.value.error.message }),
          )
    })

  const agentRequest = (method: string, params: JsonObject) =>
    Effect.gen(function* () {
      const id = yield* Ref.getAndUpdate(agentNext, (next) => next + 1)
      const done = yield* Deferred.make<Schema.Json, SimulatorError>()
      agentWaiting.set(String(id), done)
      yield* Queue.offer(
        agentInput,
        JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      )
      return yield* Deferred.await(done).pipe(
        Effect.timeoutOrElse({
          duration: AGENT_CALL_WITHIN,
          orElse: () =>
            Effect.fail(
              new SimulatorError({
                message: `agent-device did not answer ${method} within ${Duration.format(AGENT_CALL_WITHIN)}.`,
              }),
            ),
        }),
        Effect.ensuring(Effect.sync(() => agentWaiting.delete(String(id)))),
      )
    })

  const startAgent = Effect.gen(function* () {
    const environmentProjection = yield* makeExplicitProcessEnvironment({
      purpose: "agent-device for the simulator place server",
      environment: commandEnvironment(agentHome),
    })
    const handle = yield* spawnProjectedCommand(
      makeProjectedCommand(process.execPath, [options.program, "mcp"], {
        environmentProjection,
        cwd: options.folder,
      }),
    ).pipe(Scope.provide(scope))
    yield* Stream.fromQueue(agentInput).pipe(
      Stream.map((line) => new TextEncoder().encode(`${line}\n`)),
      Stream.run(handle.stdin),
      Effect.ignore,
      Effect.forkIn(scope),
    )
    yield* handle.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach(agentLine),
      Effect.ignore,
      Effect.andThen(
        Effect.gen(function* () {
          for (const waiting of agentWaiting.values())
            yield* Deferred.fail(
              waiting,
              new SimulatorError({ message: "agent-device stopped." }),
            )
          agentWaiting.clear()
          yield* Ref.set(agentStarted, Option.none())
        }),
      ),
      Effect.forkIn(scope),
    )
    yield* handle.stderr.pipe(
      Stream.runDrain,
      Effect.ignore,
      Effect.forkIn(scope),
    )
    yield* agentRequest("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "outer-simulator", version: "0.10.0" },
    })
    yield* Queue.offer(
      agentInput,
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    )
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.mapError((cause) =>
      cause instanceof SimulatorError
        ? cause
        : new SimulatorError({
            message: `agent-device could not start: ${cause.message}`,
          }),
    ),
  )

  const agent = Effect.gen(function* () {
    const started = yield* Ref.get(agentStarted)
    if (Option.isSome(started)) return yield* started.value
    const once = yield* Effect.cached(startAgent)
    yield* Ref.set(agentStarted, Option.some(once))
    return yield* once.pipe(
      Effect.tapError(() => Ref.set(agentStarted, Option.none())),
    )
  })

  const agentTool = (name: string, args: JsonObject) =>
    agent.pipe(
      Effect.andThen(agentRequest("tools/call", { name, arguments: args })),
      Effect.flatMap((result) =>
        Schema.decodeUnknownEffect(ToolContentSchema)(result).pipe(
          Effect.mapError(
            () =>
              new SimulatorError({
                message: `agent-device answered ${name} with something Outer does not read.`,
              }),
          ),
        ),
      ),
    )

  const textOf = (output: Schema.Schema.Type<typeof ToolContentSchema>) =>
    output.content
      .flatMap((item) => (typeof item.text === "string" ? [item.text] : []))
      .join("\n")

  const targetOf = (args: JsonObject): JsonObject | undefined => {
    const ref = stringOf(args.ref)
    if (ref !== undefined) return { kind: "ref", ref }
    const selector = stringOf(args.selector)
    if (selector !== undefined) return { kind: "selector", selector }
    return typeof args.x === "number" && typeof args.y === "number"
      ? { kind: "point", x: args.x, y: args.y }
      : undefined
  }

  const sessionFolder = (session: string) =>
    Effect.gen(function* () {
      const folder = path.join(filesRoot, agentSessionOf(session))
      yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 })
      return folder
    })

  const recordingPaths = new Map<string, string>()

  const toolCall = (
    name: string,
    args: JsonObject,
    simulator: Simulator,
    session: string,
  ): Effect.Effect<JsonObject, SimulatorError | Error> =>
    Effect.gen(function* () {
      const agentSession = agentSessionOf(session)
      const base = {
        platform: "ios",
        udid: simulator.udid,
        session: agentSession,
      }
      const settle = args.settle !== false
      const opened = sessionDevices.get(session) ?? new Set<string>()
      sessionDevices.set(session, opened)
      const call = (tool: string, more: JsonObject) =>
        agentTool(tool, { ...base, ...more })
      if (name !== "open" && !opened.has(simulator.udid)) {
        const started = yield* call("open", { foreground: true })
        if (started.isError === true)
          return textResult(
            `${simulator.name} has no session for this Task yet and could not start one on the app in front: ${textOf(started)} Call open with an app first.`,
            true,
          )
        opened.add(simulator.udid)
      }
      const answered = (output: Schema.Schema.Type<typeof ToolContentSchema>) =>
        jsonObject({
          content: output.content,
          ...(output.isError === true ? { isError: true } : {}),
        })
      if (name === "open") {
        const app = stringOf(args.app)
        const url = stringOf(args.url)
        const output = yield* call(
          "open",
          presentOnly([
            ["app", app],
            ["url", url],
            ["relaunch", args.relaunch === true ? true : undefined],
            [
              "foreground",
              app === undefined && url === undefined ? true : undefined,
            ],
          ]),
        )
        if (output.isError !== true) {
          opened.add(simulator.udid)
          const snapshot = yield* call("snapshot", { interactiveOnly: true })
          return answered({
            content: [...output.content, ...snapshot.content],
            ...(snapshot.isError === true ? { isError: true } : {}),
          })
        }
        return answered(output)
      }
      if (name === "snapshot")
        return answered(
          yield* call("snapshot", {
            interactiveOnly: args.interactiveOnly !== false,
            ...(stringOf(args.scope) === undefined
              ? {}
              : { scope: stringOf(args.scope) }),
          }),
        )
      if (name === "press" || name === "fill") {
        const target = targetOf(args)
        if (target === undefined)
          return textResult(
            `${name} needs a ref, a selector, or x and y.`,
            true,
          )
        return answered(
          yield* call(name, {
            target,
            settle,
            ...(name === "fill" ? { text: stringOf(args.text) ?? "" } : {}),
          }),
        )
      }
      if (name === "type")
        return answered(
          yield* call("type", { text: stringOf(args.text) ?? "" }),
        )
      if (name === "scroll")
        return answered(
          yield* call("scroll", {
            direction: stringOf(args.direction) ?? "down",
            settle,
            ...(typeof args.amount === "number" ? { amount: args.amount } : {}),
          }),
        )
      if (name === "back") return answered(yield* call("back", { settle }))
      if (name === "home") return answered(yield* call("home", {}))
      if (name === "screenshot") {
        const folder = yield* sessionFolder(session)
        const file = path.join(
          folder,
          `screenshot-${String(yield* Clock.currentTimeMillis)}.png`,
        )
        const output = yield* call("screenshot", { path: file })
        if (output.isError === true) return answered(output)
        const bytes = yield* fs.readFile(file)
        return jsonObject({
          content: [
            {
              type: "image",
              data: Base64.encode(bytes),
              mimeType: "image/png",
            },
            { type: "text", text: `Screenshot of ${simulator.name}.` },
          ],
        })
      }
      if (name === "record") {
        const key = `${session}|${simulator.udid}`
        if (args.action === "start") {
          const folder = yield* sessionFolder(session)
          const file = path.join(
            folder,
            `recording-${String(yield* Clock.currentTimeMillis)}.mp4`,
          )
          const output = yield* call("record", {
            action: "start",
            path: file,
            hideTouches: args.showTouches !== true,
          })
          if (output.isError !== true) recordingPaths.set(key, file)
          return answered(output)
        }
        const output = yield* call("record", { action: "stop" })
        const file = recordingPaths.get(key)
        recordingPaths.delete(key)
        if (output.isError === true || file === undefined)
          return answered(output)
        const kept = yield* fs.exists(file)
        return jsonObject({
          ...answered(output),
          ...(kept
            ? {
                _meta: {
                  [APP_PLACE_FILES_META]: [
                    {
                      path: file,
                      mediaType: "video/mp4",
                      name: path.basename(file),
                    },
                  ],
                },
              }
            : {}),
        })
      }
      if (name === "install") {
        const appPath = stringOf(args.path)
        if (appPath === undefined || !path.isAbsolute(appPath))
          return textResult(
            "install needs the app's absolute path on the simulator's computer.",
            true,
          )
        return answered(yield* call("install", { appPath }))
      }
      if (name === "settings")
        return answered(
          yield* call(
            "settings",
            Object.fromEntries(
              Object.entries(args).filter(([key]) =>
                [
                  "setting",
                  "state",
                  "app",
                  "permission",
                  "latitude",
                  "longitude",
                ].includes(key),
              ),
            ),
          ),
        )
      return textResult(`The simulator has no tool called ${name}.`, true)
    })

  const list = readSimulators.pipe(
    Effect.map((simulators) => ({
      places: simulators.map((simulator) => ({
        placeId: simulator.placeId,
        name: simulator.name,
        state: simulator.booted ? ("running" as const) : ("asleep" as const),
        detail: simulator.booted
          ? `Running on ${options.computer}, with no window unless the Simulator app shows it.`
          : `Shut down on ${options.computer}. It boots, with no window, when an agent first uses it.`,
      })),
    })),
  )

  const endSession = (params: unknown) =>
    Effect.gen(function* () {
      const decoded = Schema.decodeUnknownOption(EndSessionParamsSchema)(params)
      if (Option.isNone(decoded))
        return yield* new SimulatorError({ message: "Invalid end of session." })
      const session = decoded.value.session
      const devices = sessionDevices.get(session) ?? new Set<string>()
      sessionDevices.delete(session)
      for (const udid of devices) {
        yield* agentTool("close", {
          platform: "ios",
          udid,
          session: agentSessionOf(session),
        }).pipe(Effect.ignore)
        const stillUsed = [...sessionDevices.values()].some((used) =>
          used.has(udid),
        )
        if (bootedHere.has(udid) && !stillUsed) {
          bootedHere.delete(udid)
          yield* simctl(["shutdown", udid]).pipe(Effect.ignore)
          yield* Ref.set(listed, null)
        }
      }
      return {}
    })

  const stdio = yield* Stdio.Stdio
  const output = yield* Queue.unbounded<string>()
  yield* Stream.fromQueue(output).pipe(
    Stream.map((line) => `${line}\n`),
    Stream.run(stdio.stdout()),
    Effect.forkScoped,
  )
  const send = (message: JsonObject) =>
    Queue.offerUnsafe(output, JSON.stringify({ jsonrpc: "2.0", ...message }))
  const answer = <A>(
    id: JsonRpcId,
    effect: Effect.Effect<A, SimulatorError | Error>,
  ) =>
    effect.pipe(
      Effect.map((result) => {
        send({ id, result: Schema.decodeUnknownSync(Schema.Json)(result) })
      }),
      Effect.catch((cause) =>
        Effect.sync(() => {
          send({ id, error: { code: -32000, message: cause.message } })
        }),
      ),
    )

  const callTool = (id: JsonRpcId, params: unknown) =>
    Effect.gen(function* () {
      const decoded = Schema.decodeUnknownOption(CallToolParamsSchema)(params)
      if (Option.isNone(decoded))
        return send({
          id,
          error: { code: -32602, message: "Invalid tool call." },
        })
      const meta = decoded.value._meta?.[APP_PLACE_CALL_META]
      if (meta === undefined)
        return send({
          id,
          result: textResult(
            "The simulator's tools run only through a Task that names its simulator.",
            true,
          ),
        })
      const { place: _place, ...args } = decoded.value.arguments ?? {}
      return yield* answer(
        id,
        Effect.gen(function* () {
          const simulator = (yield* readSimulators).find(
            (candidate) => candidate.placeId === meta.place,
          )
          if (simulator === undefined)
            return textResult(
              `${meta.place} is not a simulator on ${options.computer}; Xcode may have deleted it.`,
              true,
            )
          yield* ensureBooted(simulator)
          return yield* toolCall(
            decoded.value.name,
            args,
            { ...simulator, booted: true },
            meta.rules.session,
          )
        }),
      )
    })

  const running = new Map<string, Fiber.Fiber<unknown, unknown>>()
  const handleLine = (line: string) =>
    Effect.gen(function* () {
      const decoded = decodeMessage(line)
      if (Option.isNone(decoded)) return
      const message = decoded.value
      if (message.method === "notifications/cancelled") {
        const requestId = Schema.decodeUnknownOption(JsonRpcIdSchema)(
          message.params?.requestId,
        )
        const fiber = Option.isSome(requestId)
          ? running.get(String(requestId.value))
          : undefined
        if (fiber !== undefined) yield* Fiber.interrupt(fiber)
        return
      }
      if (message.method === undefined || message.id === undefined) return
      const id = message.id
      const handled =
        message.method === "tools/call"
          ? callTool(id, message.params)
          : message.method === APP_PLACE_LIST_METHOD
            ? answer(id, list)
            : message.method === APP_PLACE_DESCRIBE_METHOD
              ? answer(id, Effect.succeed({ site: null }))
              : message.method === APP_PLACE_END_SESSION_METHOD
                ? answer(id, endSession(message.params))
                : message.method === APP_PLACE_PAIR_METHOD
                  ? answer(
                      id,
                      Effect.fail(
                        new SimulatorError({
                          message:
                            "Simulators need no pairing: every simulator Xcode has on this Mac is listed.",
                        }),
                      ),
                    )
                  : Effect.sync(() => {
                      send(
                        message.method === "initialize"
                          ? {
                              id,
                              result: {
                                protocolVersion:
                                  typeof message.params?.protocolVersion ===
                                  "string"
                                    ? message.params.protocolVersion
                                    : "2025-06-18",
                                capabilities: { tools: {} },
                                serverInfo: {
                                  name: "outer-simulator",
                                  version: "0.10.0",
                                },
                              },
                            }
                          : message.method === "ping"
                            ? { id, result: {} }
                            : message.method === "tools/list"
                              ? { id, result: { tools: [] } }
                              : {
                                  id,
                                  error: {
                                    code: -32601,
                                    message: "Method not found",
                                  },
                                },
                      )
                    })
      const key = String(id)
      const fiber = yield* handled.pipe(
        Effect.ensuring(Effect.sync(() => running.delete(key))),
        Effect.forkScoped,
      )
      running.set(key, fiber)
    })
  yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((line) => line.trim().length > 0),
    Stream.runForEach(handleLine),
    Effect.ignore,
  )
})

BunRuntime.runMain(
  program.pipe(Effect.scoped, Effect.provide(BunServices.layer)),
)
