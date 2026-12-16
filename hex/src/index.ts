import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import { TranscriptionProtocol } from "@outer/services/protocols"
import { RuntimeTranscriptionService } from "@outer/services/transcription"
import { Effect, Layer } from "effect"
import {
  type HexRuntime,
  hexAvailability,
  hexComputerCheck,
  hexModelDownload,
  installHexModels,
  removeHexHome,
  transcribeWithHex,
} from "#hex/helper"
import {
  HEX_DEFAULT_MODEL,
  HEX_MODELS,
  HexSettingsSchema,
  hexSettings,
  hexSettingsForm,
} from "#hex/settings"
import {
  HEX_COMPUTER_BYTES,
  HEX_ENTRYPOINT,
  HEX_PACK_ID,
  HEX_VERSION_RANGE,
  hexLinuxOwnRemoveScript,
  hexLinuxOwnScript,
  hexLinuxRootScript,
  hexRuntimePackProvision,
} from "#hex/pack"
import * as BunServices from "@outer/utils/bun-services"

const HEX_TRANSCRIPTION_SERVICE_ID = "hex-transcription"

const hexTranscription = Provider.make({
  id: HEX_TRANSCRIPTION_SERVICE_ID,
  displayName: "Hex Transcription",
  description:
    "Transcribes dictation on this computer with Hex's local speech models, so the audio never leaves it.",
  enabledByDefault: true,
  protocol: TranscriptionProtocol.ref,
  capabilities: [
    {
      type: "dictation_service",
      dictationServiceId: "hex-dictation",
      displayName: "Hex Dictation",
      description:
        "Records in Outer and transcribes on this computer with Hex, with the speech models Hex's setup downloaded.",
      transcriptionServiceId: HEX_TRANSCRIPTION_SERVICE_ID,
      recordingFormat: "pcm_wav_24khz",
      models: HEX_MODELS.map((model) => ({
        modelId: model.modelId,
        displayName: model.displayName,
      })),
      defaultModel: HEX_DEFAULT_MODEL,
    },
    {
      type: "transcription_service",
      transcriptionServiceId: HEX_TRANSCRIPTION_SERVICE_ID,
      serviceId: HEX_TRANSCRIPTION_SERVICE_ID,
      localEngine: true,
      execution: { mode: "hosted", residency: "local", network: "inherit" },
      displayName: "Hex Transcription",
      description: "Transcribes WAV audio on this computer with Hex.",
      protocol: TranscriptionProtocol.ref,
    },
  ],
  resolveState(input: HexRuntime) {
    return hexAvailability(input)
  },
  createRuntimeLayer(input: HexRuntime) {
    return Layer.succeed(
      RuntimeTranscriptionService,
      RuntimeTranscriptionService.of({
        transcribeFile: (request) =>
          Effect.runPromise(
            transcribeWithHex({ runtime: input, request }).pipe(
              Effect.provide(BunServices.layer),
            ),
          ),
      }),
    )
  },
})

export default definePlugin({
  id: "hex",
  displayName: "Hex",
  description:
    "Local dictation with Hex: speech is transcribed on this computer, an Apple silicon Mac or Linux, with Hex's open speech models.",
  tags: ["dictation", "transcription", "local"],
  image: "./assets/hex.png",
  enabledByDefault: false,
  runtimePacks: [
    {
      packId: HEX_PACK_ID,
      versionRange: HEX_VERSION_RANGE,
      entrypoint: HEX_ENTRYPOINT,
    },
  ],
  runtimePackProvisions: [hexRuntimePackProvision],
  computerSetup: {
    summary:
      "Transcribes on the computer itself, so the audio never leaves it.",
    newComputers: "automatic",
    bytes: HEX_COMPUTER_BYTES,
    mac: { processors: ["arm64"] },
    linux: {
      userScript: hexLinuxOwnScript,
      userRemoveScript: hexLinuxOwnRemoveScript,
      rootScript: hexLinuxRootScript,
    },
    checks: true,
    runs: true,
    check: (runtime) =>
      Effect.runPromise(
        hexComputerCheck(runtime).pipe(Effect.provide(BunServices.layer)),
      ),
    run: (runtime) =>
      Effect.runPromise(
        installHexModels({
          runtime,
          settings: hexSettings(runtime.userSettings),
        }).pipe(Effect.asVoid, Effect.provide(BunServices.layer)),
      ),
    progress: () => hexModelDownload(),
    remove: (runtime) =>
      Effect.runPromise(
        removeHexHome(runtime).pipe(
          Effect.ignore,
          Effect.provide(BunServices.layer),
        ),
      ),
  },
  settings: {
    user: {
      schema: HexSettingsSchema,
      form: hexSettingsForm,
    },
  },
  providers: [hexTranscription],
})
