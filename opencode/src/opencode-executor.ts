import {
  anthropicModelEndpointAdapter,
  openAiModelEndpointAdapter,
} from "@outer/plugin-helpers/model-endpoint"
import {
  OPENCODE_DEFAULT_MODEL_ID,
  OPENCODE_HARNESS_ID,
  OPENCODE_PROCESSOR_ID,
} from "#opencode/config"
import type { OpenCodeBridge } from "#opencode/opencode-bridge"
import { openCodeOuterToolName } from "#opencode/opencode-environment"
import { answerOpenCodeForm } from "#opencode/opencode-forms"
import {
  OPENCODE_WORKSPACE_METHODS,
  type OpenCodePlaces,
} from "#opencode/opencode-places"
import { isProgramTool } from "@outer/processor/program-settle-rule"
import { launchOpenCode } from "#opencode/opencode-launch"
import { openOpenCodeLlmSession } from "#opencode/opencode-llm"
import {
  openCodeRequest,
  type OpenCodeServer,
  startOpenCodeAgainIfItEnds,
  subscribeOpenCodeEvents,
  whileOpenCodeRuns,
} from "#opencode/opencode-server"
import {
  openCodeModel,
  openCodeSelectedModelId,
} from "#opencode/opencode-session"
import {
  makeOpenCodeTranscriptProjector,
  openCodeWorkspaceResult,
  type OpenCodeExecutionEnd,
  type OpenCodeTranscriptProjector,
} from "#opencode/opencode-transcript"
import type {
  ProcessorMessageFile,
  ProcessorRunResult,
  ProcessorStreamEvent,
  ProcessorUserMessagePart,
} from "@outer/processor"
import {
  Executor,
  EXECUTOR_HOST_LOST,
  type ExecutorAfterCompaction,
  type ExecutorConfiguration,
  type ExecutorPorts,
  ExecutorRefusal,
  type ExecutorSteer,
  type ExecutorTurnInput,
  OUTER_MCP_SERVER_NAME,
  type ExecutorPromptPart,
  outerToolsInstruction,
  invokeWorkspaceTool,
  workspaceRefusal,
} from "@outer/processor/executor"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Layer,
  Option,
  Schema,
  Scope,
} from "effect"
import { Path } from "effect/Path"

const OPENCODE_PROCESSOR_VERSION = "0.10.0"
const INTERRUPT_GRACE_MS = 10_000
const OPENCODE_STOPPED_WITHIN = "5 seconds"
const OPENCODE_INBOX_SETTLES_WITHIN = "5 seconds"
const OPENCODE_INBOX_OUTCOMES_KEPT = 64

const openCodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)

const CreatedSchema = Schema.Struct({
  data: Schema.Struct({ id: Schema.NonEmptyString }),
})

const OPENCODE_OUTER_TOOLS_WAIT = "20 seconds"
const OPENCODE_BACKGROUND_NOTICE = "A background command finished"
const OPENCODE_WENT_ON_BY_ITSELF =
  "OpenCode went on with this Task by itself after its last turn."

const decodeOpenCodeInboxEvent = Schema.decodeUnknownOption(
  Schema.Struct({ inboxID: Schema.String }),
)

const OPENCODE_TURN_MARK = "outerTurnId"
const OPENCODE_USER_MESSAGES_READ_TOGETHER = 20
const OPENCODE_USER_MESSAGE_PAGES_READ = 16

const decodeOpenCodeTurnMark = Schema.decodeUnknownOption(
  Schema.Struct({
    metadata: Schema.Struct({ [OPENCODE_TURN_MARK]: Schema.String }),
  }),
)
const decodeOpenCodeInbox = Schema.decodeUnknownEffect(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({ payload: Schema.optional(Schema.Unknown) }),
    ),
  }),
)
const decodeOpenCodeMessagesPage = Schema.decodeUnknownEffect(
  Schema.Struct({
    data: Schema.Array(Schema.Unknown),
    cursor: Schema.Struct({
      next: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  }),
)

const decodeOpenCodeListedKind = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String }),
)
const decodeOpenCodeIdle = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("idle"),
    outcome: Schema.Literal("succeeded"),
  }),
)
const OpenCodeReplySchema = Schema.Struct({
  type: Schema.Literal("assistant"),
  finish: Schema.Literal("stop"),
  content: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      text: Schema.optional(Schema.String),
    }),
  ),
})
const decodeOpenCodeReply = Schema.decodeUnknownOption(OpenCodeReplySchema)
const OPENCODE_MESSAGES_READ_TOGETHER = 20

const McpServersSchema = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.Struct({
        status: Schema.String,
        error: Schema.optional(Schema.String),
      }),
    }),
  ),
})

type OpenCodePromptFile = { readonly uri: string }

type OpenCodeTurn = {
  readonly emit: (event: ProcessorStreamEvent) => void
  readonly projector: OpenCodeTranscriptProjector
  readonly prompted: Deferred.Deferred<void>
  readonly ended: Deferred.Deferred<OpenCodeExecutionEnd>
  readonly steers: Map<string, Deferred.Deferred<boolean>>
  readonly delivered: Set<string>
  readonly afterCompaction: ExecutorAfterCompaction | undefined
  canceled: boolean
}

type OpenCodeSession = {
  compaction: Promise<void>
  compacting: Deferred.Deferred<OpenCodeCompaction, ExecutorRefusal> | undefined
  compactionInboxId: string | undefined
  readonly scope: Scope.Closeable
  readonly server: OpenCodeServer
  readonly places: OpenCodePlaces | undefined
  readonly outerToolNames: ReadonlyMap<string, string>
  readonly ports: ExecutorPorts
  readonly primaryDir: string
  readonly sessionId: string
  readonly sessionPath: string
  readonly metadata: Readonly<Record<string, string>>
  turn: OpenCodeTurn | undefined
  woke: boolean
  lost: string | undefined
  readonly inboxSettling: Map<string, Deferred.Deferred<boolean>>
  readonly inboxSettled: Map<string, boolean>
}

const OpenCodeCompactionSchema = Schema.Struct({
  type: Schema.Literal("compaction"),
  status: Schema.Literal("completed"),
  summary: Schema.String.check(Schema.isMaxLength(131_072)),
})
const OpenCodeRetainedEntrySchema = Schema.Struct({
  type: Schema.Literals(["user", "assistant"]),
  text: Schema.optional(Schema.String),
  content: Schema.optional(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        text: Schema.optional(Schema.String),
      }),
    ),
  ),
})
const OPENCODE_RETAINED_CONTEXT_MAXIMUM_LENGTH = 1_048_576
type OpenCodeCompaction = {
  readonly summary: string
  readonly firstKeptEntryId: null
  readonly retainedContext: string
}

function renderOpenCodeRetainedEntry(entry: Schema.Json) {
  const decoded = Schema.decodeUnknownOption(OpenCodeRetainedEntrySchema)(entry)
  if (Option.isNone(decoded)) return []
  const text =
    decoded.value.text ??
    (decoded.value.content ?? [])
      .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
      .join("\n")
  if (text === "") return []
  return [`[${decoded.value.type === "user" ? "User" : "Assistant"}]: ${text}`]
}

function readOpenCodeCompaction(session: OpenCodeSession) {
  return Effect.gen(function* () {
    const context = yield* openCodeRequest(
      session.server,
      "GET",
      `${session.sessionPath}/context`,
      undefined,
      undefined,
      2_097_152,
    )
    const decoded = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ data: Schema.Array(Schema.Json) }),
    )(context)
    const decodeCompaction = Schema.decodeUnknownOption(
      OpenCodeCompactionSchema,
    )
    const compactionIndex = decoded.data
      .map((message) => Option.isSome(decodeCompaction(message)))
      .lastIndexOf(true)
    const compaction = decodeCompaction(decoded.data[compactionIndex])
    if (Option.isSome(compaction)) {
      const retainedContext = decoded.data
        .slice(compactionIndex + 1)
        .flatMap(renderOpenCodeRetainedEntry)
        .join("\n\n")
      if (retainedContext.length > OPENCODE_RETAINED_CONTEXT_MAXIMUM_LENGTH)
        return yield* new ExecutorRefusal({
          code: "opencode_compaction_invalid",
          message:
            "OpenCode's compaction context is invalid or exceeds its limit.",
        })
      return {
        summary: compaction.value.summary,
        firstKeptEntryId: null,
        retainedContext,
      }
    }
    return yield* new ExecutorRefusal({
      code: "opencode_compaction_missing",
      message: "OpenCode completed compaction without a recoverable summary.",
    })
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof ExecutorRefusal
        ? cause
        : new ExecutorRefusal({
            code: "opencode_compaction_invalid",
            message:
              "OpenCode's compaction context is invalid or exceeds its limit.",
          }),
    ),
  )
}

function recordOpenCodeCompaction(session: OpenCodeSession) {
  const emit = session.turn?.emit
  const pending = session.compacting
  session.compaction = session.compaction.then(() =>
    Effect.runPromise(
      readOpenCodeCompaction(session).pipe(
        Effect.tap((head) =>
          Effect.sync(() => {
            if (pending !== undefined)
              Deferred.doneUnsafe(pending, Effect.succeed(head))
            else
              emit?.({
                type: "executor.compacted",
                harness: OPENCODE_PROCESSOR_ID,
                ...head,
              })
          }),
        ),
        Effect.catch((cause) =>
          Effect.sync(() => {
            if (pending !== undefined)
              Deferred.doneUnsafe(pending, Effect.fail(cause))
            lose(session, cause.message)
          }),
        ),
        Effect.asVoid,
      ),
    ),
  )
}

function openCodeModelId(model: ReturnType<typeof Executor.modelOf>) {
  const id = model.id.trim()
  return id && id !== OPENCODE_DEFAULT_MODEL_ID ? id : undefined
}

function promptFiles(
  parts: ReadonlyArray<ProcessorUserMessagePart> | undefined,
): ReadonlyArray<OpenCodePromptFile> {
  return (parts ?? []).flatMap((part) => {
    if (part.type === "input_image") return [{ uri: part.imageUrl }]
    if (part.type === "file") {
      const location = (part.hostUrl ?? part.url).trim()
      if (!location) return []
      return [
        {
          uri: location.startsWith("/") ? `file://${location}` : location,
        },
      ]
    }
    return []
  })
}

function openCodeMessageMedia(
  files: ReadonlyArray<ProcessorMessageFile>,
  primaryDir: string,
  log: (message: string) => void,
) {
  return Effect.gen(function* () {
    const path = yield* Path
    const media: Array<OpenCodePromptFile> = []
    for (const item of yield* Executor.messageMedia(files, primaryDir, log)) {
      const uri = yield* path.toFileUrl(item.path).pipe(Effect.option)
      if (Option.isSome(uri)) media.push({ uri: uri.value.href })
    }
    return media
  })
}

function lost(session: OpenCodeSession) {
  return session.lost === undefined
    ? Effect.void
    : Effect.fail(
        new ExecutorRefusal({
          code: EXECUTOR_HOST_LOST,
          message: `OpenCode's server this session ran in was lost, so the session resumes in a new one: ${session.lost}`,
        }),
      )
}

function lose(session: OpenCodeSession, message: string) {
  session.lost ??= message
  if (session.turn !== undefined)
    Deferred.doneUnsafe(
      session.turn.ended,
      Effect.succeed({ kind: "failed", message }),
    )
  if (session.compacting !== undefined)
    Deferred.doneUnsafe(
      session.compacting,
      Effect.fail(
        new ExecutorRefusal({
          code: EXECUTOR_HOST_LOST,
          message: `OpenCode's server this session ran in was lost, so the session resumes in a new one: ${session.lost}`,
        }),
      ),
    )
}

function openCodeSessionModel(
  configuration: ExecutorConfiguration,
  model: { readonly providerID: string; readonly id: string },
) {
  const reasoning = configuration.reasoning
  return {
    providerID: model.providerID,
    id: model.id,
    ...(reasoning.kind === "set" ? { variant: reasoning.value } : {}),
  }
}

function createOpenCodeSession(
  configuration: ExecutorConfiguration,
  server: OpenCodeServer,
  model: { readonly providerID: string; readonly id: string },
) {
  return openCodeRequest(server, "POST", "/api/session", {
    location: { directory: server.directory },
    ...(configuration.title === undefined
      ? {}
      : { title: configuration.title }),
    model: openCodeSessionModel(configuration, model),
  }).pipe(
    Effect.flatMap((body) =>
      Schema.decodeUnknownEffect(CreatedSchema)(body).pipe(
        Effect.mapError(
          () =>
            new ExecutorRefusal({
              code: "opencode_server_failed",
              message: "OpenCode did not return a session.",
            }),
        ),
      ),
    ),
    Effect.map((created) => created.data.id),
    Effect.tap((sessionId) =>
      Executor.harnessSession.save(configuration, "opencode", sessionId).pipe(
        Effect.mapError(
          () =>
            new ExecutorRefusal({
              code: "opencode_home_unavailable",
              message: "Outer could not save OpenCode's session id.",
            }),
        ),
      ),
    ),
  )
}

function outerServerStatus(
  server: OpenCodeServer,
  names: ReadonlyArray<string>,
) {
  return openCodeRequest(server, "GET", "/api/mcp").pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(McpServersSchema)),
    Effect.map((listed) =>
      names
        .map((name) => {
          const found = listed.data.find((entry) => entry.name === name)
          return found === undefined
            ? `${name}: not configured`
            : `${name}: ${found.status.status}${found.status.error === undefined ? "" : `: ${found.status.error}`}`
        })
        .join("; "),
    ),
    Effect.orElseSucceed(() => "unknown"),
  )
}

function requireOuterTools(
  server: OpenCodeServer,
  bridge: OpenCodeBridge,
  names: ReadonlyArray<string>,
) {
  return Deferred.await(bridge.outerToolsListed).pipe(
    Effect.timeoutOption(OPENCODE_OUTER_TOOLS_WAIT),
    Effect.flatMap((listed) =>
      Option.isSome(listed)
        ? Effect.void
        : outerServerStatus(server, names).pipe(
            Effect.flatMap((status) =>
              Effect.fail(
                new ExecutorRefusal({
                  code: "opencode_outer_tools_unavailable",
                  message: `OpenCode did not list Outer's tools from the runner's MCP server (${status}), so the session does not start without them.`,
                }),
              ),
            ),
          ),
    ),
  )
}

function reopenOpenCodeSession(
  configuration: ExecutorConfiguration,
  server: OpenCodeServer,
  sessionId: string,
  model: { readonly providerID: string; readonly id: string },
) {
  const sessionPath = `/api/session/${encodeURIComponent(sessionId)}`
  return openCodeRequest(server, "GET", sessionPath).pipe(
    Effect.andThen(
      openCodeRequest(server, "POST", `${sessionPath}/model`, {
        model: openCodeSessionModel(configuration, model),
      }),
    ),
    Effect.as(sessionId),
    Effect.mapError((error) =>
      Executor.cannotResume(
        `OpenCode could not reopen its session ${sessionId}: ${error.message}`,
      ),
    ),
  )
}

function programTools(configuration: ExecutorConfiguration) {
  return configuration.tools.filter((tool) => isProgramTool(tool.name))
}

function openCodeInstructions(
  configuration: ExecutorConfiguration,
): ReadonlyArray<ExecutorPromptPart> {
  return outerToolsInstruction(programTools(configuration), (name) =>
    openCodeOuterToolName(OUTER_MCP_SERVER_NAME, name),
  )
}

function workspaceFailure(name: string, message: string) {
  if (
    /missing (?:required|key)|required parameter|unexpected (?:parameter|field|property|key|argument)|is unexpected|is missing|unrecognized|invalid (?:.*argument|input|parameter|parameters|type)|must be (?:a |an )?(?:string|number|integer|boolean|array|object)|expected .*(?:received|actual)|provide either path or file_path|cannot read|can only (?:read|write) inside its folder|keeps every command inside its sandbox|leads through a link out of this Task's folder/iu.test(
      message,
    )
  )
    return workspaceRefusal(message)
  if (/checkout|check out/iu.test(message))
    return workspaceRefusal(
      "Check out the Folder with tools.files.task before using the workspace.",
    )
  if (/no such file|not found|does not exist|ENOENT/iu.test(message))
    return workspaceRefusal(
      "Workspace file not found. Check the path and the selected Place.",
    )
  if (/denied|forbidden|not allowed|read.only|permission/iu.test(message))
    return workspaceRefusal(
      "Workspace access denied. Check the Folder and Place permissions.",
    )
  if (/interrupted/iu.test(message))
    return workspaceRefusal(
      "The operation was interrupted. Check its effect before trying it again.",
    )
  if (name === "edit" || name === "patch")
    return workspaceRefusal(
      "The edit failed. Check the current text and paths before trying again.",
    )
  if (name === "grep" && /regex/iu.test(message))
    return workspaceRefusal(
      "The search pattern is not a valid regular expression.",
    )
  return workspaceRefusal(
    "The workspace operation failed. Check the path, arguments and selected Place.",
  )
}

function openSession(
  configuration: ExecutorConfiguration,
  ports: ExecutorPorts,
  resume: boolean,
) {
  return Effect.gen(function* () {
    const saving = Executor.harnessSession.saved(configuration, "opencode")
    const saved = resume
      ? yield* saving
      : yield* saving.pipe(Effect.orElseSucceed(() => undefined))
    const scope = yield* Scope.make()
    return yield* Effect.gen(function* () {
      const primaryDir = configuration.workspace.primaryDir
      const programs = programTools(configuration)
      const outer =
        programs.length === 0
          ? []
          : [
              {
                name: OUTER_MCP_SERVER_NAME,
                endpoint: yield* Effect.tryPromise({
                  try: () =>
                    ports.outerMcp.serveHttp({
                      tools: programs.map((tool) => tool.name),
                    }),
                  catch: () =>
                    new ExecutorRefusal({
                      code: "opencode_outer_tools_unavailable",
                      message:
                        "Outer could not open its MCP server for OpenCode.",
                    }),
                }),
                tools: programs.map((tool) =>
                  openCodeOuterToolName(OUTER_MCP_SERVER_NAME, tool.name),
                ),
              },
            ]
      let opened: OpenCodeSession | undefined
      const launched = yield* launchOpenCode({
        ports,
        routeId: configuration.route?.routeId,
        processorDir: configuration.workspace.processorDir,
        directoryName: "opencode",
        afterCompaction: () => opened?.turn?.afterCompaction,
        cwd: primaryDir,
        location: primaryDir,
        outer,
        systemPrompt: configuration.systemPrompt,
        outputLimit: null,
        folderNames: configuration.workspace.folderNames ?? [],
      })
      const { server, route } = launched
      const { model, sessionId } = yield* whileOpenCodeRuns(
        server,
        Effect.gen(function* () {
          const model = yield* openCodeModel({
            server,
            provider: route.provider,
            modelId: yield* openCodeSelectedModelId(
              openCodeModelId(Executor.modelOf(configuration)),
              route.routeId,
            ),
          })
          const creating = createOpenCodeSession(configuration, server, model)
          const sessionId =
            saved === undefined
              ? yield* creating
              : yield* reopenOpenCodeSession(
                  configuration,
                  server,
                  saved,
                  model,
                ).pipe(
                  Effect.catchIf(
                    () => !resume,
                    () => creating,
                  ),
                )
          if (outer.length > 0)
            yield* requireOuterTools(
              server,
              launched.bridge,
              outer.map((served) => served.name),
            )
          return { model, sessionId }
        }),
      )
      const session: OpenCodeSession = {
        compaction: Promise.resolve(),
        compacting: undefined,
        compactionInboxId: undefined,
        scope,
        server,
        places: launched.places,
        outerToolNames: new Map(
          programs.map((tool) => [
            openCodeOuterToolName(OUTER_MCP_SERVER_NAME, tool.name),
            tool.name,
          ]),
        ),
        ports,
        primaryDir,
        sessionId,
        sessionPath: `/api/session/${encodeURIComponent(sessionId)}`,
        metadata: {
          harnessId: OPENCODE_HARNESS_ID,
          harnessVersion: launched.version,
          opencodeSessionId: sessionId,
          opencodeModel: `${model.providerID}/${model.id}`,
        },
        turn: undefined,
        woke: false,
        lost: undefined,
        inboxSettling: new Map(),
        inboxSettled: new Map(),
      }
      opened = session
      yield* whileOpenCodeRuns(
        server,
        subscribeOpenCodeEvents(
          server,
          (event) => {
            const scoped = Schema.decodeUnknownOption(
              Schema.Struct({ sessionID: Schema.String }),
            )(event.data)
            if (Option.isSome(scoped) && scoped.value.sessionID === sessionId) {
              const inbox =
                event.type === "session.inbox.delivered" ||
                event.type === "session.inbox.cancelled"
                  ? Option.getOrUndefined(decodeOpenCodeInboxEvent(event.data))
                  : undefined
              if (inbox !== undefined)
                settleOpenCodeInbox(
                  session,
                  inbox.inboxID,
                  event.type === "session.inbox.delivered",
                )
              if (event.type === "session.compaction.ended")
                recordOpenCodeCompaction(session)
              if (
                event.type === "session.compaction.failed" &&
                session.compacting !== undefined
              )
                Deferred.doneUnsafe(
                  session.compacting,
                  Effect.fail(
                    new ExecutorRefusal({
                      code: "opencode_compaction_failed",
                      message: "OpenCode's compaction failed.",
                    }),
                  ),
                )
            }
            if (
              session.turn === undefined &&
              event.type === "session.step.started" &&
              Option.isSome(scoped) &&
              scoped.value.sessionID === sessionId
            )
              askForOwnTurn(session)
            session.turn?.projector.handle(event)
            if (event.type === "form.created")
              void Effect.runPromise(
                answerOpenCodeForm({ ports, server, sessionId, event }),
              )
          },
          (message) => lose(session, message),
        ),
      )
      void server.exited.then(() =>
        lose(
          session,
          `OpenCode exited${server.stderrTail() ? `: ${server.stderrTail()}` : "."}`,
        ),
      )
      return session
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    )
  })
}

function settled(
  session: OpenCodeSession,
  turn: OpenCodeTurn,
  end: OpenCodeExecutionEnd,
): ProcessorRunResult {
  const metadata = session.metadata
  if (turn.canceled)
    return Executor.settle.canceled("OpenCode turn canceled.", { metadata })
  if (end.kind === "interrupted")
    return Executor.settle.failed(
      "OpenCode stopped the turn before it finished.",
      { metadata },
    )
  if (end.kind === "failed")
    return end.providerTransient === true
      ? Executor.settle.failedTransiently(end.message, { metadata })
      : Executor.settle.failed(end.message, { metadata })
  const reply = turn.projector.reply()
  const noReply =
    turn.projector.stepError() ?? "OpenCode completed without a reply."
  return reply
    ? Executor.settle.succeeded(reply, { body: reply, metadata })
    : turn.projector.stepFailedTransiently()
      ? Executor.settle.failedTransiently(noReply, { metadata })
      : Executor.settle.failed(noReply, { metadata })
}

const decodeOpenCodeListedText = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
)

function openCodeWokeWith(session: OpenCodeSession) {
  return openCodeRequest(
    session.server,
    "GET",
    `/api/session/${encodeURIComponent(session.sessionId)}/message?order=desc&limit=${OPENCODE_MESSAGES_READ_TOGETHER}`,
  ).pipe(
    Effect.flatMap(decodeOpenCodeMessagesPage),
    Effect.map((listed) => {
      const told: Array<string> = []
      for (const message of listed.data) {
        const decoded = Option.getOrUndefined(decodeOpenCodeListedText(message))
        if (decoded === undefined) continue
        if (decoded.type === "idle" || decoded.type === "user") break
        if (decoded.type === "synthetic" && decoded.text !== undefined)
          told.unshift(decoded.text)
      }
      return told.length === 0 ? OPENCODE_WENT_ON_BY_ITSELF : told.join("\n\n")
    }),
    Effect.orElseSucceed(() => OPENCODE_WENT_ON_BY_ITSELF),
  )
}

function askForOwnTurn(session: OpenCodeSession) {
  if (session.woke) return
  session.woke = true
  const requestTurn = session.ports.requestTurn
  void Effect.runPromise(
    openCodeWokeWith(session).pipe(
      Effect.flatMap((text) =>
        requestTurn === undefined
          ? Effect.succeed(false)
          : Effect.tryPromise(() => requestTurn({ text, woke: true })).pipe(
              Effect.orElseSucceed(() => false),
            ),
      ),
      Effect.tap((told) =>
        told
          ? Effect.void
          : Effect.sync(() =>
              session.ports.log(
                "OpenCode went on by itself after its turn, and its Task could not be given a turn for that.",
              ),
            ),
      ),
    ),
  )
}

function settleOpenCodeInbox(
  session: OpenCodeSession,
  inboxId: string,
  delivered: boolean,
) {
  session.inboxSettled.set(inboxId, delivered)
  for (const kept of session.inboxSettled.keys()) {
    if (session.inboxSettled.size <= OPENCODE_INBOX_OUTCOMES_KEPT) break
    session.inboxSettled.delete(kept)
  }
  const settling = session.inboxSettling.get(inboxId)
  if (settling !== undefined)
    Deferred.doneUnsafe(settling, Effect.succeed(delivered))
}

function awaitInboxSettling(session: OpenCodeSession, inboxId: string) {
  const settling = Deferred.makeUnsafe<boolean>()
  const settled = session.inboxSettled.get(inboxId)
  if (settled !== undefined)
    Deferred.doneUnsafe(settling, Effect.succeed(settled))
  session.inboxSettling.set(inboxId, settling)
  return settling
}

function withdrawOpenCodeInbox(
  session: OpenCodeSession,
  inboxId: string,
  settling: Deferred.Deferred<boolean>,
) {
  return Effect.gen(function* () {
    yield* openCodeRequest(
      session.server,
      "DELETE",
      `${session.sessionPath}/inbox/${encodeURIComponent(inboxId)}`,
    ).pipe(Effect.ignore)
    const delivered = yield* Deferred.await(settling).pipe(
      Effect.timeoutOption(OPENCODE_INBOX_SETTLES_WITHIN),
    )
    if (Option.isNone(delivered))
      session.ports.log(
        `OpenCode said neither that it took nor that it dropped message ${inboxId} it was asked to drop, so it is taken as dropped.`,
      )
    return Option.getOrElse(delivered, () => false)
  }).pipe(
    Effect.ensuring(Effect.sync(() => session.inboxSettling.delete(inboxId))),
  )
}

function releaseTurn(session: OpenCodeSession, turn: OpenCodeTurn) {
  return Effect.gen(function* () {
    const pending = [...turn.steers].map(
      ([inboxId, taken]) =>
        [inboxId, taken, awaitInboxSettling(session, inboxId)] as const,
    )
    turn.steers.clear()
    session.turn = undefined
    for (const [inboxId, taken, settling] of pending) {
      const delivered = yield* withdrawOpenCodeInbox(session, inboxId, settling)
      Deferred.doneUnsafe(taken, Effect.succeed(delivered))
    }
  })
}

function openCodeSessionHoldsTurn(session: OpenCodeSession, turnId: string) {
  return Effect.gen(function* () {
    const queued = yield* openCodeRequest(
      session.server,
      "GET",
      `${session.sessionPath}/inbox`,
    ).pipe(Effect.flatMap(decodeOpenCodeInbox))
    if (
      queued.data.some((input) =>
        Option.exists(
          decodeOpenCodeTurnMark(input.payload),
          (mark) => mark.metadata[OPENCODE_TURN_MARK] === turnId,
        ),
      )
    )
      return true
    let path = `${session.sessionPath}/message?type=user&order=desc&limit=${OPENCODE_USER_MESSAGES_READ_TOGETHER}`
    for (let page = 0; page < OPENCODE_USER_MESSAGE_PAGES_READ; page += 1) {
      const listed = yield* openCodeRequest(session.server, "GET", path).pipe(
        Effect.flatMap(decodeOpenCodeMessagesPage),
      )
      if (
        listed.data.some((message) =>
          Option.exists(
            decodeOpenCodeTurnMark(message),
            (mark) => mark.metadata[OPENCODE_TURN_MARK] === turnId,
          ),
        )
      )
        return true
      const next = listed.cursor.next
      if (listed.data.length === 0 || next === undefined || next === null)
        return false
      path = `${session.sessionPath}/message?type=user&limit=${OPENCODE_USER_MESSAGES_READ_TOGETHER}&cursor=${encodeURIComponent(next)}`
    }
    return false
  })
}

function openCodeReplyText(reply: typeof OpenCodeReplySchema.Type) {
  const text = reply.content
    .flatMap((part) =>
      part.type === "text" && part.text !== undefined ? [part.text] : [],
    )
    .join("\n")
    .trim()
  return text.length > 0 ? text : undefined
}

function openCodeSessionFinishedTurn(session: OpenCodeSession, turnId: string) {
  return Effect.gen(function* () {
    const queued = yield* openCodeRequest(
      session.server,
      "GET",
      `${session.sessionPath}/inbox`,
    ).pipe(Effect.flatMap(decodeOpenCodeInbox))
    if (queued.data.length > 0) return undefined
    let idle = false
    let reply: string | undefined
    let path = `${session.sessionPath}/message?order=desc&limit=${OPENCODE_MESSAGES_READ_TOGETHER}`
    for (let page = 0; page < OPENCODE_USER_MESSAGE_PAGES_READ; page += 1) {
      const listed = yield* openCodeRequest(session.server, "GET", path).pipe(
        Effect.flatMap(decodeOpenCodeMessagesPage),
      )
      for (const message of listed.data) {
        const mark = decodeOpenCodeTurnMark(message)
        if (Option.isSome(mark))
          return idle && mark.value.metadata[OPENCODE_TURN_MARK] === turnId
            ? reply
            : undefined
        const kind = Option.match(decodeOpenCodeListedKind(message), {
          onNone: () => undefined,
          onSome: ({ type }) => type,
        })
        if (kind === "system") continue
        if (!idle) {
          if (Option.isNone(decodeOpenCodeIdle(message))) return undefined
          idle = true
          continue
        }
        if (kind !== "assistant") return undefined
        if (reply === undefined) {
          const answered = Option.getOrUndefined(decodeOpenCodeReply(message))
          reply =
            answered === undefined ? undefined : openCodeReplyText(answered)
          if (reply === undefined) return undefined
        }
      }
      const next = listed.cursor.next
      if (listed.data.length === 0 || next === undefined || next === null)
        return undefined
      path = `${session.sessionPath}/message?limit=${OPENCODE_MESSAGES_READ_TOGETHER}&cursor=${encodeURIComponent(next)}`
    }
    return undefined
  })
}

function runTurn(
  session: OpenCodeSession,
  input: ExecutorTurnInput,
  emit: (event: ProcessorStreamEvent) => void,
) {
  return Effect.gen(function* () {
    yield* lost(session)
    const model = session.ports.model
    const ended = yield* Deferred.make<OpenCodeExecutionEnd>()
    const turn: OpenCodeTurn = {
      emit,
      prompted: yield* Deferred.make<void>(),
      ended,
      steers: new Map(),
      delivered: new Set(),
      afterCompaction: input.afterCompaction,
      canceled: false,
      projector: makeOpenCodeTranscriptProjector({
        sessionId: session.sessionId,
        toolName: (name) => session.outerToolNames.get(name) ?? name,
        emitter: Executor.turn.programmaticEmitter.create({
          state: Executor.turn.streamState.create({
            turnID: input.turnId,
            existingMessages: input.history ?? [],
            prompt: input.text,
            promptParts: input.parts,
            transcriptPromptParts: input.transcript.promptParts,
            threadPrompt: input.transcript.threadPrompt,
            toolDescriptors: input.transcript.toolDescriptors,
          }),
          emitStreamEvent: emit,
        }),
        onModelTurn: () => {
          model?.beginModelTurn()
        },
        onUsage: (usage) => model?.recordModelUsage(usage),
        onDelivered: (inboxId) => {
          turn.delivered.add(inboxId)
          const taken = turn.steers.get(inboxId)
          if (taken === undefined) return
          turn.steers.delete(inboxId)
          Deferred.doneUnsafe(taken, Effect.succeed(true))
        },
        onEnded: (end) => Deferred.doneUnsafe(ended, Effect.succeed(end)),
      }),
    }
    session.turn = turn
    session.woke = false
    return yield* Effect.gen(function* () {
      const sent = yield* Effect.gen(function* () {
        const files = [
          ...promptFiles(input.parts),
          ...(yield* openCodeMessageMedia(
            input.files ?? [],
            session.primaryDir,
            session.ports.log,
          )),
        ]
        if (turn.canceled) return false
        if (input.wake?.asked === true) return true
        yield* openCodeRequest(
          session.server,
          "POST",
          `${session.sessionPath}/prompt`,
          {
            text: input.text,
            metadata: { [OPENCODE_TURN_MARK]: input.turnId },
            ...(files.length > 0 ? { files } : {}),
          },
        )
        return true
      }).pipe(
        Effect.ensuring(Deferred.done(turn.prompted, Exit.void)),
        Effect.ensuring(Effect.sync(() => input.wake?.release())),
      )
      const end = sent
        ? yield* Deferred.await(ended)
        : { kind: "interrupted" as const, reason: "user" }
      turn.projector.finish()
      yield* Effect.promise(() => session.compaction)
      const result = settled(session, turn, end)
      if (result.settlement.terminalOutcome !== "succeeded")
        yield* lost(session)
      return result
    }).pipe(Effect.ensuring(releaseTurn(session, turn)))
  })
}

function steerTurn(session: OpenCodeSession, steer: ExecutorSteer) {
  return Effect.gen(function* () {
    const turn = session.turn
    if (turn === undefined || turn.canceled) return false
    const files = yield* openCodeMessageMedia(
      steer.files ?? [],
      session.primaryDir,
      session.ports.log,
    )
    const inbox = yield* openCodeRequest(
      session.server,
      "POST",
      steer.backgroundNotice === true
        ? `${session.sessionPath}/synthetic`
        : `${session.sessionPath}/prompt`,
      steer.backgroundNotice === true
        ? { text: steer.text, description: OPENCODE_BACKGROUND_NOTICE }
        : { text: steer.text, delivery: "steer", files },
    ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(CreatedSchema)))
    const inboxId = inbox.data.id
    if (turn.delivered.has(inboxId)) return true
    if (session.turn !== turn)
      return yield* withdrawOpenCodeInbox(
        session,
        inboxId,
        awaitInboxSettling(session, inboxId),
      )
    const taken = yield* Deferred.make<boolean>()
    turn.steers.set(inboxId, taken)
    return yield* Deferred.await(taken)
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        session.ports.log(`OpenCode refused steering: ${error.message}`)
        return false
      }),
    ),
  )
}

function interruptTurn(session: OpenCodeSession) {
  return Effect.gen(function* () {
    const turn = session.turn
    if (turn === undefined || turn.canceled) return
    turn.canceled = true
    yield* Deferred.await(turn.prompted)
    if (session.turn !== turn) return
    yield* openCodeRequest(
      session.server,
      "POST",
      `${session.sessionPath}/interrupt`,
    ).pipe(Effect.ignore)
    yield* Effect.forkDetach(
      Effect.sleep(INTERRUPT_GRACE_MS).pipe(
        Effect.andThen(
          Deferred.succeed(turn.ended, {
            kind: "interrupted",
            reason: "grace",
          }),
        ),
      ),
    )
  })
}

function stopCompacting(session: OpenCodeSession) {
  return Effect.gen(function* () {
    const pending = session.compacting
    if (pending === undefined) return
    const inboxId = session.compactionInboxId
    if (inboxId !== undefined)
      yield* openCodeRequest(
        session.server,
        "DELETE",
        `${session.sessionPath}/inbox/${encodeURIComponent(inboxId)}`,
      ).pipe(Effect.ignore)
    yield* openCodeRequest(
      session.server,
      "POST",
      `${session.sessionPath}/interrupt`,
    ).pipe(Effect.ignore)
    yield* openCodeRequest(
      session.server,
      "POST",
      `/api/experimental/session/${encodeURIComponent(session.sessionId)}/wait`,
    ).pipe(Effect.timeoutOption(OPENCODE_STOPPED_WITHIN), Effect.ignore)
    yield* Deferred.fail(
      pending,
      new ExecutorRefusal({
        code: "opencode_compaction_stopped",
        message:
          "OpenCode's compaction between turns was stopped, so the turn that arrived runs now.",
      }),
    )
  })
}

export function makeOpenCodeExecutor() {
  const start =
    (resume: boolean) =>
    (configuration: ExecutorConfiguration, ports: ExecutorPorts) =>
      startOpenCodeAgainIfItEnds(
        openSession(configuration, ports, resume),
        (message) => Effect.sync(() => ports.log(message)),
      ).pipe(Effect.provide(openCodeLayer), Effect.runPromise)
  return Executor.make<OpenCodeSession>({
    messageMediaTypes: [
      ...Executor.imageMediaTypes,
      "audio/*",
      "video/*",
      "application/pdf",
    ],
    modelEndpointAdapters: [
      anthropicModelEndpointAdapter,
      openAiModelEndpointAdapter,
    ],
    id: OPENCODE_PROCESSOR_ID,
    name: "OpenCode",
    steersTakenEnterTheTurn: true,
    description: "Runs OpenCode's server as a native harness.",
    version: OPENCODE_PROCESSOR_VERSION,
    instructions: openCodeInstructions,
    workspace: {
      methods: OPENCODE_WORKSPACE_METHODS,
      invoke: (session, call) =>
        invokeWorkspaceTool(session.ports, call, async (args, place) => {
          if (
            !session.places ||
            !Object.hasOwn(OPENCODE_WORKSPACE_METHODS, call.name)
          )
            return workspaceRefusal("This workspace operation is unavailable.")
          const answer = await Effect.runPromise(
            session.places.run({
              tool: call.name,
              callId: call.toolCallId,
              place,
              input: args,
              signal: call.signal,
            }),
          )
          if ("error" in answer)
            return workspaceFailure(call.name, answer.error)
          return (
            openCodeWorkspaceResult(call.name, answer.result) ??
            workspaceRefusal(
              "OpenCode did not return a workspace result. Check the effect before retrying.",
            )
          )
        }),
    },
    open: start(false),
    resume: start(true),
    holdsTurn: (session, turnId) =>
      Effect.runPromise(openCodeSessionHoldsTurn(session, turnId)),
    finishedTurn: (session, turnId) =>
      Effect.runPromise(openCodeSessionFinishedTurn(session, turnId)),
    compact: (session) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* lost(session)
          const pending = yield* Deferred.make<
            OpenCodeCompaction,
            ExecutorRefusal
          >()
          session.compacting = pending
          const queued = yield* openCodeRequest(
            session.server,
            "POST",
            `${session.sessionPath}/compact`,
            {},
          )
          session.compactionInboxId = Option.getOrUndefined(
            Schema.decodeUnknownOption(CreatedSchema)(queued),
          )?.data.id
          return yield* Deferred.await(pending)
        }).pipe(
          Effect.onInterrupt(() => stopCompacting(session).pipe(Effect.ignore)),
          Effect.timeout("120 seconds"),
          Effect.ensuring(
            Effect.sync(() => {
              session.compacting = undefined
              session.compactionInboxId = undefined
            }),
          ),
        ),
      ),
    turn: (session, input, emit) =>
      runTurn(session, input, emit).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
          const failure = Cause.squash(cause)
          return failure instanceof ExecutorRefusal
            ? Effect.fail(failure)
            : Effect.succeed(
                Executor.settle.failed(
                  `OpenCode turn failed: ${Cause.pretty(cause)}`,
                  { metadata: session.metadata },
                ),
              )
        }),
        Effect.provide(openCodeLayer),
        Effect.runPromise,
      ),
    steer: (session, steer) =>
      steerTurn(session, steer).pipe(
        Effect.provide(openCodeLayer),
        Effect.runPromise,
      ),
    interrupt: (session) => Effect.runPromise(interruptTurn(session)),
    stopCompacting: (session) => Effect.runPromise(stopCompacting(session)),
    close: (session) =>
      Effect.runPromise(Scope.close(session.scope, Exit.void)),
    ended: (session) =>
      session.server.exited.then(() => "OpenCode's server ended."),
    llm: (input) => openOpenCodeLlmSession(input),
  })
}

export const openCodeExecutor = makeOpenCodeExecutor()
