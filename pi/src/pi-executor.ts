import { OPENAI_OAUTH_JWT_PLACEHOLDER } from "@outer/plugin-helpers/model-endpoint"
import { outerGovernanceExtension } from "#pi/outer-extension"
import {
  makePiPlaces,
  type PiPlaces,
  piPlaceToolsExtension,
} from "#pi/pi-places"
import { piOuterMcp, piOuterToolName } from "#pi/outer-mcp"
import { isProgramTool } from "@outer/processor/program-settle-rule"
import {
  beginPiModelTransportTurn,
  createPiModelTransportFetch,
  createPiModelTransportWebSocket,
} from "#pi/model-transport"
import { piModelNativeServiceTier } from "#pi/model-speed"
import { getPiModel, streamPiModelSimple } from "#pi/pi-ai"
import { nativeProviderId, openPiLlmSession } from "#pi/pi-llm"
import {
  PI_CODING_AGENT_ADAPTER_ID,
  PI_CODING_AGENT_VERSION,
} from "#pi/pi-native-tools"
import {
  markPiTurn,
  openPiSession,
  piSessionFinishedTurn,
  piSessionHoldsTurn,
} from "#pi/pi-session"
import { refreshToolsOncePerBurst } from "#pi/tool-refresh"
import type { AttemptEffortProviderDirective } from "@outer/gate/contracts/effort"
import {
  OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
  type ProcessorMessageFile,
  type ProcessorModelTransportError,
  type ProcessorModelTransportRoute,
  type ProcessorModelTransportRuntime,
  type ProcessorStreamEvent,
} from "@outer/processor"
import {
  Executor,
  type ExecutorAfterCompaction,
  type ExecutorConfiguration,
  type ExecutorPorts,
  ExecutorRefusal,
  type ExecutorTurnInput,
  outerToolsInstruction,
} from "@outer/processor/executor"
import {
  type Api,
  type AssistantMessage,
  type ImageContent,
  InMemoryCredentialStore,
  isContextOverflow,
  isRetryableAssistantError,
  type Model,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai"
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { Effect, Layer, Option, Result, Schema } from "effect"
import * as Base64 from "effect/encoding/Base64"
import * as NodeCrypto from "@outer/utils/node-crypto"

type PiCodingAgentDependencies = {
  readonly createAgentSession: typeof createAgentSession
  readonly sessionManagerOpen: typeof SessionManager.open
  readonly settingsManagerInMemory: typeof SettingsManager.inMemory
}

const defaultPiCodingAgentDependencies: PiCodingAgentDependencies = {
  createAgentSession,
  sessionManagerOpen: SessionManager.open.bind(SessionManager),
  settingsManagerInMemory: SettingsManager.inMemory.bind(SettingsManager),
}

const PiThinkingLevelSchema = Schema.Literals([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
])

const PI_PROVIDER_RETRIES = 8
const PI_FIRST_RETRY_DELAY_MS = 2_000
const PI_LONGEST_RETRY_DELAY_MS = 60_000

const PiPayloadSchema = Schema.Record(Schema.String, Schema.Unknown)
const decodePiPayload = Schema.decodeUnknownOption(PiPayloadSchema)
const PiUsageSchema = Schema.Struct({
  role: Schema.Literal("assistant"),
  usage: Schema.Record(Schema.String, Schema.Unknown),
})
const decodePiUsage = Schema.decodeUnknownOption(PiUsageSchema)
const PiStructuredTextResultSchema = Schema.Struct({
  content: Schema.Array(Schema.Unknown),
  structuredContent: Schema.String,
})
const decodePiStructuredTextResult = Schema.decodeUnknownOption(
  PiStructuredTextResultSchema,
  { onExcessProperty: "preserve" },
)
const isPiTextPart = Schema.is(
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
)

const piPlatform = Layer.mergeAll(
  NodeCrypto.layer,
  NodeFileSystem.layer,
  NodePath.layer,
)

type PiSelection = {
  readonly thinkingLevel: ModelThinkingLevel
  readonly omitReasoning: boolean
  readonly serviceTier: string | null
}

type PiTurn = {
  readonly steers: Array<(taken: boolean) => void>
  readonly afterCompaction: ExecutorAfterCompaction | undefined
}

type PiSession = {
  readonly agent: AgentSession
  readonly native: SessionManager
  readonly primaryDir: string
  readonly ports: ExecutorPorts
  readonly places: PiPlaces
  readonly refusedForGood: PiRefusedForGood
  live: PiTurn | undefined
  interrupted: boolean
}

type PiRefusedForGood = {
  current: ProcessorModelTransportError | undefined
}

function refusal(code: string, message: string) {
  return new ExecutorRefusal({ code, message })
}

function piModel(modelId: string, route: ProcessorModelTransportRoute) {
  return Effect.try(() =>
    getPiModel(nativeProviderId({ modelId, routeId: route.routeId }), modelId),
  ).pipe(
    Effect.flatMap((model) => Effect.fromNullishOr(model)),
    Effect.mapError(() =>
      refusal(
        "pi_model_unsupported",
        `Pi cannot run the model ${route.routeId}.`,
      ),
    ),
  )
}

function piThinkingLevel(reasoning: AttemptEffortProviderDirective) {
  if (reasoning.kind === "omit") return Effect.succeed("off" as const)
  return Schema.decodeUnknownEffect(PiThinkingLevelSchema)(
    reasoning.value,
  ).pipe(Effect.orDie)
}

function piSelection(configuration: ExecutorConfiguration) {
  return Effect.gen(function* () {
    const { reasoning, speed } = configuration
    const thinkingLevel = yield* piThinkingLevel(reasoning)
    const serviceTier =
      speed.kind === "standard"
        ? null
        : (piModelNativeServiceTier(
            Executor.modelOf(configuration).id,
            speed.serviceTierId,
          ) ?? null)
    return {
      thinkingLevel,
      omitReasoning: reasoning.kind !== "set",
      serviceTier,
    } satisfies PiSelection
  })
}

const decodeWorkspacePath = Schema.decodeUnknownOption(
  Schema.Struct({
    path: Schema.optional(Schema.String),
    file_path: Schema.optional(Schema.String),
  }),
)

function workspacePathRefusal(path: string | undefined, message: string) {
  if (!path || path.length > 512 || /[\p{C}\p{Zl}\p{Zp}]/u.test(path))
    return undefined
  const link = `${path} leads through a link out of this Task's folder`
  if (message.includes(`, ${link} to `))
    return `tool_refused: ${link}, so it was not used. Use a path inside the Task folder.`
  const refusal =
    /\b[\w.@-]+ can only write inside its folder and the places it was given, so (.+) was not changed\. (?:Write inside the Task folder instead|Use [\w.@-]+ to write there, or write inside the Task folder)\./u.exec(
      message,
    )
  if (refusal && refusal[1] !== path)
    return "tool_refused: The requested write path is outside this Place. Write inside the Task folder instead."
  return refusal ? `tool_refused: ${refusal[0]}` : undefined
}

function workspaceFailure(
  name: string,
  path: string | undefined,
  message: string,
) {
  const refusal = workspacePathRefusal(path, message)
  if (refusal) return refusal
  if (
    /^Validation failed for tool\b|cannot read|missing (?:required|key)|must have required property|required parameter|unexpected (?:parameter|field|property|key|argument)|is unexpected|is missing|additional propert|unrecognized|invalid (?:input|argument|arguments|parameter|parameters|type|.*arguments)|must be (?:a |an )?(?:string|number|integer|boolean|array|object)|expected .*(?:received|actual)|provide either path or file_path|both path and file_path|can only (?:read|write) inside its folder|keeps every command inside its sandbox/iu.test(
      message,
    )
  )
    return `tool_refused: ${message}`
  if (/ENOENT|no such file|file not found|does not exist/iu.test(message))
    return "tool_refused: Workspace file not found. Check the path and the active Place."
  if (
    /EACCES|EPERM|permission|access denied|forbidden|not allowed|read.only/iu.test(
      message,
    )
  )
    return "tool_refused: This workspace operation was denied. Check the Folder and Place permissions."
  if (name === "edit") {
    if (
      /could not find|multiple occurrences|overlap|must match/iu.test(message)
    )
      return "tool_refused: The original text must match one non-overlapping region in the file. Read it again before editing."
    return "tool_refused: The workspace edit failed. Check the current text before retrying."
  }
  if (name === "read")
    return "tool_refused: The workspace file could not be read. Check its path and line range."
  return "tool_refused: The workspace write failed. Check the path and current contents before retrying."
}

function programTools(configuration: ExecutorConfiguration) {
  return configuration.tools.filter((tool) => isProgramTool(tool.name))
}

function piModelRuntime(
  model: Model<Api>,
  transport: ProcessorModelTransportRuntime,
  selection: PiSelection,
  refusedForGood: PiRefusedForGood,
) {
  return Effect.promise(() =>
    ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      allowModelNetwork: false,
    }),
  ).pipe(
    Effect.map((modelRuntime) => {
      const apiKey =
        model.provider === "openai-codex"
          ? OPENAI_OAUTH_JWT_PLACEHOLDER
          : OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER
      const fetch = createPiModelTransportFetch(transport, (error) => {
        refusedForGood.current = error
      })
      const WebSocket = createPiModelTransportWebSocket(transport)
      const reasoning =
        selection.thinkingLevel === "off" ? undefined : selection.thinkingLevel
      modelRuntime.registerProvider(model.provider, {
        name: model.provider,
        api: model.api,
        baseUrl: model.baseUrl,
        apiKey,
        authHeader: false,
        streamSimple: (
          streamModel: Model<Api>,
          context,
          options?: SimpleStreamOptions,
        ) => {
          beginPiModelTransportTurn(transport)
          refusedForGood.current = undefined
          const {
            reasoning: _sessionReasoning,
            onPayload: _sessionPayload,
            ...rest
          } = options ?? {}
          return streamPiModelSimple(streamModel, context, {
            ...rest,
            reasoning,
            onPayload: (payload) => selectedPayload(payload, selection),
            apiKey,
            env: { ...options?.env, OUTER_MODEL_TRANSPORT: "1" },
            fetch,
            WebSocket,
          })
        },
        models: [
          {
            id: model.id,
            name: model.name,
            api: model.api,
            reasoning: model.reasoning,
            input: model.input,
            cost: model.cost,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            headers: model.headers,
            compat: model.compat,
          },
        ],
      })
      return modelRuntime
    }),
  )
}

function selectedPayload(
  payload: Schema.Schema.Type<typeof Schema.Unknown>,
  selection: PiSelection,
) {
  const decoded = decodePiPayload(payload)
  if (Option.isNone(decoded))
    throw new Error("Pi refused a non-object provider request payload.")
  const selected = { ...decoded.value }
  if (selection.omitReasoning) {
    delete selected.reasoning
    delete selected.reasoning_effort
    delete selected.thinking
    delete selected.thinkingConfig
  }
  delete selected.service_tier
  delete selected.serviceTier
  delete selected.speed
  delete selected.speed_tier
  if (selection.serviceTier !== null)
    selected.service_tier = selection.serviceTier
  return selected
}

function piMessageImages(
  files: ReadonlyArray<ProcessorMessageFile>,
  primaryDir: string,
  log: (message: string) => void,
) {
  return Effect.gen(function* () {
    const images: Array<ImageContent> = []
    for (const { file, read } of yield* Executor.messageMedia(
      files,
      primaryDir,
      log,
    )) {
      if (!file.mediaType.startsWith("image/")) continue
      const bytes = yield* read
      if (Option.isSome(bytes))
        images.push({
          type: "image",
          data: Base64.encode(bytes.value),
          mimeType: file.mediaType,
        })
    }
    return images
  })
}

const OUTER_TOOLS_WAIT = "10 seconds"

const PI_INTERRUPTED_TOOL_RESULT =
  "This tool call was cut off: the process running it stopped before it returned, so it may or may not have taken effect. It was not run again."

function retainedPiContext(native: SessionManager) {
  const messages = native
    .buildSessionContext()
    .messages.filter(
      (message) =>
        message.role !== "assistant" ||
        (message.stopReason !== "error" && message.stopReason !== "aborted"),
    )
  const answered = new Set(
    messages.flatMap((message) =>
      message.role === "toolResult" ? [message.toolCallId] : [],
    ),
  )
  return JSON.stringify([
    ...messages,
    ...messages.flatMap((message) =>
      message.role !== "assistant"
        ? []
        : message.content.flatMap((part) =>
            part.type !== "toolCall" || answered.has(part.id)
              ? []
              : [
                  {
                    role: "toolResult",
                    toolCallId: part.id,
                    toolName: part.name,
                    content: [
                      { type: "text", text: PI_INTERRUPTED_TOOL_RESULT },
                    ],
                    isError: true,
                    timestamp: message.timestamp,
                  },
                ],
          ),
    ),
  ])
}

function closeInterruptedTail(native: SessionManager) {
  const messages = native.buildSessionContext().messages
  const last = messages.map((message) => message.role).lastIndexOf("assistant")
  const reply = messages[last]
  if (reply?.role !== "assistant" || reply.stopReason !== "toolUse") return
  const after = messages.slice(last + 1)
  if (after.some((message) => message.role !== "toolResult")) return
  const answered = new Set(
    after.flatMap((message) =>
      message.role === "toolResult" ? [message.toolCallId] : [],
    ),
  )
  for (const part of reply.content)
    if (part.type === "toolCall" && !answered.has(part.id))
      native.appendMessage({
        role: "toolResult",
        toolCallId: part.id,
        toolName: part.name,
        content: [{ type: "text", text: PI_INTERRUPTED_TOOL_RESULT }],
        isError: true,
        timestamp: Date.now(),
      })
}

function openPi(
  configuration: ExecutorConfiguration,
  ports: ExecutorPorts,
  dependencies: PiCodingAgentDependencies,
  resume: boolean,
) {
  return Effect.gen(function* () {
    const transport = yield* Effect.fromNullishOr(ports.model).pipe(
      Effect.mapError(() =>
        refusal(
          "pi_model_egress_unavailable",
          "Pi was not given the host model connection it needs.",
        ),
      ),
    )
    const model = yield* piModel(
      Executor.modelOf(configuration).id,
      transport.route,
    )
    const selection = yield* piSelection(configuration)
    const exposures = new Map(
      programTools(configuration).map((tool) => [tool.name, "direct"] as const),
    )
    const cwd = configuration.workspace.primaryDir
    const agentDir = `${configuration.workspace.processorDir}/pi`
    let opened: PiSession | undefined
    const native = yield* openPiSession({
      processorDir: configuration.workspace.processorDir,
      cwd,
      lease: configuration.sessionId,
      open: dependencies.sessionManagerOpen,
      resume,
    })
    if (resume) yield* Effect.try(() => closeInterruptedTail(native))
    const title = configuration.title
    if (title !== undefined)
      yield* Effect.try(() => native.appendSessionInfo(title))
    const refusedForGood: PiRefusedForGood = { current: undefined }
    const modelRuntime = yield* piModelRuntime(
      model,
      transport,
      selection,
      refusedForGood,
    )
    const settingsManager = dependencies.settingsManagerInMemory({
      compaction: { enabled: true },
      images: { autoResize: exposures.size === 0 },
      retry: {
        enabled: true,
        maxRetries: PI_PROVIDER_RETRIES,
        baseDelayMs: PI_FIRST_RETRY_DELAY_MS,
        maxAgentDelayMs: PI_LONGEST_RETRY_DELAY_MS,
      },
      cacheWarming: "streaming",
    })
    const systemPrompt = configuration.systemPrompt.trim()
    const outer =
      exposures.size === 0
        ? undefined
        : piOuterMcp({
            outerMcp: ports.outerMcp,
            exposures,
            logPath: `${agentDir}/mcp.log`,
          })
    const places = makePiPlaces(ports.places)
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      extensionFactories: [
        piPlaceToolsExtension({
          cwd,
          places,
          ...(configuration.hostingPlaces === undefined
            ? {}
            : { hostingPlaces: configuration.hostingPlaces }),
        }),
        outerGovernanceExtension({
          ports,
          outerTools: new Map(
            [...exposures].map(([name, exposure]) => [
              piOuterToolName(name),
              exposure,
            ]),
          ),
          observe: outer?.observe ?? (() => undefined),
          afterCompaction: () => opened?.live?.afterCompaction,
          places,
        }),
        ...(outer === undefined ? [] : [outer.extension]),
      ],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      appendSystemPrompt: systemPrompt ? [systemPrompt] : [],
    })
    yield* Effect.promise(() => resourceLoader.reload())
    const created = yield* Effect.promise(() =>
      dependencies.createAgentSession({
        cwd,
        agentDir,
        model,
        modelRuntime,
        thinkingLevel: selection.thinkingLevel,
        resourceLoader,
        sessionManager: native,
        settingsManager,
        sessionStartEvent: {
          type: "session_start",
          reason: resume ? "resume" : "startup",
        },
      }),
    )
    refreshToolsOncePerBurst(resourceLoader.getExtensions().runtime)
    created.session.setActiveToolsByName(
      [...exposures.keys()].map(piOuterToolName),
    )
    yield* Effect.promise(() =>
      created.session.bindExtensions({
        onError: (failure) =>
          ports.log(
            `Pi extension ${failure.extensionPath} failed on ${failure.event}: ${failure.error}`,
          ),
      }),
    )
    if (outer !== undefined) {
      const reached = yield* Effect.promise(() => outer.listed).pipe(
        Effect.timeoutOption(OUTER_TOOLS_WAIT),
      )
      if (Option.isNone(reached)) {
        created.session.dispose()
        return yield* refusal(
          "pi_outer_tools_unavailable",
          "Pi could not list Outer's tools from the runner's MCP server, so the session does not start without them.",
        )
      }
    }
    const session: PiSession = {
      agent: created.session,
      native,
      primaryDir: cwd,
      ports,
      places,
      refusedForGood,
      live: undefined,
      interrupted: false,
    }
    opened = session
    return session
  })
}

function modelUsage(event: AgentSessionEvent) {
  if (event.type !== "message_end") return undefined
  return Option.match(decodePiUsage(event.message), {
    onNone: () => undefined,
    onSome: ({ usage }) =>
      Object.fromEntries(
        Object.entries(usage).filter((entry): entry is [string, number] =>
          Schema.is(Schema.Finite)(entry[1]),
        ),
      ),
  })
}

function nestedToolEvent(event: AgentSessionEvent) {
  return (
    (event.type === "tool_execution_start" ||
      event.type === "tool_execution_update" ||
      event.type === "tool_execution_end") &&
    event.parentToolCallId !== undefined
  )
}

function withoutRepeatedStructuredText(
  event: AgentSessionEvent,
): AgentSessionEvent {
  if (event.type !== "tool_execution_end") return event
  const decoded = decodePiStructuredTextResult(event.result)
  if (Option.isNone(decoded)) return event
  const { structuredContent, ...recorded } = decoded.value
  return recorded.content.some(
    (part) => isPiTextPart(part) && part.text === structuredContent,
  )
    ? { ...event, result: recorded }
    : event
}

function refusedForGoodIn(session: PiSession) {
  return session.refusedForGood.current
}

function settleTakenSteers(agent: AgentSession, turn: PiTurn) {
  while (turn.steers.length > agent.getSteeringMessages().length)
    turn.steers.shift()?.(true)
}

function endTurn(session: PiSession, turn: PiTurn) {
  settleTakenSteers(session.agent, turn)
  if (turn.steers.length > 0) session.agent.clearQueue()
  for (const refuse of turn.steers.splice(0)) refuse(false)
  session.live = undefined
}

function piTurn(
  session: PiSession,
  input: ExecutorTurnInput,
  emit: (event: ProcessorStreamEvent) => void,
) {
  return Effect.gen(function* () {
    const eventProcessor = Executor.turn.sessionEventProcessor.create({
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
    })
    const turn: PiTurn = {
      steers: [],
      afterCompaction: input.afterCompaction,
    }
    session.live = turn
    session.interrupted = false
    session.refusedForGood.current = undefined
    session.places.clearFolders()
    const images = yield* piMessageImages(
      input.files ?? [],
      session.primaryDir,
      session.ports.log,
    )
    let composeFailure: Error | undefined
    let lastReply: AssistantMessage | undefined
    const unsubscribe = session.agent.subscribe((event) => {
      if (
        event.type === "compaction_end" &&
        event.result !== undefined &&
        !event.aborted
      ) {
        emit({
          type: "executor.compacted",
          harness: "pi",
          summary: event.result.summary,
          firstKeptEntryId: event.result.firstKeptEntryId,
          retainedContext: retainedPiContext(session.native),
        })
      }
      settleTakenSteers(session.agent, turn)
      const usage = modelUsage(event)
      if (usage) session.ports.model?.recordModelUsage(usage)
      if (composeFailure !== undefined || nestedToolEvent(event)) return
      if (event.type === "message_end" && event.message.role === "assistant")
        lastReply = event.message
      if (
        event.type === "message_end" &&
        event.message.role === "assistant" &&
        event.message.stopReason === "error" &&
        session.refusedForGood.current !== undefined
      )
        session.agent.setAutoRetryEnabled(false)
      const handled = Effect.runSync(
        Effect.result(
          Effect.try({
            try: () =>
              eventProcessor.handleEvent(withoutRepeatedStructuredText(event)),
            catch: (cause) =>
              cause instanceof Error ? cause : new Error(String(cause)),
          }),
        ),
      )
      if (Result.isFailure(handled)) {
        composeFailure = handled.failure
        void session.agent.abort()
      }
    })
    yield* markPiTurn(session.native, input.turnId).pipe(
      Effect.catch((cause) =>
        Effect.sync(() =>
          session.ports.log(
            `pi: the turn ${input.turnId} could not be marked in its session: ${cause.message}`,
          ),
        ),
      ),
    )
    const prompted = yield* Effect.tryPromise({
      try: () =>
        session.agent.prompt(input.text, {
          expandPromptTemplates: false,
          source: "rpc",
          ...(images.length > 0 ? { images } : {}),
        }),
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          unsubscribe()
          session.agent.setAutoRetryEnabled(true)
          endTurn(session, turn)
        }),
      ),
      Effect.result,
    )
    const metadata = {
      harnessId: PI_CODING_AGENT_ADAPTER_ID,
      harnessVersion: PI_CODING_AGENT_VERSION,
    }
    const failure =
      composeFailure ??
      (Result.isFailure(prompted) && !session.interrupted
        ? prompted.failure
        : undefined)
    if (failure !== undefined)
      return Executor.settle.failed(
        `Pi coding-agent turn failed: ${failure.message}`,
        { metadata },
      )
    if (session.interrupted)
      return Executor.settle.canceled("Pi turn canceled.", { metadata })
    const assistantError =
      lastReply?.stopReason === "error" || lastReply?.stopReason === "aborted"
        ? eventProcessor.getAssistantError()
        : undefined
    const refused = refusedForGoodIn(session)
    if (assistantError && refused !== undefined)
      return Executor.settle.failed(refused.message, { metadata })
    if (assistantError)
      return lastReply !== undefined &&
        piGaveUpOnATransientFailure(
          lastReply,
          session.agent.model?.contextWindow ?? 0,
        )
        ? Executor.settle.failedTransiently(assistantError, { metadata })
        : Executor.settle.failed(assistantError, { metadata })
    const output = eventProcessor.getAssistantText().trim()
    if (!output)
      return Executor.settle.failed("Pi completed without a final reply.", {
        metadata,
      })
    return Executor.settle.succeeded(output, { body: output, metadata })
  })
}

function piGaveUpOnATransientFailure(
  reply: AssistantMessage,
  contextWindow: number,
) {
  return (
    isRetryableAssistantError(reply) && !isContextOverflow(reply, contextWindow)
  )
}

function piSteer(
  session: PiSession,
  text: string,
  files: ReadonlyArray<ProcessorMessageFile>,
) {
  return Effect.gen(function* () {
    const turn = session.live
    if (turn === undefined) return false
    const images = yield* piMessageImages(
      files,
      session.primaryDir,
      session.ports.log,
    )
    const queued = yield* Effect.tryPromise(() =>
      session.agent.steer(text, images),
    ).pipe(Effect.orElseSucceed(() => "refused" as const))
    if (queued !== "queued") return false
    if (session.live !== turn) {
      session.agent.clearQueue()
      return false
    }
    return yield* Effect.callback<boolean>((resume) => {
      turn.steers.push((taken) => resume(Effect.succeed(taken)))
      settleTakenSteers(session.agent, turn)
    })
  })
}

function makePiExecutor(
  dependencies: PiCodingAgentDependencies = defaultPiCodingAgentDependencies,
) {
  const start =
    (resume: boolean) =>
    (configuration: ExecutorConfiguration, ports: ExecutorPorts) =>
      Effect.runPromise(
        openPi(configuration, ports, dependencies, resume).pipe(
          Effect.provide(piPlatform),
        ),
      )
  return Executor.make<PiSession>({
    messageMediaTypes: Executor.imageMediaTypes,
    id: "pi",
    name: "Pi Coding Agent",
    description: "Runs the pi-coding-agent harness inside the worker.",
    version: PI_CODING_AGENT_VERSION,
    startsBeforePrompt: true,
    steersTakenEnterTheTurn: true,
    instructions: (configuration) =>
      outerToolsInstruction(programTools(configuration), piOuterToolName),
    workspace: {
      methods: { read: "read", write: "write", edit: "edit" },
      async invoke(session, call) {
        const context = session.agent.extensionRunner.createToolContext(
          call.toolCallId,
          call.signal,
        )
        const outcome = await context.executeTool(call.name, call.arguments, {
          signal: call.signal,
        })
        if (outcome.isError) {
          const decodedArgs = Option.getOrUndefined(
            decodeWorkspacePath(call.arguments),
          )
          const message = workspaceFailure(
            call.name,
            decodedArgs?.path ?? decodedArgs?.file_path,
            outcome.result.content.find((part) => part.type === "text")?.text ??
              "",
          )
          return {
            isError: true,
            content: [{ type: "text", text: message }],
            details: { message },
          }
        }
        return Schema.decodeUnknownSync(Schema.Json)({
          content: outcome.result.content,
          details: outcome.result.details ?? {},
          isError: outcome.isError,
        })
      },
    },
    open: start(false),
    resume: start(true),
    holdsTurn: async (session, turnId) =>
      piSessionHoldsTurn(session.native, turnId),
    finishedTurn: async (session, turnId) =>
      piSessionFinishedTurn(session.native, turnId),
    compact: async (session) => {
      const result = await session.agent.compact()
      return {
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        retainedContext: retainedPiContext(session.native),
      }
    },
    turn: (session, input, emit) =>
      Effect.runPromise(
        piTurn(session, input, emit).pipe(Effect.provide(piPlatform)),
      ),
    steer: (session, steer) =>
      Effect.runPromise(
        piSteer(session, steer.text, steer.files ?? []).pipe(
          Effect.provide(piPlatform),
        ),
      ),
    interrupt: async (session) => {
      if (session.live === undefined) return
      session.interrupted = true
      await session.agent.abort()
    },
    close: async (session) => {
      session.agent.dispose()
    },
    llm: openPiLlmSession,
  })
}

export const piExecutor = makePiExecutor()
