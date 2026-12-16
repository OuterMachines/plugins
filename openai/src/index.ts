import { NodeFileSystem } from "@effect/platform-node"
import os from "node:os"
import { definePlugin, modelLoginKinds } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import { openaiModelCatalog } from "#openai/model-catalog"
import {
  OUTER_MODEL_TRANSPORT_ACCOUNT_PLACEHOLDER,
  OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
  beginAuthorizedModelTransportTurn,
  createAuthorizedModelTransportFetch,
  openAuthorizedModelTransportWebSocket,
  type AuthorizedModelTransportWebSocket,
  type ProcessorModelTransportRuntime,
} from "@outer/processor"
import { ImageProtocol, TranscriptionProtocol } from "@outer/services/protocols"
import {
  ProcessorDynamicToolSurfaceCapabilities,
  ProcessorProtocol,
} from "@outer/services/processor"
import {
  type RuntimeTranscriptionInput,
  type RuntimeTranscriptionResult,
  RuntimeTranscriptionService,
} from "@outer/services/transcription"
import {
  type RuntimeImageInput,
  type RuntimeImageResult,
  RuntimeImageService,
} from "@outer/services/image"
import { Effect, FileSystem, Layer, Option, Predicate, Schema } from "effect"
import {
  openaiCredentialProviderRegistry,
  openaiCredentialProviders,
} from "#openai/chatgpt-sign-in"
import { openaiVoiceExecutor } from "#openai/voice-harness"
import {
  API_LIVE_VOICES,
  CHATGPT_LIVE_VOICES,
  GPT_LIVE_CODEX_MODEL,
  GPT_LIVE_MODEL,
  OPENAI_VOICE_HARNESS_ID,
  OPENAI_VOICE_PROCESSOR_ID,
  openaiVoiceEgressRoutes,
  openaiVoiceHarnessToolManifest,
} from "#openai/voice-wire"
import { AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION } from "@outer/services/model"

const OPENAI_PROVIDER_ID = "openai"
const OPENAI_CODEX_PROVIDER_ID = "openai-codex"

export const openaiModels = Provider.make({
  id: "openai-models",
  displayName: "OpenAI Models",
  description: "OpenAI model metadata from models.dev.",
  enabledByDefault: true,
  capabilities: [openaiModelCatalog],
})
const OPENAI_TRANSCRIPTION_SERVICE_ID = "openai-transcription"
const OPENAI_CODEX_TRANSCRIPTION_SERVICE_ID = "openai-codex-transcription"
const OPENAI_DICTATION_SERVICE_ID = "openai-dictation"
const OPENAI_CODEX_DICTATION_SERVICE_ID = "openai-codex-dictation"
const OPENAI_TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe"
const OPENAI_AUDIO_TRANSCRIPTIONS_URL =
  "https://api.openai.com/v1/audio/transcriptions"
const OPENAI_CODEX_REALTIME_WEBSOCKET_URL =
  "wss://api.openai.com/v1/realtime?intent=transcription"
const OPENAI_CODEX_REALTIME_AUDIO_SAMPLE_RATE = 24_000
const OPENAI_CODEX_REALTIME_AUDIO_CHUNK_BYTES = 32 * 1024
const OPENAI_CODEX_REALTIME_TIMEOUT_MS = 30_000
const TranscriptionEventSchema = Schema.Struct({
  type: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  delta: Schema.optional(Schema.String),
  transcript: Schema.optional(Schema.String),
  error: Schema.optional(
    Schema.Struct({
      message: Schema.optional(Schema.String),
      code: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
    }),
  ),
})
const JsonRecordFromStringSchema = Schema.fromJsonString(
  TranscriptionEventSchema,
)
const TranscriptionResponseSchema = Schema.Struct({ text: Schema.String })
type OpenAILogMetadata = Readonly<
  Record<string, string | number | boolean | undefined | ReadonlyArray<string>>
>
const readAudioFile = (path: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const filesystem = yield* FileSystem.FileSystem
      return yield* filesystem.readFile(path)
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  )
const decodeJsonRecordFromStringOption = Schema.decodeUnknownOption(
  JsonRecordFromStringSchema,
)

type OpenAIRuntimeInput = {
  readonly credentialRefs?: CredentialRefsReader
  readonly modelTransport?: ProcessorModelTransportRuntime
  readonly logger?: {
    info(message: string, meta?: OpenAILogMetadata): void
    warn(message: string, meta?: OpenAILogMetadata): void
    error(message: string, meta?: OpenAILogMetadata): void
  }
}

const OPENAI_TRANSCRIPTION_MODEL_EGRESS = {
  schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
  routeRef: {
    accessProviderId: OPENAI_PROVIDER_ID,
    routeId: "openai-transcription",
  },
  modelId: OPENAI_TRANSCRIPTION_MODEL,
  credentialProviderId: OPENAI_PROVIDER_ID,
  baseUrl: "https://api.openai.com/v1",
  operation: "transcription",
  purpose: "internal",
  policy: {
    schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
    transports: ["http"],
    operations: ["transcription"],
    requestTargets: [
      {
        operation: "transcription",
        transport: "http",
        methods: ["POST"],
        path: { kind: "exact", value: "/audio/transcriptions" },
      },
    ],
    redirects: "deny",
    capture: { mode: "receipt_only" },
    usageExtractor: "none",
  },
} as const

const OPENAI_CODEX_TRANSCRIPTION_MODEL_EGRESS = {
  schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
  routeRef: {
    accessProviderId: OPENAI_CODEX_PROVIDER_ID,
    routeId: "openai-codex-transcription",
  },
  modelId: OPENAI_TRANSCRIPTION_MODEL,
  credentialProviderId: OPENAI_CODEX_PROVIDER_ID,
  baseUrl: "https://api.openai.com/v1",
  operation: "transcription",
  purpose: "internal",
  policy: {
    schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
    transports: ["websocket"],
    operations: ["transcription"],
    requestTargets: [
      {
        operation: "transcription",
        transport: "websocket",
        methods: ["CONNECT"],
        path: { kind: "exact", value: "/realtime" },
      },
    ],
    redirects: "deny",
    capture: { mode: "receipt_only" },
    usageExtractor: "none",
  },
} as const

type CredentialRefsReader = {
  has(providerId: string): boolean
}

function resolveTranscriptionAuth(input: OpenAIRuntimeInput): {
  providerId: "openai"
  headers: Record<string, string>
} | null {
  if (!input.credentialRefs?.has("openai")) return null
  return {
    providerId: "openai",
    headers: {
      Authorization: `Bearer ${OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER}`,
    },
  }
}

function setHeaderValue(
  headers: Record<string, string>,
  name: string,
  value: string,
) {
  const normalizedName = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === normalizedName && key !== name) {
      delete headers[key]
    }
  }
  headers[name] = value
}

function buildPiUserAgent(): string {
  return `pi (${os.platform()} ${os.release()}; ${os.arch()})`
}

function resolveCodexTranscriptionAuth(input: OpenAIRuntimeInput): {
  providerId: "openai-codex"
  headers: Record<string, string>
} | null {
  if (!input.credentialRefs?.has("openai-codex")) return null
  return {
    providerId: "openai-codex",
    headers: {
      Authorization: `Bearer ${OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER}`,
      "chatgpt-account-id": OUTER_MODEL_TRANSPORT_ACCOUNT_PLACEHOLDER,
      originator: "pi",
      "User-Agent": buildPiUserAgent(),
    },
  }
}

function inferAudioMimeType(input: {
  path: string
  filename?: string
  mimeType?: string
}): string {
  const explicitMimeType = input.mimeType?.trim()
  if (explicitMimeType) return explicitMimeType

  const source = (input.filename || input.path).toLowerCase()
  if (source.endsWith(".flac")) return "audio/flac"
  if (source.endsWith(".m4a")) return "audio/mp4"
  if (source.endsWith(".mp3") || source.endsWith(".mpga")) {
    return "audio/mpeg"
  }
  if (source.endsWith(".mp4")) return "audio/mp4"
  if (source.endsWith(".ogg") || source.endsWith(".oga")) return "audio/ogg"
  if (source.endsWith(".wav")) return "audio/wav"
  if (source.endsWith(".webm")) return "audio/webm"
  return "application/octet-stream"
}

function resolveAudioFilename(input: {
  path: string
  filename?: string
  mimeType?: string
}): string {
  const filename = input.filename?.trim()
  if (filename) return filename

  const basename = input.path.split(/[\\/]/).pop()?.trim()
  if (basename) return basename

  const mimeType = inferAudioMimeType(input)
  if (mimeType === "audio/mp4") return "audio.m4a"
  if (mimeType === "audio/mpeg") return "audio.mp3"
  if (mimeType === "audio/ogg") return "audio.ogg"
  if (mimeType === "audio/wav") return "audio.wav"
  return "audio.webm"
}

function readAscii(input: Uint8Array, offset: number, length: number): string {
  let value = ""
  for (let index = 0; index < length; index += 1) {
    value += String.fromCharCode(input[offset + index] ?? 0)
  }
  return value
}

function parsePcmWav24k(input: Uint8Array) {
  if (input.byteLength < 44) {
    throw new Error("Codex transcription requires a 24 kHz mono PCM WAV file.")
  }

  const view = new DataView(input.buffer, input.byteOffset, input.byteLength)
  if (readAscii(input, 0, 4) !== "RIFF" || readAscii(input, 8, 4) !== "WAVE") {
    throw new Error("Codex transcription requires a WAV file.")
  }

  let audioFormat: number | undefined
  let channelCount: number | undefined
  let sampleRate: number | undefined
  let bitsPerSample: number | undefined
  let dataStart: number | undefined
  let dataByteLength: number | undefined
  let offset = 12

  while (offset + 8 <= input.byteLength) {
    const chunkId = readAscii(input, offset, 4)
    const chunkByteLength = view.getUint32(offset + 4, true)
    const chunkDataStart = offset + 8
    const chunkDataEnd = chunkDataStart + chunkByteLength
    if (chunkDataEnd > input.byteLength) break

    if (chunkId === "fmt ") {
      audioFormat = view.getUint16(chunkDataStart, true)
      channelCount = view.getUint16(chunkDataStart + 2, true)
      sampleRate = view.getUint32(chunkDataStart + 4, true)
      bitsPerSample = view.getUint16(chunkDataStart + 14, true)
    } else if (chunkId === "data") {
      dataStart = chunkDataStart
      dataByteLength = chunkByteLength
    }

    offset = chunkDataEnd + (chunkByteLength % 2)
  }

  if (
    audioFormat !== 1 ||
    channelCount !== 1 ||
    sampleRate !== OPENAI_CODEX_REALTIME_AUDIO_SAMPLE_RATE ||
    bitsPerSample !== 16 ||
    dataStart === undefined ||
    dataByteLength === undefined
  ) {
    throw new Error(
      "Codex transcription requires 24 kHz mono 16-bit PCM WAV audio.",
    )
  }

  const pcm = input.slice(dataStart, dataStart + dataByteLength)
  return {
    pcm,
    durationSeconds:
      dataByteLength / 2 / OPENAI_CODEX_REALTIME_AUDIO_SAMPLE_RATE,
  }
}

function base64Encode(input: Uint8Array): string {
  return Buffer.from(input).toString("base64")
}

type CodexRealtimeDictationMode = {
  readonly kind: "transcription"
  readonly model: string
  readonly prompt?: string
  readonly url: typeof OPENAI_CODEX_REALTIME_WEBSOCKET_URL
}

function transcriptionModel(request: RuntimeTranscriptionInput) {
  return request.model?.trim() || OPENAI_TRANSCRIPTION_MODEL
}

function transcriptionPrompt(request: RuntimeTranscriptionInput) {
  const words = (request.words ?? []).flatMap((word) =>
    word.trim() ? [word.trim()] : [],
  )
  return words.length > 0 ? words.join(", ") : undefined
}

function codexRealtimeTranscriptionMode(
  request: RuntimeTranscriptionInput,
): CodexRealtimeDictationMode {
  const prompt = transcriptionPrompt(request)
  return {
    kind: "transcription",
    model: transcriptionModel(request),
    ...(prompt ? { prompt } : {}),
    url: OPENAI_CODEX_REALTIME_WEBSOCKET_URL,
  }
}

function createCodexRealtimeSessionUpdate(mode: CodexRealtimeDictationMode) {
  return {
    type: "session.update",
    session: {
      type: "transcription",
      audio: {
        input: {
          format: {
            type: "audio/pcm",
            rate: OPENAI_CODEX_REALTIME_AUDIO_SAMPLE_RATE,
          },
          transcription: {
            model: mode.model,
            ...(mode.prompt ? { prompt: mode.prompt } : {}),
          },
          noise_reduction: null,
          turn_detection: null,
        },
      },
    },
  }
}

type RealtimeWebSocket = AuthorizedModelTransportWebSocket

type RealtimeWebSocketOpener = (
  url: string,
  headers: Record<string, string>,
) => RealtimeWebSocket

async function decodeRealtimeMessageData(
  data: unknown,
): Promise<string | null> {
  if (Predicate.isString(data)) return data
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data)
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data)
  }
  if (data instanceof Blob) {
    return await data.text()
  }
  return null
}

function parseRealtimeErrorMessage(
  parsed: Schema.Schema.Type<typeof TranscriptionEventSchema>,
): string {
  return (
    parsed.message?.trim() ||
    parsed.error?.message?.trim() ||
    parsed.error?.code?.trim() ||
    "Codex realtime transcription failed."
  )
}

function createCodexRealtimeSessionId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `outer-dictation-${globalThis.crypto.randomUUID()}`
  }
  return `outer-dictation-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

async function transcribeCodexRealtimePcmAuthorized(input: {
  auth: {
    headers: Record<string, string>
  }
  logger?: {
    info(message: string, meta?: OpenAILogMetadata): void
    warn(message: string, meta?: OpenAILogMetadata): void
  }
  mode: CodexRealtimeDictationMode
  pcm: Uint8Array
  openSocket: RealtimeWebSocketOpener
}): Promise<string> {
  const requestHeaders = { ...input.auth.headers }
  setHeaderValue(requestHeaders, "x-session-id", createCodexRealtimeSessionId())

  const sendAudio = (socket: RealtimeWebSocket) => {
    for (
      let offset = 0;
      offset < input.pcm.byteLength;
      offset += OPENAI_CODEX_REALTIME_AUDIO_CHUNK_BYTES
    ) {
      const chunk = input.pcm.slice(
        offset,
        offset + OPENAI_CODEX_REALTIME_AUDIO_CHUNK_BYTES,
      )
      socket.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: base64Encode(chunk),
        }),
      )
    }
    socket.send(
      JSON.stringify({
        type: "input_audio_buffer.commit",
      }),
    )
  }

  input.logger?.info("OpenAI Codex transcription websocket connecting", {
    model: input.mode.model,
    url: input.mode.url,
  })

  return await new Promise((resolve, reject) => {
    let transcript = ""
    let settled = false
    let socket: RealtimeWebSocket | null = null
    const settle = (callback: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      try {
        socket?.close()
      } catch {
        // Ignore close failures after the promise has already settled.
      }
      callback()
    }
    const rejectWith = (error: Error) => {
      settle(() => reject(error))
    }
    const timeout = setTimeout(() => {
      rejectWith(new Error("Codex realtime transcription timed out."))
    }, OPENAI_CODEX_REALTIME_TIMEOUT_MS)

    try {
      socket = input.openSocket(input.mode.url, requestHeaders)
    } catch (error) {
      rejectWith(error instanceof Error ? error : new Error(String(error)))
      return
    }

    let audioSent = false
    socket.onopen = () => {
      input.logger?.info("OpenAI Codex transcription websocket opened", {
        pcmByteLength: input.pcm.byteLength,
      })
      try {
        socket?.send(
          JSON.stringify(createCodexRealtimeSessionUpdate(input.mode)),
        )
      } catch (error) {
        rejectWith(error instanceof Error ? error : new Error(String(error)))
      }
    }

    socket.onerror = (event) => {
      const errorEvent = Schema.decodeUnknownOption(TranscriptionEventSchema)(
        event,
      )
      input.logger?.warn("OpenAI Codex transcription websocket error", {
        message: Option.isSome(errorEvent)
          ? parseRealtimeErrorMessage(errorEvent.value)
          : "Websocket connection failed",
      })
      rejectWith(
        new Error("Codex realtime transcription websocket failed to connect."),
      )
    }

    socket.onclose = (event) => {
      if (!settled) {
        input.logger?.warn("OpenAI Codex transcription websocket closed", {
          code: event.code,
          reason: event.reason,
        })
        rejectWith(
          new Error(
            "Codex realtime transcription websocket closed before returning a transcript.",
          ),
        )
      }
    }

    socket.onmessage = (event) => {
      void decodeRealtimeMessageData(event.data)
        .then((payload) => {
          if (!payload || settled) return
          const parsed = decodeJsonRecordFromStringOption(payload)
          if (Option.isNone(parsed)) return
          const event = parsed.value
          if (event.type === "error") {
            input.logger?.warn("OpenAI Codex transcription websocket error", {
              message: parseRealtimeErrorMessage(event),
            })
            rejectWith(new Error(parseRealtimeErrorMessage(event)))
            return
          }
          if (event.type === "session.updated" && socket) {
            if (!audioSent) {
              audioSent = true
              sendAudio(socket)
            }
            return
          }
          if (
            event.type === "conversation.item.input_audio_transcription.failed"
          ) {
            input.logger?.warn("OpenAI Codex transcription failed event", {
              message: parseRealtimeErrorMessage(event),
            })
            rejectWith(new Error(parseRealtimeErrorMessage(event)))
            return
          }
          if (
            event.type === "conversation.item.input_audio_transcription.delta"
          ) {
            if (event.delta !== undefined) {
              transcript += event.delta
            }
            return
          }
          if (
            event.type ===
            "conversation.item.input_audio_transcription.completed"
          ) {
            const completedTranscript =
              event.transcript !== undefined ? event.transcript : transcript
            settle(() => resolve(completedTranscript))
          }
        })
        .catch((error) => {
          rejectWith(error instanceof Error ? error : new Error(String(error)))
        })
    }
  })
}

async function transcribeCodexRealtimePcm(
  input: {
    auth: {
      headers: Record<string, string>
    }
    logger?: {
      info(message: string, meta?: OpenAILogMetadata): void
      warn(message: string, meta?: OpenAILogMetadata): void
    }
    mode: CodexRealtimeDictationMode
    pcm: Uint8Array
  } & Pick<OpenAIRuntimeInput, "modelTransport">,
): Promise<string> {
  if (!input.modelTransport) {
    throw new Error(
      "Codex realtime transcription requires host-authorized model transport.",
    )
  }
  const transport = input.modelTransport
  beginAuthorizedModelTransportTurn(transport, "openai-codex-transcription")
  return await transcribeCodexRealtimePcmAuthorized({
    ...input,
    openSocket: (url, headers) =>
      openAuthorizedModelTransportWebSocket({ transport, url, headers }),
  })
}

function createOpenAITranscriptionLayer(input: OpenAIRuntimeInput) {
  return Layer.effect(
    RuntimeTranscriptionService,
    Effect.succeed(
      RuntimeTranscriptionService.of({
        async transcribeFile(request): Promise<RuntimeTranscriptionResult> {
          const model = transcriptionModel(request)
          const prompt = transcriptionPrompt(request)
          input.logger?.info("OpenAI transcription started", {
            filename: request.filename,
            mimeType: request.mimeType,
            model,
          })

          try {
            const auth = resolveTranscriptionAuth(input)
            if (!auth) {
              input.logger?.warn("OpenAI transcription auth missing")
              throw new Error(
                "OpenAI transcription requires OpenAI API key auth.",
              )
            }

            input.logger?.info("OpenAI transcription auth resolved", {
              providerId: auth.providerId,
            })
            const payload = new Uint8Array(await readAudioFile(request.path))
            const mimeType = inferAudioMimeType({
              path: request.path,
              filename: request.filename,
              mimeType: request.mimeType,
            })
            const filename = resolveAudioFilename({
              path: request.path,
              filename: request.filename,
              mimeType,
            })
            input.logger?.info("OpenAI transcription audio prepared", {
              byteLength: payload.byteLength,
              filename,
              mimeType,
            })

            const body = new FormData()
            body.set("model", model)
            if (prompt) body.set("prompt", prompt)
            body.set("response_format", "json")
            body.set("file", new Blob([payload], { type: mimeType }), filename)

            input.logger?.info("OpenAI transcription request sending", {
              model,
              url: OPENAI_AUDIO_TRANSCRIPTIONS_URL,
            })

            if (!input.modelTransport) {
              throw new Error(
                "OpenAI transcription requires host-authorized model transport.",
              )
            }
            beginAuthorizedModelTransportTurn(
              input.modelTransport,
              "openai-transcription",
            )
            const response = await createAuthorizedModelTransportFetch(
              input.modelTransport,
            )(OPENAI_AUDIO_TRANSCRIPTIONS_URL, {
              method: "POST",
              headers: auth.headers,
              body,
              signal: AbortSignal.timeout(60_000),
            })
            input.logger?.info("OpenAI transcription response received", {
              ok: response.ok,
              status: response.status,
              statusText: response.statusText,
            })

            if (!response.ok) {
              const errorText = await response.text().catch(() => "")
              input.logger?.warn("OpenAI transcription request failed", {
                bodyPreview: errorText.trim().slice(0, 1000),
                status: response.status,
                statusText: response.statusText,
              })
              throw new Error(
                errorText.trim() ||
                  `OpenAI transcription failed with HTTP ${response.status}.`,
              )
            }

            const responseBody = Schema.decodeUnknownOption(
              TranscriptionResponseSchema,
            )(await response.json())
            if (Option.isNone(responseBody)) {
              input.logger?.warn("OpenAI transcription response missing text")
              throw new Error(
                "OpenAI transcription response did not include text.",
              )
            }
            const parsed = responseBody.value

            input.logger?.info("OpenAI transcription completed", {
              backend: auth.providerId,
              textLength: parsed.text.length,
            })

            return {
              text: parsed.text,
              model,
              backend: auth.providerId,
              durationSeconds: 0,
            }
          } catch (error) {
            input.logger?.error("OpenAI transcription failed", {
              errorMessage:
                error instanceof Error ? error.message : String(error),
              errorName: error instanceof Error ? error.name : undefined,
            })
            throw error
          }
        },
      }),
    ),
  )
}

function createOpenAICodexTranscriptionLayer(input: OpenAIRuntimeInput) {
  return Layer.effect(
    RuntimeTranscriptionService,
    Effect.succeed(
      RuntimeTranscriptionService.of({
        async transcribeFile(request): Promise<RuntimeTranscriptionResult> {
          const mode = codexRealtimeTranscriptionMode(request)
          input.logger?.info("OpenAI Codex transcription started", {
            filename: request.filename,
            mimeType: request.mimeType,
            model: mode.model,
          })

          try {
            const auth = resolveCodexTranscriptionAuth(input)
            if (!auth) {
              input.logger?.warn("OpenAI Codex transcription auth missing")
              throw new Error(
                "OpenAI Codex transcription requires ChatGPT OAuth auth.",
              )
            }

            const payload = new Uint8Array(await readAudioFile(request.path))
            const parsed = parsePcmWav24k(payload)
            input.logger?.info("OpenAI Codex transcription audio prepared", {
              pcmByteLength: parsed.pcm.byteLength,
              durationSeconds: parsed.durationSeconds,
            })

            const text = await transcribeCodexRealtimePcm({
              auth,
              logger: input.logger,
              mode,
              pcm: parsed.pcm,
              modelTransport: input.modelTransport,
            })
            input.logger?.info("OpenAI Codex transcription completed", {
              backend: auth.providerId,
              textLength: text.length,
            })

            return {
              text,
              model: mode.model,
              backend: auth.providerId,
              durationSeconds: parsed.durationSeconds,
            }
          } catch (error) {
            input.logger?.error("OpenAI Codex transcription failed", {
              errorMessage:
                error instanceof Error ? error.message : String(error),
              errorName: error instanceof Error ? error.name : undefined,
            })
            throw error
          }
        },
      }),
    ),
  )
}

export const openaiTranscriptionService = Provider.make({
  id: OPENAI_TRANSCRIPTION_SERVICE_ID,
  displayName: "OpenAI Transcription",
  description: "Transcribes audio attachments and dictation with OpenAI.",
  enabledByDefault: true,
  protocol: TranscriptionProtocol.ref,
  capabilities: [
    {
      type: "dictation_service",
      dictationServiceId: OPENAI_DICTATION_SERVICE_ID,
      credentialProviderIds: [OPENAI_PROVIDER_ID],
      displayName: "OpenAI Dictation",
      description:
        "Records in Outer and uses OpenAI API key auth to transcribe prompt dictation.",
      transcriptionServiceId: OPENAI_TRANSCRIPTION_SERVICE_ID,
      models: [
        {
          modelId: "gpt-4o-mini-transcribe",
          displayName: "GPT-4o mini Transcribe",
        },
        { modelId: "gpt-4o-transcribe", displayName: "GPT-4o Transcribe" },
        { modelId: "whisper-1", displayName: "Whisper" },
      ],
      defaultModel: OPENAI_TRANSCRIPTION_MODEL,
    },
    {
      type: "transcription_service",
      transcriptionServiceId: OPENAI_TRANSCRIPTION_SERVICE_ID,
      credentialProviderIds: [OPENAI_PROVIDER_ID],
      serviceId: OPENAI_TRANSCRIPTION_SERVICE_ID,
      modelEgress: OPENAI_TRANSCRIPTION_MODEL_EGRESS,
      execution: { mode: "hosted", residency: "external", network: "brokered" },
      displayName: "OpenAI Transcription",
      description:
        "Uses OpenAI API key auth to transcribe audio for this space.",
      protocol: TranscriptionProtocol.ref,
    },
  ],
  resolveState(input: OpenAIRuntimeInput) {
    const auth = resolveTranscriptionAuth(input)
    return auth
      ? { available: true }
      : {
          available: false,
          reason: "Connect OpenAI API key auth to use OpenAI transcription.",
        }
  },
  createRuntimeLayer(input: OpenAIRuntimeInput) {
    return createOpenAITranscriptionLayer(input)
  },
})

export const openaiCodexTranscriptionService = Provider.make({
  id: OPENAI_CODEX_TRANSCRIPTION_SERVICE_ID,
  displayName: "ChatGPT Transcription",
  description: "Transcribes prompt dictation with ChatGPT OAuth through Codex.",
  enabledByDefault: true,
  protocol: TranscriptionProtocol.ref,
  capabilities: [
    {
      type: "dictation_service",
      dictationServiceId: OPENAI_CODEX_DICTATION_SERVICE_ID,
      credentialProviderIds: [OPENAI_CODEX_PROVIDER_ID],
      displayName: "ChatGPT Dictation",
      description:
        "Records in Outer and transcribes prompt dictation with your ChatGPT sign-in, through the realtime transcription ChatGPT's Codex backend serves.",
      transcriptionServiceId: OPENAI_CODEX_TRANSCRIPTION_SERVICE_ID,
      recordingFormat: "pcm_wav_24khz",
      defaultModel: OPENAI_TRANSCRIPTION_MODEL,
    },
    {
      type: "transcription_service",
      transcriptionServiceId: OPENAI_CODEX_TRANSCRIPTION_SERVICE_ID,
      credentialProviderIds: [OPENAI_CODEX_PROVIDER_ID],
      serviceId: OPENAI_CODEX_TRANSCRIPTION_SERVICE_ID,
      modelEgress: OPENAI_CODEX_TRANSCRIPTION_MODEL_EGRESS,
      execution: { mode: "hosted", residency: "external", network: "brokered" },
      displayName: "ChatGPT Transcription",
      description:
        "Uses ChatGPT OAuth auth to transcribe 24 kHz PCM audio through Codex.",
      protocol: TranscriptionProtocol.ref,
    },
  ],
  resolveState(input: OpenAIRuntimeInput) {
    const auth = resolveCodexTranscriptionAuth(input)
    return auth
      ? { available: true }
      : {
          available: false,
          reason: "Connect ChatGPT OAuth auth to use Codex transcription.",
        }
  },
  createRuntimeLayer(input: OpenAIRuntimeInput) {
    return createOpenAICodexTranscriptionLayer(input)
  },
})

const OPENAI_IMAGE_SERVICE_ID = "openai-images"
const OPENAI_CODEX_IMAGE_SERVICE_ID = "openai-codex-images"
const OPENAI_IMAGE_MODEL = "gpt-image-2"
const OPENAI_API_BASE_URL = "https://api.openai.com/v1"
const OPENAI_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex"
const IMAGE_GENERATIONS_PATH = "/images/generations"
const IMAGE_EDITS_PATH = "/images/edits"

const ImageResponseSchema = Schema.Struct({
  data: Schema.NonEmptyArray(
    Schema.Struct({
      b64_json: Schema.String,
      revised_prompt: Schema.optional(Schema.String),
    }),
  ),
})

function imageModelEgress(input: {
  readonly providerId:
    | typeof OPENAI_PROVIDER_ID
    | typeof OPENAI_CODEX_PROVIDER_ID
  readonly routeId: string
  readonly baseUrl: string
}) {
  return {
    schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
    routeRef: {
      accessProviderId: input.providerId,
      routeId: input.routeId,
    },
    modelId: OPENAI_IMAGE_MODEL,
    credentialProviderId: input.providerId,
    baseUrl: input.baseUrl,
    operation: "image",
    purpose: "internal",
    policy: {
      schemaVersion: AUTHORIZED_MODEL_EGRESS_SCHEMA_VERSION,
      transports: ["http"],
      operations: ["image"],
      requestTargets: [IMAGE_GENERATIONS_PATH, IMAGE_EDITS_PATH].map(
        (path) => ({
          operation: "image" as const,
          transport: "http" as const,
          methods: ["POST" as const],
          path: { kind: "exact" as const, value: path },
        }),
      ),
      redirects: "deny",
      capture: { mode: "receipt_only" },
      usageExtractor: "none",
    },
  } as const
}

const OPENAI_IMAGE_MODEL_EGRESS = imageModelEgress({
  providerId: OPENAI_PROVIDER_ID,
  routeId: OPENAI_IMAGE_SERVICE_ID,
  baseUrl: OPENAI_API_BASE_URL,
})

const OPENAI_CODEX_IMAGE_MODEL_EGRESS = imageModelEgress({
  providerId: OPENAI_CODEX_PROVIDER_ID,
  routeId: OPENAI_CODEX_IMAGE_SERVICE_ID,
  baseUrl: OPENAI_CODEX_BASE_URL,
})

const IMAGE_MODELS = [
  { modelId: "gpt-image-2", displayName: "GPT Image 2" },
  { modelId: "gpt-image-1.5", displayName: "GPT Image 1.5" },
]

const imageFiles = {
  read: (path: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* FileSystem.FileSystem).readFile(path)
      }).pipe(Effect.provide(NodeFileSystem.layer)),
    ),
  write: (path: string, bytes: Uint8Array) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* FileSystem.FileSystem).writeFile(path, bytes, {
          flag: "wx",
          mode: 0o600,
        })
      }).pipe(Effect.provide(NodeFileSystem.layer)),
    ),
}

async function imageRequestBody(request: RuntimeImageInput) {
  const references = await Promise.all(
    (request.references ?? []).map(async (reference) => ({
      image_url: `data:${reference.mimeType};base64,${Buffer.from(await imageFiles.read(reference.path)).toString("base64")}`,
    })),
  )
  return {
    ...(references.length === 0 ? {} : { images: references }),
    prompt: request.prompt,
    background:
      request.transparentBackground === true ? "transparent" : "opaque",
    model: request.model?.trim() || OPENAI_IMAGE_MODEL,
    quality: "auto",
    size: "auto",
    output_format: "png",
  }
}

function createOpenAIImageLayer(
  input: OpenAIRuntimeInput,
  route: {
    readonly routeId: string
    readonly baseUrl: string
    readonly auth: (
      input: OpenAIRuntimeInput,
    ) => { providerId: string; headers: Record<string, string> } | null
    readonly missing: string
  },
) {
  return Layer.succeed(
    RuntimeImageService,
    RuntimeImageService.of({
      async makeImage(request): Promise<RuntimeImageResult> {
        const auth = route.auth(input)
        if (!auth) throw new Error(route.missing)
        if (!input.modelTransport)
          throw new Error(
            "OpenAI images require host-authorized model transport.",
          )
        const body = await imageRequestBody(request)
        const url = `${route.baseUrl}${(request.references ?? []).length === 0 ? IMAGE_GENERATIONS_PATH : IMAGE_EDITS_PATH}`
        input.logger?.info("OpenAI image request sending", {
          model: body.model,
          references: (request.references ?? []).length,
          url,
        })
        beginAuthorizedModelTransportTurn(input.modelTransport, route.routeId)
        const response = await createAuthorizedModelTransportFetch(
          input.modelTransport,
        )(url, {
          method: "POST",
          headers: { ...auth.headers, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(120_000),
        })
        if (!response.ok) {
          const errorText = await response.text().catch(() => "")
          input.logger?.warn("OpenAI image request failed", {
            bodyPreview: errorText.trim().slice(0, 1000),
            status: response.status,
          })
          throw new Error(
            errorText.trim() ||
              `OpenAI image request failed with HTTP ${response.status}.`,
          )
        }
        const MAX_IMAGE_RESPONSE_BYTES = 32 * 1024 * 1024
        const MAX_DECODED_IMAGE_BYTES = 16 * 1024 * 1024
        const contentLength = Number(response.headers.get("content-length"))
        if (
          Number.isFinite(contentLength) &&
          contentLength > MAX_IMAGE_RESPONSE_BYTES
        ) {
          await response.body?.cancel().catch(() => undefined)
          throw new Error("OpenAI image response exceeded maximum size.")
        }
        const rawBytes = response.body
          ? await (async () => {
              const reader = response.body!.getReader()
              const chunks: Array<Uint8Array> = []
              let total = 0
              try {
                while (true) {
                  const { done, value } = await reader.read()
                  if (done) break
                  total += value.byteLength
                  if (total > MAX_IMAGE_RESPONSE_BYTES) {
                    await reader.cancel().catch(() => undefined)
                    throw new Error(
                      "OpenAI image response exceeded maximum size.",
                    )
                  }
                  chunks.push(value)
                }
              } finally {
                reader.releaseLock()
              }
              const merged = new Uint8Array(total)
              let offset = 0
              for (const chunk of chunks) {
                merged.set(chunk, offset)
                offset += chunk.byteLength
              }
              return merged
            })()
          : new Uint8Array(await response.arrayBuffer())
        if (rawBytes.byteLength > MAX_IMAGE_RESPONSE_BYTES)
          throw new Error("OpenAI image response exceeded maximum size.")
        const answered = Schema.decodeUnknownOption(
          Schema.fromJsonString(ImageResponseSchema),
        )(new TextDecoder().decode(rawBytes))
        if (Option.isNone(answered))
          throw new Error("OpenAI's image answer held no image.")
        const image = answered.value.data[0]
        const decodedBytes = Buffer.from(image.b64_json, "base64")
        if (decodedBytes.byteLength > MAX_DECODED_IMAGE_BYTES)
          throw new Error("OpenAI image payload exceeded maximum decoded size.")
        const path = `${request.outputDirectory}/image.png`
        await imageFiles.write(path, decodedBytes)
        input.logger?.info("OpenAI image written", {
          backend: auth.providerId,
          model: body.model,
        })
        return {
          path,
          mimeType: "image/png",
          model: body.model,
          backend: auth.providerId,
          ...(image.revised_prompt === undefined
            ? {}
            : { revisedPrompt: image.revised_prompt }),
        }
      },
    }),
  )
}

export const openaiImageService = Provider.make({
  id: OPENAI_IMAGE_SERVICE_ID,
  displayName: "OpenAI Images",
  description: "Makes and edits images with an OpenAI API key.",
  enabledByDefault: true,
  protocol: ImageProtocol.ref,
  capabilities: [
    {
      type: "image_service",
      execution: { mode: "hosted", residency: "external", network: "brokered" },
      imageServiceId: OPENAI_IMAGE_SERVICE_ID,
      credentialProviderIds: [OPENAI_PROVIDER_ID],
      serviceId: OPENAI_IMAGE_SERVICE_ID,
      modelEgress: OPENAI_IMAGE_MODEL_EGRESS,
      displayName: "OpenAI Images",
      description:
        "Uses OpenAI API key auth to make and edit images for this space.",
      models: IMAGE_MODELS,
      defaultModel: OPENAI_IMAGE_MODEL,
      protocol: ImageProtocol.ref,
    },
  ],
  resolveState(input: OpenAIRuntimeInput) {
    return resolveTranscriptionAuth(input)
      ? { available: true }
      : {
          available: false,
          reason: "Connect OpenAI API key auth to use OpenAI images.",
        }
  },
  createRuntimeLayer(input: OpenAIRuntimeInput) {
    return createOpenAIImageLayer(input, {
      routeId: OPENAI_IMAGE_SERVICE_ID,
      baseUrl: OPENAI_API_BASE_URL,
      auth: resolveTranscriptionAuth,
      missing: "OpenAI images require OpenAI API key auth.",
    })
  },
})

export const openaiCodexImageService = Provider.make({
  id: OPENAI_CODEX_IMAGE_SERVICE_ID,
  displayName: "ChatGPT Images",
  description: "Makes and edits images with your ChatGPT sign-in.",
  enabledByDefault: true,
  protocol: ImageProtocol.ref,
  capabilities: [
    {
      type: "image_service",
      execution: { mode: "hosted", residency: "external", network: "brokered" },
      imageServiceId: OPENAI_CODEX_IMAGE_SERVICE_ID,
      credentialProviderIds: [OPENAI_CODEX_PROVIDER_ID],
      serviceId: OPENAI_CODEX_IMAGE_SERVICE_ID,
      modelEgress: OPENAI_CODEX_IMAGE_MODEL_EGRESS,
      displayName: "ChatGPT Images",
      description:
        "Uses your ChatGPT sign-in to make and edit images through the image generation ChatGPT's Codex backend serves.",
      defaultModel: OPENAI_IMAGE_MODEL,
      protocol: ImageProtocol.ref,
    },
  ],
  resolveState(input: OpenAIRuntimeInput) {
    return resolveCodexTranscriptionAuth(input)
      ? { available: true }
      : {
          available: false,
          reason: "Connect ChatGPT OAuth auth to use ChatGPT images.",
        }
  },
  createRuntimeLayer(input: OpenAIRuntimeInput) {
    return createOpenAIImageLayer(input, {
      routeId: OPENAI_CODEX_IMAGE_SERVICE_ID,
      baseUrl: OPENAI_CODEX_BASE_URL,
      auth: resolveCodexTranscriptionAuth,
      missing: "ChatGPT images require ChatGPT OAuth auth.",
    })
  },
})

export const openaiVoiceService = Provider.make({
  id: OPENAI_VOICE_PROCESSOR_ID,
  displayName: "OpenAI voice",
  description:
    "Realtime voice calls. The device streams audio to OpenAI; the gateway places the call with the person's login and holds its control connection.",
  enabledByDefault: true,
  capabilities: [
    {
      type: "processor",
      protocol: ProcessorProtocol.ref,
      processorId: OPENAI_VOICE_PROCESSOR_ID,
      trustTier: "native_agent",
      claimContract: "structured",
      modelRouteSources: ["processor_native"],
      processorModels: [
        {
          processorModelId: GPT_LIVE_CODEX_MODEL,
          displayName: "GPT Live (ChatGPT login)",
          voices: CHATGPT_LIVE_VOICES,
        },
        {
          processorModelId: GPT_LIVE_MODEL,
          displayName: "GPT Live (API key)",
          voices: API_LIVE_VOICES,
        },
      ],
      displayName: "OpenAI voice",
      capabilities: {
        ...ProcessorDynamicToolSurfaceCapabilities,
        liveCall: true,
      },
      harnessId: OPENAI_VOICE_HARNESS_ID,
      harnessToolManifest: openaiVoiceHarnessToolManifest,
      harnessEgressRoutes: openaiVoiceEgressRoutes,
    },
  ],
  processors: [openaiVoiceExecutor],
})

export default definePlugin({
  id: "openai",
  name: "OpenAI",
  description:
    "OpenAI models, API credentials, ChatGPT sign-in, transcription, images and realtime voice calls",
  tags: [
    "chatgpt",
    "models",
    "dictation",
    "images",
    "openai",
    "transcription",
    "voice",
  ],
  accounts: {
    kinds: modelLoginKinds(openaiCredentialProviders, {
      site: () => "openai.com",
      refreshes: ["openai-codex"],
    }),
  },
  setup: {
    label: "Sign in with ChatGPT",
    description:
      "Codex and every harness that uses OpenAI's models sign in with your ChatGPT account or an OpenAI API key.",
    account: "openai-codex",
  },
  credentialOperationAdapters: [
    {
      adapterId: "outer.openai.chatgpt-sign-in.v1",
      httpRoutes: [
        {
          subjectProviderId: "openai-codex",
          operation: "oauth.login",
          method: "POST",
          url: "https://auth.openai.com/api/accounts/deviceauth/usercode",
        },
        {
          subjectProviderId: "openai-codex",
          operation: "oauth.login",
          method: "POST",
          url: "https://auth.openai.com/api/accounts/deviceauth/token",
        },
        {
          subjectProviderId: "openai-codex",
          operation: "oauth.login",
          method: "POST",
          url: "https://auth.openai.com/oauth/token",
        },
      ],
      targetKind: "credentialProviderRegistry",
      targetProviderId: "openai-credentials",
      subjectProviderIds: ["openai-codex"],
      operations: ["oauth.login"],
      timeoutMs: 960000,
    },
    {
      adapterId: "outer.openai.chatgpt-refresh.v1",
      httpRoutes: [
        {
          subjectProviderId: "openai-codex",
          operation: "oauth.refresh",
          method: "POST",
          url: "https://auth.openai.com/oauth/token",
        },
      ],
      targetKind: "credentialProviderRegistry",
      targetProviderId: "openai-credentials",
      subjectProviderIds: ["openai-codex"],
      operations: ["oauth.refresh"],
      timeoutMs: 120000,
    },
  ],
  image: "./assets/openai.png",
  providers: [
    openaiModels,
    openaiCredentialProviderRegistry,
    openaiTranscriptionService,
    openaiCodexTranscriptionService,
    openaiImageService,
    openaiCodexImageService,
    openaiVoiceService,
  ],
})
