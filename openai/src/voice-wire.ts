import {
  HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  type HarnessToolCapabilityManifest,
} from "@outer/services/processor"
import {
  AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
  type ModelEgressRoutePolicy,
  type ProcessorHarnessEgressRoute,
} from "@outer/services/model"
import type { ProcessorNativeModel } from "@outer/services/processor"
import { Option, Schema } from "effect"

export const OPENAI_VOICE_PROCESSOR_ID = "openai-voice"
export const OPENAI_VOICE_HARNESS_ID = "openai-realtime"
export const GPT_LIVE_CODEX_MODEL = "gpt-live-1-codex"
export const GPT_LIVE_MODEL = "gpt-live-1"
export const OPENAI_VOICE_CHATGPT_ROUTE_ID = GPT_LIVE_CODEX_MODEL
const OPENAI_VOICE_API_KEY_ROUTE_ID = GPT_LIVE_MODEL
const OPENAI_LIVE_BASE_URL = "https://api.openai.com/v1"
const OPENAI_CHATGPT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex"
const OPENAI_CHATGPT_LIVE_CALL_URL = `${OPENAI_CHATGPT_CODEX_BASE_URL}/realtime/calls?intent=quicksilver&architecture=avas`
export const OPENAI_VOICE_HARNESS_VERSION = "1.0.0"
const LIVE_CONTEXT_APPEND_BYTES = 500

type LiveVoice = NonNullable<ProcessorNativeModel["voices"]>[number]

const COVE: LiveVoice = {
  voiceId: "cove",
  label: "Cove",
  description: "Composed and direct",
}
const MARIN: LiveVoice = { voiceId: "marin", label: "Marin" }

export const CHATGPT_LIVE_VOICES: ReadonlyArray<LiveVoice> = [
  COVE,
  { voiceId: "arbor", label: "Arbor", description: "Easygoing and versatile" },
  { voiceId: "breeze", label: "Breeze", description: "Animated and earnest" },
  { voiceId: "ember", label: "Ember", description: "Confident and optimistic" },
  { voiceId: "juniper", label: "Juniper", description: "Open and upbeat" },
  { voiceId: "maple", label: "Maple", description: "Cheerful and candid" },
  { voiceId: "sol", label: "Sol", description: "Savvy and relaxed" },
  { voiceId: "spruce", label: "Spruce", description: "Calm and affirming" },
  { voiceId: "vale", label: "Vale", description: "Bright and inquisitive" },
]

export const API_LIVE_VOICES: ReadonlyArray<LiveVoice> = [
  MARIN,
  {
    voiceId: "quartz",
    label: "Quartz",
    description: "Australian English, feminine",
  },
  {
    voiceId: "ripple",
    label: "Ripple",
    description: "Australian English, masculine",
  },
  {
    voiceId: "vesper",
    label: "Vesper",
    description: "British English, masculine",
  },
  {
    voiceId: "willow",
    label: "Willow",
    description: "Irish English, feminine",
  },
  { voiceId: "stone", label: "Stone", description: "Irish English, masculine" },
  {
    voiceId: "gleam",
    label: "Gleam",
    description: "North American English, feminine",
  },
  {
    voiceId: "meridian",
    label: "Meridian",
    description: "North American English, masculine",
  },
  {
    voiceId: "bossa",
    label: "Bossa",
    description: "Brazilian Portuguese, feminine",
  },
  {
    voiceId: "tempo",
    label: "Tempo",
    description: "Brazilian Portuguese, masculine",
  },
  {
    voiceId: "beacon",
    label: "Beacon",
    description: "Filipino English, masculine",
  },
  {
    voiceId: "delta",
    label: "Delta",
    description: "Southern U.S. English, feminine",
  },
  {
    voiceId: "cinder",
    label: "Cinder",
    description: "Southern U.S. English, masculine",
  },
  { voiceId: "nuri", label: "Nuri", description: "German, feminine" },
  { voiceId: "juni", label: "Juni", description: "German, feminine" },
  { voiceId: "flitz", label: "Flitz", description: "German, masculine" },
  { voiceId: "brise", label: "Brise", description: "French, feminine" },
  { voiceId: "sillage", label: "Sillage", description: "French, masculine" },
  { voiceId: "nira", label: "Nira", description: "Hindi, feminine" },
  { voiceId: "harema", label: "Harema", description: "Japanese, feminine" },
  { voiceId: "shida", label: "Shida", description: "Japanese, masculine" },
  { voiceId: "noeul", label: "Noeul", description: "Korean, feminine" },
]

export function liveVoiceFor(model: string, chosen: string | undefined) {
  const [voices, first] =
    model === GPT_LIVE_CODEX_MODEL
      ? [CHATGPT_LIVE_VOICES, COVE]
      : [API_LIVE_VOICES, MARIN]
  return (voices.find((voice) => voice.voiceId === chosen) ?? first).voiceId
}

export const openaiVoiceHarnessToolManifest: HarnessToolCapabilityManifest = {
  schemaVersion: HARNESS_TOOL_CAPABILITY_MANIFEST_SCHEMA_VERSION,
  harnessId: OPENAI_VOICE_HARNESS_ID,
  harnessVersion: OPENAI_VOICE_HARNESS_VERSION,
  runtimePackId: "@outer/plugin-openai",
  runtimePackVersion: OPENAI_VOICE_HARNESS_VERSION,
  runtimePackDigest: `${OPENAI_VOICE_HARNESS_ID}@${OPENAI_VOICE_HARNESS_VERSION}`,
  tools: [],
}

function livePolicy(
  requestTargets: ModelEgressRoutePolicy["requestTargets"],
): ModelEgressRoutePolicy {
  return {
    schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
    transports: ["http", "websocket"],
    operations: ["completion"],
    requestTargets,
    redirects: "deny",
    capture: { mode: "receipt_only" },
    usageExtractor: "none",
  }
}

export const openaiVoiceEgressRoutes = [
  {
    routeId: OPENAI_VOICE_CHATGPT_ROUTE_ID,
    credentialProviderId: "openai-codex",
    credentialKinds: ["oauth"],
    credentialPresentation: { kind: "bearer_authorization" },
    baseUrl: OPENAI_LIVE_BASE_URL,
    policy: livePolicy([
      {
        operation: "completion",
        transport: "http",
        methods: ["POST"],
        path: { kind: "exact", value: "/realtime/calls" },
        baseUrl: OPENAI_CHATGPT_CODEX_BASE_URL,
        metering: "unmetered",
      },
      {
        operation: "completion",
        transport: "websocket",
        methods: ["CONNECT"],
        path: { kind: "prefix", value: "/live/" },
        metering: "unmetered",
      },
    ]),
  },
  {
    routeId: OPENAI_VOICE_API_KEY_ROUTE_ID,
    credentialProviderId: "openai",
    credentialKinds: ["api_key"],
    credentialPresentation: { kind: "bearer_authorization" },
    baseUrl: OPENAI_LIVE_BASE_URL,
    policy: livePolicy([
      {
        operation: "completion",
        transport: "http",
        methods: ["POST"],
        path: { kind: "exact", value: "/live/sessions" },
        metering: "unmetered",
      },
      {
        operation: "completion",
        transport: "http",
        methods: ["POST"],
        path: { kind: "prefix", value: "/live/sessions/" },
        metering: "unmetered",
      },
      {
        operation: "completion",
        transport: "websocket",
        methods: ["CONNECT"],
        path: { kind: "prefix", value: "/live/sessions/" },
        metering: "unmetered",
      },
    ]),
  },
] satisfies ReadonlyArray<ProcessorHarnessEgressRoute>

export function voiceRouteForModel(model: string) {
  return model === GPT_LIVE_CODEX_MODEL
    ? OPENAI_VOICE_CHATGPT_ROUTE_ID
    : model === GPT_LIVE_MODEL
      ? OPENAI_VOICE_API_KEY_ROUTE_ID
      : undefined
}

const Text = Schema.String
const Role = Schema.Literals(["user", "assistant"])

export type LiveClientEvent = {
  readonly type: string
  readonly [field: string]: Schema.Json
}

export type LiveChannel = "speakable" | "commentary"

export type LiveEvent =
  | { readonly kind: "started"; readonly expiresAt: number | undefined }
  | { readonly kind: "speaking" }
  | {
      readonly kind: "heard"
      readonly role: "user" | "assistant"
      readonly text: string
      readonly whole: boolean
      readonly itemId: string | undefined
    }
  | {
      readonly kind: "delegation"
      readonly id: string
      readonly request: string | undefined
    }
  | { readonly kind: "closed" }
  | { readonly kind: "error"; readonly message: string }

const ErrorEventSchema = Schema.Struct({
  type: Schema.Literal("error"),
  message: Schema.optional(Text),
  error: Schema.optional(Schema.Struct({ message: Schema.optional(Text) })),
})

const SessionStartedSchema = Schema.Struct({
  type: Schema.Literal("session.started"),
  session: Schema.Struct({ expires_at: Schema.optional(Schema.Number) }),
})

const ChatGptEventSchema = Schema.Union([
  SessionStartedSchema,
  Schema.Struct({
    type: Schema.Literals([
      "input_transcript.added",
      "output_transcript.added",
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("turn.done"),
    turn: Schema.Struct({
      id: Schema.optional(Text),
      role: Role,
      transcript: Text,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("delegation.created"),
    item: Schema.Struct({
      id: Text,
      target: Schema.Literal("client"),
      content: Schema.optional(
        Schema.Array(
          Schema.Struct({ type: Text, text: Schema.optional(Text) }),
        ),
      ),
    }),
  }),
  ErrorEventSchema,
])

const PublicEventSchema = Schema.Union([
  SessionStartedSchema,
  Schema.Struct({
    type: Schema.Literals([
      "session.input_transcript.delta",
      "session.output_transcript.delta",
    ]),
    delta: Text,
  }),
  Schema.Struct({
    type: Schema.Literal("session.delegation.created"),
    delegation: Schema.Struct({ id: Text, target: Schema.Literal("client") }),
  }),
  Schema.Struct({ type: Schema.Literal("session.closed") }),
  ErrorEventSchema,
])

const decodeChatGptEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(ChatGptEventSchema),
)
const decodePublicEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(PublicEventSchema),
)

function errorEvent(
  event: Schema.Schema.Type<typeof ErrorEventSchema>,
): LiveEvent {
  return {
    kind: "error",
    message: event.error?.message ?? event.message ?? "unknown",
  }
}

function contextChunks(text: string) {
  const encoder = new TextEncoder()
  const chunks: Array<string> = []
  let chunk = ""
  for (const character of text) {
    if (
      encoder.encode(chunk + character).byteLength > LIVE_CONTEXT_APPEND_BYTES
    ) {
      chunks.push(chunk)
      chunk = ""
    }
    chunk += character
  }
  return chunk ? [...chunks, chunk] : chunks
}

function openingItems(opening: string) {
  return opening.trim()
    ? [
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: opening }],
        },
      ]
    : []
}

export type LiveDialect = {
  readonly callUrl: string
  readonly headers: Record<string, string>
  readonly callBody: (input: {
    readonly offer: string
    readonly model: string
    readonly voice: string
    readonly instructions: string
    readonly opening: string
  }) => string
  readonly placed: (input: {
    readonly body: string
    readonly location: string | null
    readonly sessionId: string | null
  }) => { readonly answer: string; readonly callId: string } | undefined
  readonly sidebandUrl: (callId: string) => string
  readonly hangUpUrl: ((callId: string) => string) | undefined
  readonly decode: (data: string) => Option.Option<LiveEvent>
  readonly context: (input: {
    readonly delegationId?: string
    readonly channel: LiveChannel
    readonly text: string
  }) => ReadonlyArray<LiveClientEvent>
}

const CALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u

function callIdFromLocation(location: string | null) {
  return location
    ?.split("?", 1)[0]
    ?.split("/")
    .find((segment) => segment.startsWith("rtc_"))
}

const chatGptDialect: LiveDialect = {
  callUrl: OPENAI_CHATGPT_LIVE_CALL_URL,
  headers: { "OpenAI-Alpha": "quicksilver=v2" },
  callBody: (input) =>
    JSON.stringify({
      sdp: input.offer,
      session: {
        model: input.model,
        instructions: input.instructions,
        audio: { output: { voice: input.voice } },
        delegation: { type: "client" },
        ...(input.opening.trim()
          ? { initial_items: openingItems(input.opening) }
          : {}),
      },
    }),
  placed: (input) => {
    const callId =
      callIdFromLocation(input.location) ??
      (input.sessionId?.startsWith("rtc_") ? input.sessionId : undefined)
    return callId !== undefined &&
      CALL_ID_PATTERN.test(callId) &&
      input.body.trim()
      ? { answer: input.body, callId }
      : undefined
  },
  sidebandUrl: (callId) =>
    `${OPENAI_LIVE_BASE_URL.replace(/^https:/u, "wss:")}/live/${encodeURIComponent(callId)}`,
  hangUpUrl: undefined,
  decode: (data) =>
    Option.map(decodeChatGptEvent(data), (event): LiveEvent => {
      switch (event.type) {
        case "session.started":
          return { kind: "started", expiresAt: event.session.expires_at }
        case "input_transcript.added":
        case "output_transcript.added":
          return { kind: "speaking" }
        case "turn.done":
          return {
            kind: "heard",
            role: event.turn.role,
            text: event.turn.transcript,
            whole: true,
            itemId: event.turn.id,
          }
        case "delegation.created":
          return {
            kind: "delegation",
            id: event.item.id,
            request: (event.item.content ?? [])
              .flatMap((part) =>
                part.type === "input_text" && part.text !== undefined
                  ? [part.text]
                  : [],
              )
              .join(""),
          }
        default:
          return errorEvent(event)
      }
    }),
  context: (input) => {
    const { delegationId, channel } = input
    const chunks = contextChunks(input.text).map((text) => [
      { type: "input_text", text },
    ])
    return delegationId === undefined
      ? chunks.map((content) => ({
          type: "session.context.append",
          channel,
          content,
        }))
      : chunks.map((content) => ({
          type: "delegation.context.append",
          delegation_item_id: delegationId,
          channel,
          content,
        }))
  },
}

const PublicPlacedSchema = Schema.fromJsonString(
  Schema.Struct({
    session: Schema.Struct({ id: Text }),
    transport: Schema.Struct({ sdp: Text }),
  }),
)

const publicDialect: LiveDialect = {
  callUrl: `${OPENAI_LIVE_BASE_URL}/live/sessions`,
  headers: {},
  callBody: (input) =>
    JSON.stringify({
      session: {
        model: input.model,
        instructions: input.instructions,
        audio: { output: { voice: input.voice } },
        delegation: { type: "client" },
        ...(input.opening.trim() ? { input: openingItems(input.opening) } : {}),
      },
      transport: { type: "webrtc", sdp: input.offer },
    }),
  placed: (input) =>
    Option.getOrUndefined(
      Option.filter(
        Option.map(
          Schema.decodeUnknownOption(PublicPlacedSchema)(input.body),
          (placed) => ({
            answer: placed.transport.sdp,
            callId: placed.session.id,
          }),
        ),
        (placed) =>
          placed.callId.length > 0 &&
          placed.callId.length <= 512 &&
          placed.answer.trim() !== "",
      ),
    ),
  sidebandUrl: (callId) =>
    `${OPENAI_LIVE_BASE_URL.replace(/^https:/u, "wss:")}/live/sessions/${encodeURIComponent(callId)}/attach`,
  hangUpUrl: (callId) =>
    `${OPENAI_LIVE_BASE_URL}/live/sessions/${encodeURIComponent(callId)}/hangup`,
  decode: (data) =>
    Option.map(decodePublicEvent(data), (event): LiveEvent => {
      switch (event.type) {
        case "session.started":
          return { kind: "started", expiresAt: event.session.expires_at }
        case "session.input_transcript.delta":
        case "session.output_transcript.delta":
          return {
            kind: "heard",
            role:
              event.type === "session.input_transcript.delta"
                ? "user"
                : "assistant",
            text: event.delta,
            whole: false,
            itemId: undefined,
          }
        case "session.delegation.created":
          return {
            kind: "delegation",
            id: event.delegation.id,
            request: undefined,
          }
        case "session.closed":
          return { kind: "closed" }
        default:
          return errorEvent(event)
      }
    }),
  context: (input) =>
    contextChunks(input.text).map((chunk) => ({
      type:
        input.channel === "speakable"
          ? "session.commentary.append"
          : "session.thinking.append",
      delegation_id: input.delegationId ?? null,
      content: chunk,
    })),
}

export function liveDialect(routeId: string) {
  return routeId === OPENAI_VOICE_CHATGPT_ROUTE_ID
    ? chatGptDialect
    : publicDialect
}

export const LIVE_SESSION_CLOSE = { type: "session.close" }
