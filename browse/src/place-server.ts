import { BunRuntime } from "@effect/platform-bun"
import {
  APP_PLACE_CALL_META,
  APP_PLACE_DESCRIBE_METHOD,
  APP_PLACE_END_SESSION_METHOD,
  APP_PLACE_FILES_META,
  APP_PLACE_LIST_METHOD,
  APP_PLACE_PAIR_METHOD,
  type AppPlaceFile,
  AppPlaceRulesSchema,
} from "@outer/gate/contracts/app-place"
import {
  makeRelay,
  RelayError,
  STORE_URL,
  type ToolOutput,
  UNPACKED_URL,
  UNPACKED_VERSION,
} from "#browse/relay"
import {
  Clock,
  Effect,
  FileSystem,
  Fiber,
  Option,
  Path,
  Queue,
  Schema,
  Stdio,
  Stream,
} from "effect"
import * as BunServices from "@outer/utils/bun-services"

const PLACE_PREFIX = "browser-"
const PAIR_SECONDS = 600
const OPENING_TOOLS = new Set(["navigate", "tabs"])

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

const CallMetaSchema = Schema.Struct({
  place: Schema.String,
  rules: AppPlaceRulesSchema,
})

const CallToolParamsSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.JsonObject),
  _meta: Schema.optional(
    Schema.Struct({ [APP_PLACE_CALL_META]: Schema.optional(CallMetaSchema) }),
  ),
})

const DescribeParamsSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.JsonObject),
})

const EndSessionParamsSchema = Schema.Struct({ session: Schema.String })

const FinishedRecordingSchema = Schema.Struct({
  recording: Schema.Literal(false),
  path: Schema.String,
  mimeType: Schema.optional(Schema.String),
})

const DemonstrationSchema = Schema.Struct({
  steps: Schema.Array(Schema.Json),
})

const decodeJsonText = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json),
)

function argumentsOf(argv: ReadonlyArray<string>) {
  const values = (flag: string) =>
    argv.flatMap((value, index) => (argv[index - 1] === flag ? [value] : []))
  const one = (flag: string) => values(flag)[0]
  const folder = one("--folder")
  const program = one("--program")
  const computer = one("--computer")
  if (folder === undefined || program === undefined || computer === undefined)
    throw new Error(
      "The browser place server needs --folder, --program and --computer.",
    )
  return {
    folder,
    program,
    computer,
    extensionIds: values("--extension-id"),
  }
}

const stringOf = (value: Schema.Json | undefined) =>
  typeof value === "string" ? value : undefined

function siteOf(url: string | undefined) {
  if (url === undefined || url.trim().length === 0) return null
  const text = url.trim()
  const absolute = /^[a-z][a-z0-9+.-]*:/iu.test(text)
    ? text
    : text.startsWith(":")
      ? `http://localhost${text}`
      : `https://${text}`
  try {
    const parsed = new URL(absolute)
    return parsed.origin === "null" ? parsed.protocol : parsed.origin
  } catch {
    return text
  }
}

const program = Effect.gen(function* () {
  const options = argumentsOf(process.argv.slice(2))
  const relay = yield* makeRelay(options)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const demonstrations = path.join(options.folder, "files", "demonstrations")

  const filesOf = (name: string, output: ToolOutput, key: string) =>
    Effect.gen(function* () {
      const text = output.content.flatMap((item) =>
        item.type === "text" && typeof item.text === "string"
          ? [item.text]
          : [],
      )[0]
      const parsed = text === undefined ? Option.none() : decodeJsonText(text)
      if (Option.isNone(parsed)) return []
      if (name === "recording" && output.isError !== true)
        return Option.match(
          Schema.decodeUnknownOption(FinishedRecordingSchema)(parsed.value),
          {
            onNone: (): ReadonlyArray<AppPlaceFile> => [],
            onSome: (finished) => [
              {
                path: finished.path,
                mediaType: finished.mimeType ?? "video/x-matroska",
                name: path.basename(finished.path),
              },
            ],
          },
        )
      if (
        name !== "demonstrate" ||
        !Option.exists(
          Schema.decodeUnknownOption(DemonstrationSchema)(parsed.value),
          (demonstrated) => demonstrated.steps.length > 0,
        )
      )
        return []
      yield* fs.makeDirectory(demonstrations, { recursive: true, mode: 0o700 })
      const file = path.join(
        demonstrations,
        `${String(yield* Clock.currentTimeMillis)}-${key.replaceAll(/[^A-Za-z0-9-]/gu, "_")}.json`,
      )
      yield* fs.writeFileString(
        file,
        `${JSON.stringify(parsed.value, null, 2)}\n`,
      )
      return [
        {
          path: file,
          mediaType: "application/json",
          name: "demonstration.json",
        },
      ]
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<AppPlaceFile> => []))

  const savedInOwnFolder = (
    name: string,
    args: JsonObject,
    session: string,
  ): Effect.Effect<JsonObject, RelayError> =>
    Effect.gen(function* () {
      const asked = stringOf(args.path)
      if (
        name !== "recording" ||
        args.action !== "start" ||
        asked === undefined ||
        path.isAbsolute(asked)
      )
        return args
      const folder = path.join(
        options.folder,
        "files",
        session.replaceAll(/[^A-Za-z0-9-]/gu, "_"),
      )
      yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 }).pipe(
        Effect.mapError(
          (cause) =>
            new RelayError({
              message: `The recording's folder could not be made: ${cause.message}`,
            }),
        ),
      )
      return { ...args, path: path.join(folder, asked) }
    })

  const withFiles = (name: string, output: ToolOutput, key: string) =>
    filesOf(name, output, key).pipe(
      Effect.map((files) =>
        files.length === 0
          ? output
          : { ...output, _meta: { [APP_PLACE_FILES_META]: files } },
      ),
    )
  const stdio = yield* Stdio.Stdio
  const output = yield* Queue.unbounded<string>()
  yield* Stream.fromQueue(output).pipe(
    Stream.map((line) => `${line}\n`),
    Stream.run(stdio.stdout()),
    Effect.forkScoped,
  )
  const send = (message: JsonObject) =>
    Queue.offerUnsafe(output, JSON.stringify({ jsonrpc: "2.0", ...message }))
  const running = new Map<string, Fiber.Fiber<unknown, unknown>>()

  const answer = <A>(id: JsonRpcId, effect: Effect.Effect<A, RelayError>) =>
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

  const list = Effect.gen(function* () {
    const paired = yield* relay.paired
    const status = yield* relay.status.pipe(Effect.option)
    const connected = Option.match(status, {
      onNone: () => [],
      onSome: (read) => read.browsers,
    })
    const ids = [
      ...new Set([
        ...paired.map((browser) => browser.id),
        ...connected.map((browser) => browser.id),
      ]),
    ]
    return {
      places: ids.map((id) => {
        const live = connected.find((browser) => browser.id === id)
        const name =
          live?.name ?? paired.find((browser) => browser.id === id)?.name ?? id
        const on = live?.connected === true
        return {
          placeId: `${PLACE_PREFIX}${id}`,
          name,
          state: on ? ("running" as const) : ("asleep" as const),
          ...(on
            ? {}
            : {
                detail: `${name} is not connected to Outer on ${options.computer}: the browser is closed, asleep, or its Browse extension is paired elsewhere.`,
              }),
        }
      }),
    }
  })

  const pair = relay.pair.pipe(
    Effect.map((paired) => ({
      code: paired.code,
      address: paired.address,
      expiresInSeconds: PAIR_SECONDS,
      steps: `Add the Browse extension to Chrome, Arc, Brave, Edge or Chromium on ${options.computer}. Open its Options, expand advanced (or click Pair with a code), enter ${paired.address} as the relay address and ${paired.code} as the pairing code, then click Connect. The code works once, within 10 minutes.`,
      links: [
        { label: "Browse in the Chrome Web Store", url: STORE_URL },
        {
          label: `Browse ${UNPACKED_VERSION} to load unpacked`,
          url: UNPACKED_URL,
        },
      ],
    })),
  )

  const tabSite = (tab: Schema.Json | undefined) =>
    typeof tab !== "number" && typeof tab !== "string"
      ? Effect.succeed(null)
      : relay.status.pipe(
          Effect.map(
            (status) =>
              siteOf(
                (status.targets ?? []).find(
                  (target) => String(target.tab) === String(tab),
                )?.url,
              ) ?? null,
          ),
          Effect.orElseSucceed(() => null),
        )

  const describe = (params: unknown) =>
    Effect.gen(function* () {
      const decoded = Schema.decodeUnknownOption(DescribeParamsSchema)(params)
      if (Option.isNone(decoded))
        return yield* new RelayError({ message: "Invalid describe request." })
      const args = decoded.value.arguments ?? {}
      const url = stringOf(args.url)
      const site =
        url !== undefined && OPENING_TOOLS.has(decoded.value.name)
          ? siteOf(url)
          : yield* tabSite(args.tab)
      return {
        site,
        ...(decoded.value.name === "handoff" && stringOf(args.message)
          ? { handoff: stringOf(args.message) }
          : {}),
      }
    })

  const opened = (
    name: string,
    args: JsonObject,
    meta: Schema.Schema.Type<typeof CallMetaSchema>,
  ): JsonObject => {
    const opening =
      (name === "navigate" && args.tab === undefined) ||
      (name === "tabs" && args.action === "new")
    const { place: _place, ...rest } = args
    if (!opening) return rest
    const rules: Array<readonly [string, Schema.Json]> = [
      ["group", meta.rules.session],
      ["browser", meta.place.slice(PLACE_PREFIX.length)],
    ]
    if (meta.rules.allowedSites.length > 0)
      rules.push(["allowedOrigins", [...meta.rules.allowedSites]])
    if (meta.rules.readOnly) rules.push(["readOnly", true])
    return { ...rest, ...Object.fromEntries(rules) }
  }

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
          result: {
            content: [
              {
                type: "text",
                text: "Browse's tools run only through a Task that names its browser.",
              },
            ],
            isError: true,
          },
        })
      const key = `outer-${String(id)}`
      const args = opened(
        decoded.value.name,
        decoded.value.arguments ?? {},
        meta,
      )
      return yield* answer(
        id,
        savedInOwnFolder(decoded.value.name, args, meta.rules.session)
          .pipe(
            Effect.flatMap((saved) =>
              relay.callTool(decoded.value.name, saved, key),
            ),
          )
          .pipe(
            Effect.flatMap((output) =>
              withFiles(decoded.value.name, output, key),
            ),
            Effect.onInterrupt(() => relay.cancel(key)),
          ),
      )
    })

  const endSession = (params: unknown) =>
    Effect.gen(function* () {
      const decoded = Schema.decodeUnknownOption(EndSessionParamsSchema)(params)
      if (Option.isNone(decoded))
        return yield* new RelayError({ message: "Invalid end of session." })
      yield* relay.callTool(
        "tabs",
        { action: "close", group: decoded.value.session },
        `outer-end-${decoded.value.session}`,
      )
      return {}
    })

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
            : message.method === APP_PLACE_PAIR_METHOD
              ? answer(id, pair)
              : message.method === APP_PLACE_DESCRIBE_METHOD
                ? answer(id, describe(message.params))
                : message.method === APP_PLACE_END_SESSION_METHOD
                  ? answer(id, endSession(message.params))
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
                                  name: "outer-browse",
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
