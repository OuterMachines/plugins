import { BunRuntime } from "@effect/platform-bun"
import {
  APP_PLACE_CALL_META,
  APP_PLACE_DESCRIBE_METHOD,
  APP_PLACE_END_SESSION_METHOD,
  APP_PLACE_LIST_METHOD,
  APP_PLACE_PAIR_METHOD,
  type AppPlaceListed,
  AppPlaceRulesSchema,
} from "@outer/gate/contracts/app-place"
import { LOGIN_STAND_IN_PATTERN } from "@outer/gate/contracts/passwords"
import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import {
  Clock,
  Data,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Queue,
  Ref,
  Schema,
  Semaphore,
  Stdio,
  Stream,
} from "effect"
import { ChildProcessSpawner } from "effect/process"
import * as BunServices from "@outer/utils/bun-services"
import {
  type CommandSpec,
  escapedText,
  LookSchema,
  lookPlan,
  makesNoSessionOfItsOwn,
  methodName,
  NotUnderstood,
  type ParsedCommand,
  parseActing,
  parseHelp,
  refusalOf,
  shellWords,
  shown,
  splitsOf,
  typesInput,
} from "#rex/commands"
import {
  REX_HAND_OVER_TOOL,
  REX_LOOK_TOOL,
  REX_OLDEST_REVISION,
  REX_PLACE_ID,
  REX_TOOL,
} from "#rex/tools"

const STATUS_FRESH_FOR = Duration.seconds(1)
const BINARY_FRESH_FOR = Duration.minutes(1)
const CALL_WITHIN = Duration.minutes(10)
const OUTPUT_KEPT = 256 * 1024
const SESSION_LABEL_LENGTH = 96
const MAC_INSTALL = [
  "Library",
  "Application Support",
  "com.superlogical.rex",
  "RexServer",
  "Versions",
  "Current",
  "Rex Server.app",
  "Contents",
  "MacOS",
  "rex",
]

class RexError extends Data.TaggedError("RexError")<{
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

const DescribeParamsSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.JsonObject),
  session: Schema.optional(Schema.String),
})

const ArgsSchema = Schema.Struct({ args: Schema.Array(Schema.String) })
const HandOverSchema = Schema.Struct({
  block: Schema.optional(Schema.String),
  say: Schema.optional(Schema.String),
})

const StatusSchema = Schema.Struct({
  endpoint: Schema.String,
  api_revision: Schema.Number,
  rex_version: Schema.String,
})

const BlocksSchema = Schema.Struct({
  blocks: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        block_id: Schema.String,
        creator_name: Schema.optional(Schema.String),
      }),
    ),
  ),
})

const CreatedSchema = Schema.Struct({
  session_id: Schema.String,
  initial_windows: Schema.Array(
    Schema.Struct({ block_ids: Schema.Array(Schema.String) }),
  ),
})

const BlockInspectSchema = Schema.Struct({
  session_id: Schema.String,
  block: Schema.Struct({
    block_id: Schema.String,
    label: Schema.optional(Schema.String),
    window_id: Schema.optional(Schema.String),
  }),
})
type Inspected = Schema.Schema.Type<typeof BlockInspectSchema>
type Inspection = {
  readonly found: Inspected | undefined
  readonly why: string
}

const SessionsSchema = Schema.Struct({
  sessions: Schema.NullOr(
    Schema.Array(Schema.Struct({ session_id: Schema.String })),
  ),
})

const WindowSchema = Schema.Struct({
  session_id: Schema.String,
  label: Schema.optional(Schema.String),
})

const LabelledSchema = Schema.Struct({
  label: Schema.optional(Schema.String),
})

const InputModeSchema = Schema.Struct({
  echo: Schema.Boolean,
  canonical: Schema.Boolean,
})

const HeldSessionSchema = Schema.Struct({
  sessionId: Schema.String,
  label: Schema.String,
})
const HeldSessionsSchema = Schema.Record(Schema.String, HeldSessionSchema)
type HeldSession = Schema.Schema.Type<typeof HeldSessionSchema>

type Status =
  | { readonly kind: "absent" }
  | { readonly kind: "down"; readonly detail: string }
  | { readonly kind: "outside"; readonly detail: string }
  | {
      readonly kind: "up"
      readonly binary: string
      readonly endpoint: string
      readonly rexVersion: string
    }

type Up = Extract<Status, { readonly kind: "up" }>

type Own = {
  readonly sessionId: string
  readonly anchor: string
  readonly label: string
  readonly made: boolean
}

type Ran = {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

type Target = {
  readonly block: string | undefined
  readonly session: string | undefined
  readonly window: string | undefined
}

const STAND_IN = new RegExp(LOGIN_STAND_IN_PATTERN.source, "u")

const NO_LOGINS = `Rex never takes a saved login or a stand-in such as {{password}}: a secret in a terminal is typed by the person, after ${REX_HAND_OVER_TOOL} hands it to them. Nothing ran and nothing was typed.`

const holdsStandIn = (given: Readonly<Record<string, Schema.Json>>) =>
  STAND_IN.test(JSON.stringify(given))

const argumentsOf = (argv: ReadonlyArray<string>) => {
  const one = (flag: string) =>
    argv.flatMap((value, index) => (argv[index - 1] === flag ? [value] : []))[0]
  const folder = one("--folder")
  const computer = one("--computer")
  return folder === undefined || computer === undefined
    ? Effect.fail(
        new RexError({
          message: "The Rex place server needs --folder and --computer.",
        }),
      )
    : Effect.succeed({ folder, computer })
}

const jsonObject = Schema.decodeUnknownSync(Schema.JsonObject)

const textResult = (text: string, isError = false): JsonObject => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
})

const MAX_CAPTURED_STREAM_BYTES = OUTPUT_KEPT * 4
const MAX_SPECS_CACHE_ENTRIES = 256

const trimLeadingUtf8Continuations = (bytes: Uint8Array): Uint8Array => {
  let start = 0
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1
  return start === 0 ? bytes : bytes.subarray(start)
}

type TailBuffer = {
  chunks: Array<Uint8Array>
  keptBytes: number
  totalBytes: number
}

const collectBoundedTail = <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  maxBytes: number,
) =>
  Stream.runFold(
    stream,
    (): TailBuffer => ({
      chunks: [],
      keptBytes: 0,
      totalBytes: 0,
    }),
    (acc, chunk) => {
      acc.totalBytes += chunk.byteLength
      if (chunk.byteLength >= maxBytes) {
        const tail = chunk.slice(chunk.byteLength - maxBytes)
        acc.chunks = [tail]
        acc.keptBytes = tail.byteLength
        return acc
      }
      acc.chunks.push(chunk)
      acc.keptBytes += chunk.byteLength
      while (acc.keptBytes > maxBytes && acc.chunks.length > 0) {
        const first = acc.chunks[0]!
        const overflow = acc.keptBytes - maxBytes
        if (first.byteLength <= overflow) {
          acc.chunks.shift()
          acc.keptBytes -= first.byteLength
        } else {
          acc.chunks[0] = first.subarray(overflow)
          acc.keptBytes -= overflow
        }
      }
      return acc
    },
  ).pipe(
    Effect.map(({ chunks, keptBytes, totalBytes }) => {
      const joined = new Uint8Array(keptBytes)
      let offset = 0
      for (const chunk of chunks) {
        joined.set(chunk, offset)
        offset += chunk.byteLength
      }
      const valid =
        totalBytes > keptBytes ? trimLeadingUtf8Continuations(joined) : joined
      return new TextDecoder().decode(valid)
    }),
  )

const keptEnd = (text: string) => {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= OUTPUT_KEPT) return text
  const kept = new TextDecoder().decode(
    trimLeadingUtf8Continuations(bytes.slice(bytes.length - OUTPUT_KEPT)),
  )
  return `[The first ${String(bytes.length - OUTPUT_KEPT)} bytes are left out; ${String(OUTPUT_KEPT)} remain. Read less, such as with trim and a narrower target.]\n${kept}`
}

const sessionLabelOf = (label: string | undefined, session: string) => {
  const named = `Outer: ${label ?? session}`
  return named.length > SESSION_LABEL_LENGTH
    ? `${named.slice(0, SESSION_LABEL_LENGTH - 3)}...`
    : named
}

const capitalized = (text: string) =>
  `${text.charAt(0).toUpperCase()}${text.slice(1)}`

const why = (ran: Ran) =>
  ran.stderr.trim() || ran.stdout.trim() || `exit ${String(ran.exitCode)}`

const SessionIdSchema = Schema.Struct({ session_id: Schema.String })
const decodeStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(StatusSchema),
)
const decodeBlocks = Schema.decodeUnknownOption(
  Schema.fromJsonString(BlocksSchema),
)
const decodeCreated = Schema.decodeUnknownOption(
  Schema.fromJsonString(CreatedSchema),
)
const decodeBlockInspect = Schema.decodeUnknownOption(
  Schema.fromJsonString(BlockInspectSchema),
)
const decodeSessions = Schema.decodeUnknownOption(
  Schema.fromJsonString(SessionsSchema),
)
const decodeWindow = Schema.decodeUnknownOption(
  Schema.fromJsonString(WindowSchema),
)
const decodeLabelled = Schema.decodeUnknownOption(
  Schema.fromJsonString(LabelledSchema),
)
const decodeInputMode = Schema.decodeUnknownOption(
  Schema.fromJsonString(InputModeSchema),
)
const decodeHeldSessions = Schema.decodeUnknownOption(
  Schema.fromJsonString(HeldSessionsSchema),
)
const decodeSessionId = Schema.decodeUnknownOption(
  Schema.fromJsonString(SessionIdSchema),
)
const decodeArgs = Schema.decodeUnknownOption(ArgsSchema)
const decodeLook = Schema.decodeUnknownOption(LookSchema)
const decodeHandOver = Schema.decodeUnknownOption(HandOverSchema)

const program = Effect.gen(function* () {
  const options = yield* argumentsOf(process.argv.slice(2))
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  yield* fs.makeDirectory(options.folder, { recursive: true, mode: 0o700 })
  const sessionsFile = path.join(options.folder, "sessions.json")
  const placeName = `Rex on ${options.computer}`
  const home = process.env.HOME ?? options.folder

  const environmentOf = (extra: Readonly<Record<string, string>>) => ({
    PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: home,
    LANG: "C.UTF-8",
    ...(process.env.XDG_RUNTIME_DIR === undefined
      ? {}
      : { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
    ...extra,
  })

  const run = (
    binary: string,
    args: ReadonlyArray<string>,
    extra: Readonly<Record<string, string>>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const environmentProjection = yield* makeExplicitProcessEnvironment({
          purpose: "the Rex place server's rex",
          environment: environmentOf(extra),
        })
        const handle = yield* spawnProjectedCommand(
          makeProjectedCommand(binary, ["--autostart=false", ...args], {
            environmentProjection,
            stdin: "ignore",
            cwd: home,
          }),
        )
        const [stdout, stderr] = yield* Effect.all(
          [
            collectBoundedTail(handle.stdout, MAX_CAPTURED_STREAM_BYTES),
            collectBoundedTail(handle.stderr, MAX_CAPTURED_STREAM_BYTES),
          ],
          { concurrency: "unbounded" },
        )
        const exitCode = yield* handle.exitCode
        return { stdout, stderr, exitCode: Number(exitCode) } satisfies Ran
      }),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError(
        (cause) =>
          new RexError({
            message: `rex could not run on ${options.computer}: ${cause.message}`,
          }),
      ),
    )

  const executable = (candidate: string) =>
    fs.stat(candidate).pipe(
      Effect.map((info) => info.type === "File" && (info.mode & 0o111) !== 0),
      Effect.orElseSucceed(() => false),
    )

  const isRex = (candidate: string) =>
    run(candidate, ["version"], {}).pipe(
      Effect.map(
        (ran) =>
          ran.exitCode === 0 &&
          /^rex \S+$/mu.test(ran.stdout) &&
          /^api: revision \d+/mu.test(ran.stdout),
      ),
      Effect.timeoutOrElse({
        duration: Duration.seconds(5),
        orElse: () => Effect.succeed(false),
      }),
      Effect.orElseSucceed(() => false),
    )

  const readRex = Effect.gen(function* () {
    const candidates = [
      ...(process.env.PATH ?? "")
        .split(":")
        .filter((folder) => folder.length > 0)
        .map((folder) => path.join(folder, "rex")),
      ...(process.platform === "darwin"
        ? [path.join(home, ...MAC_INSTALL)]
        : []),
    ]
    for (const candidate of candidates)
      if ((yield* executable(candidate)) && (yield* isRex(candidate)))
        return Option.some(candidate)
    return Option.none<string>()
  })

  const binaryHeld = yield* Ref.make<{
    readonly at: number
    readonly binary: Option.Option<string>
  } | null>(null)
  const findRex = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const kept = yield* Ref.get(binaryHeld)
    if (kept !== null && now - kept.at < Duration.toMillis(BINARY_FRESH_FOR))
      return kept.binary
    const binary = yield* readRex
    yield* Ref.set(binaryHeld, { at: now, binary })
    return binary
  })

  const readStatus = Effect.gen(function* () {
    const binary = yield* findRex
    if (Option.isNone(binary)) return { kind: "absent" } satisfies Status
    const ran = yield* run(
      binary.value,
      ["--timeout", "3s", "server", "status", "--json"],
      {},
    ).pipe(
      Effect.orElseSucceed(
        (): Ran => ({ stdout: "", stderr: "", exitCode: -1 }),
      ),
    )
    const status = decodeStatus(ran.stdout)
    if (ran.exitCode !== 0 || Option.isNone(status))
      return {
        kind: "down",
        detail: `Rex's server is not running on ${options.computer}, so nothing can run there. Outer never starts it: the person opens Rex, or runs rex server start.`,
      } satisfies Status
    const revision = status.value.api_revision
    if (revision < REX_OLDEST_REVISION)
      return {
        kind: "outside",
        detail: `Rex on ${options.computer} is ${status.value.rex_version}, API revision ${String(revision)}, older than the revision ${String(REX_OLDEST_REVISION)} this Outer works with. Update Rex on ${options.computer} to use it from Outer.`,
      } satisfies Status
    return {
      kind: "up",
      binary: binary.value,
      endpoint: status.value.endpoint,
      rexVersion: status.value.rex_version,
    } satisfies Status
  })

  const statusHeld = yield* Ref.make<{
    readonly at: number
    readonly status: Status
  } | null>(null)
  const currentStatus = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const held = yield* Ref.get(statusHeld)
    if (held !== null && now - held.at < Duration.toMillis(STATUS_FRESH_FOR))
      return held.status
    const status = yield* readStatus
    yield* Ref.set(statusHeld, { at: now, status })
    return status
  })

  const rexAt = (
    up: Up,
    args: ReadonlyArray<string>,
    anchor: string | undefined,
  ) =>
    run(up.binary, args, {
      REX_SERVER: up.endpoint,
      ...(anchor === undefined ? {} : { REX_BLOCK: anchor }),
    })

  const specs = new Map<string, CommandSpec>()
  let specsVersion = ""
  const specOf = (up: Up) => (words: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const versionKey = `${up.binary}\u0000${up.rexVersion}`
      if (specsVersion !== versionKey) {
        specs.clear()
        specsVersion = versionKey
      }
      const key = `${versionKey}\u0000${words.join(" ")}`
      const kept = specs.get(key)
      if (kept !== undefined) return kept
      const ran = yield* run(up.binary, [...words, "--help"], {}).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(5),
          orElse: () =>
            Effect.succeed({ stdout: "", stderr: "", exitCode: -1 }),
        }),
      )
      if (ran.exitCode !== 0) return undefined
      const spec = parseHelp(ran.stdout)
      if (specs.size >= MAX_SPECS_CACHE_ENTRIES) {
        const oldest = specs.keys().next().value
        if (oldest !== undefined) specs.delete(oldest)
      }
      specs.set(key, spec)
      return spec
    })

  const readHeld = fs.readFileString(sessionsFile).pipe(
    Effect.map((text) =>
      Option.getOrElse(
        decodeHeldSessions(text),
        (): Record<string, HeldSession> => ({}),
      ),
    ),
    Effect.orElseSucceed((): Record<string, HeldSession> => ({})),
  )
  const held = yield* Ref.make(yield* readHeld)
  const keepHeld = (next: Record<string, HeldSession>) =>
    Ref.set(held, next).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const tmp = `${sessionsFile}.tmp.${String(process.pid)}.${String(Date.now())}`
          yield* fs.writeFileString(tmp, JSON.stringify(next))
          yield* fs.rename(tmp, sessionsFile)
        }).pipe(Effect.ignore),
      ),
    )
  const ownLock = yield* Semaphore.make(1)

  const ownSession = (
    up: Up,
    session: string,
    label: string | undefined,
    create: boolean,
  ) =>
    ownLock.withPermits(1)(
      Effect.gen(function* () {
        const all = yield* Ref.get(held)
        const known = all[session]
        if (known !== undefined) {
          const listed = yield* rexAt(
            up,
            ["block", "ls", `--session=${known.sessionId}`, "--json"],
            undefined,
          )
          const blocks = decodeBlocks(listed.stdout)
          const anchor = Option.isSome(blocks)
            ? (blocks.value.blocks ?? []).find(
                (block) =>
                  block.creator_name === undefined ||
                  block.creator_name === "com.superlogical.terminal",
              )?.block_id
            : undefined
          if (listed.exitCode === 0 && anchor !== undefined)
            return Option.some<Own>({
              sessionId: known.sessionId,
              anchor,
              label: known.label,
              made: false,
            })
          const { [session]: _gone, ...rest } = all
          yield* keepHeld(rest)
        }
        if (!create) return Option.none<Own>()
        const sessionLabel = sessionLabelOf(label, session)
        const made = yield* rexAt(
          up,
          ["new", sessionLabel, "--window=Terminal", "--json"],
          undefined,
        )
        const created = decodeCreated(made.stdout)
        const anchor = Option.isSome(created)
          ? created.value.initial_windows[0]?.block_ids[0]
          : undefined
        if (
          made.exitCode !== 0 ||
          Option.isNone(created) ||
          anchor === undefined
        )
          return yield* new RexError({
            message: `Rex on ${options.computer} could not make this Task's session: ${why(made)}`,
          })
        yield* keepHeld({
          ...(yield* Ref.get(held)),
          [session]: {
            sessionId: created.value.session_id,
            label: sessionLabel,
          },
        })
        return Option.some<Own>({
          sessionId: created.value.session_id,
          anchor,
          label: sessionLabel,
          made: true,
        })
      }),
    )

  const anchorOf = (own: Option.Option<Own>) =>
    Option.isSome(own) ? own.value.anchor : undefined

  const inspectBlock = (up: Up, own: Option.Option<Own>, target: Target) =>
    inspectIn(up, own, target).pipe(
      Effect.flatMap((inspected) =>
        inspected.found !== undefined ||
        target.block === undefined ||
        target.session !== undefined
          ? Effect.succeed(inspected)
          : holderOf(up, own, target.block).pipe(
              Effect.map((held) => held ?? inspected),
            ),
      ),
    )

  const holderOf = (up: Up, own: Option.Option<Own>, block: string) =>
    Effect.gen(function* () {
      const listed = yield* rexAt(up, ["ls", "--json"], undefined)
      const sessions = Option.getOrElse(decodeSessions(listed.stdout), () => ({
        sessions: [],
      })).sessions
      for (const session of (sessions ?? []).slice(0, 64)) {
        const found = yield* inspectIn(up, own, {
          block,
          session: session.session_id,
          window: undefined,
        })
        if (found.found !== undefined) return found
      }
      return undefined
    }).pipe(Effect.orElseSucceed(() => undefined))

  const inspectIn = (up: Up, own: Option.Option<Own>, target: Target) =>
    Option.isNone(own) && target.session === undefined
      ? Effect.succeed<Inspection>({
          found: undefined,
          why: "this Task has no Rex session yet",
        })
      : rexAt(
          up,
          [
            "block",
            "inspect",
            ...(target.session === undefined
              ? []
              : [`--session=${target.session}`]),
            ...(target.window === undefined
              ? []
              : [`--window=${target.window}`]),
            "--json",
            ...(target.block === undefined ? [] : ["--", target.block]),
          ],
          anchorOf(own),
        ).pipe(
          Effect.map((ran) => {
            const found =
              ran.exitCode === 0
                ? decodeBlockInspect(ran.stdout)
                : Option.none()
            return Option.isSome(found)
              ? { found: found.value, why: "" }
              : { found: undefined, why: why(ran) }
          }),
          Effect.orElseSucceed(
            (): Inspection => ({
              found: undefined,
              why: "rex could not run",
            }),
          ),
        )

  const labelOf = (up: Up, args: ReadonlyArray<string>) =>
    rexAt(up, args, undefined).pipe(
      Effect.map((ran) =>
        ran.exitCode === 0
          ? Option.flatMap(decodeLabelled(ran.stdout), (found) =>
              Option.fromNullishOr(found.label),
            )
          : Option.none(),
      ),
      Effect.orElseSucceed(() => Option.none<string>()),
    )

  const sessionWords = (up: Up, own: Option.Option<Own>, sessionId: string) =>
    Effect.gen(function* () {
      if (Option.isSome(own) && own.value.sessionId === sessionId)
        return "this Task's Rex session"
      const label = yield* labelOf(up, [
        "session",
        "inspect",
        "--json",
        "--",
        sessionId,
      ])
      return `the person's Rex session ${shown(Option.getOrElse(label, () => sessionId))}`
    })

  const noTarget = (target: Target) =>
    target.block === undefined &&
    target.session === undefined &&
    target.window === undefined

  const foundWords = (up: Up, own: Option.Option<Own>, found: Inspected) =>
    Effect.gen(function* () {
      const block = found.block
      const whose = yield* sessionWords(up, own, found.session_id)
      const paneLabel = block.label?.trim() ?? ""
      if (paneLabel.length > 0 && paneLabel !== "shell")
        return `the ${shown(paneLabel)} pane of ${whose}`
      const windowLabel =
        block.window_id === undefined
          ? Option.none<string>()
          : yield* labelOf(up, [
              "window",
              "inspect",
              `--session=${found.session_id}`,
              "--json",
              "--",
              block.window_id,
            ])
      return Option.isSome(windowLabel) &&
        !/^Window [0-9a-f]+$/u.test(windowLabel.value)
        ? `the ${shown(windowLabel.value)} tab of ${whose}`
        : `a terminal of ${whose}`
    })

  const unfound = (kind: string, named: string, why: string) =>
    `the ${kind} ${shown(named)}, which Rex could not find (${shown(why)})`

  const blockWords = (up: Up, own: Option.Option<Own>, target: Target) =>
    Effect.gen(function* () {
      if (Option.isNone(own) && noTarget(target))
        return "the first terminal of this Task's Rex session, which this call makes"
      const inspected = yield* inspectBlock(up, own, target)
      if (inspected.found === undefined)
        return unfound(
          "terminal",
          target.block ?? target.window ?? target.session ?? "Rex would pick",
          inspected.why,
        )
      return yield* foundWords(up, own, inspected.found)
    })

  const resolvedSession = (
    up: Up,
    own: Option.Option<Own>,
    named: string | undefined,
  ) =>
    named === undefined
      ? Effect.succeed("this Task's Rex session")
      : rexAt(
          up,
          ["session", "inspect", "--json", "--", named],
          undefined,
        ).pipe(
          Effect.flatMap((ran) => {
            const id =
              ran.exitCode === 0 ? decodeSessionId(ran.stdout) : Option.none()
            return Option.isSome(id)
              ? sessionWords(up, own, id.value.session_id)
              : Effect.succeed(unfound("Rex session", named, why(ran)))
          }),
          Effect.orElseSucceed(() =>
            unfound("Rex session", named, "rex could not run"),
          ),
        )

  const windowWords = (
    up: Up,
    own: Option.Option<Own>,
    window: string,
    session: string | undefined,
  ) =>
    Option.isNone(own) && session === undefined
      ? Effect.succeed(
          unfound("tab", window, "this Task has no Rex session yet"),
        )
      : rexAt(
          up,
          [
            "window",
            "inspect",
            ...(session === undefined ? [] : [`--session=${session}`]),
            "--json",
            "--",
            window,
          ],
          anchorOf(own),
        ).pipe(
          Effect.flatMap((ran) => {
            const found =
              ran.exitCode === 0 ? decodeWindow(ran.stdout) : Option.none()
            if (Option.isNone(found))
              return Effect.succeed(unfound("tab", window, why(ran)))
            const label = found.value.label ?? window
            return sessionWords(up, own, found.value.session_id).pipe(
              Effect.map((whose) => `the ${shown(label)} tab of ${whose}`),
            )
          }),
          Effect.orElseSucceed(() =>
            unfound("tab", window, "rex could not run"),
          ),
        )

  const placeWords = (up: Up, own: Option.Option<Own>, target: Target) =>
    target.block !== undefined
      ? blockWords(up, own, target)
      : target.window !== undefined
        ? windowWords(up, own, target.window, target.session)
        : resolvedSession(up, own, target.session)

  const focusWords = (
    up: Up,
    own: Option.Option<Own>,
    target: Target,
    word: string | undefined,
  ) =>
    Effect.gen(function* () {
      if (word === undefined) return yield* blockWords(up, own, target)
      if (["left", "right", "up", "down", "next", "prev"].includes(word))
        return `the next block ${word} in ${yield* placeWords(up, own, { ...target, block: undefined })}`
      const inspected = yield* inspectBlock(up, own, { ...target, block: word })
      if (inspected.found !== undefined)
        return yield* foundWords(up, own, inspected.found)
      return yield* windowWords(up, own, word, target.session)
    })

  const targetOf = (parsed: ParsedCommand): Target => ({
    block: parsed.flags.get("block"),
    session: parsed.flags.get("session"),
    window: parsed.flags.get("window"),
  })

  const programOf = (parsed: ParsedCommand) =>
    parsed.program === undefined || parsed.program.length === 0
      ? undefined
      : shown(shellWords(parsed.program))

  const wordsOf = (up: Up, own: Option.Option<Own>, parsed: ParsedCommand) =>
    Effect.gen(function* () {
      const command = parsed.path.join(" ")
      const target = targetOf(parsed)
      const program = programOf(parsed)
      const given = parsed.positionals
      const block = (named: string | undefined) =>
        blockWords(up, own, { ...target, block: named ?? target.block })
      if (parsed.help) return `Read Rex's help for rex ${shown(command)}`
      if (command === "send" || command === "block send")
        return `Type ${shown(given.join(" "))} into ${yield* block(undefined)}`
      if (command === "send-key" || command === "block send-key")
        return `Press ${shown(given.join(" "))} in ${yield* block(undefined)}`
      if (command === "run") {
        const splits = splitsOf(parsed)
        const kind = splits ? "pane" : "tab"
        const label = parsed.flags.get("label")
        const named = label === undefined ? "" : ` labelled ${shown(label)}`
        const where = splits
          ? `${parsed.flags.get("split") ?? ""} of ${yield* block(undefined)}`
          : target.block === undefined
            ? `in ${yield* placeWords(up, own, target)}`
            : `in the Rex session holding ${yield* block(undefined)}`
        return `Open a new ${kind}${named} ${where} running ${program ?? "nothing (rex run needs a command after --)"}`
      }
      if (command === "window new")
        return `Open a tab ${shown(given[0] ?? "")} in ${yield* resolvedSession(up, own, target.session)} running ${program ?? "a shell"}`
      if (command === "split")
        return `Split ${yield* block(undefined)} and run ${program ?? "a shell"} beside it`
      if (command === "new" || command === "session new")
        return `Make a new Rex session ${shown(given[0] ?? "")} for the person, running ${program ?? "a shell"}; it is theirs, not this Task's`
      if (command === "kill" || command === "session kill") {
        const words = yield* Effect.forEach(given, (named) =>
          resolvedSession(up, own, named),
        )
        return `Close ${words.join(" and ")} and end every program in ${words.length === 1 ? "it" : "them"}`
      }
      if (command === "block close")
        return `Close ${(yield* Effect.forEach(
          given.length === 0 ? [undefined] : given,
          block,
        )).join(" and ")} and end what runs there`
      if (command === "window close")
        return `Close ${(yield* Effect.forEach(given, (window) =>
          windowWords(up, own, window, target.session),
        )).join(
          " and ",
        )} and every pane in ${given.length === 1 ? "it" : "them"}`
      if (command === "block rename")
        return `Rename ${yield* block(given.length > 1 ? given[0] : undefined)} to ${shown(given.at(-1) ?? "")}`
      if (command === "session rename")
        return `Rename ${yield* resolvedSession(up, own, given.length > 1 ? given[0] : target.session)} to ${shown(given.at(-1) ?? "")}`
      if (command === "window rename")
        return `Rename ${
          given.length > 1
            ? yield* windowWords(up, own, given[0] ?? "", target.session)
            : `the tab of ${yield* block(undefined)}`
        } to ${shown(given.at(-1) ?? "")}`
      if (command === "zoom" || command === "block zoom")
        return `Zoom ${yield* block(given[0])}${parsed.flags.get("off") === "true" ? " back to its layout" : ""}`
      if (command === "move" || command === "block move") {
        const [moved, direction, anchor] =
          given.length > 2 ? given : [undefined, ...given]
        return `Move ${yield* block(moved)} ${shown(direction ?? "")} of ${yield* block(anchor)}`
      }
      if (command === "swap" || command === "block swap")
        return `Swap ${yield* block(given[0])} with ${yield* block(given[1])}`
      if (command === "focus" || command === "block focus")
        return `Focus ${yield* focusWords(up, own, target, given[0])}`
      if (command === "window focus")
        return `Focus ${given[0] === undefined ? "the tab" : yield* windowWords(up, own, given[0], target.session)}`
      if (command === "block call")
        return `Call ${shown(methodName(given[0] ?? ""))}${given.length > 1 ? ` with ${shown(given.slice(1).join(" "))}` : ""} on ${yield* block(undefined)}`
      if (command === "api call")
        return `Call Rex's ${shown(given[0] ?? "")}${given.length > 1 ? ` with ${shown(given.slice(1).join(" "))}` : ""}${target.session === undefined ? "" : ` in ${yield* resolvedSession(up, own, target.session)}`}`
      return `Run rex ${shown(command || (parsed.args[0] ?? ""))}${given.length > 0 ? ` with ${shown(given.join(" "))}` : ""} in ${yield* placeWords(up, own, target)}`
    })

  const actionOf = (up: Up, own: Option.Option<Own>, parsed: ParsedCommand) =>
    wordsOf(up, own, parsed).pipe(Effect.map(escapedText))

  const secretRefusal = (
    up: Up,
    own: Option.Option<Own>,
    parsed: ParsedCommand,
  ) =>
    Effect.gen(function* () {
      if (!typesInput(parsed)) return undefined
      const target = targetOf(parsed)
      if (Option.isNone(own) && noTarget(target)) return undefined
      const inspected = yield* inspectBlock(up, own, target)
      if (inspected.found === undefined)
        return `Outer could not find the terminal this would type into (${inspected.why}), so it could not check that the terminal is not reading a password, and nothing was typed.`
      const found = inspected.found
      const words = yield* foundWords(up, own, found)
      const mode = yield* rexAt(
        up,
        [
          "block",
          "call",
          `--session=${found.session_id}`,
          `--block=${found.block.block_id}`,
          "--",
          "input_mode",
        ],
        undefined,
      ).pipe(
        Effect.map((ran) => {
          const read =
            ran.exitCode === 0 ? decodeInputMode(ran.stdout) : Option.none()
          return Option.isSome(read)
            ? { mode: read.value, why: "" }
            : { mode: undefined, why: why(ran) }
        }),
        Effect.orElseSucceed(() => ({
          mode: undefined,
          why: "rex could not run",
        })),
      )
      if (mode.mode === undefined)
        return `Outer could not read whether ${words} shows what is typed into it (${mode.why}), so nothing was typed.`
      if (mode.mode.echo || !mode.mode.canonical) return undefined
      return `${capitalized(words)} is not showing what is typed into it, as a program does while it reads a password, so nothing was typed. Never type a password or any other secret: call ${REX_HAND_OVER_TOOL} with this terminal so the person types it, then read the terminal again.`
    })

  const understood = (up: Up, args: ReadonlyArray<string>) =>
    parseActing(args, specOf(up)).pipe(
      Effect.map((parsed) => ({ parsed, refused: refusalOf(parsed) })),
      Effect.catchTag("NotUnderstood", (failure: NotUnderstood) =>
        Effect.succeed({ parsed: undefined, refused: failure.message }),
      ),
    )

  const notUp = (status: Status) =>
    status.kind === "absent"
      ? `Rex is not installed on ${options.computer}, so nothing ran.`
      : status.kind === "up"
        ? undefined
        : status.detail

  const handOver = (up: Up, own: Option.Option<Own>, given: JsonObject) =>
    Effect.gen(function* () {
      const handed = Option.getOrElse(decodeHandOver(given), () => ({
        block: undefined,
        say: undefined,
      }))
      const block =
        handed.block !== undefined && handed.block.trim().length > 0
          ? handed.block
          : undefined
      if (block === undefined && Option.isNone(own))
        return {
          site: null,
          refused: `This Task has no Rex session yet, so there is no terminal of its own to hand over. Name the terminal with block. Nothing was handed over.`,
        }
      const inspected = yield* inspectBlock(up, own, {
        block,
        session: undefined,
        window: undefined,
      })
      if (inspected.found === undefined)
        return {
          site: null,
          refused: `Outer could not find the terminal ${shown(block ?? "of this Task")} in Rex (${shown(inspected.why)}), so nothing was handed over.`,
        }
      const say =
        handed.say !== undefined && handed.say.trim().length > 0
          ? shown(handed.say.trim().replace(/[.\s]+$/u, ""))
          : "Type what it asks for"
      return {
        site: null,
        handoff: escapedText(
          `${say} in ${yield* foundWords(up, own, inspected.found)}`,
        ),
      }
    })

  const describe = (params: unknown) =>
    Effect.gen(function* () {
      const decoded = Schema.decodeUnknownOption(DescribeParamsSchema)(params)
      if (Option.isNone(decoded))
        return yield* new RexError({ message: "Invalid description request." })
      const { name, arguments: given, session } = decoded.value
      if (holdsStandIn(given ?? {})) return { site: null, refused: NO_LOGINS }
      const status = yield* currentStatus
      const down = notUp(status)
      if (down !== undefined || status.kind !== "up")
        return { site: null, refused: down ?? "Rex is not running." }
      if (session === undefined)
        return {
          site: null,
          refused: "Outer named no Task session for this call, so nothing ran.",
        }
      const own = yield* ownSession(status, session, undefined, false)
      if (name === REX_HAND_OVER_TOOL)
        return yield* handOver(status, own, given ?? {})
      if (name !== REX_TOOL) return { site: null }
      const args = decodeArgs(given ?? {})
      if (Option.isNone(args))
        return {
          site: null,
          refused: `${REX_TOOL} takes the rex command's arguments as args, a list of words. Nothing ran.`,
        }
      const runs = `rex ${shellWords(args.value.args)}`
      const read = yield* understood(status, args.value.args)
      if (read.parsed === undefined || read.refused !== undefined)
        return { site: null, runs, refused: read.refused ?? "Nothing ran." }
      const secret = yield* secretRefusal(status, own, read.parsed)
      return {
        site: null,
        action: yield* actionOf(status, own, read.parsed),
        runs,
        ...(secret === undefined ? {} : { refused: secret }),
      }
    })

  const answered = (ran: Ran, notes: ReadonlyArray<string>) => {
    const text = [
      ...notes,
      keptEnd(ran.stdout.trimEnd()),
      keptEnd(ran.stderr.trim()),
      ran.exitCode === 0 ? "" : `rex exited ${String(ran.exitCode)}.`,
    ]
      .filter((part) => part.length > 0)
      .join("\n")
    return textResult(
      text.length === 0 ? "(no output)" : text,
      ran.exitCode !== 0,
    )
  }

  const look = (up: Up, given: JsonObject, session: string) =>
    Effect.gen(function* () {
      const decoded = decodeLook(given)
      if (Option.isNone(decoded))
        return textResult(
          `${REX_LOOK_TOOL} takes op, one of the looks it lists, with only the fields that op takes; it runs nothing else. To act, call ${REX_TOOL}. Nothing ran.`,
          true,
        )
      const planned = lookPlan(decoded.value)
      if (typeof planned === "string")
        return textResult(`${planned} Nothing ran.`, true)
      if (planned.helpPath !== undefined) {
        let spec = yield* specOf(up)([])
        const walked: Array<string> = []
        for (const word of planned.helpPath) {
          if (spec?.subcommands.has(word) !== true)
            return textResult(
              `rex has no command ${[...walked, word].join(" ")}; ask help for one Rex lists. Nothing ran.`,
              true,
            )
          walked.push(word)
          spec = yield* specOf(up)(walked)
        }
      }
      const own = yield* ownSession(up, session, undefined, false)
      if (Option.isNone(own) && planned.ownSession)
        return textResult(
          `This Task has no Rex session yet, so there is nothing of its own to look at. ${REX_TOOL} makes it with the Task's first command, such as ["run", "--label", "Tests", "--", "npm", "test"]. To look at one of the person's sessions, give session.`,
          true,
        )
      return answered(yield* rexAt(up, planned.argv, anchorOf(own)), [])
    })

  const act = (
    up: Up,
    given: JsonObject,
    session: string,
    label: string | undefined,
  ) =>
    Effect.gen(function* () {
      const args = decodeArgs(given)
      if (Option.isNone(args))
        return textResult(
          `${REX_TOOL} takes the rex command's arguments as args, a list of words, such as ["send", "-b", "Tests", "--", "npm test"]. Nothing ran.`,
          true,
        )
      const read = yield* understood(up, args.value.args)
      if (read.parsed === undefined || read.refused !== undefined)
        return textResult(read.refused ?? "Nothing ran.", true)
      const parsed = read.parsed
      const own = yield* ownSession(
        up,
        session,
        label,
        !makesNoSessionOfItsOwn(parsed),
      )
      const secret = yield* secretRefusal(up, own, parsed)
      if (secret !== undefined) return textResult(secret, true)
      return answered(
        yield* rexAt(up, args.value.args, anchorOf(own)),
        Option.isSome(own) && own.value.made
          ? [
              `This Task's Rex session is "${own.value.label}" (${own.value.sessionId}); commands act in it unless they name another session.`,
            ]
          : [],
      )
    })

  const toolCall = (
    name: string,
    given: JsonObject,
    session: string,
    label: string | undefined,
  ): Effect.Effect<JsonObject, RexError> =>
    Effect.gen(function* () {
      if (holdsStandIn(given)) return textResult(NO_LOGINS, true)
      const status = yield* currentStatus
      const down = notUp(status)
      if (down !== undefined || status.kind !== "up")
        return textResult(down ?? "Rex is not running.", true)
      if (name === REX_LOOK_TOOL) return yield* look(status, given, session)
      if (name === REX_TOOL) return yield* act(status, given, session, label)
      if (name === REX_HAND_OVER_TOOL)
        return textResult(
          `${REX_HAND_OVER_TOOL} hands the terminal to the person through a card; it runs nothing itself.`,
          true,
        )
      return textResult(`Rex has no tool called ${name}.`, true)
    })

  const list = currentStatus.pipe(
    Effect.map((status) => ({
      places:
        status.kind === "absent"
          ? []
          : [
              {
                placeId: REX_PLACE_ID,
                name: placeName,
                state: status.kind === "up" ? "running" : "asleep",
                detail:
                  status.kind === "up"
                    ? `Rex's server is running on ${options.computer}. Each Task works in a Rex session of its own, which stays after the Task for the person to close.`
                    : status.detail,
              } satisfies AppPlaceListed,
            ],
    })),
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
  const answer = <A>(id: JsonRpcId, effect: Effect.Effect<A, RexError>) =>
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
            "Rex's tools run only through a Task that names its Rex place.",
            true,
          ),
        })
      if (meta.place !== REX_PLACE_ID)
        return send({
          id,
          result: textResult(
            `${meta.place} is not a Rex place on ${options.computer}.`,
            true,
          ),
        })
      const { place: _place, ...args } = decoded.value.arguments ?? {}
      return yield* answer(
        id,
        toolCall(
          decoded.value.name,
          jsonObject(args),
          meta.rules.session,
          meta.rules.label,
        ).pipe(
          Effect.timeoutOrElse({
            duration: CALL_WITHIN,
            orElse: () =>
              Effect.succeed(
                textResult(
                  `rex did not finish within ${Duration.format(CALL_WITHIN)}, so it was stopped. Limit a wait with --for.`,
                  true,
                ),
              ),
          }),
        ),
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
              ? answer(id, describe(message.params))
              : message.method === APP_PLACE_END_SESSION_METHOD
                ? answer(id, Effect.succeed({}))
                : message.method === APP_PLACE_PAIR_METHOD
                  ? answer(
                      id,
                      Effect.fail(
                        new RexError({
                          message:
                            "Rex needs no pairing: the Rex server on this computer is its place.",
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
                                  name: "outer-rex",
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
