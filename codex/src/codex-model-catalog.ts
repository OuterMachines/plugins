import type {
  ProcessorHarnessChild,
  ProcessorHarnessRuntimePacks,
  ProcessorHarnessSpawnInput,
} from "@outer/processor/harness-runtime"
import { Duration, Effect, Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"

const CodexModelCatalogSchema = Schema.Struct({
  models: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
})

const MAX_MODEL_CATALOG_BYTES = 8 * 1024 * 1024

function listedModels(child: ProcessorHarnessChild) {
  const chunks: Array<string> = []
  let totalChars = 0
  let oversized = false
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    totalChars += chunk.length
    if (totalChars > MAX_MODEL_CATALOG_BYTES) {
      oversized = true
      child.kill("SIGKILL")
      return
    }
    chunks.push(chunk)
  })
  child.stderr.resume()
  return Effect.all(
    [
      Effect.callback<void>((resume) => {
        child.stdout.once("end", () => resume(Effect.void))
      }),
      Effect.callback<number | null, Error>((resume) => {
        child.once("exit", (code) => resume(Effect.succeed(code)))
        child.once("error", (cause) => resume(Effect.fail(cause)))
      }),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(30),
      orElse: () =>
        Effect.sync(() => {
          child.kill("SIGKILL")
        }).pipe(
          Effect.andThen(
            Effect.fail(new Error("Codex timed out while listing its models.")),
          ),
        ),
    }),
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        child.kill("SIGKILL")
      }),
    ),
    Effect.flatMap(([, code]) =>
      oversized
        ? Effect.fail(new Error("Codex model catalog exceeded size limit."))
        : code === 0
          ? Effect.succeed(chunks.join(""))
          : Effect.fail(
              new Error(`Codex could not list its models (${code}).`),
            ),
    ),
  )
}

type AudioModel = { readonly slug: string; readonly images: boolean }

function withAudioModel(
  models: typeof CodexModelCatalogSchema.Type.models,
  selected: AudioModel | undefined,
) {
  if (!selected) return models
  const input_modalities = selected.images
    ? ["text", "image", "audio"]
    : ["text", "audio"]
  if (models.some((model) => model.slug === selected.slug))
    return models.map((model) =>
      model.slug === selected.slug ? { ...model, input_modalities } : model,
    )
  const defaults = models.find(
    (model) => model.visibility === "list" && model.base_instructions,
  )
  if (!defaults) return models
  return [
    ...models,
    {
      slug: selected.slug,
      display_name: selected.slug,
      input_modalities,
      visibility: "list",
      priority: models.length + 1,
      supported_in_api: false,
      supported_reasoning_levels: [],
      support_verbosity: false,
      experimental_supported_tools: [],
      shell_type: defaults.shell_type,
      truncation_policy: defaults.truncation_policy,
      base_instructions: defaults.base_instructions,
    },
  ]
}

export function codexCatalogArgs(input: {
  readonly audioModel?: AudioModel
  readonly runtimePacks: ProcessorHarnessRuntimePacks
  readonly spawn: Omit<ProcessorHarnessSpawnInput, "args">
  readonly folder: string
}) {
  return Effect.gen(function* () {
    const catalog = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(CodexModelCatalogSchema),
    )(
      yield* listedModels(
        input.runtimePacks.spawn({
          ...input.spawn,
          args: ["debug", "models", "--bundled"],
        }),
      ),
    )
    const models = withAudioModel(catalog.models, input.audioModel)
    const file = (yield* Path).join(input.folder, "model-catalog.json")
    yield* (yield* FileSystem).writeFileString(
      file,
      JSON.stringify({
        models: models.map((model) => ({
          ...model,
          tool_mode: null,
          use_responses_lite: false,
          multi_agent_version: null,
          supports_search_tool: false,
          apply_patch_tool_type: null,
          experimental_supported_tools: [],
        })),
      }),
    )
    return ["-c", `model_catalog_json=${JSON.stringify(file)}`]
  })
}
