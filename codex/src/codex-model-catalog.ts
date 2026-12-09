import type {
  ProcessorHarnessChild,
  ProcessorHarnessRuntimePacks,
  ProcessorHarnessSpawnInput,
} from "@outer/processor/harness-runtime"
import { Effect, Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"

const CodexModelCatalogSchema = Schema.Struct({
  models: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
})

function listedModels(child: ProcessorHarnessChild) {
  const chunks: Array<string> = []
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => chunks.push(chunk))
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
    Effect.flatMap(([, code]) =>
      code === 0
        ? Effect.succeed(chunks.join(""))
        : Effect.fail(new Error(`Codex could not list its models (${code}).`)),
    ),
  )
}

export function codexCatalogArgs(input: {
  readonly runtimePacks: ProcessorHarnessRuntimePacks
  readonly spawn: Omit<ProcessorHarnessSpawnInput, "args">
  readonly folder: string
  readonly offersTools: boolean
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
    const file = (yield* Path).join(input.folder, "model-catalog.json")
    yield* (yield* FileSystem).writeFileString(
      file,
      JSON.stringify({
        models: input.offersTools
          ? catalog.models
          : catalog.models.map((model) => ({
              ...model,
              tool_mode: null,
              apply_patch_tool_type: null,
              experimental_supported_tools: [],
            })),
      }),
    )
    return ["-c", `model_catalog_json=${JSON.stringify(file)}`]
  })
}
