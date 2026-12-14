import {
  OPENCODE_WARM_TOOL,
  outerOpenCodePlacePluginSource,
} from "#opencode/opencode-places"
import {
  type OpenCodeServer,
  openCodeRequest,
  startOpenCodeServer,
  whileOpenCodeRuns,
} from "#opencode/opencode-server"
import type { ExecutorPorts } from "@outer/processor/executor"
import {
  Data,
  Effect,
  Exit,
  Option,
  Result,
  Schema,
  Scope,
  Semaphore,
} from "effect"
import { FileSystem } from "effect/FileSystem"

type Json = Schema.Schema.Type<typeof Schema.Json>

const SERVER_TRIES = 40
const SERVER_PAUSE_MS = 250
const IDLE_STOP_MS = 30_000

export class OpenCodeStagedFailure extends Data.TaggedError(
  "OpenCodeStagedFailure",
)<{ readonly message: string; readonly sessionLost?: boolean }> {}

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
const recordOf = (value: Json | undefined): Readonly<Record<string, Json>> =>
  Option.getOrElse(
    Schema.decodeUnknownOption(JsonRecordSchema)(value),
    () => ({}),
  )

export type OpenCodeStagedRequest = {
  readonly tool: string
  readonly callId: string
  readonly folder: string
  readonly input: Json
  readonly signal: AbortSignal
}

export type OpenCodeStagedServer = {
  readonly root: string
  readonly warm: Effect.Effect<void>
  readonly execute: (
    request: OpenCodeStagedRequest,
  ) => Effect.Effect<Readonly<Record<string, Json>>, OpenCodeStagedFailure>
}

type OpenCodeStagedFolders = {
  readonly files: string
  readonly home: string
  readonly config: string
  readonly data: string
  readonly state: string
  readonly tmp: string
  readonly plugin: string
}

export function openCodeStagedFolders(tmp: string): OpenCodeStagedFolders {
  const root = `${tmp}/outer-opencode-staged`
  return {
    files: `${root}/files`,
    home: `${root}/server/home`,
    config: `${root}/server/config`,
    data: `${root}/server/data`,
    state: `${root}/server/state`,
    tmp: `${root}/server/tmp`,
    plugin: `${root}/server/plugin`,
  }
}

type Running = {
  readonly server: OpenCodeServer
  readonly scope: Scope.Closeable
  readonly sessions: Map<string, string>
  ended: boolean
}

export function makeOpenCodeStagedServer(input: {
  readonly ports: Pick<ExecutorPorts, "runtimePacks" | "claimLocalHttpPort">
  readonly grantRef: string
  readonly folders: OpenCodeStagedFolders
  readonly scope: Scope.Scope
  readonly fileSystem: FileSystem
}): Effect.Effect<OpenCodeStagedServer> {
  return Effect.gen(function* () {
    const starting = yield* Semaphore.make(1)
    let running: Running | undefined
    let messages = 0
    const folders = input.folders

    const prepare = Effect.gen(function* () {
      for (const folder of [
        folders.files,
        folders.home,
        folders.config,
        folders.data,
        folders.state,
        folders.tmp,
        folders.plugin,
      ])
        yield* input.fileSystem.makeDirectory(folder, {
          recursive: true,
          mode: 0o700,
        })
      yield* input.fileSystem.writeFileString(
        `${folders.plugin}/server.js`,
        outerOpenCodePlacePluginSource(),
        { mode: 0o600 },
      )
    }).pipe(
      Effect.mapError(
        () =>
          new OpenCodeStagedFailure({
            message:
              "Outer could not prepare the folders OpenCode's file tools use on this computer.",
          }),
      ),
    )

    const environment = {
      HOME: folders.home,
      TMPDIR: folders.tmp,
      XDG_DATA_HOME: folders.data,
      XDG_STATE_HOME: folders.state,
      OPENCODE_CONFIG_DIR: folders.config,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        share: "disabled",
        update: "disable",
        snapshots: false,
        formatter: false,
        providers: {},
        plugins: [{ package: folders.plugin, options: { home: folders.home } }],
      }),
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    }

    const start = Effect.gen(function* () {
      yield* prepare
      const scope = yield* Scope.fork(input.scope)
      const server = yield* Effect.gen(function* () {
        const claim = input.ports.claimLocalHttpPort
        const lease =
          claim === undefined
            ? undefined
            : yield* Effect.acquireRelease(
                Effect.tryPromise({
                  try: claim,
                  catch: () =>
                    new OpenCodeStagedFailure({
                      message:
                        "Outer could not claim a local port for OpenCode's file tools on this computer.",
                    }),
                }),
                (claimed) => Effect.sync(claimed.release),
              )
        return yield* startOpenCodeServer({
          harness: input.ports,
          grantRef: input.grantRef,
          cwd: folders.files,
          location: folders.files,
          env: environment,
          ...(lease === undefined ? {} : { port: lease.port }),
        }).pipe(
          Effect.mapError(
            (refusal) =>
              new OpenCodeStagedFailure({ message: refusal.message }),
          ),
        )
      }).pipe(
        Scope.provide(scope),
        Effect.tapError(() => Scope.close(scope, Exit.void)),
      )
      const started: Running = {
        server,
        scope,
        sessions: new Map(),
        ended: false,
      }
      void server.exited.then(() => {
        started.ended = true
      })
      yield* whileOpenCodeRuns(
        server,
        send(started, {
          tool: OPENCODE_WARM_TOOL,
          callId: OPENCODE_WARM_TOOL,
          folder: folders.files,
          input: {},
          signal: new AbortController().signal,
        }),
      ).pipe(Effect.tapError(() => Scope.close(scope, Exit.void)))
      return started
    })

    const current = starting.withPermits(1)(
      Effect.gen(function* () {
        if (running !== undefined && !running.ended) return running
        if (running !== undefined) yield* Scope.close(running.scope, Exit.void)
        running = undefined
        const started = yield* start.pipe(
          Effect.retry({
            times: 1,
            while: (failure) =>
              !(failure instanceof OpenCodeStagedFailure) ||
              failure.message.includes("rpc.unavailable"),
          }),
          Effect.mapError(
            (failure) =>
              new OpenCodeStagedFailure({ message: failure.message }),
          ),
        )
        running = started
        return started
      }),
    )

    let busy = 0
    let lastUsed = 0

    const stopWhenIdle = Effect.sleep(IDLE_STOP_MS).pipe(
      Effect.andThen(
        starting.withPermits(1)(
          Effect.gen(function* () {
            const held = running
            if (
              held === undefined ||
              busy > 0 ||
              Date.now() - lastUsed < IDLE_STOP_MS
            )
              return
            running = undefined
            yield* Scope.close(held.scope, Exit.void)
          }),
        ),
      ),
    )

    const used = Effect.sync(() => {
      lastUsed = Date.now()
    }).pipe(Effect.andThen(Effect.forkIn(stopWhenIdle, input.scope)))

    const warm = current.pipe(Effect.andThen(used), Effect.ignore)

    const asked = (
      started: Running,
      folder: string,
      method: "POST",
      path: string,
      body: Json,
      signal?: AbortSignal,
    ) =>
      openCodeRequest(
        { ...started.server, directory: folder },
        method,
        path,
        body,
        signal,
      )

    const sessionOf = (started: Running, folder: string) =>
      Effect.gen(function* () {
        const known = started.sessions.get(folder)
        if (known !== undefined) return known
        yield* input.fileSystem
          .makeDirectory(folder, { recursive: true })
          .pipe(Effect.ignore)
        const created = yield* asked(started, folder, "POST", "/api/session", {
          location: { directory: folder },
          title: "Outer staged session",
        })
        const id = recordOf(recordOf(created).data).id
        if (typeof id !== "string" || id === "")
          return yield* new OpenCodeStagedFailure({
            message:
              "OpenCode's file tools on this computer opened no session.",
          })
        started.sessions.set(folder, id)
        return id
      })

    const messageId = () => {
      messages += 1
      return `msg_${Date.now().toString(16).padStart(12, "0")}${String(messages).padStart(14, "0")}`
    }

    const execute = (request: OpenCodeStagedRequest) =>
      Effect.sync(() => {
        busy += 1
      }).pipe(
        Effect.andThen(current),
        Effect.flatMap((started) =>
          whileOpenCodeRuns(started.server, send(started, request)).pipe(
            Effect.mapError((failure) =>
              failure instanceof OpenCodeStagedFailure
                ? failure
                : new OpenCodeStagedFailure({
                    message:
                      "OpenCode stopped while working on its temporary file copies.",
                    sessionLost: true,
                  }),
            ),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            busy -= 1
          }).pipe(Effect.andThen(used)),
        ),
      )

    const send = (started: Running, request: OpenCodeStagedRequest) =>
      Effect.gen(function* () {
        const sessionID = yield* sessionOf(started, request.folder).pipe(
          Effect.mapError(
            (cause) => new OpenCodeStagedFailure({ message: cause.message }),
          ),
        )
        for (let tries = 0; ; tries += 1) {
          const answered = yield* asked(
            started,
            request.folder,
            "POST",
            "/api/rpc/outer-place/execute",
            {
              input: {
                sessionID,
                messageID: messageId(),
                tool: request.tool,
                callId: request.callId,
                input: request.input,
                environment: {},
              },
            },
            request.signal,
          ).pipe(Effect.result)
          if (Result.isSuccess(answered))
            return recordOf(recordOf(answered.success).output)
          const unavailable =
            answered.failure.message.includes("HTTP 404") ||
            answered.failure.message.includes("rpc.unavailable")
          if (!unavailable || tries >= SERVER_TRIES)
            return yield* new OpenCodeStagedFailure({
              message: answered.failure.message,
            })
          yield* Effect.sleep(SERVER_PAUSE_MS)
        }
      })

    return { root: folders.files, warm, execute }
  })
}
