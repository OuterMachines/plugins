import {
  OPENCODE_CLAUDE_PACK_ID,
  OPENCODE_RUNTIME_PACK_ID,
} from "#opencode/config"
import {
  OPENCODE_CLAUDE_CODE_ROUTE_ID,
  openCodeHarnessEgressRoutes,
} from "#opencode/harness-egress"
import {
  openCodeCatalogConfig,
  openCodeDirectories,
  openCodeEnvironment,
  openCodeRoute,
  openCodeRoutes,
  prepareOpenCodeDirectories,
  type OpenCodeRoute,
} from "#opencode/opencode-environment"
import {
  START_DEADLINE_MS,
  startOpenCodeAgainIfItEnds,
  startOpenCodeServer,
  whileOpenCodeRuns,
} from "#opencode/opencode-server"
import {
  openCodeCatalog,
  type OpenCodeCatalogModel,
  type OpenCodeModel,
} from "#opencode/opencode-session"
import { spawnPluginRuntimePack } from "@outer/authoring"
import { ModelCatalogRefreshError } from "@outer/authoring/model-catalog"
import {
  cachedModelDiscovery,
  discoverModelRoutes,
  modelDiscoveryCacheKey,
  type ModelDiscoveryContext,
} from "@outer/authoring/model-discovery"
import { discoverAccountModelIds } from "@outer/plugin-helpers/account-models"
import { ExecutorRefusal } from "@outer/processor/executor"
import {
  ProcessorModelCatalogSchema,
  type ProcessorNativeModel,
} from "@outer/services/processor"
import { Duration, Effect, FileSystem, Option, Path, Schema } from "effect"
import { createServer } from "node:net"

const DISCOVERY_DEADLINE = Duration.sum(
  Duration.millis(START_DEADLINE_MS),
  Duration.seconds(15),
)

const portUnavailable = () =>
  new ExecutorRefusal({
    code: "opencode_start_failed",
    message: "Outer could not find a free local port for OpenCode.",
  })

const freeLoopbackPort = Effect.callback<number, ExecutorRefusal>((resume) => {
  const server = createServer()
  server.once("error", () => resume(Effect.fail(portUnavailable())))
  server.listen(0, "127.0.0.1", () => {
    const address = server.address()
    server.close(() =>
      resume(
        typeof address === "object" && address !== null
          ? Effect.succeed(address.port)
          : Effect.fail(portUnavailable()),
      ),
    )
  })
})

function openCodeModelsForAccount(
  routeId: string,
  runtime: ReadonlyArray<OpenCodeModel>,
  available: ReadonlyArray<string> | undefined,
): ReadonlyArray<ProcessorNativeModel> {
  const ids = available === undefined ? undefined : new Set(available)
  return [
    ...new Map(
      runtime
        .filter((model) => model.id.trim() && (!ids || ids.has(model.id)))
        .map((model) => [model.id, model]),
    ).values(),
  ].map((model) => ({
    processorModelId: `${routeId}/${model.id}`,
    modelRef: { kind: "model", modelId: model.id },
    displayName: model.name || model.id,
    capabilities: { inputModalities: model.input },
    variants: [...new Set(model.variants.filter((variant) => variant.trim()))],
    metadata: {
      source: "opencode.model.list",
      availabilitySource: ids ? "connected_account" : "bundled_compatibility",
      providerId: model.providerID,
      nativeModelId: model.id,
      routeId,
    },
  }))
}

function openCodeRouteModels(
  route: OpenCodeRoute,
  catalog: ReadonlyArray<OpenCodeCatalogModel>,
): ReadonlyArray<OpenCodeModel> {
  return catalog.filter(
    (model) =>
      model.providerID === route.provider &&
      (route.modelPackage === undefined ||
        (route.modelPackage === null
          ? model.providerPackage
          : model.package === route.modelPackage)),
  )
}

const ClaudeInitModelSchema = Schema.Struct({
  value: Schema.NonEmptyString,
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  resolvedModel: Schema.optional(Schema.String),
  supportedEffortLevels: Schema.optional(Schema.Array(Schema.String)),
})

const ClaudeControlResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("control_response"),
    response: Schema.Struct({
      subtype: Schema.Literal("success"),
      request_id: Schema.String,
      response: Schema.Struct({
        models: Schema.Array(ClaudeInitModelSchema),
      }),
    }),
  }),
)

const decodeClaudeControlResponse = Schema.decodeUnknownOption(
  ClaudeControlResponseSchema,
)

const CLAUDE_INIT_REQUEST_BASE64 = Buffer.from(
  `${JSON.stringify({
    type: "control_request",
    request_id: "init",
    request: { subtype: "initialize" },
  })}\n`,
  "utf8",
).toString("base64")

function claudeAgentDisplayName(
  model: Schema.Schema.Type<typeof ClaudeInitModelSchema>,
) {
  const lead = model.description?.split("·")[0]?.trim()
  if (lead) return lead.startsWith("Claude ") ? lead : `Claude ${lead}`
  return model.displayName?.trim() || model.value
}

function probeClaudeAgentModels(
  context: ModelDiscoveryContext,
  claudePack: ModelDiscoveryContext["runtimePacks"][string],
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({
        prefix: "opencode-claude-models-",
      })
      const result = yield* Effect.tryPromise({
        try: () =>
          context.hostControl.runtimePack.execute({
            grantRef: claudePack.grantRef,
            args: [
              "--print",
              "--output-format",
              "stream-json",
              "--input-format",
              "stream-json",
              "--verbose",
              "--permission-mode",
              "dontAsk",
            ],
            workingDirectory: home,
            environment: {
              HOME: home,
              TMPDIR: home,
              CLAUDE_CONFIG_DIR: home,
            },
            stdinBase64: CLAUDE_INIT_REQUEST_BASE64,
            timeoutMs: 25_000,
          }),
        catch: (cause) =>
          new ModelCatalogRefreshError({
            message:
              "OpenCode's Claude Code runtime could not start for model discovery.",
            cause,
          }),
      })
      const stdout = Buffer.from(result.stdoutBase64, "base64").toString("utf8")
      for (const line of stdout.split("\n")) {
        const parsed = decodeClaudeControlResponse(line.trim())
        if (
          Option.isSome(parsed) &&
          parsed.value.response.request_id === "init"
        ) {
          return parsed.value.response.response.models
        }
      }
      return yield* new ModelCatalogRefreshError({
        message: result.timedOut
          ? "OpenCode's Claude Code runtime timed out during model discovery."
          : `OpenCode's Claude Code runtime exited with status ${String(result.status)} before reporting its models.${result.stderr.trim() ? ` ${result.stderr.trim().slice(0, 300)}` : ""}`,
      })
    }),
  )
}

function claudeAgentModelsToCatalog(
  models: ReadonlyArray<Schema.Schema.Type<typeof ClaudeInitModelSchema>>,
  connected: boolean,
): ReadonlyArray<ProcessorNativeModel> {
  return [
    ...new Map(
      models
        .filter((model) => model.value.trim() && model.value !== "default")
        .map((model) => [model.value, model]),
    ).values(),
  ].map((model) => ({
    processorModelId: `${OPENCODE_CLAUDE_CODE_ROUTE_ID}/${model.value}`,
    modelRef: {
      kind: "model",
      modelId: model.resolvedModel?.trim() || model.value,
    },
    displayName: claudeAgentDisplayName(model),
    capabilities: { inputModalities: ["text", "image", "pdf"] },
    variants: [
      ...new Set(
        (model.supportedEffortLevels ?? []).filter((variant) => variant.trim()),
      ),
    ],
    metadata: {
      source: "opencode.claude-agent.initialize",
      availabilitySource: connected
        ? "connected_account"
        : "bundled_compatibility",
      providerId: "claude-agent",
      nativeModelId: model.value,
      routeId: OPENCODE_CLAUDE_CODE_ROUTE_ID,
    },
  }))
}

export function discoverOpenCodeModels(context: ModelDiscoveryContext) {
  return Effect.gen(function* () {
    const pack = context.runtimePacks[OPENCODE_RUNTIME_PACK_ID]
    if (!pack)
      return yield* new ModelCatalogRefreshError({
        message:
          "OpenCode's runtime pack is not granted to model discovery yet.",
      })
    const claudePack = context.runtimePacks[OPENCODE_CLAUDE_PACK_ID]
    const catalog = yield* Effect.cached(
      Effect.scoped(
        Effect.gen(function* () {
          const port = yield* freeLoopbackPort
          return yield* startOpenCodeAgainIfItEnds(
            Effect.scoped(
              listOpenCodeCatalog({
                grantRef: pack.grantRef,
                port,
                harness: {
                  runtimePacks: {
                    spawn: (input) => {
                      const child = spawnPluginRuntimePack(
                        context,
                        pack,
                        input.args,
                        {
                          workingDirectory: input.cwd,
                          environment: input.env,
                          sandbox: { localHttpPorts: [port] },
                        },
                      )
                      void child.opened.catch(() => undefined)
                      return child
                    },
                  },
                },
              }),
            ),
            (message) => Effect.logWarning(message),
          )
        }),
      ),
    )
    return yield* discoverModelRoutes({
      bundled: [],
      routes: openCodeHarnessEgressRoutes.map((declared) => ({
        routeId: declared.routeId,
        credentialProviderId: declared.credentialProviderId,
        offered: [],
        discover: Effect.gen(function* () {
          const providerId = declared.credentialProviderId
          if (declared.routeId === OPENCODE_CLAUDE_CODE_ROUTE_ID) {
            if (!claudePack)
              return yield* new ModelCatalogRefreshError({
                message:
                  "OpenCode's Claude Code runtime pack is not granted to model discovery yet.",
              })
            return yield* cachedModelDiscovery({
              cacheScope: `${context.pluginId}:${context.personId}`,
              storage: context.storage?.kv,
              key: yield* modelDiscoveryCacheKey({
                kind: "opencode-claude-agent-models.v1",
                pack: claudePack.contentAddress,
                version: claudePack.version,
                routeId: declared.routeId,
                connected: context.credentialRefs.has(providerId),
              }),
              schema: ProcessorModelCatalogSchema,
              deadline: DISCOVERY_DEADLINE,
              refresh: probeClaudeAgentModels(context, claudePack).pipe(
                Effect.flatMap((probed) => {
                  const cataloged = claudeAgentModelsToCatalog(
                    probed,
                    context.credentialRefs.has(providerId),
                  )
                  return cataloged.length > 0
                    ? Effect.succeed(cataloged)
                    : Effect.fail(
                        new ModelCatalogRefreshError({
                          message:
                            "OpenCode's Claude Code runtime listed no models.",
                        }),
                      )
                }),
              ),
            })
          }
          const route = yield* openCodeRoute(declared.routeId)
          return yield* cachedModelDiscovery({
            cacheScope: `${context.pluginId}:${context.personId}`,
            storage: context.storage?.kv,
            key: yield* modelDiscoveryCacheKey({
              kind: "opencode-models.v3",
              pack: pack.contentAddress,
              version: pack.version,
              routeId: declared.routeId,
              credential: context.credentialRefs.getRef(providerId),
            }),
            schema: ProcessorModelCatalogSchema,
            deadline: DISCOVERY_DEADLINE,
            refresh: Effect.gen(function* () {
              const all = yield* catalog
              const runtime = openCodeRouteModels(route, all)
              if (runtime.length === 0) {
                if (
                  route.provider === "opencode" &&
                  all.some((model) => model.providerID === "opencode")
                )
                  return []
                return yield* new ModelCatalogRefreshError({
                  message: `OpenCode lists no model for its ${declared.routeId} route.`,
                })
              }
              const available = context.credentialRefs.has(providerId)
                ? yield* discoverAccountModelIds(
                    context,
                    providerId,
                    pack.version,
                  )
                : undefined
              return openCodeModelsForAccount(
                declared.routeId,
                runtime,
                available,
              )
            }),
          })
        }),
      })),
      concurrency: openCodeHarnessEgressRoutes.length,
    })
  })
}

function listOpenCodeCatalog(input: {
  readonly grantRef: string
  readonly port: number
  readonly harness: Parameters<typeof startOpenCodeServer>[0]["harness"]
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({
      prefix: "opencode-models-",
    })
    const directories = openCodeDirectories(path, root, "opencode")
    yield* prepareOpenCodeDirectories({ directories })
    const config = openCodeCatalogConfig("http://127.0.0.1:1")
    const server = yield* startOpenCodeServer({
      harness: input.harness,
      grantRef: input.grantRef,
      cwd: root,
      location: root,
      env: openCodeEnvironment({ directories, config, home: directories.home }),
      port: input.port,
    })
    return yield* whileOpenCodeRuns(
      server,
      openCodeCatalog(server, [
        ...new Set(
          openCodeRoutes
            .filter((route) => route.provider !== "claude-agent")
            .map((route) => route.provider),
        ),
      ]),
    )
  })
}
