import { codexCatalogArgs } from "#codex/codex-model-catalog"
import { codexCodeModeOff } from "#codex/codex-code-mode"
import {
  CodexAppServerConnection,
  codexHandshake,
} from "#codex/codex-app-server"
import {
  acquireCodexModelEndpoint,
  type CodexProcessorDependencies,
  codexPostureRoute,
  processorFailure,
  recordTokenUsage,
  resolveCodexPack,
  resolveCodexPosture,
  verifyBrokeredHandshake,
} from "#codex/codex-harness"
import {
  asRecord,
  type CodexTurnOutcome,
  CodexTurnProjector,
  trimmedString,
} from "#codex/codex-transcript"
import {
  CODEX_REPLACED_TOOL_FEATURES,
  CODEX_SUBAGENT_FEATURES,
  codexMcpServersOffTable,
} from "#codex/native-tools"
import type { ProcessorLlmSession } from "@outer/processor"
import type { ExecutorDefinition } from "@outer/processor/executor"
import { llmRefusalCodeOf, llmRefusalMessage } from "@outer/services/model"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { Effect, Exit, Layer, Scope } from "effect"

const CODEX_DEFAULT_MODEL_ID = "codex"
const CODEX_LLM_TOOL_FEATURES = [
  ...CODEX_REPLACED_TOOL_FEATURES,
  ...CODEX_SUBAGENT_FEATURES,
  "shell_tool",
  "unified_exec",
  "view_image",
  "image_generation",
] as const

const CODEX_LLM_THREAD_CONFIG = {
  ...codexCodeModeOff,
  "tools.update_plan.enabled": false,
  web_search: "disabled",
  include_permissions_instructions: false,
  include_apps_instructions: false,
  include_collaboration_mode_instructions: false,
  include_environment_context: false,
  "skills.include_instructions": false,
  "tools.experimental_request_user_input.enabled": false,
  "features.hooks": false,
  "agents.enabled": false,
  ...Object.fromEntries(
    CODEX_LLM_TOOL_FEATURES.map((feature) => [`features.${feature}`, false]),
  ),
}

type CodexLlmThreadStart = {
  readonly cwd: string
  readonly ephemeral: true
  readonly environments: ReadonlyArray<never>
  readonly baseInstructions: string
  readonly experimentalRawEvents: false
  model?: string
  serviceTier?: string
  readonly config: Record<
    string,
    string | boolean | Record<string, { readonly enabled: false }>
  >
}

const codexLlmLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)

type CodexLlmInput = Parameters<NonNullable<ExecutorDefinition["llm"]>>[0]

function failed(message: string) {
  return new Error(llmRefusalMessage("llm_failed", message))
}

function codexLlmThreadStart(input: {
  readonly session: CodexLlmInput
  readonly cwd: string
  readonly mcpServers: ReadonlyArray<string>
}) {
  const { session } = input
  const config: CodexLlmThreadStart["config"] = { ...CODEX_LLM_THREAD_CONFIG }
  if (input.mcpServers.length > 0)
    config.mcp_servers = codexMcpServersOffTable(input.mcpServers)
  if (session.thinking !== null)
    config.model_reasoning_effort = session.thinking
  const params: CodexLlmThreadStart = {
    cwd: input.cwd,
    ephemeral: true,
    environments: [],
    baseInstructions: session.system,
    experimentalRawEvents: false,
    config,
  }
  if (session.model !== CODEX_DEFAULT_MODEL_ID) params.model = session.model
  if (session.speed !== null) params.serviceTier = session.speed
  return params
}

export function openCodexLlmSession(
  session: CodexLlmInput,
  dependencies: CodexProcessorDependencies,
): Promise<ProcessorLlmSession> {
  return Effect.gen(function* () {
    const ports = session.ports
    const scope = yield* Scope.make()
    return yield* Effect.gen(function* () {
      const resolution = yield* resolveCodexPack(
        ports.runtimePacks,
        dependencies.versionCeiling,
      )
      const route = yield* codexPostureRoute(session.configuration, resolution)
      const endpoint =
        route === undefined
          ? undefined
          : yield* acquireCodexModelEndpoint(ports.model, route.routeId).pipe(
              Scope.provide(scope),
            )
      const endpointBaseUrl = endpoint?.baseUrl ?? ""
      const posture = yield* resolveCodexPosture(
        {
          folder: session.workspace.processorDir,
          route,
          endpointBaseUrl,
          tokenEndpointBaseUrl: endpointBaseUrl,
        },
        dependencies,
      )
      const cwd = session.workspace.primaryDir
      const projectors = new Set<CodexTurnProjector>()
      const spawn = {
        grantRef: resolution.grantRef,
        cwd,
        env: posture.spawn.env,
        ...(posture.spawn.placeholderSlots
          ? { placeholderSlots: posture.spawn.placeholderSlots }
          : {}),
      }
      const catalog = yield* codexCatalogArgs({
        runtimePacks: ports.runtimePacks,
        spawn,
        folder: session.workspace.processorDir,
      })
      const connection = yield* Effect.try({
        try: () =>
          new CodexAppServerConnection(
            ports.runtimePacks.spawn({
              ...spawn,
              args: [...catalog, "app-server"],
            }),
            {
              onNotification: async (method, params) => {
                if (
                  method === "thread/tokenUsage/updated" &&
                  posture.kind === "brokered"
                )
                  recordTokenUsage(ports.model, params)
                for (const projector of projectors)
                  await projector.handleNotification(method, params)
              },
              onServerRequest: (request) =>
                Promise.reject(
                  new Error(
                    `Outer runs llm() with no tools, so it answers no ${request.method} request.`,
                  ),
                ),
              onStderr: (text) =>
                session.log(`Codex llm stderr: ${text.trimEnd()}`),
            },
          ),
        catch: (cause) =>
          processorFailure("Outer could not start Codex for llm().", cause),
      })
      yield* Scope.addFinalizer(
        scope,
        Effect.promise(() => connection.close()),
      )
      const handshake = yield* codexHandshake(
        connection,
        resolution.version,
        dependencies.versionCeiling,
      )
      if (posture.kind === "brokered")
        yield* verifyBrokeredHandshake(posture, handshake)
      const effectiveConfig = asRecord(
        yield* connection.request("config/read", {
          includeLayers: false,
          cwd,
        }),
      ).config
      const mcpServers = Object.keys(
        asRecord(asRecord(effectiveConfig).mcp_servers),
      )
      const turn = (input: {
        readonly prompt: string
        readonly signal: AbortSignal
      }) =>
        Effect.gen(function* () {
          const threadId = trimmedString(
            asRecord(
              asRecord(
                yield* connection.request(
                  "thread/start",
                  codexLlmThreadStart({ session, cwd, mcpServers }),
                ),
              ).thread,
            ).id,
          )
          if (!threadId)
            return yield* Effect.fail(
              failed("Codex did not return a thread id."),
            )
          const projector = new CodexTurnProjector(
            { runId: threadId, cwd },
            threadId,
            () => undefined,
          )
          return yield* Effect.acquireUseRelease(
            Effect.sync(() => projectors.add(projector)),
            () =>
              Effect.gen(function* () {
                const turnId = trimmedString(
                  asRecord(
                    asRecord(
                      yield* connection.request("turn/start", {
                        threadId,
                        input: [
                          {
                            type: "text",
                            text: input.prompt,
                            text_elements: [],
                          },
                        ],
                      }),
                    ).turn,
                  ).id,
                )
                if (!turnId)
                  return yield* Effect.fail(
                    failed("Codex did not return a turn id."),
                  )
                projector.bindTurnId(turnId)
                const interrupt = () =>
                  void Effect.runPromise(
                    connection
                      .request("turn/interrupt", { threadId, turnId })
                      .pipe(Effect.ignore),
                  )
                input.signal.addEventListener("abort", interrupt, {
                  once: true,
                })
                const outcome = yield* Effect.promise(() =>
                  Promise.race<CodexTurnOutcome>([
                    projector.completion,
                    connection.exited.then(() => ({
                      status: "failed",
                      error: "Codex exited before the turn completed.",
                      interrupted: false,
                      contextLengthExceeded: false,
                      providerTransient: false,
                    })),
                  ]).finally(() =>
                    input.signal.removeEventListener("abort", interrupt),
                  ),
                )
                if (input.signal.aborted)
                  return yield* Effect.fail(
                    new Error(
                      llmRefusalMessage("llm_canceled", "llm() was canceled."),
                    ),
                  )
                if (outcome.status === "failed")
                  return yield* Effect.fail(failed(outcome.error))
                return outcome.text
              }),
            () => Effect.sync(() => projectors.delete(projector)),
          )
        }).pipe(
          Effect.mapError((cause) =>
            cause instanceof Error &&
            llmRefusalCodeOf(cause.message) !== undefined
              ? cause
              : failed(cause.message),
          ),
        )
      let exited = false
      void connection.exited.then(() => {
        exited = true
      })
      return {
        turn: ({ prompt, signal }) =>
          Effect.runPromise(turn({ prompt, signal })),
        ended: () => exited,
        close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
      } satisfies ProcessorLlmSession
    }).pipe(
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    )
  }).pipe(
    Effect.provide(codexLlmLayer),
    Effect.mapError(
      (cause) =>
        new Error(
          llmRefusalCodeOf(cause.message) !== undefined
            ? cause.message
            : llmRefusalMessage("llm_harness_refused", cause.message),
        ),
    ),
    Effect.runPromise,
  )
}
