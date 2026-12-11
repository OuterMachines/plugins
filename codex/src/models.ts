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
import { spawnPluginRuntimePack } from "@outer/authoring"
import { resolveOpenaiModelCatalog } from "@outer/plugin-openai/model-catalog"
import {
  ProcessorModelCatalogSchema,
  type ProcessorNativeModel,
} from "@outer/services/processor"
import type { ModelIdentity } from "@outer/services/model-graph"
import {
  CodexAppServerConnection,
  codexHandshake,
} from "#codex/codex-app-server"
import { Effect, FileSystem, Schema } from "effect"

const RuntimeModelSchema = Schema.Struct({
  model: Schema.NonEmptyString,
  displayName: Schema.NonEmptyString,
  hidden: Schema.optional(Schema.Boolean),
  isDefault: Schema.optional(Schema.Boolean),
  inputModalities: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  supportedReasoningEfforts: Schema.Array(
    Schema.Struct({ reasoningEffort: Schema.NonEmptyString }),
  ),
  defaultReasoningEffort: Schema.optional(Schema.String),
  serviceTiers: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.NonEmptyString }))),
  ),
  additionalSpeedTiers: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.NonEmptyString)),
  ),
  defaultServiceTier: Schema.optional(Schema.NullOr(Schema.String)),
})
const RuntimePageSchema = Schema.Struct({
  data: Schema.Array(RuntimeModelSchema),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
})
const AccountModelsSchema = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      slug: Schema.NonEmptyString,
      display_name: Schema.NonEmptyString,
      visibility: Schema.String,
      input_modalities: Schema.optional(
        Schema.NullOr(Schema.Array(Schema.NonEmptyString)),
      ),
      context_window: Schema.optional(Schema.NullOr(Schema.Number)),
    }),
  ),
})
const ApiModelsSchema = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.NonEmptyString })),
})

function listCodexRuntimeModels(request: CodexAppServerConnection["request"]) {
  return Effect.gen(function* () {
    const models = new Map<string, typeof RuntimeModelSchema.Type>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const response = yield* request("model/list", {
        includeHidden: true,
        ...(cursor ? { cursor } : {}),
      }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(RuntimePageSchema)))
      for (const model of response.data) models.set(model.model, model)
      if (!response.nextCursor) return [...models.values()]
      if (cursors.has(response.nextCursor)) break
      cursors.add(response.nextCursor)
      cursor = response.nextCursor
    }
    return yield* new ModelCatalogRefreshError({
      message: "Codex model pagination did not terminate.",
    })
  })
}

function mergeCodexModels(input: {
  readonly runtime: ReadonlyArray<typeof RuntimeModelSchema.Type>
  readonly available: ReadonlyArray<{
    readonly id: string
    readonly name?: string
    readonly contextWindow?: number
    readonly visibility?: string
    readonly inputModalities?: ReadonlyArray<string>
  }>
  readonly metadata: ReadonlyArray<ModelIdentity>
  readonly requireRuntimeSupport: boolean
  readonly connected?: boolean
}): ReadonlyArray<ProcessorNativeModel> {
  return input.available.flatMap((available) => {
    const runtime = input.runtime.find((model) => model.model === available.id)
    const permissionOnly = available.id === "codex-auto-review"
    if (
      (runtime?.hidden && !permissionOnly) ||
      (input.requireRuntimeSupport && !runtime) ||
      (available.visibility !== undefined &&
        available.visibility !== "list" &&
        !(permissionOnly && available.visibility === "hide"))
    )
      return []
    const provider = input.metadata.find(
      (model) => model.modelId === available.id,
    )
    const base = provider
      ? nativeProcessorModel(provider)
      : {
          processorModelId: available.id,
          modelRef: { kind: "model" as const, modelId: available.id },
        }
    return [
      {
        ...base,
        ...(permissionOnly ? { permissionOnly: true as const } : {}),
        displayName:
          available.name ??
          runtime?.displayName ??
          provider?.displayName ??
          available.id,
        capabilities: {
          ...provider?.capabilities,
          inputModalities:
            available.inputModalities ??
            runtime?.inputModalities ??
            provider?.capabilities?.inputModalities,
          ...(available.contextWindow
            ? { contextWindowTokens: available.contextWindow }
            : {}),
        },
        variants:
          runtime?.supportedReasoningEfforts.map(
            (effort) => effort.reasoningEffort,
          ) ?? [],
        speedTiers: [
          ...new Set(
            (
              runtime?.serviceTiers?.map((tier) => tier.id) ??
              runtime?.additionalSpeedTiers ??
              []
            ).filter((tier) => tier !== "default"),
          ),
        ],
        metadata: {
          ...provider?.metadata,
          source: "codex.model/list",
          availabilitySource:
            input.connected === false
              ? "agent_compatibility"
              : "connected_account",
          isDefault: runtime?.isDefault ?? false,
          defaultReasoningEffort: runtime?.defaultReasoningEffort,
          defaultServiceTier: runtime?.defaultServiceTier ?? "default",
        },
      },
    ]
  })
}

export function discoverCodexModels(context: ModelDiscoveryContext) {
  return Effect.gen(function* () {
    const pack = context.runtimePacks["openai.codex"]
    const providerId = context.credentialRefs.has("openai-codex")
      ? "openai-codex"
      : "openai"
    const credential = discoveryCredentialHeader(context, providerId)
    if (!pack)
      return yield* new ModelCatalogRefreshError({
        message: "Codex's runtime pack is not granted to model discovery yet.",
      })
    const metadata = yield* resolveOpenaiModelCatalog(context)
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
              kind: "codex-models.v4",
              pack: pack.contentAddress,
              version: pack.version,
              credential: context.credentialRefs.getRef(providerId),
              metadata,
            }),
            schema: ProcessorModelCatalogSchema,
            refresh: Effect.scoped(
              Effect.gen(function* () {
                const fs = yield* FileSystem.FileSystem
                const home = yield* fs.makeTempDirectoryScoped({
                  prefix: "model-discovery-",
                })
                const connection = yield* Effect.acquireRelease(
                  Effect.sync(
                    () =>
                      new CodexAppServerConnection(
                        spawnPluginRuntimePack(context, pack, ["app-server"], {
                          workingDirectory: home,
                          environment: {
                            CODEX_HOME: home,
                            HOME: home,
                            TMPDIR: home,
                          },
                          sandbox: { localHttpPorts: [] },
                        }),
                        {
                          onNotification: () => undefined,
                          onStderr: () => undefined,
                          onServerRequest: async () => ({}),
                        },
                      ),
                  ),
                  (connection) => Effect.promise(() => connection.close()),
                )
                yield* codexHandshake(connection, pack.version)
                const runtime = yield* listCodexRuntimeModels(
                  connection.request.bind(connection),
                )
                if (!credential)
                  return mergeCodexModels({
                    runtime,
                    available: runtime.map((model) => ({ id: model.model })),
                    metadata: metadata.models,
                    requireRuntimeSupport: true,
                    connected: false,
                  })
                const account = yield* discoveryJson(
                  context,
                  providerId === "openai-codex"
                    ? `https://chatgpt.com/backend-api/codex/models?client_version=${encodeURIComponent(pack.version)}`
                    : "https://api.openai.com/v1/models",
                  {
                    Authorization: `Bearer ${credential}`,
                    originator: "outer",
                  },
                )
                const available =
                  providerId === "openai-codex"
                    ? (yield* Schema.decodeUnknownEffect(AccountModelsSchema)(
                        account,
                      )).models.map((model) => ({
                        id: model.slug,
                        name: model.display_name,
                        contextWindow: model.context_window ?? undefined,
                        visibility: model.visibility,
                        inputModalities: model.input_modalities ?? undefined,
                      }))
                    : (yield* Schema.decodeUnknownEffect(ApiModelsSchema)(
                        account,
                      )).data
                return mergeCodexModels({
                  runtime,
                  available,
                  metadata: metadata.models,
                  requireRuntimeSupport: providerId === "openai",
                })
              }),
            ),
          }),
        },
      ],
      concurrency: 1,
    })
  })
}
