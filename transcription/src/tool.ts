import {
  type ManagedMcpToolDescriptor,
  ProgramJobInputFileSchema,
} from "@outer/gate/contracts/space-resources"
import { TranscriptionResultSchema } from "@outer/gate/contracts/dictation-transcription"
import { Effect, Path, Schema } from "effect"

export const TRANSCRIPTION_SERVER_ID = "transcription"

export type TranscriptionHostCall = (input: {
  readonly path: string
  readonly place?: string
  readonly mimeType: string
}) => Effect.Effect<Schema.Json | undefined, Error>

const TranscribeAudioSchema = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1)),
  mimeType: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  place: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1)).annotate({
      description:
        "Place ID from tools.places.list({}) for the audio file. Defaults to the Place selected for this Attempt.",
    }),
  ),
})

const AUDIO_MEDIA_TYPES = new Map([
  ["aac", "audio/aac"],
  ["aif", "audio/aiff"],
  ["aiff", "audio/aiff"],
  ["caf", "audio/x-caf"],
  ["flac", "audio/flac"],
  ["m4a", "audio/mp4"],
  ["mp3", "audio/mpeg"],
  ["mp4", "audio/mp4"],
  ["mpeg", "audio/mpeg"],
  ["mpga", "audio/mpeg"],
  ["oga", "audio/ogg"],
  ["ogg", "audio/ogg"],
  ["opus", "audio/ogg"],
  ["wav", "audio/wav"],
  ["webm", "audio/webm"],
])

const jsonSchema = <A, I>(schema: Schema.Codec<A, I>) => {
  const document = Schema.toJsonSchemaDocument(schema)
  return Schema.decodeUnknownSync(Schema.JsonObject)(
    Object.keys(document.definitions).length > 0
      ? { ...document.schema, $defs: document.definitions }
      : document.schema,
  )
}

export const transcribeFileDescriptor: ManagedMcpToolDescriptor = {
  name: "transcribe_file",
  description:
    "Transcribe a committed audio file with the Space's explicitly selected file transcription service and model. Give source as an authorized Folder alias, relative path and optional revision. An eligible, authorized computer reads verified content in a private offline job. Check the job receipt before retrying. Use transcribe_audio for a local recording or a service with approved external processing.",
  inputSchema: jsonSchema(
    Schema.Struct({
      source: ProgramJobInputFileSchema,
      mimeType: Schema.NonEmptyString,
    }),
  ),
  outputSchema: jsonSchema(TranscriptionResultSchema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  transcription: true,
  execution: {
    mode: "distributed",
    residency: "fleet",
    network: "locked",
    effects: "read_only",
    retry: "reconcile",
    provider: "transcription_service",
    files: { source: { direction: "input", key: "audio" } },
  },
}

export const transcribeAudioDescriptor: ManagedMcpToolDescriptor = {
  name: "transcribe_audio",
  description:
    "Transcribe an audio file (wav, mp3, m4a, caf, aiff, webm, ogg, flac), such as a voice memo, to text with this Space's dictation service. Give the file's absolute path; files the person sent are under .outer/files/ in the Task's folder. Use place to specify where the file is. By default it is read from the Place selected for this Attempt.",
  inputSchema: jsonSchema(TranscribeAudioSchema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  transcription: true,
}

export function transcribeAudio(
  host: TranscriptionHostCall,
  args: Schema.Schema.Type<typeof Schema.JsonObject>,
) {
  return Effect.gen(function* () {
    const input = yield* Schema.decodeUnknownEffect(TranscribeAudioSchema)(
      args,
    ).pipe(Effect.mapError((issue) => new Error(issue.toString().trim())))
    const path = yield* Path.Path
    if (!path.isAbsolute(input.path))
      return yield* Effect.fail(
        new Error(`Give the audio file's absolute path, not ${input.path}.`),
      )
    const extension = path.extname(input.path).slice(1).toLowerCase()
    const mimeType = input.mimeType ?? AUDIO_MEDIA_TYPES.get(extension)
    if (mimeType === undefined)
      return yield* Effect.fail(
        new Error(
          `${path.basename(input.path)} is not a known audio file type; name its mimeType.`,
        ),
      )
    const answered = yield* host({
      path: input.path,
      mimeType,
      ...(input.place === undefined ? {} : { place: input.place }),
    })
    const result = yield* Schema.decodeUnknownEffect(TranscriptionResultSchema)(
      answered,
    ).pipe(
      Effect.mapError(
        () => new Error("The Gateway's transcription answer was not readable."),
      ),
    )
    return JSON.stringify({
      text: result.text,
      model: result.model,
      service: result.transcriptionServiceId ?? result.backend,
      durationSeconds: result.durationSeconds,
    })
  })
}
