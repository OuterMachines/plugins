import {
  nativeProcessorModel,
  ModelCatalogRefreshError,
} from "@outer/authoring/model-catalog"
import {
  cachedModelDiscovery,
  discoverModelRoutes,
  discoveryCredentialHeader,
  discoveryJson,
  modelDiscoveryCacheKey,
  type ModelDiscoveryContext,
} from "@outer/authoring/model-discovery"
import { resolveAnthropicModelCatalog } from "@outer/plugin-anthropic/model-catalog"
import { ProcessorModelCatalogSchema } from "@outer/services/processor"
import type { ModelIdentity } from "@outer/services/model-graph"
import { Effect, FileSystem, Schema } from "effect"
import compatibility from "#outer-plugin-claude/model-compatibility.json" with { type: "json" }

const VersionSchema = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/u))
const CompatibilitySchema = Schema.Struct({
  revision: Schema.NonEmptyString,
  models: Schema.Array(
    Schema.Struct({
      modelId: Schema.NonEmptyString,
      minimumVersion: VersionSchema,
      variants: Schema.Array(Schema.String),
    }),
  ),
})
const manifest = Schema.decodeUnknownSync(CompatibilitySchema)(compatibility)
const ApiPageSchema = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.NonEmptyString })),
  has_more: Schema.Boolean,
  last_id: Schema.NullOr(Schema.String),
})

function claudeModelsForVersion(
  models: ReadonlyArray<ModelIdentity>,
  version: string,
) {
  if (!Schema.is(VersionSchema)(version)) return []
  const installed = version.split(".").map(Number)
  return manifest.models.flatMap((entry) => {
    const minimum = entry.minimumVersion.split(".").map(Number)
    const difference =
      installed
        .map((part, index) => part - minimum[index]!)
        .find((part) => part !== 0) ?? 0
    const model = models.find((model) => model.modelId === entry.modelId)
    if (difference < 0 || !model || model.metadata?.status === "deprecated")
      return []
    return [
      {
        ...nativeProcessorModel(model),
        variants: entry.variants.filter((variant) =>
          model.variants?.some((candidate) => candidate.variantId === variant),
        ),
        metadata: {
          ...model.metadata,
          runtimeVersion: version,
          minimumRuntimeVersion: entry.minimumVersion,
          compatibilityRevision: manifest.revision,
          availabilitySource: "agent_compatibility",
        },
      },
    ]
  })
}

export function discoverClaudeModels(context: ModelDiscoveryContext) {
  return Effect.gen(function* () {
    const pack = context.runtimePacks["anthropic.claude-code"]
    const providerId = context.credentialRefs.has("claude-code")
      ? "claude-code"
      : "anthropic"
    const credential = discoveryCredentialHeader(context, providerId)
    if (!pack)
      return yield* new ModelCatalogRefreshError({
        message: "Claude's runtime pack is not granted to model discovery yet.",
      })
    const metadata = yield* resolveAnthropicModelCatalog(context)
    return yield* discoverModelRoutes({
      bundled: [],
      routes: [
        {
          routeId: providerId,
          credentialProviderId: providerId,
          offered: [],
          discover: cachedModelDiscovery({
            cacheScope: `${context.pluginId}:${context.personId}`,
            storage: context.storage?.kv,
            key: yield* modelDiscoveryCacheKey({
              kind: "claude-models.v2",
              pack: pack.contentAddress,
              credential: context.credentialRefs.getRef(providerId),
              manifest,
              metadata,
            }),
            schema: ProcessorModelCatalogSchema,
            refresh: Effect.gen(function* () {
              const result = yield* Effect.scoped(
                Effect.gen(function* () {
                  const fs = yield* FileSystem.FileSystem
                  const home = yield* fs.makeTempDirectoryScoped({
                    prefix: "model-discovery-",
                  })
                  return yield* Effect.tryPromise(() =>
                    context.hostControl.runtimePack.execute({
                      grantRef: pack.grantRef,
                      args: ["--version"],
                      workingDirectory: home,
                      environment: { HOME: home, TMPDIR: home },
                      timeoutMs: 5000,
                    }),
                  )
                }),
              )
              const version = /^(\d+\.\d+\.\d+)(?:\s|$)/u.exec(
                Buffer.from(result.stdoutBase64, "base64")
                  .toString("utf8")
                  .trim(),
              )?.[1]
              if (result.status !== 0 || result.timedOut || !version)
                return yield* new ModelCatalogRefreshError({
                  message: "Claude did not report a supported runtime version.",
                })
              const compatible = claudeModelsForVersion(
                metadata.models,
                version,
              )
              if (!credential || providerId === "claude-code") return compatible
              const available = new Set<string>()
              const cursors = new Set<string>()
              let cursor: string | undefined
              for (let page = 0; page < 100; page++) {
                const response = yield* discoveryJson(
                  context,
                  `https://api.anthropic.com/v1/models?limit=100${cursor ? `&after_id=${encodeURIComponent(cursor)}` : ""}`,
                  {
                    "x-api-key": credential,
                    "anthropic-version": "2023-06-01",
                  },
                ).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(ApiPageSchema)),
                )
                for (const model of response.data) available.add(model.id)
                if (!response.has_more)
                  return compatible
                    .filter((model) => available.has(model.processorModelId))
                    .map((model) => ({
                      ...model,
                      metadata: {
                        ...model.metadata,
                        availabilitySource: "connected_account",
                      },
                    }))
                if (!response.last_id || cursors.has(response.last_id)) break
                cursor = response.last_id
                cursors.add(cursor)
              }
              return yield* new ModelCatalogRefreshError({
                message: "Anthropic model pagination did not terminate.",
              })
            }),
          }),
        },
      ],
      concurrency: 1,
    })
  })
}
