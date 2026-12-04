import { CURSOR_SDK_VERSION } from "#cursor/cursor-harness"
import { cursorListPrice } from "#cursor/list-price"
import { cursorPresetModelId } from "#cursor/model-selection"
import { ModelCatalogRefreshError } from "@outer/authoring/model-catalog"
import {
  cachedModelDiscovery,
  discoverModelRoutes,
  discoveryCredentialHeader,
  discoveryJson,
  modelDiscoveryCacheKey,
  type ModelDiscoveryContext,
} from "@outer/authoring/model-discovery"
import {
  ProcessorModelCatalogSchema,
  type ProcessorNativeModel,
} from "@outer/services/processor"
import { Effect, Schema } from "effect"

const ParameterValueSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  value: Schema.String,
})
const ParameterSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  displayName: Schema.optional(Schema.String),
  values: Schema.Array(
    Schema.Struct({
      value: Schema.String,
      displayName: Schema.optional(Schema.String),
    }),
  ),
})
const CursorCatalogSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      displayName: Schema.String,
      description: Schema.optional(Schema.String),
      aliases: Schema.optional(Schema.Array(Schema.String)),
      parameters: Schema.optional(Schema.Array(ParameterSchema)),
      variants: Schema.optional(
        Schema.Array(
          Schema.Struct({
            params: Schema.Array(ParameterValueSchema),
            displayName: Schema.String,
            description: Schema.optional(Schema.String),
            isDefault: Schema.optional(Schema.Boolean),
          }),
        ),
      ),
    }),
  ),
})

function cursorModelsFromCatalog(document: unknown) {
  return Effect.gen(function* () {
    const catalog =
      yield* Schema.decodeUnknownEffect(CursorCatalogSchema)(document)
    const models = new Map<string, ProcessorNativeModel>()
    for (const model of catalog.items) {
      const id = model.id.trim()
      const displayName = model.displayName.trim()
      if (!id || !displayName || models.has(id)) continue
      const metadata = {
        source: "cursor.models.list",
        availabilitySource: "connected_account",
        nativeModelId: id,
        parameters: model.parameters ?? [],
        presets: model.variants ?? [],
        ...(model.description ? { description: model.description } : {}),
      }
      const listPrice = cursorListPrice(id)
      const base: ProcessorNativeModel = {
        processorModelId: id,
        displayName,
        variants: [],
        metadata,
      }
      models.set(id, listPrice === undefined ? base : { ...base, listPrice })
      for (const variant of model.variants ?? []) {
        if (!variant.displayName.trim() || variant.params.length === 0) continue
        if (
          new Set(variant.params.map((param) => param.id)).size !==
            variant.params.length ||
          variant.params.some((param) => {
            const definition = model.parameters?.find(
              (candidate) => candidate.id === param.id,
            )
            return (
              definition &&
              !definition.values.some((entry) => entry.value === param.value)
            )
          })
        )
          continue
        const processorModelId = cursorPresetModelId({
          id,
          params: variant.params,
        })
        if (processorModelId.length > 512 || models.has(processorModelId))
          continue
        const preset: ProcessorNativeModel = {
          processorModelId,
          displayName: `${displayName} · ${variant.displayName.trim()}`,
          variants: [],
          metadata: {
            ...metadata,
            params: variant.params,
            isDefault: variant.isDefault ?? false,
          },
        }
        models.set(
          processorModelId,
          listPrice === undefined ? preset : { ...preset, listPrice },
        )
      }
    }
    if (models.size === 0)
      return yield* new ModelCatalogRefreshError({
        message: "Cursor returned no available models.",
      })
    return yield* Schema.decodeUnknownEffect(ProcessorModelCatalogSchema)([
      ...models.values(),
    ])
  })
}

export function discoverCursorModels(context: ModelDiscoveryContext) {
  return Effect.gen(function* () {
    const credential = discoveryCredentialHeader(context, "cursor")
    if (!credential) return { models: [], unavailableRoutes: [] }
    return yield* discoverModelRoutes({
      bundled: [],
      routes: [
        {
          routeId: "cursor",
          credentialProviderId: "cursor",
          offered: [],
          discover: cachedModelDiscovery({
            cacheScope: `${context.pluginId}:${context.personId}`,
            storage: context.storage?.kv,
            key: yield* modelDiscoveryCacheKey({
              kind: "cursor-models.v1",
              sdkVersion: CURSOR_SDK_VERSION,
              credential: context.credentialRefs.getRef("cursor"),
            }),
            schema: ProcessorModelCatalogSchema,
            refresh: discoveryJson(
              context,
              "https://api.cursor.com/v1/models",
              {
                Authorization: `Bearer ${credential}`,
                "x-cursor-client-type": "sdk",
                "x-cursor-client-version": CURSOR_SDK_VERSION,
              },
            ).pipe(Effect.flatMap(cursorModelsFromCatalog)),
          }),
        },
      ],
      concurrency: 1,
    })
  })
}
