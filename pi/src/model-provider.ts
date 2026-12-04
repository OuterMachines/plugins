import { OPENAI_OAUTH_JWT_PLACEHOLDER } from "@outer/plugin-helpers/model-endpoint"
import type { ModelAssistantTextPhase } from "@outer/gate/contracts/model"
import { piModelNativeServiceTier } from "#pi/model-speed"
import Anthropic, {
  type ClientOptions as AnthropicClientOptions,
} from "@anthropic-ai/sdk"
import {
  OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
  ProcessorModelTransportError,
  type ProcessorModelTransportRuntime,
} from "@outer/processor"
import {
  MODEL_SCHEMA_VERSION,
  type ModelContentPart,
  type ModelMessage,
  type ModelProtocolError,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCall,
  type ModelToolDefinition,
  type ModelTurnEvent,
  type ModelUsage,
  modelProtocolError,
  type RuntimeModelProviderServiceApi,
  selectStructuredOutputStrategy,
  validateModelRequestForProvider,
} from "@outer/services/model"
import type {
  Api as PiApi,
  AssistantMessage as PiAssistantMessage,
  AssistantMessageEvent as PiAssistantMessageEvent,
  Context as PiContext,
  ImageContent as PiImageContent,
  Message as PiMessage,
  Model as PiModel,
  ProviderStreamOptions as PiProviderStreamOptions,
  TextContent as PiTextContent,
  ToolCall as PiToolCall,
} from "@earendil-works/pi-ai"
import { Effect, Option, Schema, Stream } from "effect"
import {
  beginPiModelTransportTurn,
  createPiModelTransportFetch,
  createPiModelTransportWebSocket,
} from "#pi/model-transport"
import { completePiModel, getPiModel, streamPiModel } from "#pi/pi-ai"
import { isAuthorizedPiModelApi } from "#pi/provider-catalog"

export { PI_MODEL_CREDENTIAL_PROVIDER_IDS } from "#pi/provider-catalog"

export const PI_MODEL_PROVIDER_ID = "pi-model"

const PiTextSignatureSchema = Schema.Struct({
  phase: Schema.optional(Schema.Literals(["commentary", "final_answer"])),
})
const decodePiTextSignatureOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(PiTextSignatureSchema),
)

type CredentialRefsReader = {
  readonly has?: (providerId: string) => boolean
}

type PiModelRuntimeInput = {
  readonly credentialRefs?: CredentialRefsReader
  readonly modelTransport?: ProcessorModelTransportRuntime
  readonly anthropicClientFactory?: (
    options: AnthropicClientOptions,
  ) => Anthropic
}
type BoundaryInput = Schema.Schema.Type<typeof Schema.Unknown>

type PiToolChoice =
  | "auto"
  | "none"
  | "required"
  | "any"
  | { readonly type: "tool"; readonly name: string }
  | {
      readonly type: "function"
      readonly name: string
    }
  | {
      readonly type: "function"
      readonly function: { readonly name: string }
    }

export type PiModelAdapterCompleteInput = {
  readonly request: ModelRequest
  readonly model: PiModel<PiApi>
  readonly context: PiContext
  readonly options: PiProviderStreamOptions
}
export type PiModelAdapterStreamInput = PiModelAdapterCompleteInput

export type PiModelProviderAdapter = {
  readonly resolveModel?: (request: ModelRequest) => PiModel<PiApi>
  readonly complete: (
    input: PiModelAdapterCompleteInput,
  ) => Promise<PiAssistantMessage>
  readonly stream?: (
    input: PiModelAdapterStreamInput,
  ) => AsyncIterable<PiAssistantMessageEvent>
}

const PiModelProviderCapabilities = {
  tools: true,
  imageInputs: true,
  streaming: true,
  structuredOutput: ["native", "forced_tool"],
} as const

const defaultPiModelAdapter: PiModelProviderAdapter = {
  complete: (input) =>
    completePiModel(input.model, input.context, input.options),
  stream: (input) => streamPiModel(input.model, input.context, input.options),
}

const FINE_GRAINED_TOOL_STREAMING_BETA =
  "fine-grained-tool-streaming-2025-05-14"
const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14"
const CLAUDE_CODE_VERSION = "2.1.75"
const anthropicClientCache = new Map<string, Anthropic>()
const PROVIDER_TOOL_CALL_ID_MAX_LENGTH = 64
const PROVIDER_TOOL_CALL_ID_UNSAFE_CHARS = /[^a-zA-Z0-9_-]/g
const OPENAI_RESPONSES_FUNCTION_CALL_ID_PREFIX = "fc_"

function authorizedAnthropicFetch(
  runtime: PiModelRuntimeInput,
): NonNullable<AnthropicClientOptions["fetch"]> | undefined {
  if (!runtime.modelTransport) return undefined
  return createPiModelTransportFetch(runtime.modelTransport)
}

function providerToolCallIdHash(value: string) {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

function cleanProviderToolCallIdSegment(value: string) {
  return (
    value
      .trim()
      .replace(PROVIDER_TOOL_CALL_ID_UNSAFE_CHARS, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "") || "call"
  )
}

function providerToolCallIdWithHash(input: {
  readonly stem: string
  readonly original: string
}) {
  const hash = providerToolCallIdHash(input.original)
  const prefixLength = PROVIDER_TOOL_CALL_ID_MAX_LENGTH - hash.length - 1
  const prefix =
    cleanProviderToolCallIdSegment(input.stem)
      .slice(0, prefixLength)
      .replace(/_+$/g, "") || "call"
  return `${prefix}_${hash}`
}

function providerToolCallIdSegment(value: string) {
  const segment = cleanProviderToolCallIdSegment(value)
  return segment.length <= PROVIDER_TOOL_CALL_ID_MAX_LENGTH
    ? segment
    : providerToolCallIdWithHash({ stem: segment, original: value })
}

function isOpenAIResponsesModel(model: PiModel<PiApi>) {
  return (
    model.api === "openai-responses" ||
    model.api === "azure-openai-responses" ||
    model.api === "openai-codex-responses"
  )
}

function openAIResponsesToolCallId(value: string) {
  const [callId, itemId] = value.split("|", 2)
  const normalizedCallId = providerToolCallIdSegment(callId ?? value)
  if (!itemId) return normalizedCallId
  const normalizedItemId = providerToolCallIdSegment(
    itemId.startsWith(OPENAI_RESPONSES_FUNCTION_CALL_ID_PREFIX)
      ? itemId
      : `${OPENAI_RESPONSES_FUNCTION_CALL_ID_PREFIX}${itemId}`,
  )
  return `${normalizedCallId}|${normalizedItemId}`
}

function disambiguateProviderToolCallId(input: {
  readonly alias: string
  readonly model: PiModel<PiApi>
  readonly original: string
}) {
  if (isOpenAIResponsesModel(input.model) && input.alias.includes("|")) {
    const [callId, itemId] = input.alias.split("|", 2)
    return `${providerToolCallIdWithHash({
      stem: callId ?? "call",
      original: input.original,
    })}|${itemId ?? `${OPENAI_RESPONSES_FUNCTION_CALL_ID_PREFIX}call`}`
  }
  return providerToolCallIdWithHash({
    stem: input.alias,
    original: input.original,
  })
}

function createProviderToolCallIdMapper(model: PiModel<PiApi>) {
  const aliasesByOriginal = new Map<string, string>()
  const originalsByAlias = new Map<string, string>()
  return (toolCallId: string) => {
    const existing = aliasesByOriginal.get(toolCallId)
    if (existing) return existing
    let alias = isOpenAIResponsesModel(model)
      ? openAIResponsesToolCallId(toolCallId)
      : providerToolCallIdSegment(toolCallId)
    const aliasOwner = originalsByAlias.get(alias)
    if (aliasOwner && aliasOwner !== toolCallId) {
      alias = disambiguateProviderToolCallId({
        alias,
        model,
        original: toolCallId,
      })
    }
    aliasesByOriginal.set(toolCallId, alias)
    originalsByAlias.set(alias, toolCallId)
    return alias
  }
}

function modelHeaders(
  model: PiModel<PiApi>,
): Record<string, string> | undefined {
  return model.headers
}

function modelCompat(model: PiModel<PiApi>) {
  const compat = Schema.decodeUnknownSync(
    Schema.Struct({
      forceAdaptiveThinking: Schema.optional(Schema.Boolean),
      supportsEagerToolInputStreaming: Schema.optional(Schema.Boolean),
      sendSessionAffinityHeaders: Schema.optional(Schema.Boolean),
    }),
  )(model.compat ?? {})
  const isFireworks = model.provider === "fireworks"
  const isCloudflareAiGatewayAnthropic =
    model.provider === "cloudflare-ai-gateway" &&
    model.baseUrl.includes("anthropic")
  return {
    forceAdaptiveThinking: compat?.forceAdaptiveThinking === true,
    supportsEagerToolInputStreaming: Schema.is(Schema.Boolean)(
      compat?.supportsEagerToolInputStreaming,
    )
      ? compat.supportsEagerToolInputStreaming
      : !isFireworks,
    sendSessionAffinityHeaders: Schema.is(Schema.Boolean)(
      compat?.sendSessionAffinityHeaders,
    )
      ? compat.sendSessionAffinityHeaders
      : isFireworks || isCloudflareAiGatewayAnthropic,
  }
}

function mergeHeaders(
  ...headerSources: ReadonlyArray<Record<string, string | null> | undefined>
) {
  const merged: Record<string, string | null> = {}
  for (const headers of headerSources) {
    if (headers) Object.assign(merged, headers)
  }
  return merged
}

function resolveCloudflareBaseUrl(model: PiModel<PiApi>) {
  if (!model.baseUrl.includes("{")) return model.baseUrl
  return model.baseUrl.replace(
    /\{([A-Z_][A-Z0-9_]*)\}/g,
    (_match, name: string) => {
      const value = process.env[name]
      if (!value) {
        throw new Error(
          `${name} is required for provider ${model.provider} but is not set.`,
        )
      }
      return value
    },
  )
}

function isOAuthToken(apiKey: string) {
  return apiKey.includes("sk-ant-oat")
}

function hasCopilotVisionInput(messages: ReadonlyArray<PiMessage>) {
  return messages.some((message) => {
    if (message.role !== "user" && message.role !== "toolResult") {
      return false
    }
    return Array.isArray(message.content)
      ? message.content.some((part) => part.type === "image")
      : false
  })
}

function copilotDynamicHeaders(messages: ReadonlyArray<PiMessage>) {
  const last = messages[messages.length - 1]
  return {
    "X-Initiator": last && last.role !== "user" ? "agent" : "user",
    "Openai-Intent": "conversation-edits",
    ...(hasCopilotVisionInput(messages)
      ? { "Copilot-Vision-Request": "true" }
      : {}),
  }
}

function anthropicBetaFeatures(input: {
  readonly context: PiContext
  readonly model: PiModel<PiApi>
}) {
  const compat = modelCompat(input.model)
  return [
    input.context.tools?.length && !compat.supportsEagerToolInputStreaming
      ? FINE_GRAINED_TOOL_STREAMING_BETA
      : undefined,
    !compat.forceAdaptiveThinking ? INTERLEAVED_THINKING_BETA : undefined,
  ].filter((value): value is string => typeof value === "string")
}

function anthropicClientOptions(input: {
  readonly apiKey: string
  readonly context: PiContext
  readonly model: PiModel<PiApi>
  readonly runtime: PiModelRuntimeInput
  readonly sessionId?: string
}): AnthropicClientOptions | undefined {
  if (input.model.api !== "anthropic-messages") return undefined
  const fetch = authorizedAnthropicFetch(input.runtime)
  const betaFeatures = anthropicBetaFeatures(input)
  const betaHeader =
    betaFeatures.length > 0
      ? { "anthropic-beta": betaFeatures.join(",") }
      : undefined
  const baseHeaders = {
    accept: "application/json",
    "anthropic-dangerous-direct-browser-access": "true",
  }
  if (input.model.provider === "cloudflare-ai-gateway") {
    return {
      apiKey: null,
      authToken: null,
      baseURL: resolveCloudflareBaseUrl(input.model),
      dangerouslyAllowBrowser: true,
      defaultHeaders: mergeHeaders(
        {
          ...baseHeaders,
          "cf-aig-authorization": `Bearer ${input.apiKey}`,
          "x-api-key": null,
          Authorization: null,
        },
        betaHeader,
        modelHeaders(input.model),
      ),
      ...(fetch ? { fetch } : {}),
    }
  }
  if (input.model.provider === "github-copilot") {
    return {
      apiKey: null,
      authToken: input.apiKey,
      baseURL: input.model.baseUrl,
      dangerouslyAllowBrowser: true,
      defaultHeaders: mergeHeaders(
        baseHeaders,
        betaHeader,
        modelHeaders(input.model),
        copilotDynamicHeaders(input.context.messages),
      ),
      ...(fetch ? { fetch } : {}),
    }
  }
  if (isOAuthToken(input.apiKey)) {
    return {
      apiKey: null,
      authToken: input.apiKey,
      baseURL: input.model.baseUrl,
      dangerouslyAllowBrowser: true,
      defaultHeaders: mergeHeaders(
        {
          ...baseHeaders,
          "anthropic-beta": [
            "claude-code-20250219",
            "oauth-2025-04-20",
            ...betaFeatures,
          ].join(","),
          "user-agent": `claude-cli/${CLAUDE_CODE_VERSION}`,
          "x-app": "cli",
        },
        modelHeaders(input.model),
      ),
      ...(fetch ? { fetch } : {}),
    }
  }
  const sessionAffinityHeaders =
    input.sessionId && modelCompat(input.model).sendSessionAffinityHeaders
      ? { "x-session-affinity": input.sessionId }
      : undefined
  return {
    apiKey: input.apiKey,
    authToken: null,
    baseURL: input.model.baseUrl,
    dangerouslyAllowBrowser: true,
    defaultHeaders: mergeHeaders(
      baseHeaders,
      betaHeader,
      sessionAffinityHeaders,
      modelHeaders(input.model),
    ),
    ...(fetch ? { fetch } : {}),
  }
}

function cachedAnthropicClient(input: {
  readonly apiKey: string
  readonly context: PiContext
  readonly model: PiModel<PiApi>
  readonly runtime: PiModelRuntimeInput
  readonly sessionId?: string
}): Anthropic | undefined {
  const options = anthropicClientOptions(input)
  if (!options) return undefined
  if (input.runtime.modelTransport)
    return input.runtime.anthropicClientFactory
      ? input.runtime.anthropicClientFactory(options)
      : new Anthropic(options)
  const cacheKey = JSON.stringify({
    apiKey: input.apiKey,
    authToken: options.authToken ?? null,
    baseURL: options.baseURL ?? null,
    defaultHeaders: options.defaultHeaders ?? null,
    provider: input.model.provider,
  })
  const cached = anthropicClientCache.get(cacheKey)
  if (cached) return cached
  const client = input.runtime.anthropicClientFactory
    ? input.runtime.anthropicClientFactory(options)
    : new Anthropic(options)
  anthropicClientCache.set(cacheKey, client)
  return client
}

function cacheRetentionForRequest(
  cache: ModelRequest["cache"],
): PiProviderStreamOptions["cacheRetention"] | undefined {
  if (!cache) return undefined
  if (cache.kind === "none") return "none"
  if (cache.ttlSeconds !== undefined && cache.ttlSeconds >= 3_600) {
    return "long"
  }
  return undefined
}

export function createPiModelProvider(
  runtimeInput: BoundaryInput,
  adapter: PiModelProviderAdapter = defaultPiModelAdapter,
): RuntimeModelProviderServiceApi {
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- SAFETY: The plugin registry owns the Pi runtime context; the adapter remains independently injectable for tests.
  const runtime = runtimeInput as PiModelRuntimeInput
  const requireAuthorizedTransport = (request: ModelRequest) =>
    adapter === defaultPiModelAdapter && !runtime.modelTransport
      ? Effect.fail(
          modelProtocolError({
            kind: "transport",
            message:
              "Pi hosted-model networking requires Outer authorized model egress.",
            retryable: false,
            providerId: request.model.providerId,
            modelId: request.model.modelId,
          }),
        )
      : Effect.void
  const complete: RuntimeModelProviderServiceApi["complete"] = (request) =>
    Effect.gen(function* () {
      yield* requireAuthorizedTransport(request)
      yield* validateModelRequestForProvider({
        request,
        capabilities: PiModelProviderCapabilities,
      })
      if (runtime.modelTransport) {
        yield* Effect.sync(() =>
          beginPiModelTransportTurn(runtime.modelTransport!),
        )
      }
      const piInput = yield* Effect.try({
        try: () => modelRequestToPiInput({ request, runtime, adapter }),
        catch: (error) => modelErrorFromUnknown(error, request),
      })
      const message = yield* Effect.tryPromise({
        try: (signal) =>
          adapter.complete({
            ...piInput,
            options: { ...piInput.options, signal },
          }),
        catch: (error) => modelErrorFromUnknown(error, request),
      })
      return modelResponseFromPiMessage(request, message)
    })

  return {
    complete,
    stream: (request) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* requireAuthorizedTransport(request)
          yield* validateModelRequestForProvider({
            request,
            capabilities: PiModelProviderCapabilities,
          })
          if (runtime.modelTransport) {
            yield* Effect.sync(() =>
              beginPiModelTransportTurn(runtime.modelTransport!),
            )
          }
          const piInput = yield* Effect.try({
            try: () => modelRequestToPiInput({ request, runtime, adapter }),
            catch: (error) => modelErrorFromUnknown(error, request),
          })
          const piEventStream = yield* Effect.tryPromise({
            try: () => Promise.resolve(adapter.stream?.(piInput)),
            catch: (error) => modelErrorFromUnknown(error, request),
          })
          if (!piEventStream) {
            const response = yield* complete(request)
            return Stream.make({
              schemaVersion: MODEL_SCHEMA_VERSION,
              eventId: "pi-model-completed",
              kind: "completed",
              response,
            } satisfies ModelTurnEvent)
          }
          let eventIndex = 0
          return Stream.fromAsyncIterable(piEventStream, (error) =>
            modelErrorFromUnknown(error, request),
          ).pipe(
            Stream.flatMap((event) =>
              Stream.fromIterable(
                modelTurnEventsFromPiEvent({
                  event,
                  nextEventId: () => `pi-model-stream-${eventIndex++}`,
                  request,
                }),
              ),
            ),
          )
        }),
      ),
  }
}

function modelTurnEventsFromPiEvent(input: {
  readonly event: PiAssistantMessageEvent
  readonly nextEventId: () => string
  readonly request: ModelRequest
}): ReadonlyArray<ModelTurnEvent> {
  switch (input.event.type) {
    case "text_delta": {
      if (!input.event.delta) return []
      const partialText = input.event.partial.content[input.event.contentIndex]
      return [
        {
          schemaVersion: MODEL_SCHEMA_VERSION,
          eventId: input.nextEventId(),
          kind: "content_delta",
          delta: {
            kind: "text",
            text: input.event.delta,
            ...(partialText?.type === "text"
              ? modelAssistantTextPhaseFromPiPart(partialText)
              : {}),
          },
          contentIndex: input.event.contentIndex,
          providerMetadata: {
            provider: input.request.model.providerId ?? "",
            model: input.request.model.modelId,
            contentIndex: input.event.contentIndex,
          },
        },
      ]
    }
    case "toolcall_delta": {
      const partialToolCall =
        input.event.partial.content[input.event.contentIndex]
      if (partialToolCall?.type !== "toolCall") return []
      return [
        {
          schemaVersion: MODEL_SCHEMA_VERSION,
          eventId: input.nextEventId(),
          kind: "tool_call_delta",
          toolCallId: partialToolCall.id,
          name: partialToolCall.name,
          argumentsDelta: partialToolCall.arguments,
          providerMetadata: {
            provider: input.request.model.providerId ?? "",
            model: input.request.model.modelId,
            contentIndex: input.event.contentIndex,
          },
        },
      ]
    }
    case "toolcall_end":
      return [
        {
          schemaVersion: MODEL_SCHEMA_VERSION,
          eventId: input.nextEventId(),
          kind: "tool_call_delta",
          toolCallId: input.event.toolCall.id,
          name: input.event.toolCall.name,
          argumentsDelta: input.event.toolCall.arguments,
          providerMetadata: {
            provider: input.request.model.providerId ?? "",
            model: input.request.model.modelId,
            contentIndex: input.event.contentIndex,
          },
        },
      ]
    case "done":
      return [
        {
          schemaVersion: MODEL_SCHEMA_VERSION,
          eventId: input.nextEventId(),
          kind: "completed",
          response: modelResponseFromPiMessage(
            input.request,
            input.event.message,
          ),
        },
      ]
    case "error":
      return [
        {
          schemaVersion: MODEL_SCHEMA_VERSION,
          eventId: input.nextEventId(),
          kind: "error",
          error: modelProtocolError({
            kind: modelProtocolErrorKindFromPiReason(input.event.reason),
            message:
              input.event.error.errorMessage ??
              `pi-ai stream ended with ${input.event.reason}.`,
            retryable: input.event.reason !== "aborted",
            providerId: input.request.model.providerId,
            modelId: input.request.model.modelId,
            metadata: {
              piReason: input.event.reason,
            },
          }),
        },
      ]
    default:
      return []
  }
}

function modelProtocolErrorKindFromPiReason(
  reason: PiAssistantMessage["stopReason"],
): ModelProtocolError["kind"] {
  switch (reason) {
    case "aborted":
      return "transport"
    case "error":
    default:
      return "provider-response"
  }
}

function metadataString(value: BoundaryInput): string | undefined {
  return Schema.is(Schema.String)(value) && value.trim()
    ? value.trim()
    : undefined
}

function requestServiceTier(input: {
  readonly model: PiModel<PiApi>
  readonly request: ModelRequest
}): string | undefined {
  const rawServiceTier =
    metadataString(input.request.metadata?.serviceTier) ??
    metadataString(input.request.metadata?.service_tier)
  if (!rawServiceTier) return undefined

  const normalized = rawServiceTier.trim().toLowerCase()
  return piModelNativeServiceTier(input.model.id, normalized) ?? rawServiceTier
}

function requestTransport(input: {
  readonly model: PiModel<PiApi>
  readonly request: ModelRequest
}): PiProviderStreamOptions["transport"] | undefined {
  if (
    input.model.api === "openai-codex-responses" &&
    metadataString(input.request.metadata?.purpose) === "routing"
  ) {
    return "sse"
  }
  return undefined
}

function requestReasoningEffort(request: ModelRequest) {
  const effort = request.generation?.reasoningEffort
  return effort === "off" ? "none" : effort
}

function modelRequestToPiInput(input: {
  readonly request: ModelRequest
  readonly runtime: PiModelRuntimeInput
  readonly adapter: PiModelProviderAdapter
}): PiModelAdapterCompleteInput {
  const providerId = input.request.model.providerId
  if (!providerId) {
    throw modelProtocolError({
      kind: "invalid-request",
      message: "ModelRequest.model.providerId is required for pi-ai.",
      modelId: input.request.model.modelId,
    })
  }
  const apiKey = apiKeyForProvider({
    providerId,
    request: input.request,
    credentialRefs: input.runtime.credentialRefs,
    modelTransport: input.runtime.modelTransport,
  })
  const model =
    input.adapter.resolveModel?.(input.request) ??
    resolvePiModel({
      providerId,
      modelId: input.request.model.modelId,
    })
  if (input.runtime.modelTransport && !isAuthorizedPiModelApi(model.api)) {
    throw modelProtocolError({
      kind: "unsupported-capability",
      message: `Pi API ${model.api} has no explicit authorized model-egress adapter.`,
      retryable: false,
      providerId,
      modelId: input.request.model.modelId,
    })
  }
  const structuredOutputStrategy = Effect.runSync(
    selectStructuredOutputStrategy({
      request: input.request,
      capabilities: piModelCapabilities(model),
    }),
  )
  const cacheRetention = cacheRetentionForRequest(input.request.cache)
  const serviceTier = requestServiceTier({ model, request: input.request })
  const transport = requestTransport({ model, request: input.request })
  const reasoningEffort = requestReasoningEffort(input.request)
  const providerToolCallId = createProviderToolCallIdMapper(model)
  const context: PiContext = {
    messages: input.request.messages.flatMap((message) =>
      piMessagesFromOuterMessage(input.request, message, providerToolCallId),
    ),
    tools: piToolsFromModelRequest({
      request: input.request,
      structuredOutputStrategy,
    }),
  }
  if (input.request.system.length > 0) {
    Object.assign(context, {
      systemPrompt: input.request.system.map((part) => part.text).join("\n"),
    })
  }
  const onPayload = nativeStructuredOutputPayloadHook({
    request: input.request,
    model,
    structuredOutputStrategy,
  })
  const client = cachedAnthropicClient({
    apiKey,
    context,
    model,
    runtime: input.runtime,
  })
  const options: PiProviderStreamOptions = { apiKey }
  if (client) Object.assign(options, { client })
  if (input.request.generation?.temperature !== undefined) {
    Object.assign(options, {
      temperature: input.request.generation.temperature,
    })
  }
  if (input.request.generation?.maxOutputTokens !== undefined) {
    Object.assign(options, {
      maxTokens: input.request.generation.maxOutputTokens,
    })
  }
  if (reasoningEffort) Object.assign(options, { reasoningEffort })
  if (cacheRetention) Object.assign(options, { cacheRetention })
  if (serviceTier) Object.assign(options, { serviceTier })
  if (transport) Object.assign(options, { transport })
  if (input.request.toolChoice) {
    Object.assign(options, {
      toolChoice: piToolChoiceFromModelRequest({
        choice: input.request.toolChoice,
        model,
      }),
    })
  }
  if (input.request.metadata)
    Object.assign(options, { metadata: input.request.metadata })
  if (onPayload) Object.assign(options, { onPayload })
  if (input.runtime.modelTransport) {
    Object.assign(options, {
      fetch: createPiModelTransportFetch(input.runtime.modelTransport),
      WebSocket: createPiModelTransportWebSocket(input.runtime.modelTransport),
    })
  }
  return {
    request: input.request,
    model,
    context,
    options,
  }
}

function piToolChoiceFromModelRequest(input: {
  readonly choice: NonNullable<ModelRequest["toolChoice"]>
  readonly model: PiModel<PiApi>
}): PiToolChoice {
  if (input.choice.type === "auto" || input.choice.type === "none") {
    return input.choice.type
  }
  if (input.choice.type === "required") {
    return input.model.api === "anthropic-messages" ||
      input.model.api === "bedrock-converse-stream" ||
      input.model.api === "google-generative-ai" ||
      input.model.api === "google-vertex"
      ? "any"
      : "required"
  }
  if (
    input.model.api === "anthropic-messages" ||
    input.model.api === "bedrock-converse-stream"
  ) {
    return { type: "tool", name: input.choice.name }
  }
  if (
    input.model.api === "openai-responses" ||
    input.model.api === "azure-openai-responses" ||
    input.model.api === "openai-codex-responses"
  ) {
    return { type: "function", name: input.choice.name }
  }
  if (
    input.model.api === "google-generative-ai" ||
    input.model.api === "google-vertex"
  ) {
    return "any"
  }
  return {
    type: "function",
    function: { name: input.choice.name },
  }
}

function piModelCapabilities(model: PiModel<PiApi>) {
  return {
    ...PiModelProviderCapabilities,
    structuredOutput: piModelSupportsNativeStructuredOutput(model)
      ? (["native", "forced_tool"] as const)
      : (["forced_tool"] as const),
  }
}

function piModelSupportsNativeStructuredOutput(model: PiModel<PiApi>) {
  return (
    model.api === "anthropic-messages" ||
    model.api === "openai-responses" ||
    model.api === "azure-openai-responses" ||
    model.api === "openai-codex-responses" ||
    model.api === "openai-completions"
  )
}

function resolvePiModel(input: {
  readonly providerId: string
  readonly modelId: string
}): PiModel<PiApi> {
  const model = getPiModel(input.providerId, input.modelId)
  if (model) return model
  throw modelProtocolError({
    kind: "unsupported-capability",
    message: `pi-ai does not define model "${input.modelId}" for provider "${input.providerId}".`,
    retryable: false,
    providerId: input.providerId,
    modelId: input.modelId,
  })
}

function apiKeyForProvider(input: {
  readonly providerId: string
  readonly request: ModelRequest
  readonly credentialRefs?: CredentialRefsReader
  readonly modelTransport?: ProcessorModelTransportRuntime
}): string {
  if (input.credentialRefs?.has?.(input.providerId) !== true) {
    throw modelProtocolError({
      kind: "authentication",
      message: `Missing credential for model provider "${input.providerId}".`,
      providerId: input.providerId,
      modelId: input.request.model.modelId,
    })
  }
  return input.providerId === "openai-codex"
    ? OPENAI_OAUTH_JWT_PLACEHOLDER
    : OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER
}

function piMessagesFromOuterMessage(
  request: ModelRequest,
  message: ModelMessage,
  providerToolCallId: (toolCallId: string) => string,
): ReadonlyArray<PiMessage> {
  switch (message.role) {
    case "user":
      return [
        {
          role: "user",
          content: piUserContent(message.content),
          timestamp: Date.now(),
        },
      ]
    case "assistant":
      return [
        {
          role: "assistant",
          api: "openai-responses",
          provider: request.model.providerId ?? "unknown",
          model: request.model.modelId,
          content: message.content.flatMap((part) =>
            piAssistantContent(part, providerToolCallId),
          ),
          usage: zeroPiUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        },
      ]
    case "tool":
      return message.content.flatMap((part) =>
        part.kind === "tool_result"
          ? [
              {
                role: "toolResult" as const,
                toolCallId: providerToolCallId(part.toolCallId),
                toolName: part.name ?? "tool",
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify(part.result),
                  },
                ],
                isError: part.isError === true,
                timestamp: Date.now(),
              },
            ]
          : [],
      )
    default:
      return []
  }
}

function piUserContent(
  parts: ReadonlyArray<ModelContentPart>,
): string | Array<PiTextContent | PiImageContent> {
  const converted = parts.flatMap<PiTextContent | PiImageContent>((part) => {
    switch (part.kind) {
      case "text":
        return [{ type: "text" as const, text: part.text }]
      case "image":
        return [
          {
            type: "image" as const,
            data: part.data,
            mimeType: part.mediaType,
          },
        ]
      default:
        return []
    }
  })
  return converted.length === 1 && converted[0]?.type === "text"
    ? converted[0].text
    : converted
}

function piAssistantContent(
  part: ModelContentPart,
  providerToolCallId: (toolCallId: string) => string,
): ReadonlyArray<PiTextContent | PiToolCall> {
  switch (part.kind) {
    case "text":
      return [{ type: "text", text: part.text }]
    case "tool_call":
      return [
        {
          type: "toolCall",
          id: providerToolCallId(part.toolCallId),
          name: part.name,
          arguments: part.arguments,
        },
      ]
    default:
      return []
  }
}

function piToolsFromModelRequest(input: {
  readonly request: ModelRequest
  readonly structuredOutputStrategy: "native" | "forced_tool" | "none"
}): NonNullable<PiContext["tools"]> {
  const { request } = input
  if (request.toolChoice?.type === "none") return []
  const tools = request.tools.map(piToolFromModelTool)
  if (
    input.structuredOutputStrategy === "forced_tool" &&
    request.responseFormat?.type === "json"
  ) {
    // SAFETY: The constructed tool matches PiContext's tool definition; Outer's schema is carried through as the provider parameters contract.
    return [
      ...tools,
      {
        name: request.responseFormat.name ?? "submit_structured_response",
        description: "Submit the structured response for this model turn.",
        parameters: request.responseFormat.schema,
      },
    ] as NonNullable<PiContext["tools"]>
  }
  if (request.responseFormat?.type === "tool") {
    // SAFETY: piToolFromModelTool maps the complete Outer tool contract to Pi's structural tool definition.
    return [
      ...tools,
      piToolFromModelTool(request.responseFormat.tool),
    ] as NonNullable<PiContext["tools"]>
  }
  // SAFETY: Each element was produced by piToolFromModelTool from a validated ModelRequest tool.
  return tools as NonNullable<PiContext["tools"]>
}

function nativeStructuredOutputPayloadHook(input: {
  readonly request: ModelRequest
  readonly model: PiModel<PiApi>
  readonly structuredOutputStrategy: "native" | "forced_tool" | "none"
}): PiProviderStreamOptions["onPayload"] | undefined {
  const responseFormat = input.request.responseFormat
  if (
    input.structuredOutputStrategy !== "native" ||
    responseFormat?.type !== "json"
  ) {
    return undefined
  }
  const format = {
    type: "json_schema",
    name: responseFormat.name ?? "structured_response",
    strict: true,
    schema: responseFormat.schema,
  }
  return (payload) => {
    const record = payloadRecord(payload)
    if (!record) return undefined
    switch (input.model.api) {
      case "anthropic-messages":
        return {
          ...record,
          output_config: {
            ...payloadRecord(record.output_config),
            format: {
              type: "json_schema",
              schema: responseFormat.schema,
            },
          },
        }
      case "openai-responses":
      case "azure-openai-responses":
      case "openai-codex-responses":
        return {
          ...record,
          text: {
            ...payloadRecord(record.text),
            format,
          },
        }
      case "openai-completions":
        return {
          ...record,
          response_format: {
            type: "json_schema",
            json_schema: format,
          },
        }
      default:
        return undefined
    }
  }
}

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Unknown)
const decodeJsonRecordOption = Schema.decodeUnknownOption(JsonRecordSchema)

function payloadRecord(value: BoundaryInput) {
  return Option.getOrNull(decodeJsonRecordOption(value))
}

function piToolFromModelTool(tool: ModelToolDefinition) {
  return {
    name: tool.name,
    description: tool.description ?? tool.name,
    parameters: tool.inputSchema,
  }
}

function modelResponseFromPiMessage(
  request: ModelRequest,
  message: PiAssistantMessage,
): ModelResponse {
  const toolCalls: ModelToolCall[] = []
  const content: ModelContentPart[] = []
  for (const part of message.content) {
    switch (part.type) {
      case "text":
        content.push({
          kind: "text",
          text: part.text,
          ...modelAssistantTextPhaseFromPiPart(part),
          ...(part.textSignature
            ? { metadata: { textSignature: part.textSignature } }
            : {}),
        })
        break
      case "toolCall":
        toolCalls.push({
          toolCallId: part.id,
          name: part.name,
          arguments: part.arguments,
        })
        content.push({
          kind: "tool_call",
          toolCallId: part.id,
          name: part.name,
          arguments: part.arguments,
        })
        break
      default:
        break
    }
  }
  return {
    schemaVersion: MODEL_SCHEMA_VERSION,
    content,
    toolCalls,
    stopReason: stopReasonFromPi(message.stopReason),
    usage: usageFromPi(message.usage),
    providerMetadata: {
      library: "@earendil-works/pi-ai",
      provider: message.provider,
      model: message.model,
      responseModel: message.responseModel ?? message.model,
      ...(message.responseId ? { responseId: message.responseId } : {}),
      requestProviderId: request.model.providerId ?? "",
      requestModelId: request.model.modelId,
    },
  }
}

function modelAssistantTextPhaseFromPiPart(
  part: PiTextContent,
): { readonly phase: ModelAssistantTextPhase } | undefined {
  if (!part.textSignature) return undefined
  const decoded = decodePiTextSignatureOption(part.textSignature)
  return Option.isSome(decoded) && decoded.value.phase
    ? { phase: decoded.value.phase }
    : undefined
}

function stopReasonFromPi(
  stopReason: PiAssistantMessage["stopReason"],
): ModelResponse["stopReason"] {
  switch (stopReason) {
    case "length":
      return "length"
    case "toolUse":
      return "tool_calls"
    case "error":
    case "aborted":
      return "error"
    case "stop":
    default:
      return "stop"
  }
}

function usageFromPi(usage: PiAssistantMessage["usage"]): ModelUsage {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    totalTokens: usage.totalTokens,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
  }
}

function zeroPiUsage(): PiAssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  }
}

const HttpFailureSchema = Schema.Struct({
  status: Schema.optional(Schema.Number),
  statusCode: Schema.optional(Schema.Number),
  retryAfterMs: Schema.optional(Schema.Number),
  retryAfterMillis: Schema.optional(Schema.Number),
  retryAfterSeconds: Schema.optional(Schema.Number),
  retryAfter: Schema.optional(Schema.Number),
  response: Schema.optional(
    Schema.Struct({
      status: Schema.optional(Schema.Number),
      statusCode: Schema.optional(Schema.Number),
    }),
  ),
})
const decodeHttpFailureOption = Schema.decodeUnknownOption(HttpFailureSchema)

function finiteNumberFromUnknown(value: BoundaryInput): number | null {
  return Schema.is(Schema.Number)(value) && Number.isFinite(value)
    ? value
    : null
}

function httpStatusFromUnknown(error: BoundaryInput): number | null {
  const record = Option.getOrUndefined(decodeHttpFailureOption(error)) ?? {}
  const direct =
    finiteNumberFromUnknown(record.status) ??
    finiteNumberFromUnknown(record.statusCode)
  if (direct !== null) return Math.floor(direct)
  const response = record.response ?? {}
  const responseStatus =
    finiteNumberFromUnknown(response.status) ??
    finiteNumberFromUnknown(response.statusCode)
  return responseStatus === null ? null : Math.floor(responseStatus)
}

function retryAfterMsFromUnknown(error: BoundaryInput): number | null {
  const record = Option.getOrUndefined(decodeHttpFailureOption(error)) ?? {}
  const direct =
    finiteNumberFromUnknown(record.retryAfterMs) ??
    finiteNumberFromUnknown(record.retryAfterMillis)
  if (direct !== null && direct >= 0) return Math.floor(direct)
  const seconds =
    finiteNumberFromUnknown(record.retryAfterSeconds) ??
    finiteNumberFromUnknown(record.retryAfter)
  return seconds !== null && seconds >= 0 ? Math.floor(seconds * 1000) : null
}

function modelProtocolErrorKindFromHttpStatus(
  status: number,
): ModelProtocolError["kind"] {
  if (status === 429) return "transport"
  if (status === 401 || status === 403) return "authentication"
  if (status >= 400 && status < 500) return "invalid-request"
  return "transport"
}

function httpStatusRetryable(status: number) {
  return status === 429 || status === 529 || status >= 500
}

function modelErrorFromUnknown(
  error: BoundaryInput,
  request: ModelRequest,
): ModelProtocolError {
  if (
    Schema.is(Schema.Struct({ _tag: Schema.Literal("ModelProtocolError") }))(
      error,
    )
  ) {
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- SAFETY: The ModelProtocolError tag is an Effect tagged-error discriminant created by modelProtocolError.
    return error as ModelProtocolError
  }
  if (Schema.is(ProcessorModelTransportError)(error)) {
    const kind =
      error.code === "model_egress_credential_unavailable"
        ? "authentication"
        : error.code === "model_egress_route_unavailable"
          ? "unsupported-capability"
          : "transport"
    return modelProtocolError({
      kind,
      message: error.message,
      retryable: error.retryable,
      providerId: request.model.providerId,
      modelId: request.model.modelId,
      metadata: {
        transportFailureCode: error.code,
      },
    })
  }
  const httpStatus = httpStatusFromUnknown(error)
  const retryAfterMs = retryAfterMsFromUnknown(error)
  const metadata: Record<string, number> = {}
  if (httpStatus !== null) Object.assign(metadata, { httpStatus })
  if (retryAfterMs !== null) Object.assign(metadata, { retryAfterMs })
  return modelProtocolError({
    kind:
      httpStatus === null
        ? "provider-response"
        : modelProtocolErrorKindFromHttpStatus(httpStatus),
    message: error instanceof Error ? error.message : "pi-ai request failed.",
    retryable: httpStatus === null ? true : httpStatusRetryable(httpStatus),
    providerId: request.model.providerId,
    modelId: request.model.modelId,
    metadata,
  })
}
