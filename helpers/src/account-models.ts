import { ModelCatalogRefreshError } from "@outer/authoring/model-catalog"
import {
  discoveryCredentialHeader,
  discoveryJson,
  type ModelDiscoveryContext,
} from "@outer/authoring/model-discovery"
import { Effect, Schema } from "effect"

const ModelsSchema = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.NonEmptyString })),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
})
const ChatGptModelsSchema = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({ slug: Schema.NonEmptyString, visibility: Schema.String }),
  ),
})

export function accountModelAdapters(pluginId: string) {
  return [
    {
      providerId: "openai-codex",
      hostname: "chatgpt.com",
      pathPrefix: "/backend-api/codex/models",
      credentialLocation: "authorization_header" as const,
    },
    {
      providerId: "openai",
      hostname: "api.openai.com",
      pathPrefix: "/v1/models",
      credentialLocation: "authorization_header" as const,
    },
    {
      providerId: "anthropic",
      hostname: "api.anthropic.com",
      pathPrefix: "/v1/models",
      credentialLocation: "named_header" as const,
    },
  ].map((provider) => ({
    adapterId: `outer.${pluginId}.${provider.providerId}.model-discovery.v1`,
    credentialProviderIds: [provider.providerId],
    routes: [
      {
        scheme: "https" as const,
        hostname: provider.hostname,
        port: 443,
        methods: ["GET"],
        pathPrefix: provider.pathPrefix,
        credentialLocations: [provider.credentialLocation],
      },
    ],
  }))
}

export function discoverAccountModelIds(
  context: ModelDiscoveryContext,
  providerId: string,
  clientVersion: string,
) {
  return Effect.gen(function* () {
    if (
      providerId !== "openai" &&
      providerId !== "anthropic" &&
      providerId !== "openai-codex"
    )
      return undefined
    const credential = discoveryCredentialHeader(context, providerId)
    if (!credential) return []
    if (providerId === "openai-codex") {
      const account = yield* discoveryJson(
        context,
        `https://chatgpt.com/backend-api/codex/models?client_version=${encodeURIComponent(clientVersion)}`,
        { Authorization: `Bearer ${credential}`, originator: "outer" },
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ChatGptModelsSchema)))
      if (account.models.length === 0)
        return yield* new ModelCatalogRefreshError({
          message: "ChatGPT returned no available models.",
        })
      return account.models
        .filter((model) => model.visibility === "list")
        .map((model) => model.slug)
    }
    const ids = new Set<string>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const url =
        providerId === "openai"
          ? "https://api.openai.com/v1/models"
          : `https://api.anthropic.com/v1/models?limit=100${cursor ? `&after_id=${encodeURIComponent(cursor)}` : ""}`
      const headers: Record<string, string> =
        providerId === "openai"
          ? { Authorization: `Bearer ${credential}` }
          : { "x-api-key": credential, "anthropic-version": "2023-06-01" }
      const response = yield* discoveryJson(context, url, headers).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ModelsSchema)),
      )
      for (const model of response.data) ids.add(model.id)
      if (!response.has_more) {
        if (ids.size > 0) return [...ids]
        return yield* new ModelCatalogRefreshError({
          message: "The account returned no available models.",
        })
      }
      if (!response.last_id || cursors.has(response.last_id)) break
      cursor = response.last_id
      cursors.add(cursor)
    }
    return yield* new ModelCatalogRefreshError({
      message: "Account model pagination did not terminate.",
    })
  })
}
