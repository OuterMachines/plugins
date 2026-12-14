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
import { createHash } from "node:crypto"

const PLACE_PREFIX = "browser-"
const PAIR_SECONDS = 600
const OPENING_TOOLS = new Set(["navigate", "tabs"])
const MAX_GROUP_LENGTH = 63

const groupFor = (session: string) =>
  session.length <= MAX_GROUP_LENGTH
    ? session
    : `Outer ${createHash("sha256").update(session).digest("base64url")}`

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
  const sessionFolderFor = (session: string) =>
    path.join(
      options.folder,
      "files",
      session.replaceAll(/[^A-Za-z0-9-]/gu, "_"),
    )

  const withinDirectory = (candidate: string, directory: string) => {
    const resolvedDir = path.resolve(directory)
    const resolvedCandidate = path.resolve(candidate)
    const prefix = resolvedDir.endsWith(path.sep)
      ? resolvedDir
      : `${resolvedDir}${path.sep}`
    return (
      resolvedCandidate !== resolvedDir && resolvedCandidate.startsWith(prefix)
    )
  }

  const resolveInSessionFolder = (
    rawPath: string,
    sessionFolder: string,
    options?: { readonly mustExist?: boolean },
  ) =>
    Effect.gen(function* () {
      const candidate = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(sessionFolder, rawPath)
      if (!withinDirectory(candidate, sessionFolder)) {
        return yield* new RelayError({
          message:
            "File paths must stay inside this session's own Browse files folder.",
        })
      }
      const realBase = yield* fs
        .realPath(sessionFolder)
        .pipe(Effect.orElseSucceed(() => path.resolve(sessionFolder)))
      const parentReal = yield* fs
        .realPath(path.dirname(candidate))
        .pipe(Effect.option)
      if (
        Option.isSome(parentReal) &&
        parentReal.value !== realBase &&
        !withinDirectory(parentReal.value, realBase)
      ) {
        return yield* new RelayError({
          message:
            "File paths must stay inside this session's own Browse files folder.",
        })
      }
      const realTarget = yield* fs.realPath(candidate).pipe(Effect.option)
      if (
        Option.isSome(realTarget) &&
        !withinDirectory(realTarget.value, realBase)
      ) {
        return yield* new RelayError({
          message:
            "File paths must stay inside this session's own Browse files folder.",
        })
      }
      if (options?.mustExist && Option.isNone(realTarget)) {
        return yield* new RelayError({
          message: "The requested file was not found in this session's folder.",
        })
      }
      return candidate
    })

  const filesOf = (
    name: string,
    output: ToolOutput,
    key: string,
    session: string,
  ) =>
    Effect.gen(function* () {
      const sessionFolder = sessionFolderFor(session)
      const demonstrations = path.join(sessionFolder, "demonstrations")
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
            onSome: (finished) =>
              withinDirectory(finished.path, sessionFolder)
                ? [
                    {
                      path: finished.path,
                      mediaType: finished.mimeType ?? "video/x-matroska",
                      name: path.basename(finished.path),
                    },
                  ]
                : [],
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
      const folder = sessionFolderFor(session)
      const ensureFolder = fs
        .makeDirectory(folder, { recursive: true, mode: 0o700 })
        .pipe(
          Effect.mapError(
            (cause) =>
              new RelayError({
                message: `The session's files folder could not be made: ${cause.message}`,
              }),
          ),
        )
      let next: JsonObject = { ...args }
      if (name === "recording" && args.action === "start") {
        const asked = stringOf(args.path)
        if (asked !== undefined) {
          yield* ensureFolder
          next = {
            ...next,
            path: yield* resolveInSessionFolder(asked, folder),
          }
        }
      } else if (name === "screenshot") {
        const asked = stringOf(args.path)
        if (asked !== undefined) {
          yield* ensureFolder
          next = {
            ...next,
            path: yield* resolveInSessionFolder(asked, folder),
          }
        }
      } else if (name === "screenshot_diff") {
        for (const field of ["baseline", "diffPath", "currentPath"] as const) {
          const asked = stringOf(args[field])
          if (asked !== undefined) {
            yield* ensureFolder
            next = {
              ...next,
              [field]: yield* resolveInSessionFolder(asked, folder),
            }
          }
        }
      } else if (name === "upload" && Array.isArray(args.files)) {
        yield* ensureFolder
        const scopedFiles: Array<Schema.Json> = []
        for (const entry of args.files) {
          if (typeof entry === "string") {
            scopedFiles.push(
              yield* resolveInSessionFolder(entry, folder, { mustExist: true }),
            )
          } else {
            scopedFiles.push(entry)
          }
        }
        next = { ...next, files: scopedFiles }
      }
      return next
    })

  const withFiles = (
    name: string,
    output: ToolOutput,
    key: string,
    session: string,
  ) =>
    filesOf(name, output, key, session).pipe(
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

  const formatTabRef = (value: Schema.Json): string =>
    typeof value === "string" || typeof value === "number"
      ? String(value)
      : JSON.stringify(value)

  const tabSite = (
    tab: Schema.Json | undefined,
  ): Effect.Effect<{ readonly found: boolean; readonly site: string | null }> =>
    typeof tab !== "number" && typeof tab !== "string"
      ? Effect.succeed({ found: false, site: null })
      : relay.status.pipe(
          Effect.map((status) => {
            const target = (status.targets ?? []).find(
              (candidate) => String(candidate.tab) === String(tab),
            )
            if (target === undefined) {
              return { found: false, site: null }
            }
            return {
              found: true,
              site: siteOf(target.url) ?? null,
            }
          }),
          Effect.orElseSucceed(() => ({
            found: false,
            site: null,
          })),
        )

  const describe = (params: unknown) =>
    Effect.gen(function* () {
      const decoded = Schema.decodeUnknownOption(DescribeParamsSchema)(params)
      if (Option.isNone(decoded))
        return yield* new RelayError({ message: "Invalid describe request." })
      const args = decoded.value.arguments ?? {}
      const url = stringOf(args.url)
      if (url !== undefined && OPENING_TOOLS.has(decoded.value.name)) {
        return {
          site: siteOf(url),
          ...(decoded.value.name === "handoff" && stringOf(args.message)
            ? { handoff: stringOf(args.message) }
            : {}),
        }
      }
      if (args.tab !== undefined) {
        const lookedUp = yield* tabSite(args.tab)
        if (!lookedUp.found) {
          return {
            site: null,
            refused: `Tab ${formatTabRef(args.tab)} is not open or cannot be verified right now.`,
          }
        }
        return {
          site: lookedUp.site,
          ...(decoded.value.name === "handoff" && stringOf(args.message)
            ? { handoff: stringOf(args.message) }
            : {}),
        }
      }
      return {
        site: null,
        ...(decoded.value.name === "handoff" && stringOf(args.message)
          ? { handoff: stringOf(args.message) }
          : {}),
      }
    })

  const scopeAndVerifyCall = (
    name: string,
    args: JsonObject,
    meta: Schema.Schema.Type<typeof CallMetaSchema>,
  ): Effect.Effect<JsonObject, RelayError> =>
    Effect.gen(function* () {
      const browserId = meta.place.slice(PLACE_PREFIX.length)
      const group = groupFor(meta.rules.session)
      const { place: _place, ...rest } = args
      const opening =
        (name === "navigate" && args.tab === undefined) ||
        (name === "tabs" && args.action === "new")
      if (
        meta.rules.readOnly &&
        ((name === "tabs" && args.action === "close") ||
          (name === "navigate" && args.tab !== undefined))
      ) {
        return yield* new RelayError({
          message:
            "This browser place is read-only for this Space, so mutating existing tabs is refused.",
        })
      }
      const tabRefs: Array<string> = []
      for (const field of ["tab", "windowOf"] as const) {
        const value = rest[field]
        if (typeof value === "number" || typeof value === "string") {
          tabRefs.push(String(value))
        }
      }
      if (Array.isArray(rest.tabs)) {
        for (const item of rest.tabs) {
          if (typeof item === "number" || typeof item === "string") {
            tabRefs.push(String(item))
          }
        }
      }
      const needsTargetCheck =
        tabRefs.length > 0 ||
        (name === "tabs" && args.action === "new" && rest.id !== undefined)
      if (needsTargetCheck) {
        const status = yield* relay.status
        const targets = status.targets ?? []
        const ownedByCaller = (target: (typeof targets)[number]) =>
          target.group === group &&
          (target.browser === undefined || target.browser === browserId)
        for (const ref of tabRefs) {
          const found = targets.find((target) => String(target.tab) === ref)
          if (found === undefined || !ownedByCaller(found)) {
            return yield* new RelayError({
              message: `Tab ${ref} does not belong to this Space's browser session.`,
            })
          }
        }
        if (name === "tabs" && args.action === "new" && rest.id !== undefined) {
          const requestedId = formatTabRef(rest.id)
          const existing = targets.find(
            (target) => String(target.tab) === requestedId,
          )
          if (existing !== undefined && !ownedByCaller(existing)) {
            return yield* new RelayError({
              message: `Tab id ${requestedId} already belongs to another session.`,
            })
          }
        }
      }
      let forced: JsonObject = {
        ...rest,
        group,
        browser: browserId,
      }
      if (opening && meta.rules.allowedSites.length > 0) {
        forced = {
          ...forced,
          allowedOrigins: [...meta.rules.allowedSites],
        }
      }
      if (opening && meta.rules.readOnly) {
        forced = {
          ...forced,
          readOnly: true,
        }
      }
      return forced
    })

  const filterSessionOutput = (
    name: string,
    output: ToolOutput,
    meta: Schema.Schema.Type<typeof CallMetaSchema>,
  ): ToolOutput => {
    if (name !== "status" && name !== "tabs") return output
    const browserId = meta.place.slice(PLACE_PREFIX.length)
    const group = groupFor(meta.rules.session)
    const nextContent = output.content.map((item) => {
      if (item.type !== "text" || typeof item.text !== "string") return item
      const parsed = decodeJsonText(item.text)
      if (Option.isNone(parsed)) return item
      const decodedObject = Schema.decodeUnknownOption(Schema.JsonObject)(
        parsed.value,
      )
      if (Option.isNone(decodedObject)) return item
      let record: JsonObject = { ...decodedObject.value }
      if (Array.isArray(record.browsers)) {
        record = {
          ...record,
          browsers: record.browsers.filter(
            (entry) =>
              entry !== null &&
              typeof entry === "object" &&
              !Array.isArray(entry) &&
              entry.id === browserId,
          ),
        }
      }
      for (const listKey of ["targets", "tabs"] as const) {
        const list = record[listKey]
        if (Array.isArray(list)) {
          record = {
            ...record,
            [listKey]: list.filter(
              (entry) =>
                entry !== null &&
                typeof entry === "object" &&
                !Array.isArray(entry) &&
                entry.group === group &&
                (entry.browser === undefined || entry.browser === browserId),
            ),
          }
        }
      }
      return { ...item, text: JSON.stringify(record) }
    })
    return { ...output, content: nextContent }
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
      return yield* answer(
        id,
        scopeAndVerifyCall(
          decoded.value.name,
          decoded.value.arguments ?? {},
          meta,
        ).pipe(
          Effect.flatMap((scoped) =>
            savedInOwnFolder(decoded.value.name, scoped, meta.rules.session),
          ),
          Effect.flatMap((saved) =>
            relay.callTool(decoded.value.name, saved, key),
          ),
          Effect.map((output) =>
            filterSessionOutput(decoded.value.name, output, meta),
          ),
          Effect.flatMap((output) =>
            withFiles(decoded.value.name, output, key, meta.rules.session),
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
        { action: "close", group: groupFor(decoded.value.session) },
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
