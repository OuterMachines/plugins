import { openCodeRequest, type OpenCodeServer } from "#opencode/opencode-server"
import { openCodeHarnessEgressRoutes } from "#opencode/harness-egress"
import { ExecutorRefusal } from "@outer/processor/executor"
import { Effect, Option, Schedule, Schema } from "effect"

const MODEL_READY_DEADLINE_MS = 30_000
const CLAUDE_AGENT_CONNECT_DEADLINE_MS = 15_000
const CLAUDE_AGENT_PROVIDER_ID = "claude-agent"
const CLAUDE_AGENT_LOGIN_METHOD_ID = "claude-login"

export function connectOpenCodeClaudeAgent(
  server: OpenCodeServer,
): Effect.Effect<void, ExecutorRefusal> {
  const waitProvider = openCodeRequest(server, "GET", "/api/provider").pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ProviderListSchema)),
    Effect.mapError(
      () =>
        new ExecutorRefusal({
          code: "opencode_start_failed",
          message: "OpenCode did not list its providers.",
        }),
    ),
    Effect.flatMap((listed) =>
      listed.data.some((provider) => provider.id === CLAUDE_AGENT_PROVIDER_ID)
        ? Effect.void
        : Effect.fail(
            new ExecutorRefusal({
              code: "opencode_claude_agent_pending",
              message: "OpenCode's Claude Agent provider is still starting.",
            }),
          ),
    ),
    Effect.retry({
      while: (error) => error.code === "opencode_claude_agent_pending",
      schedule: Schedule.spaced("200 millis"),
    }),
    Effect.timeoutOrElse({
      duration: CLAUDE_AGENT_CONNECT_DEADLINE_MS,
      orElse: () =>
        Effect.fail(
          new ExecutorRefusal({
            code: "opencode_start_failed",
            message: "OpenCode's Claude Agent provider did not become ready.",
          }),
        ),
    }),
  )
  return waitProvider.pipe(
    Effect.andThen(
      openCodeRequest(
        server,
        "POST",
        `/api/integration/${CLAUDE_AGENT_PROVIDER_ID}/connect/external`,
        { methodID: CLAUDE_AGENT_LOGIN_METHOD_ID },
      ),
    ),
    Effect.asVoid,
  )
}

export function openCodeSelectedModelId(
  id: string | undefined,
  routeId: string,
) {
  const qualifiedRoute = openCodeHarnessEgressRoutes.find((route) =>
    id?.startsWith(`${route.routeId}/`),
  )
  if (!qualifiedRoute) return Effect.succeed(id)
  if (qualifiedRoute.routeId !== routeId)
    return Effect.fail(
      new ExecutorRefusal({
        code: "opencode_model_unavailable",
        message:
          "The selected OpenCode model belongs to a different account route.",
      }),
    )
  const nativeId = id?.slice(routeId.length + 1)
  return nativeId
    ? Effect.succeed(nativeId)
    : Effect.fail(
        new ExecutorRefusal({
          code: "opencode_model_unavailable",
          message: "The selected OpenCode model ID is empty.",
        }),
      )
}

const ModelSchema = Schema.Struct({
  id: Schema.String,
  providerID: Schema.String,
  name: Schema.optional(Schema.String),
  capabilities: Schema.optional(
    Schema.Struct({
      input: Schema.optional(Schema.Array(Schema.NonEmptyString)),
    }),
  ),
  variants: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String }))),
})
const DefaultModelSchema = Schema.Struct({ data: Schema.NullOr(ModelSchema) })
const ModelListSchema = Schema.Struct({ data: Schema.Array(ModelSchema) })

export type OpenCodeModel = {
  readonly providerID: string
  readonly id: string
  readonly variants: ReadonlyArray<string>
  readonly input?: ReadonlyArray<string>
  readonly name?: string
}

function modelUnavailable(provider: string, modelId: string | undefined) {
  return new ExecutorRefusal({
    code: "opencode_model_unavailable",
    message:
      modelId === undefined
        ? `OpenCode offers no ${provider} model for the connected account.`
        : `OpenCode does not offer the ${provider} model ${modelId}.`,
  })
}

function asModel(model: Schema.Schema.Type<typeof ModelSchema>): OpenCodeModel {
  return {
    providerID: model.providerID,
    id: model.id,
    input: model.capabilities?.input,
    variants: (model.variants ?? []).map((variant) => variant.id),
    ...(model.name ? { name: model.name } : {}),
  }
}

const CatalogModelListSchema = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      ...ModelSchema.fields,
      package: Schema.optional(Schema.String),
    }),
  ),
})
const ProviderListSchema = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      package: Schema.optional(Schema.String),
    }),
  ),
})

export type OpenCodeCatalogModel = OpenCodeModel & {
  readonly package: string | null
  readonly providerPackage: boolean
}

export function openCodeCatalog(
  server: OpenCodeServer,
  providers: ReadonlyArray<string>,
) {
  const listed = Effect.all([
    openCodeRequest(server, "GET", "/api/model").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(CatalogModelListSchema)),
    ),
    openCodeRequest(server, "GET", "/api/provider").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ProviderListSchema)),
    ),
  ]).pipe(
    Effect.map(([models, configured]) => {
      const packages = new Map(
        configured.data.map((provider) => [provider.id, provider.package]),
      )
      return models.data.map(
        (model): OpenCodeCatalogModel => ({
          ...asModel(model),
          package: model.package ?? packages.get(model.providerID) ?? null,
          providerPackage:
            model.package === undefined ||
            model.package === packages.get(model.providerID),
        }),
      )
    }),
  )
  const unlisted = (catalog: ReadonlyArray<OpenCodeCatalogModel>) =>
    providers.find(
      (provider) => !catalog.some((model) => model.providerID === provider),
    )
  return listed.pipe(
    Effect.flatMap((catalog) => {
      const provider = unlisted(catalog)
      return provider === undefined
        ? Effect.succeed(catalog)
        : Effect.fail(modelUnavailable(provider, undefined))
    }),
    Effect.retry({
      while: (error) =>
        "code" in error && error.code === "opencode_model_unavailable",
      schedule: Schedule.spaced("250 millis"),
    }),
    Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => listed }),
  )
}

export function openCodeModel(input: {
  readonly server: OpenCodeServer
  readonly provider: string
  readonly modelId: string | undefined
}): Effect.Effect<OpenCodeModel, ExecutorRefusal> {
  const defaultModel = openCodeRequest(
    input.server,
    "GET",
    "/api/model/default",
  ).pipe(
    Effect.map((body) =>
      Option.flatMap(
        Schema.decodeUnknownOption(DefaultModelSchema)(body),
        (decoded) => Option.fromNullishOr(decoded.data),
      ),
    ),
    Effect.flatMap((model) =>
      Option.isSome(model) && model.value.providerID === input.provider
        ? Effect.succeed(asModel(model.value))
        : Effect.fail(modelUnavailable(input.provider, undefined)),
    ),
    Effect.retry({
      while: (error) => error.code === "opencode_model_unavailable",
      schedule: Schedule.spaced("200 millis"),
    }),
    Effect.timeoutOrElse({
      duration: MODEL_READY_DEADLINE_MS,
      orElse: () => Effect.fail(modelUnavailable(input.provider, undefined)),
    }),
  )
  const modelId = input.modelId
  if (modelId === undefined) return defaultModel
  return defaultModel.pipe(
    Effect.andThen(openCodeRequest(input.server, "GET", "/api/model")),
    Effect.flatMap((body) => {
      const found = Option.flatMap(
        Schema.decodeUnknownOption(ModelListSchema)(body),
        (list) =>
          Option.fromNullishOr(
            list.data.find(
              (model) =>
                model.providerID === input.provider &&
                (model.id === modelId ||
                  `${model.providerID}/${model.id}` === modelId ||
                  (input.provider === CLAUDE_AGENT_PROVIDER_ID &&
                    (modelId === `claude-${model.id}` ||
                      modelId.startsWith(`claude-${model.id}-`)))),
            ),
          ),
      )
      return Option.isSome(found)
        ? Effect.succeed(asModel(found.value))
        : Effect.fail(modelUnavailable(input.provider, modelId))
    }),
  )
}
