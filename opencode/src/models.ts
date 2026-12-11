import { OPENCODE_RUNTIME_PACK_ID } from "#opencode/config"
import { openCodeHarnessEgressRoutes } from "#opencode/harness-egress"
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
import { Duration, Effect, FileSystem, Path } from "effect"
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

export function discoverOpenCodeModels(context: ModelDiscoveryContext) {
  return Effect.gen(function* () {
    const pack = context.runtimePacks[OPENCODE_RUNTIME_PACK_ID]
    if (!pack)
      return yield* new ModelCatalogRefreshError({
        message:
          "OpenCode's runtime pack is not granted to model discovery yet.",
      })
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
              const runtime = openCodeRouteModels(route, yield* catalog)
              if (runtime.length === 0)
                return yield* new ModelCatalogRefreshError({
                  message: `OpenCode lists no model for its ${declared.routeId} route.`,
                })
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
        ...new Set(openCodeRoutes.map((route) => route.provider)),
      ]),
    )
  })
}
