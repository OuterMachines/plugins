import { openAiModelEndpointAdapter } from "@outer/plugin-helpers/model-endpoint"
import {
  CodexAppServerConnection,
  type CodexAppServerError,
  codexHandshake,
  type CodexServerRequest,
} from "#codex/codex-app-server"
import {
  codexCodeModeThreadConfig,
  listCodexFeatures,
  requireCodexCodeModeApplied,
  requireCodexCodeModeOff,
} from "#codex/codex-code-mode"
import {
  type CodexAuthMode,
  codexAuthModeForRoute,
  CodexEnvironmentError,
  CODEX_HOME_ENVIRONMENT_NAME,
  CODEX_HOST_UNROUTED_URL,
  CODEX_PERMISSIONS_PROFILE,
  codexPlaceholderTokens,
  prepareCodexPlacesOnly,
  codexThreadModelRoute,
} from "#codex/codex-environment"
import {
  acquireCodexModelEndpoint,
  type CodexProcessorDependencies,
  codexPostureRoute,
  codexRefusal,
  defaultCodexProcessorDependencies,
  processorFailure,
  recordTokenUsage,
  resolveCodexPack,
  resolveCodexPosture,
  verifyBrokeredHandshake,
} from "#codex/codex-harness"
import { CODEX_BASE_INSTRUCTIONS } from "#codex/codex-instructions"
import { openCodexLlmSession } from "#codex/codex-llm"
import {
  type CodexPlaceJudge,
  type CodexPlaces,
  type CodexPlaceDirectory,
  closeCodexPlaceBridge,
  codexPlaceDirectory,
  openCodexPlaces,
  codexPlaceIdsInstruction,
} from "#codex/codex-places"
import { codexCatalogArgs } from "#codex/codex-model-catalog"
import {
  CODEX_SKILLS_DIRECTORY,
  codexSkillInPlace,
  holdCodexSkills,
  keepGeneratedImageInPlace,
} from "#codex/codex-place-files"
import {
  captureCodexCheckpoint,
  restoreCodexCheckpoint,
} from "#codex/codex-checkpoint"
import { codexAppCall } from "#codex/codex-apps"
import {
  asRecord,
  buildMcpElicitationResponse,
  type CodexTurnOutcome,
  CodexTurnProjector,
  trimmedString,
} from "#codex/codex-transcript"
import {
  CODEX_APPS_OPTION,
  CODEX_PROCESSOR_ID,
  CODEX_PROCESSOR_VERSION,
} from "#codex/config"
import {
  CODEX_APP_TOOL,
  CODEX_APPS_MCP_SERVER,
  CODEX_COMMAND_TOOL,
  CODEX_IMAGE_GENERATION_TOOL,
  CODEX_TERMINAL_FEATURE,
  codexDeferredToolsInstruction,
  codexDefersOuterTool,
  codexOuterToolSpelling,
  codexToolThreadConfig,
} from "#codex/native-tools"
import {
  codexApprovalDecision,
  type CodexHookCommands,
  type CodexHookDecisions,
  codexPermissionHookArgs,
  codexPermissionHookTrust,
  startCodexPermissionHook,
} from "#codex/permission-hook"
import type { HarnessApproval } from "@outer/gate/contracts/space-place-permission"
import { FOLDER_INSTRUCTIONS_LARGEST_MAX_BYTES } from "@outer/gate/contracts/folder-instructions"
import { MESSAGE_FILES_DIRECTORY } from "@outer/gate/contracts/message-send"
import { CODEX_HARNESS_ID } from "#codex/version-policy"
import {
  elicitationContentOfValues,
  questionFromElicitation,
} from "@outer/gate/contracts/question"
import type {
  ProcessorMessageFile,
  ProcessorRunResult,
  ProcessorStreamEvent,
  ProcessorUserMessagePart,
} from "@outer/processor"
import {
  Executor,
  EXECUTOR_HOST_LOST,
  type ExecutorConfiguration,
  type ExecutorHostConfiguration,
  type ExecutorHostPorts,
  type ExecutorPorts,
  ExecutorRefusal,
  type ExecutorSteer,
  type ExecutorTurnInput,
  outerToolsInstruction,
} from "@outer/processor/executor"
import type { ProcessorHarnessRuntimePacks } from "@outer/processor/harness-runtime"
import { canonicalJson } from "@outer/utils/canonical-json"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import {
  Deferred,
  Effect,
  Exit,
  Layer,
  Option,
  Schema,
  Scope,
  Semaphore,
} from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"

const CANCEL_GRACE_MS = 10_000
const THREAD_CLOSE_WAIT_MS = 10_000
const CODEX_TOOL_APPROVAL_KIND = "mcp_tool_call"

type JsonValue = Schema.Schema.Type<typeof Schema.Json>
const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
type JsonRecord = Schema.Schema.Type<typeof JsonRecordSchema>

const CodexSkillListSchema = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      skills: Schema.Array(
        Schema.Struct({
          name: Schema.NonEmptyString,
          description: Schema.String,
          path: Schema.NonEmptyString,
          enabled: Schema.optional(Schema.Boolean),
        }),
      ),
    }),
  ),
})

type CodexSteer = {
  readonly text: string
  readonly shown: Deferred.Deferred<boolean>
}

type CodexTurn = {
  readonly emit: (event: ProcessorStreamEvent) => void
  readonly projector: CodexTurnProjector
  readonly started: Deferred.Deferred<string | undefined>
  readonly done: Deferred.Deferred<void>
  readonly abandoned: Deferred.Deferred<void>
  readonly toolCalls: Set<AbortController>
  readonly steers: Array<CodexSteer>
  canceled: boolean
}

type CodexTurns = { current: CodexTurn | undefined }

type CodexImageCopies = {
  expected: number
  readonly kept: Array<() => void>
}

const CODEX_IMAGE_COPY_WAIT_MS = 30_000

function imageCopiesSettled(images: CodexImageCopies, all: boolean) {
  images.expected = all ? 0 : Math.max(0, images.expected - 1)
  if (images.expected === 0) for (const kept of images.kept.splice(0)) kept()
}

function imageCopiesKept(images: CodexImageCopies) {
  if (images.expected === 0) return Promise.resolve()
  return new Promise<void>((kept) => {
    images.kept.push(kept)
    setTimeout(kept, CODEX_IMAGE_COPY_WAIT_MS)
  })
}

function expectingImageCopies(
  ports: ExecutorPorts,
  images: CodexImageCopies,
): ExecutorPorts {
  return {
    ...ports,
    authorizeNativeTool: async (request) => {
      const decision = await ports.authorizeNativeTool(request)
      if (
        request.toolName === CODEX_IMAGE_GENERATION_TOOL &&
        decision.decision === "allow"
      )
        images.expected += 1
      return decision
    },
  }
}

function modelRequestsAfterImageCopies(
  ports: ExecutorPorts,
  endpoint: { readonly baseUrl: string },
  images: CodexImageCopies,
) {
  const target = endpoint.baseUrl.replace(/\/+$/u, "")
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        ports.serveLocalHttp(async (request) => {
          const url = new URL(request.url)
          if (request.method === "POST" && url.pathname.endsWith("/responses"))
            await imageCopiesKept(images)
          return fetch(`${target}${url.pathname}${url.search}`, {
            method: request.method,
            headers: request.headers,
            body:
              request.method === "GET" || request.method === "HEAD"
                ? undefined
                : await request.arrayBuffer(),
            redirect: "manual",
            signal: request.signal,
          })
        }),
      catch: (cause) =>
        new CodexEnvironmentError({
          reason: "endpoint_unavailable",
          message:
            "Outer could not open the model endpoint that waits for Codex's generated images.",
          cause,
        }),
    }),
    (served) => Effect.promise(() => served.close()),
  )
}

type CodexCompaction = Effect.Success<ReturnType<typeof captureCodexCheckpoint>>
type CodexCompactions = {
  pending?: Deferred.Deferred<CodexCompaction, ExecutorRefusal>
  failure?: ExecutorRefusal
}

type CodexThreadRoute = {
  readonly notify: (
    method: string,
    params: JsonValue | undefined,
  ) => Promise<void>
  readonly answer: (request: CodexServerRequest) => Promise<JsonRecord>
  readonly keep: (threadId: string) => Promise<void>
}

type CodexHost = {
  readonly scope: Scope.Closeable
  readonly connection: CodexAppServerConnection
  readonly observedVersion: string
  readonly authMode: CodexAuthMode | undefined
  readonly hookPermissions: JsonRecord
  readonly allowedWebSearchModes: ReadonlyArray<string> | null
  readonly routes: Map<string, CodexThreadRoute>
  readonly loaded: Set<string>
  readonly closing: Map<string, Deferred.Deferred<void>>
  readonly offersTools: boolean
  readonly placesAdded: Set<string>
  readonly placeTurns: Semaphore.Semaphore
  readonly placeDirectory: CodexPlaceDirectory
  readonly versionCeiling: string | null
  readonly codexHome: string
}

type CodexSession = {
  readonly configuration: ExecutorConfiguration
  readonly ports: ExecutorPorts
  readonly scope: Scope.Closeable
  readonly host: CodexHost
  readonly turns: CodexTurns
  readonly compactions: CodexCompactions
  readonly hookDecisions: CodexHookDecisions
  readonly hookCommands: CodexHookCommands
  readonly threadId: string
  readonly name: { unsent: string | undefined }
  readonly settings: { applied: string | undefined }
  readonly model: string | undefined
  readonly effort: string | undefined
  readonly places: CodexSessionPlaces
}

type CodexRequestContext = {
  readonly ports: ExecutorPorts
  readonly hookDecisions: CodexHookDecisions
  readonly turns: CodexTurns
}

type CodexApprovalOverrides = {
  readonly approvalPolicy: "on-request"
  readonly approvalsReviewer: "user" | "auto_review"
  readonly permissions: typeof CODEX_PERMISSIONS_PROFILE
}

type CodexCollaborationMode = {
  readonly mode: "default"
  readonly settings: {
    readonly model: string
    readonly reasoning_effort: string | null
    readonly developer_instructions: string
  }
}

type CodexThreadSettings = CodexApprovalOverrides & {
  readonly collaborationMode?: CodexCollaborationMode
}

type CodexSessionPlaces = {
  places: CodexPlaces | undefined
  opened: boolean
}

type CodexThreadEnvironment = {
  readonly environmentId: string
  readonly cwd: string
}

type CodexTurnStartParams = Partial<CodexThreadSettings> & {
  readonly threadId: string
  readonly input: ReadonlyArray<JsonRecord>
  readonly clientUserMessageId: string
  readonly environments?: ReadonlyArray<CodexThreadEnvironment>
}

const CODEX_TURN_MESSAGE_PREFIX = "outer-turn:"
const CODEX_TURNS_READ_TOGETHER = 8
const CODEX_TURN_PAGES_READ = 16

const CodexListedTurnSchema = Schema.Struct({
  items: Schema.Array(Schema.Unknown),
  status: Schema.optional(Schema.String),
  error: Schema.optional(Schema.NullOr(Schema.Unknown)),
})
type CodexListedTurn = typeof CodexListedTurnSchema.Type
const CodexTurnsPageSchema = Schema.Struct({
  data: Schema.Array(CodexListedTurnSchema),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
})
const decodeCodexTurnsPage = Schema.decodeUnknownEffect(CodexTurnsPageSchema)
const decodeCodexUserMessage = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("userMessage"),
    clientId: Schema.String,
  }),
)
const decodeCodexAgentMessage = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("agentMessage"),
    text: Schema.String,
    phase: Schema.optional(Schema.NullOr(Schema.String)),
  }),
)
const decodeCodexItemType = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String }),
)
const CODEX_ITEMS_AFTER_A_REPLY: ReadonlySet<string> = new Set([
  "userMessage",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "webSearch",
  "imageView",
  "imageGeneration",
  "collabToolCall",
])

function codexTurnMessageId(turnId: string) {
  return `${CODEX_TURN_MESSAGE_PREFIX}${encodeURIComponent(turnId)}`
}

type CodexTurnStart = {
  readonly params: CodexTurnStartParams
  readonly settings: string
}

const CODEX_PROJECT_ROOT_MARKERS = [".git", ".outer"]
const CODEX_FOLDER_INSTRUCTIONS_MAX_BYTES =
  FOLDER_INSTRUCTIONS_LARGEST_MAX_BYTES + 65_536

type CodexThreadSelection = {
  model?: string
  model_reasoning_effort?: string
}

type CodexThreadParams = {
  readonly config: JsonRecord
  readonly cwd: string
  developerInstructions?: string
  serviceTier?: string
}

type CodexThreadStartParams = CodexThreadParams & {
  readonly baseInstructions: string
  readonly experimentalRawEvents: false
  readonly persistExtendedHistory: true
}

type CodexThreadInput = {
  readonly config: JsonRecord
  readonly cwd: string
  readonly developerInstructions: string
  readonly speed: ExecutorConfiguration["speed"]
}

type CodexOpenedThread = {
  readonly id: string
  readonly path: string | undefined
}

type CodexThreadSession = { session: string | undefined }

type CodexSavedThread = {
  readonly threadId: string
  readonly conversation: string
}

const codexLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)

const codexAudioTypes = [
  "audio/wav",
  "audio/mpeg",
  "audio/mp4",
  "audio/webm",
  "audio/ogg",
]

function codexLocalMedia(mediaType: string, path: string): JsonRecord[] {
  if (!path) return []
  if (codexAudioTypes.includes(mediaType)) return [{ type: "localAudio", path }]
  return Executor.imageMediaTypes.some((type) => type === mediaType)
    ? [{ type: "localImage", path }]
    : []
}

function codexMessageMedia(
  files: ReadonlyArray<ProcessorMessageFile>,
  primaryDir: string,
  log: (message: string) => void,
) {
  return Executor.messageMedia(files, primaryDir, log).pipe(
    Effect.map((media) =>
      media.flatMap(({ file, path }) => codexLocalMedia(file.mediaType, path)),
    ),
  )
}

function codexTurnInput(
  prompt: string,
  promptParts: ReadonlyArray<ProcessorUserMessagePart> | undefined,
  media: ReadonlyArray<JsonRecord>,
): ReadonlyArray<JsonRecord> {
  const parts = (promptParts ?? []).flatMap((part): JsonRecord[] => {
    if (part.type === "input_image")
      return [{ type: "image", url: part.imageUrl }]
    if (part.type === "file")
      return codexLocalMedia(part.mime, (part.hostUrl ?? part.url).trim())
    if (part.type === "mention")
      return [{ type: "mention", name: part.name, path: part.path }]
    return []
  })
  return [{ type: "text", text: prompt, text_elements: [] }, ...parts, ...media]
}

const CODEX_NATIVE_ITEM_TYPES = new Set([
  "commandExecution",
  "fileChange",
  "imageView",
  "imageGeneration",
])

function keepGeneratedImage(
  params: JsonValue | undefined,
  ports: ExecutorPorts,
  placed: CodexSessionPlaces,
): Effect.Effect<string | undefined, never, FileSystem | Path> {
  return Effect.gen(function* () {
    const item = asRecord(asRecord(params).item)
    const saved = trimmedString(item.savedPath)
    if (item.type !== "imageGeneration" || saved === undefined) return undefined
    const primary = placed.places?.placeOf(undefined)
    const places = ports.places
    return places === undefined || primary === undefined
      ? undefined
      : yield* keepGeneratedImageInPlace({
          places,
          placeId: primary.place.placeId,
          folder: primary.cwd,
          saved,
        })
  })
}

function codexCompletedNativeCallId(
  method: string,
  params: JsonValue | undefined,
) {
  if (method !== "item/completed") return undefined
  const item = asRecord(asRecord(params).item)
  const type = trimmedString(item.type)
  return type !== undefined &&
    (CODEX_NATIVE_ITEM_TYPES.has(type) ||
      (type === "mcpToolCall" && item.server === CODEX_APPS_MCP_SERVER))
    ? trimmedString(item.id)
    : undefined
}

function steersShown(
  turn: CodexTurn,
  method: string,
  params: JsonValue | undefined,
) {
  const item = asRecord(asRecord(params).item)
  if (
    (method !== "item/started" && method !== "item/completed") ||
    item.type !== "userMessage" ||
    !Array.isArray(item.content)
  )
    return []
  return item.content.flatMap((part) => {
    const at = turn.steers.findIndex(
      (steer) => steer.text === asRecord(part).text,
    )
    return at === -1 ? [] : turn.steers.splice(at, 1)
  })
}

function requireCodexToolFeatures(
  features: ReadonlyMap<string, { readonly enabled: boolean }>,
  config: Readonly<Record<string, JsonValue>>,
): Effect.Effect<void, CodexEnvironmentError> {
  const mismatches = Object.entries(config).flatMap(([key, wanted]) => {
    if (!key.startsWith("features.") || typeof wanted !== "boolean") return []
    const flag = key.slice("features.".length)
    const listed = features.get(flag)
    if (listed === undefined)
      return flag === CODEX_TERMINAL_FEATURE
        ? [`${flag} is not a feature this Codex lists`]
        : []
    return listed.enabled === wanted
      ? []
      : [`${flag} is ${listed.enabled ? "on" : "off"} for the thread`]
  })
  return mismatches.length === 0
    ? Effect.void
    : Effect.fail(
        new CodexEnvironmentError({
          reason: "config_mismatch",
          message:
            "This Codex did not apply the tool settings this Task's tools need, so it does not run.",
          mismatches,
        }),
      )
}

const CodexConfigRequirementsSchema = Schema.Struct({
  requirements: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        allowedWebSearchModes: Schema.optional(
          Schema.NullOr(Schema.Array(Schema.String)),
        ),
      }),
    ),
  ),
})

function readCodexWebSearchModes(
  connection: Pick<CodexAppServerConnection, "request">,
): Effect.Effect<
  ReadonlyArray<string> | null,
  CodexEnvironmentError | CodexAppServerError
> {
  return connection.request("configRequirements/read", {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(CodexConfigRequirementsSchema)),
    Effect.map((read) => read.requirements?.allowedWebSearchModes ?? null),
    Effect.mapError((cause) =>
      cause._tag === "CodexAppServerError"
        ? cause
        : new CodexEnvironmentError({
            reason: "config_mismatch",
            message:
              "This Codex could not report the web search modes it allows, so Outer cannot confirm web search is set as this Task's tools need.",
            mismatches: [
              `web_search requirements unreadable: ${cause.message}`,
            ],
          }),
    ),
  )
}

function requireCodexWebSearchMode(
  allowed: ReadonlyArray<string> | null,
  wanted: string,
): Effect.Effect<void, CodexEnvironmentError> {
  return allowed === null || allowed.includes(wanted)
    ? Effect.void
    : Effect.fail(
        new CodexEnvironmentError({
          reason: "config_mismatch",
          message:
            "This Codex did not apply the tool settings this Task's tools need, so it does not run.",
          mismatches: [
            `web_search ${wanted} is not among the modes this computer's Codex requirements allow (${allowed.join(", ")})`,
          ],
        }),
      )
}

function codexThreadParams(input: CodexThreadInput): CodexThreadParams {
  const params: CodexThreadParams = { config: input.config, cwd: input.cwd }
  if (input.developerInstructions)
    params.developerInstructions = input.developerInstructions
  if (input.speed.kind === "service_tier")
    params.serviceTier = input.speed.serviceTierId
  return params
}

function openedThread(
  response: JsonValue | undefined,
): CodexOpenedThread | undefined {
  const thread = asRecord(asRecord(response).thread)
  const id = trimmedString(thread.id)
  return id === undefined ? undefined : { id, path: trimmedString(thread.path) }
}

const ROLLOUT_DAY = /^rollout-(\d{4})-(\d{2})-(\d{2})T/u

function rolloutWhereCodexFindsIt(host: CodexHost, saved: CodexSavedThread) {
  return Effect.gen(function* () {
    const home = host.codexHome
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const name = path.basename(saved.conversation)
    const day = ROLLOUT_DAY.exec(name)
    if (day === null) return
    const folder = path.join(home, "sessions", ...day.slice(1, 4))
    const link = path.join(folder, name)
    const points = yield* fileSystem.readLink(link).pipe(Effect.option)
    if (Option.isSome(points) && points.value === saved.conversation) return
    if (Option.isNone(points) && (yield* fileSystem.exists(link))) return
    yield* fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 })
    yield* fileSystem.remove(link, { force: true })
    yield* fileSystem.symlink(saved.conversation, link)
  })
}

function resumeCodexThread(
  host: CodexHost,
  saved: CodexSavedThread,
  input: CodexThreadInput,
) {
  return rolloutWhereCodexFindsIt(host, saved).pipe(
    Effect.mapError((error) =>
      Executor.cannotResume(
        `Codex's thread ${saved.threadId} could not be put where Codex finds it: ${error.message}`,
      ),
    ),
    Effect.andThen(resumeOpened(host, saved, input)),
  )
}

function resumeOpened(
  host: CodexHost,
  saved: CodexSavedThread,
  input: CodexThreadInput,
) {
  return host.connection
    .request("thread/resume", {
      ...codexThreadParams(input),
      threadId: saved.threadId,
      ...(host.loaded.has(saved.threadId) ? {} : { path: saved.conversation }),
    })
    .pipe(
      Effect.as(saved.threadId),
      Effect.mapError((error) =>
        Executor.cannotResume(
          `Codex could not reopen its thread ${saved.threadId}: ${error.message}`,
        ),
      ),
    )
}

function startCodexThread(host: CodexHost, input: CodexThreadInput) {
  return Effect.gen(function* () {
    const params: CodexThreadStartParams = {
      ...codexThreadParams(input),
      baseInstructions: CODEX_BASE_INSTRUCTIONS,
      experimentalRawEvents: false,
      persistExtendedHistory: true,
    }
    const started = openedThread(
      yield* host.connection.request("thread/start", params),
    )
    if (started === undefined)
      return yield* processorFailure("Codex did not return a thread id.")
    if (started.path === undefined)
      return yield* processorFailure(
        "Codex did not say where it keeps its new thread.",
      )
    return { id: started.id, path: started.path }
  })
}

function conversationFile(
  configuration: ExecutorConfiguration,
  hostPath: string,
) {
  return Effect.map(Path, (path) =>
    path.join(
      configuration.workspace.processorDir,
      "codex-threads",
      path.basename(hostPath),
    ),
  )
}

function keepConversationInProcessorFolder(hostPath: string, own: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    yield* fileSystem.makeDirectory(path.dirname(own), {
      recursive: true,
      mode: 0o700,
    })
    yield* fileSystem.makeDirectory(path.dirname(hostPath), {
      recursive: true,
      mode: 0o700,
    })
    const linked = yield* fileSystem.readLink(hostPath).pipe(Effect.option)
    if (Option.isSome(linked)) return
    yield* Effect.gen(function* () {
      if (yield* fileSystem.exists(hostPath))
        yield* fileSystem.rename(hostPath, own)
      yield* fileSystem.symlink(own, hostPath)
    }).pipe(Effect.retry({ times: 1 }))
  })
}

function requestCodexInput(
  ports: Pick<ExecutorPorts, "requestInput">,
  request: CodexServerRequest,
): Promise<JsonRecord> {
  return Effect.gen(function* () {
    const params = asRecord(request.params)
    const asked = questionFromElicitation(params.requestedSchema)
    if (asked === undefined)
      return buildMcpElicitationResponse({ decision: "decline", content: {} })
    const reply = yield* Effect.tryPromise(() =>
      ports.requestInput({
        requestId: `codex:${request.id}`,
        message:
          trimmedString(params.message) ?? "A connected tool needs your input.",
        fields: asked.fields,
      }),
    )
    const content = yield* Schema.decodeUnknownEffect(JsonRecordSchema)(
      elicitationContentOfValues({
        types: asked.types,
        values: reply.values ?? {},
      }),
    )
    return buildMcpElicitationResponse({
      decision: reply.decision,
      content,
    })
  }).pipe(Effect.runPromise)
}

function answerServerRequest(
  context: CodexRequestContext,
  request: CodexServerRequest,
): Promise<JsonRecord> {
  switch (request.method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return Effect.runPromise(
        codexApprovalDecision({
          ports: context.ports,
          decisions: context.hookDecisions,
          method: request.method,
          params: request.params,
        }).pipe(
          Effect.tap((decision) =>
            Effect.sync(() => {
              if (decision.decision === "decline")
                context.ports.log(`Codex ${request.method} was declined.`)
            }),
          ),
        ),
      )
    case "item/permissions/requestApproval":
      return Promise.resolve({ permissions: {} })
    case "mcpServer/elicitation/request":
      if (
        asRecord(asRecord(request.params)._meta).codex_approval_kind ===
        CODEX_TOOL_APPROVAL_KIND
      ) {
        context.ports.log(
          "Codex asked to approve an MCP tool call that Outer's permission check had already decided, so it was declined.",
        )
        return Promise.resolve(
          buildMcpElicitationResponse({ decision: "decline", content: {} }),
        )
      }
      return requestCodexInput(context.ports, request)
    default:
      context.ports.log(`Codex sent an unhandled request: ${request.method}`)
      return Promise.reject(
        new Error(`Outer does not answer Codex ${request.method} requests.`),
      )
  }
}

function threadOf(method: string, params: JsonValue | undefined) {
  const record = asRecord(params)
  return method === "thread/started"
    ? trimmedString(asRecord(record.thread).id)
    : trimmedString(record.threadId)
}

function helperThreadOf(params: JsonValue | undefined) {
  const item = asRecord(asRecord(params).item)
  return item.type === "subAgentActivity"
    ? trimmedString(item.agentThreadId)
    : undefined
}

function codexThreadClosed(
  threads: Pick<CodexHost, "loaded" | "closing">,
  params: JsonValue | undefined,
) {
  const threadId = trimmedString(asRecord(params).threadId)
  if (threadId === undefined) return Promise.resolve()
  threads.loaded.delete(threadId)
  const waiting = threads.closing.get(threadId)
  return waiting === undefined
    ? Promise.resolve()
    : Effect.runPromise(
        Deferred.succeed(waiting, undefined).pipe(Effect.asVoid),
      )
}

async function routeNotification(
  routes: Map<string, CodexThreadRoute>,
  method: string,
  params: JsonValue | undefined,
) {
  const threadId = threadOf(method, params)
  const route = threadId === undefined ? undefined : routes.get(threadId)
  if (threadId === undefined || route === undefined) return
  const helper = helperThreadOf(params)
  if (helper !== undefined && !routes.has(helper)) {
    routes.set(helper, route)
    await route.keep(helper)
  }
  await route.keep(threadId)
  await route.notify(method, params)
}

function routeRequest(
  routes: Map<string, CodexThreadRoute>,
  request: CodexServerRequest,
) {
  const threadId = trimmedString(asRecord(request.params).threadId)
  const route = threadId === undefined ? undefined : routes.get(threadId)
  return route === undefined
    ? Promise.reject(
        new Error(
          `Codex ${request.method} names no thread of a live Outer session, so it is refused.`,
        ),
      )
    : route.answer(request)
}

function codexAudioModel(configuration: ExecutorHostConfiguration) {
  const model = configuration.model
  if (
    !model ||
    !codexAudioTypes.some((mime) =>
      Executor.acceptsMediaType(model.input, mime),
    )
  )
    return undefined
  return {
    slug: model.id,
    images: Executor.imageMediaTypes.some((mime) =>
      Executor.acceptsMediaType(model.input, mime),
    ),
  }
}

function codexHostKey(
  configuration: ExecutorHostConfiguration,
  runtimePacks: ProcessorHarnessRuntimePacks,
  dependencies: CodexProcessorDependencies,
) {
  return Effect.gen(function* () {
    const resolution = yield* resolveCodexPack(
      runtimePacks,
      dependencies.versionCeiling,
    )
    const route = yield* codexPostureRoute(configuration, resolution)
    return canonicalJson({
      harness: CODEX_HARNESS_ID,
      version: resolution.version,
      contentAddress: resolution.contentAddress,
      source: resolution.source,
      executorClass: configuration.executorClass,
      offersTools: configuration.offersTools,
      audioModel: codexAudioModel(configuration) ?? null,
      authMode:
        route === undefined
          ? null
          : yield* codexAuthModeForRoute(route.routeId),
    })
  })
}

function answerCodexTokenRefresh(request: Request) {
  if (new URL(request.url).pathname !== "/oauth/token")
    return Promise.resolve(
      openAiModelEndpointAdapter.errorResponse({
        kind: "not_found",
        code: "codex_host_token_endpoint",
        message: "Codex's host endpoint answers only Codex's token refresh.",
      }),
    )
  if (request.method !== "POST")
    return Promise.resolve(
      openAiModelEndpointAdapter.errorResponse({
        kind: "method_not_allowed",
        code: "codex_host_token_endpoint_method",
        message: "Codex's token refresh accepts only POST.",
      }),
    )
  return Promise.resolve(
    Response.json(codexPlaceholderTokens, {
      headers: { "cache-control": "no-store" },
    }),
  )
}

function serveCodexTokenEndpoint(ports: ExecutorHostPorts) {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () => ports.serveLocalHttp(answerCodexTokenRefresh),
      catch: (cause) =>
        new CodexEnvironmentError({
          reason: "endpoint_unavailable",
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    }),
    (endpoint) =>
      Effect.promise(() => endpoint.close()).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Codex's token refresh endpoint did not close.", {
            cause,
          }),
        ),
      ),
  ).pipe(
    Effect.map((endpoint) => endpoint.baseUrl),
    Effect.catch((cause) =>
      Effect.sync(() => {
        ports.log(
          `Codex's host could not serve its token refresh, so Codex cannot refresh its sign-in placeholder here: ${cause.message}`,
        )
        return CODEX_HOST_UNROUTED_URL
      }),
    ),
  )
}

function startCodexHost(
  configuration: ExecutorHostConfiguration,
  ports: ExecutorHostPorts,
  dependencies: CodexProcessorDependencies,
) {
  return Effect.gen(function* () {
    const resolution = yield* resolveCodexPack(
      ports.runtimePacks,
      dependencies.versionCeiling,
    )
    const route = yield* codexPostureRoute(configuration, resolution)
    const authMode =
      route === undefined
        ? undefined
        : yield* codexAuthModeForRoute(route.routeId)
    const scope = yield* Scope.make()
    return yield* Effect.gen(function* () {
      const posture = yield* resolveCodexPosture(
        {
          folder: ports.folder,
          route,
          endpointBaseUrl: CODEX_HOST_UNROUTED_URL,
          tokenEndpointBaseUrl:
            authMode === "chatgpt"
              ? yield* serveCodexTokenEndpoint(ports)
              : CODEX_HOST_UNROUTED_URL,
        },
        dependencies,
      )
      const codexHome = posture.spawn.env[CODEX_HOME_ENVIRONMENT_NAME]
      if (posture.kind !== "brokered" || codexHome === undefined)
        return yield* processorFailure(
          "Codex thinks on this Space's manager computer only with a home of its own there.",
        )
      yield* prepareCodexPlacesOnly(codexHome)
      const routes = new Map<string, CodexThreadRoute>()
      const threads: Pick<CodexHost, "loaded" | "closing"> = {
        loaded: new Set(),
        closing: new Map(),
      }
      const spawn = {
        grantRef: resolution.grantRef,
        cwd: ports.folder,
        env: posture.spawn.env,
        ...(posture.spawn.placeholderSlots
          ? { placeholderSlots: posture.spawn.placeholderSlots }
          : {}),
      }
      const catalogArgs = yield* codexCatalogArgs({
        runtimePacks: ports.runtimePacks,
        spawn,
        folder: ports.folder,
        audioModel: codexAudioModel(configuration),
        offersTools: configuration.offersTools,
      }).pipe(
        Effect.mapError((cause) =>
          processorFailure(
            "Outer could not give Codex its model catalog.",
            cause,
          ),
        ),
      )
      const connection: CodexAppServerConnection = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            new CodexAppServerConnection(
              ports.runtimePacks.spawn({
                ...spawn,
                args: [
                  ...codexPermissionHookArgs(CODEX_HOST_UNROUTED_URL),
                  ...catalogArgs,
                  "app-server",
                ],
              }),
              {
                onNotification: (method, params) =>
                  method === "thread/closed"
                    ? codexThreadClosed(threads, params)
                    : routeNotification(routes, method, params),
                onServerRequest: (request) => routeRequest(routes, request),
                onStderr: (text) =>
                  ports.log(`Codex stderr: ${text.trimEnd()}`),
              },
            ),
          catch: (cause) =>
            processorFailure("Outer could not start Codex.", cause),
        }),
        (opened) => Effect.promise(() => opened.close()),
      )
      const handshake = yield* codexHandshake(
        connection,
        resolution.version,
        dependencies.versionCeiling,
      )
      if (posture.kind === "brokered")
        yield* verifyBrokeredHandshake(posture, handshake)
      const hookPermissions = yield* codexPermissionHookTrust(
        yield* connection.request("hooks/list", { cwds: [ports.folder] }),
      ).pipe(
        Effect.mapError((cause) =>
          processorFailure(
            "Codex did not acknowledge the place permission hook.",
            cause,
          ),
        ),
      )
      const placeDirectory = codexPlaceDirectory(ports.claimLocalHttpPort)
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => closeCodexPlaceBridge(placeDirectory)),
      )
      return {
        scope,
        connection,
        observedVersion: handshake.observedVersion,
        authMode: posture.kind === "brokered" ? posture.authMode : undefined,
        hookPermissions,
        allowedWebSearchModes: yield* readCodexWebSearchModes(connection),
        routes,
        ...threads,
        offersTools: configuration.offersTools,
        placesAdded: new Set(),
        placeTurns: yield* Semaphore.make(1),
        placeDirectory,
        versionCeiling: dependencies.versionCeiling,
        codexHome,
      } satisfies CodexHost
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    )
  })
}

function savedCodexThread(configuration: ExecutorConfiguration) {
  return Effect.gen(function* () {
    const threadId = yield* Executor.harnessSession.saved(
      configuration,
      "codex",
    )
    const conversation = yield* Executor.harnessSession.saved(
      configuration,
      "codex-conversation",
    )
    const kept = yield* (yield* FileSystem)
      .exists(conversation)
      .pipe(Effect.orElseSucceed(() => false))
    if (!kept)
      return yield* Executor.cannotResume(
        `Codex's thread ${threadId} has no saved conversation in this Task's folder.`,
      )
    return { threadId, conversation } satisfies CodexSavedThread
  })
}

function sessionNotification(input: {
  readonly host: CodexHost
  readonly ports: ExecutorPorts
  readonly turns: CodexTurns
  readonly compactions: CodexCompactions
  readonly placed: CodexSessionPlaces
  readonly images: CodexImageCopies
}) {
  const { host, ports, turns, compactions, placed, images } = input
  return async (method: string, params: JsonValue | undefined) => {
    const turn = turns.current
    if (method === "item/autoApprovalReview/completed")
      ports.log(codexAutoReviewNote(params))
    if (
      method === "turn/completed" &&
      asRecord(asRecord(params).turn).status === "failed" &&
      compactions.pending !== undefined
    ) {
      const failure = codexRefusal(
        processorFailure("Codex's manual compaction failed."),
      )
      compactions.failure = failure
      await Effect.runPromise(Deferred.fail(compactions.pending, failure))
    }
    if (
      method === "item/completed" &&
      asRecord(asRecord(params).item).type === "contextCompaction"
    ) {
      await Effect.runPromise(
        captureCodexCheckpoint(
          host.connection,
          trimmedString(asRecord(params).threadId) ?? "",
        ).pipe(
          Effect.provide(codexLayer),
          Effect.mapError((cause) =>
            codexRefusal(
              processorFailure(
                "Codex's native compaction checkpoint could not be captured.",
                cause,
              ),
            ),
          ),
          Effect.matchEffect({
            onSuccess: (head) =>
              Effect.gen(function* () {
                turn?.emit({
                  type: "executor.compacted",
                  harness: CODEX_PROCESSOR_ID,
                  ...head,
                })
                if (compactions.pending !== undefined)
                  yield* Deferred.succeed(compactions.pending, head)
              }),
            onFailure: (cause) =>
              Effect.gen(function* () {
                compactions.failure = cause
                if (compactions.pending !== undefined)
                  yield* Deferred.fail(compactions.pending, cause)
              }),
          }),
        ),
      )
    }
    if (!turn) return
    for (const steer of steersShown(turn, method, params))
      await Effect.runPromise(Deferred.succeed(steer.shown, true))
    if (method === "thread/tokenUsage/updated" && host.authMode !== undefined)
      recordTokenUsage(ports.model, params)
    const kept =
      method === "item/completed"
        ? await Effect.runPromise(
            keepGeneratedImage(params, ports, placed).pipe(
              Effect.provide(codexLayer),
              Effect.ensuring(
                Effect.sync(() => {
                  if (
                    asRecord(asRecord(params).item).type === "imageGeneration"
                  )
                    imageCopiesSettled(images, false)
                }),
              ),
            ),
          )
        : undefined
    if (method === "turn/completed") imageCopiesSettled(images, true)
    const completed = codexCompletedNativeCallId(method, params)
    if (completed !== undefined)
      await ports.recordNativeToolResult({ toolCallId: completed })
    await turn.projector.handleNotification(
      method,
      kept === undefined
        ? params
        : {
            ...asRecord(params),
            item: { ...asRecord(asRecord(params).item), savedPath: kept },
          },
    )
  }
}

function releaseCodexThread(
  host: CodexHost,
  route: CodexThreadRoute,
  threadId: string,
) {
  return Effect.gen(function* () {
    for (const [id, routed] of host.routes)
      if (routed === route) host.routes.delete(id)
    if (!host.connection.alive) return
    yield* host.connection
      .request("thread/backgroundTerminals/clean", { threadId })
      .pipe(Effect.ignore)
    const closed = yield* Deferred.make<void>()
    host.closing.set(threadId, closed)
    const left = yield* host.connection
      .request("thread/unsubscribe", { threadId })
      .pipe(Effect.option)
    if (Option.isSome(left) && asRecord(left.value).status === "notLoaded")
      host.loaded.delete(threadId)
    else if (Option.isSome(left))
      yield* Deferred.await(closed).pipe(
        Effect.timeoutOption(THREAD_CLOSE_WAIT_MS),
      )
    if (host.closing.get(threadId) === closed) host.closing.delete(threadId)
  })
}

function codexPlaceJudge(ports: ExecutorPorts): CodexPlaceJudge {
  return ({ place, toolCallId, command, outsideSandbox }) =>
    ports
      .authorizeNativeTool({
        toolName: CODEX_COMMAND_TOOL,
        ...(toolCallId === undefined ? {} : { toolCallId }),
        arguments:
          outsideSandbox === true
            ? { command, outsideSandbox: true }
            : { command },
        placeId: place.place.placeId,
      })
      .then((decision) => {
        if (decision.decision === "deny")
          return { allowed: false as const, message: decision.message }
        const changed = decision.changedArguments?.command
        return typeof changed === "string"
          ? { allowed: true as const, command: changed }
          : { allowed: true as const }
      })
}

function openSessionPlaces(input: {
  readonly host: CodexHost
  readonly ports: ExecutorPorts
  readonly thread: () => string | undefined
  readonly ownsThread: (threadId: string) => boolean
  readonly placed: CodexSessionPlaces
  readonly scope: Scope.Closeable
  readonly hostingPlaces: ReadonlyArray<string> | undefined
  readonly folderNames: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    const places = yield* openCodexPlaces({
      folderNames: input.folderNames,
      ports: input.ports,
      thread: input.thread,
      ownsThread: input.ownsThread,
      judge: codexPlaceJudge(input.ports),
      directory: input.host.placeDirectory,
      ...(input.hostingPlaces === undefined
        ? {}
        : { hostingPlaces: input.hostingPlaces }),
    })
    if (places === undefined) return undefined
    yield* Scope.addFinalizer(
      input.scope,
      Effect.promise(() => places.close()),
    )
    return places
  }).pipe(
    Effect.mapError((cause) =>
      processorFailure(
        `Codex could not reach this Task's places: ${cause.message}`,
        cause,
      ),
    ),
  )
}

function holdSessionPlaces(host: CodexHost, placed: CodexSessionPlaces) {
  return Effect.gen(function* () {
    const places = placed.places
    if (places === undefined) return
    for (const place of places.places) {
      if (host.placesAdded.has(place.id)) continue
      yield* host.connection.request("environment/add", {
        environmentId: place.id,
        execServerUrl: places.url(place),
        authBearerToken: places.token,
      })
      host.placesAdded.add(place.id)
    }
  })
}

function openCodexSession(
  configuration: ExecutorConfiguration,
  ports: ExecutorPorts,
  host: CodexHost | undefined,
  resume: boolean,
) {
  return Effect.gen(function* () {
    if (host === undefined)
      return yield* processorFailure(
        "Codex opens its sessions only in its instance's Codex host.",
      )
    const saving = savedCodexThread(configuration)
    const saved = resume
      ? yield* saving
      : configuration.checkpoint === undefined
        ? yield* saving.pipe(Effect.orElseSucceed(() => undefined))
        : undefined
    const scope = yield* Scope.make()
    return yield* Effect.gen(function* () {
      const { primaryDir: cwd } = configuration.workspace
      const route = configuration.route
      const images: CodexImageCopies = { expected: 0, kept: [] }
      const acquired =
        host.authMode === undefined || route === undefined
          ? undefined
          : yield* acquireCodexModelEndpoint(ports.model, route.routeId)
      const endpoint =
        acquired === undefined || ports.places?.defaultPlace === undefined
          ? acquired
          : yield* modelRequestsAfterImageCopies(ports, acquired, images)
      const threadRoute =
        host.authMode === undefined || endpoint === undefined
          ? {}
          : codexThreadModelRoute(endpoint.baseUrl, host.authMode)
      const thread: CodexThreadSession = { session: undefined }
      const hookDecisions: CodexHookDecisions = new Map()
      const hookCommands: CodexHookCommands = new Map()
      const apps =
        host.authMode === "chatgpt" &&
        configuration.settings.options?.[CODEX_APPS_OPTION] === true &&
        configuration.nativeTools.includes(CODEX_APP_TOOL)
      const placed: CodexSessionPlaces = {
        places: undefined,
        opened: false,
      }
      const permissionServer = yield* startCodexPermissionHook(
        expectingImageCopies(ports, images),
        hookDecisions,
        hookCommands,
        new Set(
          configuration.tools
            .map((tool) => tool.name)
            .map(codexOuterToolSpelling(configuration.tools)),
        ),
        () => thread.session,
        () => placed.places,
        apps
          ? (hookToolName) =>
              codexAppCall(host.connection, thread.session, hookToolName)
          : undefined,
      ).pipe(
        Effect.mapError((cause) =>
          processorFailure("Codex place permission hook failed.", cause),
        ),
      )
      const connection = host.connection
      const effective = asRecord(
        asRecord(
          yield* connection.request("config/read", {
            includeLayers: false,
            cwd,
          }),
        ).config,
      )
      const serveOuterTools = (deferred: boolean) => {
        const tools = configuration.tools
          .filter((tool) => codexDefersOuterTool(tool) === deferred)
          .map((tool) => tool.name)
        return tools.length === 0
          ? Effect.succeed(undefined)
          : Effect.tryPromise({
              try: () => ports.outerMcp.serveHttp({ tools }),
              catch: (cause) =>
                processorFailure(
                  "Outer could not open its MCP server for Codex.",
                  cause,
                ),
            })
      }
      const outerServer = yield* serveOuterTools(false)
      const outerDeferredServer = yield* serveOuterTools(true)
      const toolConfig = codexToolThreadConfig({
        nativeTools: configuration.nativeTools,
        apps,
        offersTools: host.offersTools,
        mcpServers: Object.keys(asRecord(effective.mcp_servers)),
        permissionServer,
        outerServer,
        outerDeferredServer,
      })
      const chosenModel = Executor.modelOf(configuration).id.trim()
      const model = chosenModel && chosenModel !== "codex" ? chosenModel : ""
      const reasoning = configuration.reasoning
      const selection: CodexThreadSelection = {}
      if (model) selection.model = model
      if (reasoning.kind === "set")
        selection.model_reasoning_effort = reasoning.value
      const configured = {
        ...configuration,
        systemPrompt: [
          configuration.systemPrompt,
          yield* codexSkillContext(connection, cwd, ports, scope),
          configuration.nativeTools.includes(CODEX_IMAGE_GENERATION_TOOL)
            ? `An image you make with the image generation tool is copied into ${MESSAGE_FILES_DIRECTORY}/ under the file name Codex reports for it. Your person sees it only when you send it with send_message, naming ${MESSAGE_FILES_DIRECTORY}/<name> in its files. The folder Codex says it saved the image in is on the computer you think on, which none of your places holds: open, copy or send the image only at ${MESSAGE_FILES_DIRECTORY}/<name>.`
            : "",
        ]
          .filter((part) => part.trim().length > 0)
          .join("\n\n"),
      }
      const input: CodexThreadInput = {
        config: {
          ...selection,
          ...host.hookPermissions,
          ...toolConfig,
          ...threadRoute,
          project_root_markers: CODEX_PROJECT_ROOT_MARKERS,
          ...(ports.places?.defaultPlace === undefined
            ? {}
            : { project_doc_max_bytes: CODEX_FOLDER_INSTRUCTIONS_MAX_BYTES }),
          thread_unload_delay_secs: 0,
          "skills.include_instructions": false,
          include_collaboration_mode_instructions: false,
          ...codexCodeModeThreadConfig(configuration.ownCodeMode),
        },
        cwd,
        developerInstructions: configured.systemPrompt,
        speed: configuration.speed,
      }
      const turns: CodexTurns = { current: undefined }
      const compactions: CodexCompactions = {}
      const context: CodexRequestContext = {
        ports,
        hookDecisions,
        turns,
      }
      const kept = new Set<string>()
      const sessionRoute: CodexThreadRoute = {
        notify: sessionNotification({
          host,
          ports,
          turns,
          compactions,
          placed,
          images,
        }),
        answer: (request) => answerServerRequest(context, request),
        keep: (threadId) =>
          kept.has(threadId)
            ? Promise.resolve()
            : host.connection.request("thread/read", { threadId }).pipe(
                Effect.flatMap((read) => {
                  const conversation = openedThread(read)?.path
                  return conversation === undefined
                    ? Effect.void
                    : conversationFile(configuration, conversation).pipe(
                        Effect.flatMap((own) =>
                          keepConversationInProcessorFolder(conversation, own),
                        ),
                      )
                }),
                Effect.andThen(
                  Effect.sync(() => {
                    kept.add(threadId)
                  }),
                ),
                Effect.catch((cause) =>
                  Effect.sync(() =>
                    ports.log(
                      `Codex's helper thread ${threadId} is not yet kept in this Task's folder: ${cause.message}`,
                    ),
                  ),
                ),
                Effect.provide(codexLayer),
                Effect.runPromise,
              ),
      }
      const routed = (threadId: string) =>
        Effect.gen(function* () {
          kept.add(threadId)
          host.routes.set(threadId, sessionRoute)
          yield* Scope.addFinalizer(
            scope,
            releaseCodexThread(host, sessionRoute, threadId),
          )
        })
      const starting = Effect.gen(function* () {
        const started = yield* startCodexThread(host, input)
        yield* routed(started.id)
        const own = yield* conversationFile(configuration, started.path)
        yield* keepConversationInProcessorFolder(started.path, own).pipe(
          Effect.andThen(
            Executor.harnessSession.save(configuration, "codex", started.id),
          ),
          Effect.andThen(
            Executor.harnessSession.save(
              configuration,
              "codex-conversation",
              own,
            ),
          ),
          Effect.mapError((cause) =>
            processorFailure(
              "Outer could not keep Codex's thread in this Task's folder.",
              cause,
            ),
          ),
        )
        return started.id
      })
      const threadId =
        saved === undefined
          ? yield* starting
          : yield* routed(saved.threadId).pipe(
              Effect.andThen(resumeCodexThread(host, saved, input)),
              Effect.catchIf(
                () => !resume,
                () =>
                  Effect.sync(() => host.routes.delete(saved.threadId)).pipe(
                    Effect.andThen(starting),
                  ),
              ),
            )
      thread.session = threadId
      host.loaded.add(threadId)
      if (!resume && configuration.checkpoint !== undefined)
        yield* restoreCodexCheckpoint(
          connection,
          threadId,
          configuration.checkpoint,
        )
      const features = yield* listCodexFeatures(connection, threadId)
      yield* configuration.ownCodeMode
        ? requireCodexCodeModeApplied(features)
        : requireCodexCodeModeOff(features)
      yield* requireCodexToolFeatures(features, toolConfig)
      yield* requireCodexWebSearchMode(
        host.allowedWebSearchModes,
        toolConfig.web_search,
      )
      return {
        configuration: configured,
        ports,
        scope,
        host,
        turns,
        compactions,
        hookDecisions,
        hookCommands,
        threadId,
        name: { unsent: configuration.title },
        settings: { applied: undefined },
        places: placed,
        model:
          model ||
          trimmedString(effective.model) ||
          trimmedString(effective.review_model),
        effort:
          reasoning.kind === "set"
            ? reasoning.value
            : trimmedString(effective.model_reasoning_effort),
      } satisfies CodexSession
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    )
  })
}

const CODEX_OFFERED_SKILLS: ReadonlySet<string> = new Set(["imagegen"])

function codexSkillContext(
  connection: CodexAppServerConnection,
  cwd: string,
  ports: ExecutorPorts,
  scope: Scope.Scope,
) {
  return connection.request("skills/list", { cwds: [cwd] }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(CodexSkillListSchema)),
    Effect.flatMap((listed) =>
      Effect.gen(function* () {
        const pathApi = yield* Path
        const skills = listed.data
          .flatMap((entry) => entry.skills)
          .filter(
            (skill) =>
              skill.enabled !== false && CODEX_OFFERED_SKILLS.has(skill.name),
          )
        if (skills.length === 0) return ""
        const inPlace = skills.map((skill) => ({
          skill,
          copy: codexSkillInPlace(pathApi, skill.path),
        }))
        yield* holdCodexSkills({
          holdSkills: ports.holdSkills,
          keepOwnFiles: ports.keepOwnFiles,
          skills: inPlace.map((entry) => entry.copy),
          log: ports.log,
          scope,
        })
        return [
          "# Skills available to this Task",
          "Use a listed skill when the goal names it or matches its description. Read its SKILL.md with task_files read before applying it; after checkout it is at the listed path in the folder your tools start in.",
          ...inPlace.map(
            ({ skill, copy }) =>
              `- ${skill.name}: ${skill.description} (file: ${CODEX_SKILLS_DIRECTORY}/${copy.name}/${pathApi.basename(skill.path)})`,
          ),
        ].join("\n")
      }),
    ),
    Effect.mapError((cause) =>
      processorFailure(
        "Codex could not list this Task's available skills.",
        cause,
      ),
    ),
  )
}

function codexAutoReviewNote(params: JsonValue | undefined) {
  const notification = asRecord(params)
  const review = asRecord(notification.review)
  return [
    `Codex auto review ${trimmedString(review.status) ?? "finished"}`,
    trimmedString(notification.targetItemId) === undefined
      ? undefined
      : `for ${trimmedString(notification.targetItemId)}`,
    trimmedString(review.riskLevel) === undefined
      ? undefined
      : `(risk ${trimmedString(review.riskLevel)})`,
    trimmedString(review.rationale) === undefined
      ? undefined
      : `: ${trimmedString(review.rationale)}`,
  ]
    .filter((part) => part !== undefined)
    .join(" ")
}

function codexApprovalOverrides(
  approval: HarnessApproval,
): CodexApprovalOverrides {
  return {
    approvalPolicy: "on-request",
    approvalsReviewer:
      approval.choice === "approve_for_me" ? "auto_review" : "user",
    permissions: CODEX_PERMISSIONS_PROFILE,
  }
}

function codexThreadSettings(
  session: CodexSession,
  input: ExecutorTurnInput,
): CodexThreadSettings {
  const overrides = codexApprovalOverrides(input.approval)
  return session.model
    ? {
        ...overrides,
        collaborationMode: {
          mode: "default",
          settings: {
            model: session.model,
            reasoning_effort: session.effort ?? null,
            developer_instructions: session.configuration.systemPrompt,
          },
        },
      }
    : overrides
}

function codexTurnStart(
  session: CodexSession,
  input: ExecutorTurnInput,
  media: ReadonlyArray<JsonRecord>,
  environments: ReadonlyArray<CodexThreadEnvironment> | undefined,
): CodexTurnStart {
  const threadSettings = codexThreadSettings(session, input)
  const settings = JSON.stringify(threadSettings)
  const turn = {
    threadId: session.threadId,
    input: codexTurnInput(input.text, input.parts, media),
    clientUserMessageId: codexTurnMessageId(input.turnId),
    ...(environments === undefined ? {} : { environments }),
  }
  return {
    params:
      settings === session.settings.applied
        ? turn
        : { ...turn, ...threadSettings },
    settings,
  }
}

function codexNewestOuterTurn(session: CodexSession) {
  return Effect.gen(function* () {
    let cursor: string | undefined
    for (let page = 0; page < CODEX_TURN_PAGES_READ; page += 1) {
      const listed = yield* session.host.connection
        .request("thread/turns/list", {
          threadId: session.threadId,
          sortDirection: "desc",
          itemsView: "full",
          limit: CODEX_TURNS_READ_TOGETHER,
          ...(cursor === undefined ? {} : { cursor }),
        })
        .pipe(Effect.flatMap(decodeCodexTurnsPage))
      for (const turn of listed.data) {
        const newest = turn.items
          .flatMap((item) =>
            Option.match(decodeCodexUserMessage(item), {
              onNone: () => [],
              onSome: ({ clientId }) =>
                clientId.startsWith(CODEX_TURN_MESSAGE_PREFIX)
                  ? [clientId]
                  : [],
            }),
          )
          .at(-1)
        if (newest !== undefined) return { clientId: newest, turn }
      }
      if (listed.nextCursor === undefined || listed.nextCursor === null)
        return undefined
      cursor = listed.nextCursor
    }
    return undefined
  })
}

function codexThreadHoldsTurn(session: CodexSession, turnId: string) {
  return Effect.gen(function* () {
    const wanted = codexTurnMessageId(turnId)
    let cursor: string | undefined
    for (let page = 0; page < CODEX_TURN_PAGES_READ; page += 1) {
      const listed = yield* session.host.connection
        .request("thread/turns/list", {
          threadId: session.threadId,
          sortDirection: "desc",
          itemsView: "full",
          limit: CODEX_TURNS_READ_TOGETHER,
          ...(cursor === undefined ? {} : { cursor }),
        })
        .pipe(Effect.flatMap(decodeCodexTurnsPage))
      if (
        listed.data.some((turn) =>
          turn.items.some((item) =>
            Option.exists(
              decodeCodexUserMessage(item),
              ({ clientId }) => clientId === wanted,
            ),
          ),
        )
      )
        return true
      if (listed.nextCursor === undefined || listed.nextCursor === null)
        return false
      cursor = listed.nextCursor
    }
    return false
  })
}

function codexFinalReply(turn: CodexListedTurn) {
  if (turn.status !== "completed" || (turn.error ?? null) !== null)
    return undefined
  for (const item of [...turn.items].reverse()) {
    const reply = Option.getOrUndefined(decodeCodexAgentMessage(item))
    if (reply !== undefined && reply.phase !== "commentary")
      return reply.text.trim().length > 0 ? reply.text : undefined
    if (
      Option.exists(decodeCodexItemType(item), ({ type }) =>
        CODEX_ITEMS_AFTER_A_REPLY.has(type),
      )
    )
      return undefined
  }
  return undefined
}

function codexThreadFinishedTurn(session: CodexSession, turnId: string) {
  return codexNewestOuterTurn(session).pipe(
    Effect.map((newest) =>
      newest?.clientId === codexTurnMessageId(turnId)
        ? codexFinalReply(newest.turn)
        : undefined,
    ),
  )
}

const exitedOutcome: CodexTurnOutcome = {
  status: "failed",
  error: "Codex exited before the turn completed.",
  interrupted: false,
  contextLengthExceeded: false,
  providerTransient: false,
}

const abandonedOutcome: CodexTurnOutcome = {
  status: "failed",
  error: "Codex did not end the interrupted turn in time.",
  interrupted: true,
  contextLengthExceeded: false,
  providerTransient: false,
}

function codexExited(session: CodexSession) {
  return session.host.connection.alive
    ? Effect.void
    : Effect.fail(
        new ExecutorRefusal({
          code: EXECUTOR_HOST_LOST,
          message:
            "The Codex process this session ran in ended, so the session resumes in a new one.",
        }),
      )
}

function settleTurn(
  session: CodexSession,
  canceled: boolean,
  outcome: CodexTurnOutcome,
): Effect.Effect<ProcessorRunResult, ExecutorRefusal> {
  return Effect.gen(function* () {
    const metadata = {
      harnessId: CODEX_HARNESS_ID,
      harnessVersion: session.host.observedVersion,
      codexThreadId: session.threadId,
    }
    if (canceled)
      return yield* codexExited(session).pipe(
        Effect.as(
          Executor.settle.canceled("Codex turn canceled.", { metadata }),
        ),
      )
    if (outcome.status === "succeeded") {
      const text = outcome.text || "Codex completed without assistant text."
      return Executor.settle.succeeded(text, { body: text, metadata })
    }
    yield* codexExited(session)
    if (outcome.contextLengthExceeded)
      return yield* new ExecutorRefusal({
        code: "context_length_exceeded",
        message: outcome.error,
      })
    return outcome.providerTransient
      ? Executor.settle.failedTransiently(outcome.error, { metadata })
      : Executor.settle.failed(outcome.error, { metadata })
  })
}

function nameCodexThread(session: CodexSession) {
  const name = session.name.unsent
  if (name === undefined) return Effect.void
  session.name.unsent = undefined
  return session.host.connection
    .request("thread/name/set", { threadId: session.threadId, name })
    .pipe(
      Effect.catch((error) =>
        Effect.sync(() =>
          session.ports.log(
            `Codex did not take this thread's name: ${error.message}`,
          ),
        ),
      ),
      Effect.forkDetach({ startImmediately: true }),
      Effect.asVoid,
    )
}

function runCodexTurn(
  session: CodexSession,
  input: ExecutorTurnInput,
  emit: (event: ProcessorStreamEvent) => void,
) {
  return Effect.gen(function* () {
    const { configuration, host, turns } = session
    const projector = new CodexTurnProjector(
      { runId: input.turnId, cwd: configuration.workspace.primaryDir },
      session.threadId,
      emit,
      session.hookCommands,
    )
    const turn: CodexTurn = {
      emit,
      projector,
      started: yield* Deferred.make<string | undefined>(),
      done: yield* Deferred.make<void>(),
      abandoned: yield* Deferred.make<void>(),
      toolCalls: new Set(),
      steers: [],
      canceled: false,
    }
    turns.current = turn
    const outcome = yield* Effect.gen(function* () {
      const openedBefore = session.places.opened
      if (!session.places.opened) {
        session.places.places = yield* openSessionPlaces({
          host,
          ports: session.ports,
          thread: () => session.threadId,
          ownsThread: (threadId) => {
            if (session.threadId === undefined) return false
            if (threadId === session.threadId) return true
            const ownRoute = host.routes.get(session.threadId)
            return (
              ownRoute !== undefined && host.routes.get(threadId) === ownRoute
            )
          },
          placed: session.places,
          scope: session.scope,
          hostingPlaces: configuration.hostingPlaces,
          folderNames: configuration.workspace.folderNames ?? [],
        })
        session.places.opened = true
      }
      session.places.places?.attach(
        session.ports,
        codexPlaceJudge(session.ports),
      )
      const taskPlaces = session.places.places
      const primary = taskPlaces?.placeOf(undefined)
      if (primary !== undefined) taskPlaces?.listAhead(primary)
      if (openedBefore && primary !== undefined && taskPlaces !== undefined)
        yield* taskPlaces.reach(primary)
      const media = yield* codexMessageMedia(
        input.files ?? [],
        configuration.workspace.primaryDir,
        session.ports.log,
      )
      const environments =
        session.places.places?.places.map((place) => ({
          environmentId: place.id,
          cwd: place.cwd,
        })) ?? []
      const start = codexTurnStart(session, input, media, environments)
      const starting = holdSessionPlaces(host, session.places).pipe(
        Effect.andThen(host.connection.request("turn/start", start.params)),
      )
      const started = yield* (
        taskPlaces === undefined ? starting : taskPlaces.startingTurn(starting)
      ).pipe(Semaphore.withPermit(host.placeTurns))
      const turnId = trimmedString(asRecord(asRecord(started).turn).id)
      if (!turnId)
        return yield* processorFailure("Codex did not return a turn id.")
      session.settings.applied = start.settings
      projector.bindTurnId(turnId)
      yield* nameCodexThread(session)
      yield* Deferred.succeed(turn.started, turnId)
      const completed = yield* Effect.promise(() =>
        Promise.race([
          projector.completion,
          host.connection.exited.then(() => exitedOutcome),
          Effect.runPromise(Deferred.await(turn.abandoned)).then(
            () => abandonedOutcome,
          ),
        ]),
      )
      yield* Effect.promise(() => host.connection.notificationsDrained())
      if (session.compactions.failure !== undefined) {
        const failure = session.compactions.failure
        session.compactions.failure = undefined
        return yield* Effect.fail(failure)
      }
      return completed
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          yield* Deferred.succeed(turn.started, undefined)
          for (const controller of turn.toolCalls) controller.abort()
          session.places.places?.detach(session.ports)
          turns.current = undefined
          for (const steer of turn.steers.splice(0))
            yield* Deferred.succeed(steer.shown, false)
          session.hookDecisions.clear()
          session.hookCommands.clear()
          yield* Deferred.succeed(turn.done, undefined)
        }),
      ),
    )
    return yield* settleTurn(session, turn.canceled, outcome)
  }).pipe(
    Effect.catch((error) =>
      error._tag === "ExecutorRefusal"
        ? Effect.fail(error)
        : codexExited(session).pipe(
            Effect.as(
              Executor.settle.failed(`Codex turn failed: ${error.message}`, {
                metadata: { harnessId: CODEX_HARNESS_ID },
              }),
            ),
          ),
    ),
  )
}

function steerCodexTurn(session: CodexSession, steer: ExecutorSteer) {
  return Effect.gen(function* () {
    const turn = session.turns.current
    if (!turn || turn.canceled) return false
    const turnId = yield* Deferred.await(turn.started)
    if (!turnId) return false
    const media = yield* codexMessageMedia(
      steer.files ?? [],
      session.configuration.workspace.primaryDir,
      session.ports.log,
    )
    const placed: CodexSteer = {
      text: steer.text,
      shown: yield* Deferred.make<boolean>(),
    }
    if (session.turns.current !== turn) return false
    turn.steers.push(placed)
    const sent = yield* session.host.connection
      .request("turn/steer", {
        threadId: session.threadId,
        expectedTurnId: turnId,
        input: [
          { type: "text", text: steer.text, text_elements: [] },
          ...media,
        ],
      })
      .pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.sync(() => {
            session.ports.log(`Codex refused steering: ${error.message}`)
            return false
          }),
        ),
      )
    if (!sent) {
      const at = turn.steers.indexOf(placed)
      if (at !== -1) turn.steers.splice(at, 1)
      return false
    }
    return yield* Deferred.await(placed.shown)
  })
}

function interruptCodexTurn(session: CodexSession) {
  return Effect.gen(function* () {
    const turn = session.turns.current
    if (!turn) return
    turn.canceled = true
    for (const controller of turn.toolCalls) controller.abort()
    const connection = session.host.connection
    const refused = (what: string) =>
      Effect.catch((error: { readonly message: string }) =>
        Effect.sync(() =>
          session.ports.log(`Codex refused ${what}: ${error.message}`),
        ),
      )
    yield* Effect.gen(function* () {
      const turnId = yield* Deferred.await(turn.started)
      if (turnId)
        yield* connection
          .request("turn/interrupt", { threadId: session.threadId, turnId })
          .pipe(refused("the interrupt"))
      yield* connection
        .request("thread/backgroundTerminals/clean", {
          threadId: session.threadId,
        })
        .pipe(refused("to end the turn's commands"))
      yield* Deferred.await(turn.done)
    }).pipe(
      Effect.timeoutOrElse({
        duration: CANCEL_GRACE_MS,
        orElse: () => Deferred.succeed(turn.abandoned, undefined),
      }),
    )
  })
}

export function makeCodexExecutor(
  dependencies: CodexProcessorDependencies = defaultCodexProcessorDependencies,
) {
  const start =
    (resume: boolean) =>
    (
      configuration: ExecutorConfiguration,
      ports: ExecutorPorts,
      host: CodexHost | undefined,
    ) =>
      Effect.runPromise(
        openCodexSession(configuration, ports, host, resume).pipe(
          Effect.mapError((error) =>
            error._tag === "ExecutorRefusal" ? error : codexRefusal(error),
          ),
          Effect.provide(codexLayer),
        ),
      )
  return Executor.make<CodexSession, CodexHost>({
    messageMediaTypes: [...Executor.imageMediaTypes, ...codexAudioTypes],
    modelEndpointAdapters: [openAiModelEndpointAdapter],
    id: CODEX_PROCESSOR_ID,
    name: "Codex",
    readsFolderInstructions: true,
    steersTakenEnterTheTurn: true,
    promptReaches: "new_conversation",
    instructions: (configuration, ports) => [
      ...outerToolsInstruction(
        configuration.tools.filter((tool) => !codexDefersOuterTool(tool)),
        codexOuterToolSpelling(configuration.tools),
      ),
      ...codexDeferredToolsInstruction(configuration.tools),
      ...(ports.places?.defaultPlace === undefined
        ? []
        : [
            {
              id: "codex.places",
              text: codexPlaceIdsInstruction(),
              change: "told" as const,
            },
          ]),
    ],
    description: "Runs Codex's app-server as a native harness.",
    version: CODEX_PROCESSOR_VERSION,
    host: {
      holds: "many",
      key: (configuration, runtimePacks) =>
        Effect.runPromise(
          codexHostKey(configuration, runtimePacks, dependencies).pipe(
            Effect.mapError(codexRefusal),
          ),
        ),
      start: (configuration, ports) =>
        Effect.runPromise(
          startCodexHost(configuration, ports, dependencies).pipe(
            Effect.mapError(codexRefusal),
            Effect.provide(codexLayer),
          ),
        ),
      stop: (host) => Effect.runPromise(Scope.close(host.scope, Exit.void)),
      ended: (host) =>
        host.connection.exited.then(() => "Codex's app server ended."),
    },
    open: start(false),
    resume: start(true),
    holdsTurn: (session, turnId) =>
      Effect.runPromise(codexThreadHoldsTurn(session, turnId)),
    finishedTurn: (session, turnId) =>
      Effect.runPromise(codexThreadFinishedTurn(session, turnId)),
    compact: (session) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const pending = yield* Deferred.make<
            CodexCompaction,
            ExecutorRefusal
          >()
          session.compactions.pending = pending
          session.compactions.failure = undefined
          return yield* session.host.connection
            .request("thread/compact/start", { threadId: session.threadId })
            .pipe(
              Effect.andThen(
                Effect.raceFirst(
                  Deferred.await(pending),
                  Effect.promise(() => session.host.connection.exited).pipe(
                    Effect.flatMap(() =>
                      Effect.fail(
                        new ExecutorRefusal({
                          code: EXECUTOR_HOST_LOST,
                          message:
                            "The Codex process this session ran in ended, so the session resumes in a new one.",
                        }),
                      ),
                    ),
                  ),
                ),
              ),
              Effect.timeout("120 seconds"),
              Effect.ensuring(
                Effect.sync(() => {
                  session.compactions.pending = undefined
                }),
              ),
            )
        }),
      ),
    turn: (session, input, emit) =>
      Effect.runPromise(
        runCodexTurn(session, input, emit).pipe(Effect.provide(codexLayer)),
      ),
    steer: (session, steer) =>
      Effect.runPromise(
        steerCodexTurn(session, steer).pipe(Effect.provide(codexLayer)),
      ),
    interrupt: (session) => Effect.runPromise(interruptCodexTurn(session)),
    close: (session) =>
      Effect.runPromise(Scope.close(session.scope, Exit.void)),
    ended: (session) =>
      session.host.connection.exited.then(() => "Codex's app server ended."),
    llm: (input) => openCodexLlmSession(input, dependencies),
  })
}

export const codexExecutor = makeCodexExecutor()
