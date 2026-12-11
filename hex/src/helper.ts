import {
  type PluginComputerSetupCheck,
  type PluginRuntimePackProcess,
  type PluginUserRuntimeContext,
  spawnPluginRuntimePack,
} from "@outer/authoring"
import type {
  RuntimeTranscriptionInput,
  RuntimeTranscriptionResult,
} from "@outer/services/transcription"
import {
  Data,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  Stream,
} from "effect"
import { HEX_ENTRYPOINT, HEX_PACK_ID, HEX_VERSION } from "#hex/pack"
import {
  HEX_MODELS,
  type HexModelId,
  type HexSettings,
  hexModelName,
  hexSettings,
  isHexModel,
  wantedHexModels,
} from "#hex/settings"

export type HexRuntime = Pick<
  PluginUserRuntimeContext,
  "pluginId" | "userSettings"
> &
  Partial<
    Pick<PluginUserRuntimeContext, "hostControl" | "runtimePacks" | "storage">
  >

class HexHelperError extends Data.TaggedError("HexHelperError")<{
  readonly message: string
}> {}

const HEX_API_VERSION = "2"

const AnnouncedSchema = Schema.Struct({
  type: Schema.Literal("ready"),
  apiVersion: Schema.String,
})

const ReadySchema = Schema.Struct({
  type: Schema.Literal("ready"),
  url: Schema.String,
  token: Schema.String,
  apiVersion: Schema.Literal(HEX_API_VERSION),
})

const PreparationEventSchema = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.String,
    message: Schema.optional(Schema.String),
    downloadedBytes: Schema.optional(Schema.Number),
    totalBytes: Schema.optional(Schema.Number),
  }),
)
type PreparationEvent = typeof PreparationEventSchema.Type

const ModelListSchema = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ id: Schema.String, installed: Schema.Boolean })),
)

const TranscriptSchema = Schema.Struct({
  transcript: Schema.String,
  durationMs: Schema.Number,
})

const HEX_HOME = "hex-home"
const HELPER_START_LIMIT = Duration.seconds(30)
const HELPER_EXIT_LIMIT = Duration.seconds(10)

let modelDownload: {
  readonly receivedBytes: number
  readonly expectedBytes: number | null
} | null = null

export const hexModelDownload = () => modelDownload

const noteModelDownload = (event: PreparationEvent) => {
  modelDownload =
    event.type === "downloading" && event.downloadedBytes !== undefined
      ? {
          receivedBytes: event.downloadedBytes,
          expectedBytes: event.totalBytes ? event.totalBytes : null,
        }
      : null
}

function hexPack(runtime: HexRuntime) {
  const pack = runtime.runtimePacks?.[HEX_PACK_ID]
  return pack?.entrypoint === HEX_ENTRYPOINT ? pack : undefined
}

export function hexAvailability(runtime: HexRuntime) {
  if (
    !(process.platform === "darwin" && process.arch === "arm64") &&
    !(
      process.platform === "linux" &&
      (process.arch === "arm64" || process.arch === "x64")
    )
  )
    return {
      available: false,
      reason: "Hex transcribes on Apple silicon Macs and on Linux only.",
    }
  if (hexPack(runtime) === undefined)
    return {
      available: false,
      reason: "Hex is not set up on this computer yet.",
    }
  return { available: true }
}

const MAX_READY_LINE_BYTES = 16_384
const MAX_HELPER_RESPONSE_BYTES = 4 * 1024 * 1024
const INSTALLED_MODELS_TIMEOUT = "15 seconds"
const PREPARE_MODEL_IDLE_TIMEOUT = "2 minutes"
const TRANSCRIBE_TIMEOUT = "5 minutes"

const settledHelpers = new WeakSet<PluginRuntimePackProcess>()

const readyLine = (helper: PluginRuntimePackProcess) =>
  Effect.callback<string, HexHelperError>((resume) => {
    let received = ""
    let receivedBytes = 0
    const onData = (chunk: Buffer) => {
      receivedBytes += chunk.byteLength
      if (receivedBytes > MAX_READY_LINE_BYTES) {
        cleanup()
        resume(
          Effect.fail(
            new HexHelperError({
              message: "Hex's helper wrote too much before announcing itself.",
            }),
          ),
        )
        return
      }
      received += chunk.toString("utf8")
      const end = received.indexOf("\n")
      if (end < 0) return
      cleanup()
      helper.stdout.resume()
      resume(Effect.succeed(received.slice(0, end)))
    }
    const onExit = (code: number | null) => {
      settledHelpers.add(helper)
      cleanup()
      resume(
        Effect.fail(
          new HexHelperError({
            message: `Hex's helper exited with code ${code ?? "none"} before it was ready.`,
          }),
        ),
      )
    }
    const onError = (cause: Error) => {
      settledHelpers.add(helper)
      cleanup()
      resume(
        Effect.fail(
          new HexHelperError({
            message: `Hex's helper could not start: ${cause.message}`,
          }),
        ),
      )
    }
    const cleanup = () => {
      helper.stdout.off("data", onData)
      helper.off("exit", onExit)
      helper.off("error", onError)
    }
    helper.stdout.on("data", onData)
    helper.once("exit", onExit)
    helper.once("error", onError)
    return Effect.sync(cleanup)
  }).pipe(
    Effect.timeoutOrElse({
      duration: HELPER_START_LIMIT,
      orElse: () =>
        Effect.fail(
          new HexHelperError({
            message: "Hex's helper did not get ready within 30 seconds.",
          }),
        ),
    }),
    Effect.flatMap((line) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(ReadySchema))(line).pipe(
        Effect.mapError(() => {
          const announced = Schema.decodeUnknownOption(
            Schema.fromJsonString(AnnouncedSchema),
          )(line)
          return new HexHelperError({
            message: Option.match(announced, {
              onNone: () =>
                "Hex's helper announced itself in a form this plugin does not read.",
              onSome: (ready) =>
                `This computer's Hex speaks helper protocol ${ready.apiVersion}, and this plugin speaks protocol ${HEX_API_VERSION}, which Hex ${HEX_VERSION} and the 3.x releases after it speak.`,
            }),
          })
        }),
      ),
    ),
  )

const closeHelper = (helper: PluginRuntimePackProcess) =>
  Effect.callback<void>((resume) => {
    if (helper.exitCode !== null || settledHelpers.has(helper))
      return resume(Effect.void)
    const done = () => {
      settledHelpers.add(helper)
      cleanup()
      resume(Effect.void)
    }
    const cleanup = () => {
      helper.off("exit", done)
      helper.off("error", done)
    }
    helper.once("exit", done)
    helper.once("error", done)
    try {
      helper.stdin.end()
    } catch {
      done()
    }
    return Effect.sync(cleanup)
  }).pipe(
    Effect.timeoutOrElse({
      duration: HELPER_EXIT_LIMIT,
      orElse: () =>
        Effect.sync(() => {
          try {
            helper.kill("SIGKILL")
          } catch {
            // Best-effort kill on already-terminated process
          }
        }).pipe(Effect.asVoid),
    }),
  )

const answerTo = (input: {
  readonly url: string
  readonly init: RequestInit
  readonly what: string
}) =>
  Effect.tryPromise({
    try: (signal) => fetch(input.url, { ...input.init, signal }),
    catch: () =>
      new HexHelperError({ message: `Hex's helper could not ${input.what}.` }),
  })

const brokeOff = (what: string) =>
  new HexHelperError({
    message: `Hex's helper broke off while it was asked to ${what}.`,
  })

const textOf = (response: Response, what: string) =>
  Effect.tryPromise({
    try: async () => {
      if (response.body === null) return ""
      const reader = response.body.getReader()
      const chunks: Array<Uint8Array> = []
      let total = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > MAX_HELPER_RESPONSE_BYTES) {
            await reader.cancel()
            throw new Error("response too large")
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      const joined = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        joined.set(chunk, offset)
        offset += chunk.byteLength
      }
      return new TextDecoder().decode(joined)
    },
    catch: () => brokeOff(what),
  })

const refusedTo = (what: string, status: number, text: string) =>
  new HexHelperError({
    message: `Hex's helper refused to ${what} (${status}): ${text.slice(0, 300)}`,
  })

const request = (input: {
  readonly url: string
  readonly init: RequestInit
  readonly what: string
}) =>
  answerTo(input).pipe(
    Effect.flatMap((response) =>
      textOf(response, input.what).pipe(
        Effect.flatMap((text) =>
          response.ok
            ? Effect.succeed(text)
            : Effect.fail(refusedTo(input.what, response.status, text)),
        ),
      ),
    ),
  )

const prepareModel = (input: {
  readonly url: string
  readonly token: string
  readonly model: string
  readonly language: string
  readonly onEvent?: (event: PreparationEvent) => void
}) =>
  Effect.gen(function* () {
    const what = `prepare ${input.model}`
    const response = yield* answerTo({
      url: `${input.url}/models/${encodeURIComponent(input.model)}/prepare?language=${encodeURIComponent(input.language)}`,
      init: {
        method: "POST",
        headers: { Authorization: `Bearer ${input.token}` },
      },
      what,
    }).pipe(
      Effect.timeoutOrElse({
        duration: PREPARE_MODEL_IDLE_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new HexHelperError({
              message: `Hex's helper timed out while starting to ${what}.`,
            }),
          ),
      }),
    )
    if (!response.ok)
      return yield* Effect.fail(
        refusedTo(what, response.status, yield* textOf(response, what)),
      )
    let last: PreparationEvent | undefined
    yield* Stream.fromReadableStream({
      evaluate: () => response.body ?? new ReadableStream<Uint8Array>(),
      onError: () => brokeOff(what),
    }).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter((line) => line.startsWith("data:")),
      Stream.runForEach((line) =>
        Effect.sync(() => {
          const event = Schema.decodeUnknownOption(PreparationEventSchema)(
            line.slice("data:".length).trim(),
          )
          if (Option.isNone(event)) return
          last = event.value
          input.onEvent?.(event.value)
        }),
      ),
      Effect.timeoutOrElse({
        duration: "15 minutes",
        orElse: () =>
          Effect.fail(
            new HexHelperError({
              message: `Hex's helper stalled while trying to ${what}.`,
            }),
          ),
      }),
    )
    if (last?.type !== "ok")
      return yield* new HexHelperError({
        message: `Hex could not prepare ${input.model}${last?.message ? `: ${last.message}` : "."}`,
      })
    return yield* Effect.void
  })

const isWav = (bytes: Uint8Array) =>
  bytes.byteLength > 12 &&
  new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" &&
  new TextDecoder().decode(bytes.subarray(8, 12)) === "WAVE"

const startHelper = (runtime: HexRuntime) =>
  Effect.gen(function* () {
    const pack = hexPack(runtime)
    const hostControl = runtime.hostControl
    if (pack === undefined || hostControl === undefined)
      return yield* new HexHelperError({
        message: "Hex is not set up on this computer yet.",
      })
    const dataFolder = runtime.storage?.serviceDataDir
    if (dataFolder === undefined)
      return yield* new HexHelperError({
        message:
          "Hex has no data folder on this computer to keep its models in.",
      })
    const home = (yield* Path.Path).join(dataFolder, HEX_HOME)
    const helper = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const proc = spawnPluginRuntimePack(
          { hostControl },
          pack,
          ["service", "--embedded"],
          { environment: { HOME: home }, workingDirectory: dataFolder },
        )
        void proc.opened.catch(() => undefined)
        proc.on("error", () => {
          settledHelpers.add(proc)
        })
        proc.on("exit", () => {
          settledHelpers.add(proc)
        })
        proc.stdout.on("error", () => undefined)
        proc.stderr.on("error", () => undefined)
        proc.stdin.on("error", () => undefined)
        proc.stderr.resume()
        return proc
      }),
      closeHelper,
    )
    return yield* readyLine(helper)
  })

const installedModels = (ready: {
  readonly url: string
  readonly token: string
}) =>
  request({
    url: `${ready.url}/models?language=en`,
    init: { headers: { Authorization: `Bearer ${ready.token}` } },
    what: "list its models",
  }).pipe(
    Effect.timeoutOrElse({
      duration: INSTALLED_MODELS_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new HexHelperError({
            message: "Hex's helper did not answer its model list in time.",
          }),
        ),
    }),
    Effect.flatMap((listed) =>
      Schema.decodeUnknownEffect(ModelListSchema)(listed).pipe(
        Effect.mapError(
          () =>
            new HexHelperError({
              message: "Hex's model list was not in a form this plugin reads.",
            }),
        ),
      ),
    ),
    Effect.map((models) =>
      HEX_MODELS.map((model) => model.modelId).filter((modelId) =>
        models.some((listed) => listed.id === modelId && listed.installed),
      ),
    ),
  )

const notSupported: PluginComputerSetupCheck = {
  state: "not_supported",
  reason: "Hex runs on Apple silicon Macs and on Linux.",
}

export function hexComputerCheck(runtime: HexRuntime) {
  return Effect.scoped(
    Effect.gen(function* () {
      const supported =
        (process.platform === "darwin" && process.arch === "arm64") ||
        (process.platform === "linux" &&
          (process.arch === "arm64" || process.arch === "x64"))
      if (!supported) return notSupported
      if (hexPack(runtime) === undefined) {
        const missing: PluginComputerSetupCheck = {
          state: "needed",
          root: process.platform === "linux",
          reason: "Hex is not installed on this computer yet.",
        }
        return missing
      }
      const settings = hexSettings(runtime.userSettings)
      const installed = yield* installedModels(yield* startHelper(runtime))
      const missingModel = wantedHexModels(settings).find(
        (modelId) => !installed.includes(modelId),
      )
      const checked: PluginComputerSetupCheck =
        missingModel === undefined
          ? { state: "ready" }
          : {
              state: "needed",
              reason: `Hex's ${hexModelName(missingModel)} model is not on this computer yet.`,
            }
      return checked
    }),
  )
}

export function removeHexHome(runtime: HexRuntime) {
  return Effect.gen(function* () {
    const dataFolder = runtime.storage?.serviceDataDir
    if (dataFolder === undefined) return
    const path = yield* Path.Path
    yield* (yield* FileSystem.FileSystem).remove(
      path.join(dataFolder, HEX_HOME),
      { recursive: true, force: true },
    )
  })
}

export function installHexModels(input: {
  readonly runtime: HexRuntime
  readonly settings: HexSettings
}) {
  return Effect.scoped(
    Effect.gen(function* () {
      const ready = yield* startHelper(input.runtime)
      for (const model of wantedHexModels(input.settings))
        yield* prepareModel({
          ...ready,
          model,
          language: "en",
          onEvent: noteModelDownload,
        })
      return yield* installedModels(ready)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          modelDownload = null
        }),
      ),
    ),
  )
}

function chosenModel(input: {
  readonly requested: string | undefined
  readonly settings: HexSettings
}): HexModelId {
  return isHexModel(input.requested)
    ? input.requested
    : input.settings.activeModel
}

export function transcribeWithHex(input: {
  readonly runtime: HexRuntime
  readonly request: RuntimeTranscriptionInput
}) {
  return Effect.scoped(
    Effect.gen(function* () {
      const audio = yield* (yield* FileSystem.FileSystem)
        .readFile(input.request.path)
        .pipe(
          Effect.mapError(
            () =>
              new HexHelperError({
                message: "The audio to transcribe could not be read.",
              }),
          ),
        )
      if (!isWav(audio))
        return yield* new HexHelperError({
          message: "Hex transcribes PCM WAV audio only.",
        })
      const model = chosenModel({
        requested: input.request.model,
        settings: hexSettings(input.runtime.userSettings),
      })
      const ready = yield* startHelper(input.runtime)
      if (!(yield* installedModels(ready)).includes(model))
        return yield* new HexHelperError({
          message: `Hex's ${hexModelName(model)} model is not on this computer. Keep it in Hex's settings, and this computer downloads it.`,
        })
      const language = "en"
      yield* prepareModel({ ...ready, model, language })
      const answered = yield* request({
        url: `${ready.url}/transcriptions?model=${encodeURIComponent(model)}&language=${language}`,
        init: {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ready.token}`,
            "Content-Type": "audio/wav",
          },
          body: new Uint8Array(audio),
        },
        what: "transcribe the audio",
      }).pipe(
        Effect.timeoutOrElse({
          duration: TRANSCRIBE_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new HexHelperError({
                message: "Hex's helper timed out while transcribing audio.",
              }),
            ),
        }),
      )
      const transcript = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(TranscriptSchema),
      )(answered).pipe(
        Effect.mapError(
          () =>
            new HexHelperError({
              message: "Hex's transcript was not in a form this plugin reads.",
            }),
        ),
      )
      const result: RuntimeTranscriptionResult = {
        text: transcript.transcript.trim(),
        model,
        backend: "hex",
        durationSeconds: transcript.durationMs / 1000,
      }
      return result
    }),
  )
}
