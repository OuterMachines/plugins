import { definePlugin } from "@outer/authoring/plugin"
import { RuntimeExecutionSurfaceService } from "@outer/services/execution-surface"
import { ExecutionSurfaceProtocol } from "@outer/services/protocols"
import { Effect, Layer, Schema } from "effect"
import {
  CodeModeProgramRunInput,
  CodeModeProgramResumeInput,
} from "@outer/tool-program-runtime/code-mode-runtime"
import { programExecutor } from "#code-mode/program-executor"

function modelToolSchema(schema: Schema.Top) {
  const document = Schema.toJsonSchemaDocument(schema)
  return Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))({
    ...document.schema,
    ...(Object.keys(document.definitions).length
      ? { $defs: document.definitions }
      : {}),
  })
}

export const codeModeModelTools = [
  {
    name: "program_run",
    description:
      "Run TypeScript Tool Program source using the admitted hidden callable catalog.",
    inputSchema: modelToolSchema(CodeModeProgramRunInput),
  },
  {
    name: "program_resume",
    description: "Resume or inspect the exact prior Tool Program execution.",
    inputSchema: modelToolSchema(CodeModeProgramResumeInput),
  },
]

const codeModeDescription = "Uses a code-first Tool Program execution surface."

export default definePlugin({
  prepare: {
    assets: [
      {
        kind: "copy",
        fromPackage: "quickjs-emscripten",
        path: "@jitl/quickjs-wasmfile-release-sync/wasm",
        target: "emscripten-module.wasm",
        resolve: true,
        when: ["emscripten-module.wasm"],
      },
      {
        kind: "directory",
        fromPackage: "typescript",
        path: "lib",
        target: ".",
        when: ['"typesMap.json"', '"diagnosticMessages.generated.json"'],
        include: [
          "lib.*.d.ts",
          "typesMap.json",
          "diagnosticMessages.generated.json",
        ],
      },
    ],
  },
  id: "code-mode",
  name: "Code Mode",
  description: "Provides the code-mode execution surface as an Effect service.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  providers: [
    {
      providerId: "code-mode",
      id: "code-mode",
      label: "Code Mode",
      scope: "user",
      protocol: ExecutionSurfaceProtocol.ref,
      entry: "src/runtime.ts",
      spaceImport: true,
      displayName: "Code Mode",
      description: codeModeDescription,
      capabilities: [
        {
          type: "execution_surface",
          surfaceId: "code_mode",
          protocol: ExecutionSurfaceProtocol.ref,
          displayName: "Code Mode",
          description: codeModeDescription,
          module: "dist/execution-surfaces/code_mode.mjs",
          sandboxModule: "dist/execution-surfaces/code_mode.sandbox.mjs",
          runtime: {
            modelTools: codeModeModelTools,
            runnerConfig: {
              initialYieldMs: 50,
              maxToolCalls: 128,
              maxConcurrentToolCalls: 8,
              maxOutputBytes: 262_144,
              maxOutputTokens: 10_000,
              inlineCatalogTokenBudget: 2_000,
            },
            capabilities: {
              toolDispatch: true,
            },
          },
        },
      ],
      tags: ["code", "execution", "mode"],
      processors: [programExecutor],
      createRuntimeLayer() {
        return Layer.effect(
          RuntimeExecutionSurfaceService,
          Effect.succeed(
            RuntimeExecutionSurfaceService.of({
              async prepareRun() {
                return {
                  label: "Code Mode",
                  runnerConfig: {
                    initialYieldMs: 50,
                    maxToolCalls: 128,
                    maxConcurrentToolCalls: 8,
                    maxOutputBytes: 262_144,
                    maxOutputTokens: 10_000,
                    inlineCatalogTokenBudget: 2_000,
                  },
                  capabilities: {
                    toolDispatch: true,
                  },
                }
              },
            }),
          ),
        )
      },
    },
  ],
})
