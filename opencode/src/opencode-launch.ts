import {
  OPENCODE_RUNTIME_PACK_ENTRYPOINT,
  OPENCODE_RUNTIME_PACK_ID,
} from "#opencode/config"
import { startOpenCodeBridge } from "#opencode/opencode-bridge"
import {
  OPENCODE_CHILD_ENVIRONMENT_NAMES,
  OPENCODE_CHILD_FIXED_ENVIRONMENT,
  openCodeConfig,
  openCodeDirectories,
  openCodeEnvironment,
  type OpenCodeOuterServer,
  openCodeRoute,
  prepareOpenCodeDirectories,
} from "#opencode/opencode-environment"
import {
  type ExecutorAfterCompaction,
  type ExecutorPorts,
  ExecutorRefusal,
  hostedPlaceDescription,
} from "@outer/processor/executor"
import {
  makeOpenCodePlaces,
  OPENCODE_PLACE_DESCRIPTION,
  OPENCODE_OFF_THE_MANAGER_COMPUTER,
  OPENCODE_PLACE_TOOL_NAMES,
} from "#opencode/opencode-places"
import { startOpenCodeServer } from "#opencode/opencode-server"
import {
  makeOpenCodeStagedServer,
  openCodeStagedFolders,
} from "#opencode/opencode-staged"
import { requireOpenCodeVersion } from "#opencode/version-policy"
import { Effect } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"

export function launchOpenCode(input: {
  readonly ports: ExecutorPorts
  readonly routeId: string | undefined
  readonly processorDir: string
  readonly directoryName: "opencode" | "opencode-llm"
  readonly cwd: string
  readonly location?: string
  readonly outer: ReadonlyArray<OpenCodeOuterServer>
  readonly keep: ReadonlyArray<string>
  readonly hostingPlaces?: ReadonlyArray<string>
  readonly codeMode: boolean
  readonly systemPrompt: string
  readonly outputLimit: number | null
  readonly afterCompaction?: () => ExecutorAfterCompaction | undefined
  readonly folderNames?: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    const ports = input.ports
    const route = yield* openCodeRoute(input.routeId)
    const serveHttp = ports.model?.serveHttp
    if (serveHttp === undefined)
      return yield* new ExecutorRefusal({
        code: "opencode_model_egress_unavailable",
        message:
          "OpenCode reaches its model only through Outer's model endpoint, and this run has none.",
      })
    const pack = yield* Effect.tryPromise({
      try: () =>
        ports.runtimePacks.resolve({
          packId: OPENCODE_RUNTIME_PACK_ID,
          entrypoint: OPENCODE_RUNTIME_PACK_ENTRYPOINT,
        }),
      catch: (cause) =>
        new ExecutorRefusal({
          code: "opencode_runtime_pack_unavailable",
          message: `OpenCode is not installed for this run: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    })
    yield* requireOpenCodeVersion(pack.version)
    const endpoint = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          serveHttp({
            adapterId:
              route.vendor === "anthropic"
                ? "anthropic.messages.http"
                : "openai.responses.http",
            routeId: route.routeId,
          }),
        catch: () =>
          new ExecutorRefusal({
            code: "opencode_model_egress_unavailable",
            message: "Outer could not open OpenCode's model endpoint.",
          }),
      }),
      (served) => Effect.tryPromise(() => served.close()).pipe(Effect.ignore),
    )
    const directories = openCodeDirectories(
      yield* Path,
      input.processorDir,
      input.directoryName,
    )
    yield* prepareOpenCodeDirectories({ directories })
    const reachable = ports.places
    const fileSystem = yield* FileSystem
    const staged =
      reachable === undefined || input.directoryName !== "opencode"
        ? undefined
        : yield* makeOpenCodeStagedServer({
            ports,
            grantRef: pack.grantRef,
            folders: openCodeStagedFolders(
              yield* fileSystem
                .realPath(directories.tmp)
                .pipe(Effect.orElseSucceed(() => directories.tmp)),
            ),
            scope: yield* Effect.scope,
            fileSystem,
          })
    if (staged !== undefined)
      yield* Effect.forkIn(staged.warm, yield* Effect.scope)
    const keep = input.keep.filter(
      (name) => !OPENCODE_OFF_THE_MANAGER_COMPUTER.includes(name),
    )
    const offered = OPENCODE_PLACE_TOOL_NAMES.filter((name) =>
      keep.includes(name),
    )
    const places =
      reachable === undefined || input.directoryName !== "opencode"
        ? undefined
        : makeOpenCodePlaces({
            places: reachable,
            log: ports.log,
            staged,
            usesToolServer: offered.length > 0,
            folderNames: input.folderNames ?? [],
          })
    const defaultPlace = places?.defaultPlace
    const placeTools = places === undefined ? [] : offered
    const bridge = yield* startOpenCodeBridge({
      ports,
      afterCompaction: input.afterCompaction,
      ...(places === undefined ? {} : { places, placeTools }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ExecutorRefusal({
            code: "opencode_start_failed",
            message: cause.message,
          }),
      ),
    )
    const config = openCodeConfig({
      route,
      endpointBaseUrl: endpoint.baseUrl,
      directories,
      plugin: {
        bridge: bridge.url,
        modelEndpoint: endpoint.baseUrl,
        keep,
        provider: route.provider,
        modelPackage: route.modelPackage,
        outerTools: input.outer.flatMap((server) => server.tools),
        omitOutputLimit: route.omitOutputLimit,
        outputLimit: input.outputLimit,
        placeTools,
        ...(defaultPlace === undefined ? {} : { defaultPlace }),
        placeDescription: hostedPlaceDescription(
          OPENCODE_PLACE_DESCRIPTION,
          input.hostingPlaces,
        ),
        shell: {
          drop: [
            ...OPENCODE_CHILD_ENVIRONMENT_NAMES,
            ...Object.keys(OPENCODE_CHILD_FIXED_ENVIRONMENT),
            "OUTER_PROCESS_TITLE",
          ],
        },
      },
      systemPrompt: input.systemPrompt,
      codeMode: input.codeMode,
      outer: input.outer,
    })
    const localPort =
      ports.claimLocalHttpPort === undefined
        ? undefined
        : yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: ports.claimLocalHttpPort,
              catch: () =>
                new ExecutorRefusal({
                  code: "opencode_local_port_unavailable",
                  message:
                    "OpenCode's declared local HTTP port is unavailable.",
                }),
            }),
            (lease) => Effect.sync(lease.release),
          )
    const server = yield* startOpenCodeServer({
      harness: ports,
      port: localPort?.port,
      grantRef: pack.grantRef,
      cwd: input.cwd,
      location: input.location ?? directories.config,
      env: openCodeEnvironment({
        directories,
        config,
        home: directories.home,
      }),
    })
    return { bridge, server, route, version: pack.version }
  })
}
