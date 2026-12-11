import {
  type CursorTurnMark,
  type CursorTurnMarks,
  makeCursorAgentHost,
} from "#cursor/cursor-agent-host"
import {
  type CursorHostEvent,
  decodeCursorHostCommand,
  encodeCursorHostEvent,
} from "#cursor/cursor-host-protocol"
import type * as CursorSdk from "@cursor/sdk"
import type * as CursorSqliteStore from "@cursor/sdk/sqlite"
import { BunFileSystem, BunPath } from "@effect/platform-bun"
import {
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
} from "effect"

export const CURSOR_AGENT_HOST_ENVIRONMENT = "OUTER_CURSOR_AGENT_HOST"
export const CURSOR_SDK_MODULE_ENVIRONMENT = "OUTER_CURSOR_SDK_MODULE"
export const cursorAgentHostModuleUrl = import.meta.url

const CURSOR_SDK_SHARED_MODULES = {
  zod: () => import("cursor-sdk-zod"),
  "zod/v3": () => import("cursor-sdk-zod/v3"),
  "zod/v4": () => import("cursor-sdk-zod/v4"),
  "zod/v4-mini": () => import("cursor-sdk-zod/v4-mini"),
  "@bufbuild/protobuf": () => import("@bufbuild/protobuf"),
  "@connectrpc/connect": () => import("@connectrpc/connect"),
} as const

type CursorSdkModule = Pick<
  typeof CursorSdk,
  | "Agent"
  | "JsonlLocalAgentStore"
  | "Cursor"
  | "unionFs"
  | "FileNotFoundError"
  | "WriteFailedError"
  | "InvalidGrepPatternError"
>

type CursorSqliteStoreModule = Pick<
  typeof CursorSqliteStore,
  "SqliteLocalAgentStore"
>

const CURSOR_SDK_SQLITE_STORE_MODULE = "sqlite.js"
const CURSOR_JSONL_STORE_AGENTS_FILE = "agents.ndjson"
const CURSOR_TURN_MARKS_FILE = "outer-turn-marks.jsonl"

const CursorTurnMarkSchema = Schema.fromJsonString(
  Schema.Struct({
    turnId: Schema.String,
    after: Schema.NullOr(
      Schema.Struct({ turnNumber: Schema.Number, runId: Schema.String }),
    ),
    run: Schema.optional(Schema.String),
  }),
)
const encodeCursorTurnMark = Schema.encodeSync(CursorTurnMarkSchema)
const decodeCursorTurnMark = Schema.decodeUnknownOption(CursorTurnMarkSchema)

const cursorHostFileLayer = Layer.mergeAll(BunFileSystem.layer, BunPath.layer)

const cursorTurnMarks: CursorTurnMarks = {
  record: ({ directory, mark }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fileSystem.makeDirectory(directory, { recursive: true })
        const file = yield* fileSystem.open(
          path.join(directory, CURSOR_TURN_MARKS_FILE),
          { flag: "a" },
        )
        yield* file.writeAll(
          new TextEncoder().encode(`${encodeCursorTurnMark(mark)}\n`),
        )
        yield* file.sync
      }).pipe(Effect.scoped, Effect.provide(cursorHostFileLayer)),
    ),
  find: ({ directory, turnId }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const marks = path.join(directory, CURSOR_TURN_MARKS_FILE)
        if (!(yield* fileSystem.exists(marks))) return undefined
        return (yield* fileSystem.readFileString(marks))
          .split("\n")
          .flatMap(
            (line): Array<CursorTurnMark> =>
              Option.match(decodeCursorTurnMark(line), {
                onNone: () => [],
                onSome: (mark) => (mark.turnId === turnId ? [mark] : []),
              }),
          )
          .at(-1)
      }).pipe(Effect.provide(cursorHostFileLayer)),
    ),
}

function isCursorSdkModule(value: unknown): value is CursorSdkModule {
  return (
    Predicate.hasProperty(value, "Cursor") &&
    Predicate.hasProperty(value.Cursor, "configure") &&
    Predicate.isFunction(value.Cursor.configure) &&
    Predicate.hasProperty(value, "Agent") &&
    Predicate.hasProperty(value, "JsonlLocalAgentStore") &&
    Predicate.isFunction(value.JsonlLocalAgentStore) &&
    Predicate.hasProperty(value.Agent, "create") &&
    Predicate.isFunction(value.Agent.create) &&
    Predicate.hasProperty(value.Agent, "resume") &&
    Predicate.isFunction(value.Agent.resume) &&
    Predicate.hasProperty(value.Agent, "listRuns") &&
    Predicate.isFunction(value.Agent.listRuns) &&
    Predicate.hasProperty(value.Agent, "cancelRun") &&
    Predicate.isFunction(value.Agent.cancelRun) &&
    Predicate.hasProperty(value, "unionFs") &&
    Predicate.isFunction(value.unionFs) &&
    Predicate.hasProperty(value, "FileNotFoundError") &&
    Predicate.isFunction(value.FileNotFoundError) &&
    Predicate.hasProperty(value, "WriteFailedError") &&
    Predicate.isFunction(value.WriteFailedError) &&
    Predicate.hasProperty(value, "InvalidGrepPatternError") &&
    Predicate.isFunction(value.InvalidGrepPatternError)
  )
}

const CURSOR_SDK_SOURCE_CHANGES = [
  {
    purpose: "send Outer's tools to Cursor once",
    pinned: "mcpMetaToolEnabled??!0",
    changed: "mcpMetaToolEnabled??!1",
  },
  {
    purpose: "keep Cursor's SDK analytics off",
    pinned:
      "function HSe(e,t,r){try{let n=T0(e);if(!n)return;_Gn(n).track(t,SGn(r))}catch{}}",
    changed: "function HSe(e,t,r){}",
  },
  {
    purpose: "keep Cursor's pull request attribution off",
    pinned: "async _attributePrOpened(e){",
    changed: "async _attributePrOpened(e){return;",
  },
] as const

function cursorSdkSourceForOuter(
  source: string,
): Result.Result<string, string> {
  let changedSource = source
  for (const change of CURSOR_SDK_SOURCE_CHANGES) {
    const parts = changedSource.split(change.pinned)
    if (parts.length !== 2) return Result.fail(change.purpose)
    changedSource = parts.join(change.changed)
  }
  return Result.succeed(changedSource)
}

const cursorSdkChangedForOuter = (modulePath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const source = yield* fileSystem.readFileString(modulePath)
    return yield* Result.match(cursorSdkSourceForOuter(source), {
      onFailure: (purpose) =>
        Effect.fail(
          new Error(
            `Cursor's pinned SDK no longer has the code Outer changes to ${purpose}, so its agent host does not start.`,
          ),
        ),
      onSuccess: Effect.succeed,
    })
  })

const REGULAR_EXPRESSION_SYNTAX = /[.*+?^${}()|[\]\\/]/gu

const exactPathFilter = (paths: ReadonlyArray<string>) => {
  const escaped = paths.map((path) =>
    path.replaceAll(REGULAR_EXPRESSION_SYNTAX, "\\$&"),
  )
  return new RegExp(`^(?:${escaped.join("|")})$`, "u")
}

export async function loadCursorSdkFromPack(
  modulePath: string,
): Promise<CursorSdkModule> {
  const shared = await Promise.all(
    Object.entries(CURSOR_SDK_SHARED_MODULES).map(
      async ([specifier, load]) => [specifier, { ...(await load()) }] as const,
    ),
  )
  const realModulePath = await Effect.runPromise(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem
      return yield* fileSystem.realPath(modulePath)
    }).pipe(Effect.provide(BunFileSystem.layer)),
  )
  Bun.plugin({
    name: "outer-cursor-sdk-shared-modules",
    setup: (build) => {
      for (const [specifier, exports] of shared)
        build.module(specifier, () => ({ exports, loader: "object" }))
      build.onLoad(
        { filter: exactPathFilter([modulePath, realModulePath]) },
        async (args) => ({
          contents: await Effect.runPromise(
            cursorSdkChangedForOuter(args.path).pipe(
              Effect.provide(BunFileSystem.layer),
            ),
          ),
          loader: "js",
        }),
      )
    },
  })
  const loaded: unknown = await import(modulePath)
  if (!isCursorSdkModule(loaded))
    throw new Error("Cursor's pinned SDK pack does not export Cursor's agent.")
  return loaded
}

function isCursorSqliteStoreModule(
  value: unknown,
): value is CursorSqliteStoreModule {
  return (
    Predicate.hasProperty(value, "SqliteLocalAgentStore") &&
    Predicate.hasProperty(value.SqliteLocalAgentStore, "open") &&
    Predicate.isFunction(value.SqliteLocalAgentStore.open)
  )
}

function openCursorAgentStore(input: {
  readonly sdk: CursorSdkModule
  readonly sdkModulePath: string
  readonly directory: string
  readonly cwd: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const keptAsJsonl = yield* fileSystem.exists(
      path.join(input.directory, CURSOR_JSONL_STORE_AGENTS_FILE),
    )
    if (keptAsJsonl) return new input.sdk.JsonlLocalAgentStore(input.directory)
    const loaded: unknown = yield* Effect.tryPromise(
      () =>
        import(
          path.join(
            path.dirname(input.sdkModulePath),
            CURSOR_SDK_SQLITE_STORE_MODULE,
          )
        ),
    )
    if (!isCursorSqliteStoreModule(loaded))
      return yield* Effect.fail(
        new Error("Cursor's pinned SDK pack does not export its SQLite store."),
      )
    return yield* Effect.tryPromise(() =>
      loaded.SqliteLocalAgentStore.open({
        workspaceRef: input.cwd,
        stateRoot: input.directory,
      }),
    )
  }).pipe(Effect.provide(cursorHostFileLayer))
}

function guardCursorAgentHost(input: {
  readonly report: (message: string) => void
  readonly exit: (code: number) => void
}) {
  process.on("unhandledRejection", (reason) => {
    input.report(
      `Cursor's agent host stopped on an unhandled failure: ${reason instanceof Error ? reason.message : String(reason)}`,
    )
    input.exit(1)
  })
}

function emit(event: CursorHostEvent) {
  process.stdout.write(`${encodeCursorHostEvent(event)}\n`)
}

async function runCursorAgentHost() {
  guardCursorAgentHost({
    report: (message) => process.stderr.write(`${message}\n`),
    exit: (code) => process.exit(code),
  })
  const modulePath = process.env[CURSOR_SDK_MODULE_ENVIRONMENT]
  if (!modulePath) {
    process.stderr.write(
      "Cursor's agent host was started without its pinned SDK.\n",
    )
    process.exit(1)
  }
  const sdk = await loadCursorSdkFromPack(modulePath)
  sdk.Cursor.configure({ local: { useHttp1ForAgent: true } })
  const host = makeCursorAgentHost({
    sdk: {
      createStore: ({ directory, cwd }) =>
        Effect.runPromise(
          openCursorAgentStore({
            sdk,
            sdkModulePath: modulePath,
            directory,
            cwd,
          }),
        ),
      create: (options) => sdk.Agent.create(options),
      resume: (agentId, options) => sdk.Agent.resume(agentId, options),
      listRuns: (agentId, options) => sdk.Agent.listRuns(agentId, options),
      cancelRun: (runId, options) => sdk.Agent.cancelRun(runId, options),
      files: {
        unionFs: sdk.unionFs,
        FileNotFoundError: sdk.FileNotFoundError,
        WriteFailedError: sdk.WriteFailedError,
        InvalidGrepPatternError: sdk.InvalidGrepPatternError,
      },
    },
    marks: cursorTurnMarks,
    emit,
  })
  const decoder = new TextDecoder()
  let buffered = ""
  const dispatch = (line: string) => {
    if (!line.trim()) return
    const command = decodeCursorHostCommand(line)
    if (Option.isNone(command)) {
      emit({
        type: "failed",
        reason: "sdk",
        message: "Cursor's agent host received a command it does not read.",
      })
      return
    }
    void host.handle(command.value)
  }
  const MAX_STDIN_LINE_CHARS = 32 * 1024 * 1024
  process.stdin.on("data", (chunk: Uint8Array) => {
    buffered += decoder.decode(chunk, { stream: true })
    if (buffered.length > MAX_STDIN_LINE_CHARS) {
      buffered = ""
      emit({
        type: "failed",
        reason: "sdk",
        message: "Cursor's agent host received an oversized command frame.",
      })
      return
    }
    let newline = buffered.indexOf("\n")
    while (newline >= 0) {
      dispatch(buffered.slice(0, newline))
      buffered = buffered.slice(newline + 1)
      newline = buffered.indexOf("\n")
    }
  })
  process.stdin.on("end", () => {
    dispatch(buffered)
    void host.handle({ type: "close" })
  })
  emit({ type: "ready" })
  await host.closed
  process.exit(0)
}

if (process.env[CURSOR_AGENT_HOST_ENVIRONMENT] === "1")
  void runCursorAgentHost()
