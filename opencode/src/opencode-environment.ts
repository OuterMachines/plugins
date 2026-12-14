import { OPENAI_OAUTH_JWT_PLACEHOLDER } from "@outer/plugin-helpers/model-endpoint"
import {
  OPENCODE_ANTHROPIC_API_KEY_ROUTE_ID,
  OPENCODE_CHATGPT_ROUTE_ID,
  OPENCODE_CLAUDE_CODE_ROUTE_ID,
  OPENCODE_OPENAI_API_KEY_ROUTE_ID,
  OPENCODE_ZEN_CHAT_ROUTE_ID,
  OPENCODE_ZEN_GEMINI_ROUTE_ID,
  OPENCODE_ZEN_MESSAGES_ROUTE_ID,
  OPENCODE_ZEN_RESPONSES_ROUTE_ID,
  openCodeHarnessEgressRoutes,
} from "#opencode/harness-egress"
import {
  outerOpenCodePluginSource,
  type OpenCodeOuterPluginOptions,
} from "#opencode/opencode-plugin"
import {
  type ExecutorMcpEndpoint,
  ExecutorRefusal,
} from "@outer/processor/executor"
import {
  OUTER_MODEL_TRANSPORT_ACCOUNT_PLACEHOLDER,
  OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
} from "@outer/processor/model-transport"
import { Effect, type Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"

type JsonRecord = Schema.Schema.Type<typeof Schema.Json> & object

export const OPENCODE_CHILD_ENVIRONMENT_NAMES = [
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_DISABLE_PROJECT_CONFIG",
  "OPENCODE_CLAUDE_PATH",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_TMPDIR",
] as const

export const OPENCODE_CHILD_FIXED_ENVIRONMENT = {
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
} as const

const OPENCODE_PROCESS_TITLE = "Outer OpenCode"
const OPENCODE_OUTER_TOOL_TIMEOUT_MS = 86_400_000

export type OpenCodeOuterServer = {
  readonly name: string
  readonly endpoint: ExecutorMcpEndpoint
  readonly tools: ReadonlyArray<string>
}

export function openCodeOuterToolName(server: string, name: string) {
  return `${server}_${name.replace(/[^a-zA-Z0-9_-]/g, "_")}`
}

export type OpenCodeRoute = {
  readonly routeId: string
  readonly provider: "openai" | "anthropic" | "opencode" | "claude-agent"
  readonly vendor: "openai" | "anthropic"
  readonly omitOutputLimit: boolean
  readonly modelPackage: string | null | undefined
  readonly providerConfig: (
    endpointBaseUrl: string,
    directories?: OpenCodeDirectories,
  ) => JsonRecord
}

function routeBase(endpointBaseUrl: string, routeId: string) {
  const declared = openCodeHarnessEgressRoutes.find(
    (route) => route.routeId === routeId,
  )
  const basePath =
    declared === undefined
      ? ""
      : new URL(declared.baseUrl).pathname.replace(/\/+$/u, "")
  return `${endpointBaseUrl.replace(/\/+$/u, "")}${basePath}`
}

function zenRoute(
  routeId: string,
  vendor: OpenCodeRoute["vendor"],
  modelPackage: string | null,
): OpenCodeRoute {
  return {
    routeId,
    provider: "opencode",
    vendor,
    omitOutputLimit: false,
    modelPackage,
    providerConfig: (endpointBaseUrl) => ({
      settings: {
        baseURL: routeBase(endpointBaseUrl, routeId),
        apiKey: OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
      },
    }),
  }
}

export const openCodeRoutes: ReadonlyArray<OpenCodeRoute> = [
  {
    routeId: OPENCODE_CHATGPT_ROUTE_ID,
    provider: "openai",
    vendor: "openai",
    omitOutputLimit: true,
    modelPackage: undefined,
    providerConfig: (endpointBaseUrl) => ({
      settings: {
        baseURL: `${routeBase(endpointBaseUrl, OPENCODE_CHATGPT_ROUTE_ID)}/codex`,
        apiKey: OPENAI_OAUTH_JWT_PLACEHOLDER,
        transport: "http",
      },
      headers: {
        originator: "opencode",
        "chatgpt-account-id": OUTER_MODEL_TRANSPORT_ACCOUNT_PLACEHOLDER,
      },
    }),
  },
  {
    routeId: OPENCODE_OPENAI_API_KEY_ROUTE_ID,
    provider: "openai",
    vendor: "openai",
    omitOutputLimit: false,
    modelPackage: undefined,
    providerConfig: (endpointBaseUrl) => ({
      settings: {
        baseURL: routeBase(endpointBaseUrl, OPENCODE_OPENAI_API_KEY_ROUTE_ID),
        apiKey: OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
        transport: "http",
      },
    }),
  },
  {
    routeId: OPENCODE_CLAUDE_CODE_ROUTE_ID,
    provider: "claude-agent",
    vendor: "anthropic",
    omitOutputLimit: true,
    modelPackage: undefined,
    providerConfig: (endpointBaseUrl, directories) => ({
      settings: {
        baseURL: routeBase(endpointBaseUrl, OPENCODE_CLAUDE_CODE_ROUTE_ID),
        ...(directories === undefined ? {} : { configDir: directories.claude }),
      },
    }),
  },
  {
    routeId: OPENCODE_ANTHROPIC_API_KEY_ROUTE_ID,
    provider: "anthropic",
    vendor: "anthropic",
    omitOutputLimit: false,
    modelPackage: undefined,
    providerConfig: (endpointBaseUrl) => ({
      settings: {
        baseURL: `${routeBase(endpointBaseUrl, OPENCODE_ANTHROPIC_API_KEY_ROUTE_ID)}/v1`,
        apiKey: OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
      },
    }),
  },
  zenRoute(OPENCODE_ZEN_CHAT_ROUTE_ID, "openai", null),
  zenRoute(
    OPENCODE_ZEN_RESPONSES_ROUTE_ID,
    "openai",
    "@opencode/ai/providers/openai/responses",
  ),
  zenRoute(
    OPENCODE_ZEN_MESSAGES_ROUTE_ID,
    "anthropic",
    "@opencode/ai/providers/anthropic",
  ),
  zenRoute(
    OPENCODE_ZEN_GEMINI_ROUTE_ID,
    "openai",
    "@opencode/ai/providers/google",
  ),
]

export function openCodeRoute(
  routeId: string | undefined,
): Effect.Effect<OpenCodeRoute, ExecutorRefusal> {
  if (routeId === undefined)
    return Effect.fail(
      new ExecutorRefusal({
        code: "opencode_account_missing",
        message:
          "OpenCode has no connected ChatGPT sign-in, OpenAI API key, Claude Code sign-in, Anthropic API key or OpenCode Zen API key for this run; connect one, then try again.",
      }),
    )
  const route = openCodeRoutes.find(
    (candidate) => candidate.routeId === routeId,
  )
  return route === undefined
    ? Effect.fail(
        new ExecutorRefusal({
          code: "opencode_route_unsupported",
          message: `OpenCode cannot reach its model through the account route "${routeId}".`,
        }),
      )
    : Effect.succeed(route)
}

type OpenCodeDirectories = {
  readonly root: string
  readonly home: string
  readonly tmp: string
  readonly data: string
  readonly state: string
  readonly config: string
  readonly claude: string
  readonly plugin: string
}

export function openCodeDirectories(
  path: Path,
  processorDir: string,
  name: "opencode" | "opencode-llm",
): OpenCodeDirectories {
  const root = path.join(processorDir, name)
  return {
    root,
    home: path.join(root, "home"),
    tmp: path.join(root, "tmp"),
    data: path.join(root, "data"),
    state: path.join(root, "state"),
    config: path.join(root, "config"),
    claude: path.join(root, "claude"),
    plugin: path.join(root, "outer-plugin"),
  }
}

export function prepareOpenCodeDirectories(input: {
  readonly directories: OpenCodeDirectories
}): Effect.Effect<void, ExecutorRefusal, FileSystem | Path> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const directories = input.directories
    for (const directory of [
      directories.home,
      directories.tmp,
      directories.data,
      directories.state,
      directories.config,
      directories.claude,
      directories.plugin,
    ])
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
    yield* fs.writeFileString(
      path.join(directories.plugin, "server.js"),
      outerOpenCodePluginSource(),
      { mode: 0o600 },
    )
  }).pipe(
    Effect.mapError(
      () =>
        new ExecutorRefusal({
          code: "opencode_home_unavailable",
          message:
            "Outer could not prepare OpenCode's own folders for this run.",
        }),
    ),
  )
}

type OpenCodeConfigDocument = {
  readonly share: "disabled"
  readonly update: "disable"
  readonly snapshots?: false
  readonly formatter?: false
  readonly compaction?: { readonly background: false }
  readonly providers: { readonly [provider: string]: JsonRecord }
  readonly plugins: ReadonlyArray<{
    readonly package: string
    readonly options: OpenCodeOuterPluginOptions
  }>
  agents?: { readonly build: { readonly system: string } }
  mcp?: {
    readonly servers: {
      readonly [server: string]: {
        readonly type: "remote"
        readonly url: string
        readonly headers: Readonly<Record<string, string>>
        readonly oauth: false
        readonly codemode: false
        readonly timeout: { readonly execution: number }
      }
    }
  }
  permissions?: ReadonlyArray<{
    readonly action: string
    readonly resource: string
    readonly effect: "deny"
  }>
}

export function openCodeConfig(input: {
  readonly route: OpenCodeRoute
  readonly endpointBaseUrl: string
  readonly directories: OpenCodeDirectories
  readonly plugin: OpenCodeOuterPluginOptions
  readonly systemPrompt: string
  readonly outer: ReadonlyArray<OpenCodeOuterServer>
}) {
  const config: OpenCodeConfigDocument = {
    share: "disabled",
    update: "disable",
    snapshots: false,
    formatter: false,
    compaction: { background: false },
    providers: {
      [input.route.provider]: input.route.providerConfig(
        input.endpointBaseUrl,
        input.directories,
      ),
    },
    plugins: [{ package: input.directories.plugin, options: input.plugin }],
  }
  if (input.systemPrompt.trim().length > 0)
    config.agents = { build: { system: input.systemPrompt } }
  config.permissions = [{ action: "execute", resource: "*", effect: "deny" }]
  if (input.outer.length > 0)
    config.mcp = {
      servers: Object.fromEntries(
        input.outer.map((server) => [
          server.name,
          {
            type: "remote",
            url: server.endpoint.url,
            headers: { ...server.endpoint.headers },
            oauth: false,
            codemode: false,
            timeout: { execution: OPENCODE_OUTER_TOOL_TIMEOUT_MS },
          },
        ]),
      ),
    }
  return config
}

export function openCodeCatalogConfig(
  endpointBaseUrl: string,
): OpenCodeConfigDocument {
  return {
    share: "disabled",
    update: "disable",
    providers: Object.fromEntries(
      openCodeRoutes
        .filter(
          (route, index) =>
            route.provider !== "claude-agent" &&
            openCodeRoutes.findIndex(
              (candidate) => candidate.provider === route.provider,
            ) === index,
        )
        .map((route) => [
          route.provider,
          route.providerConfig(endpointBaseUrl),
        ]),
    ),
    plugins: [],
  }
}

export function openCodeEnvironment(input: {
  readonly directories: OpenCodeDirectories
  readonly config: ReturnType<typeof openCodeConfig>
  readonly home: string
  readonly claudePath?: string | undefined
}) {
  return {
    HOME: input.home,
    TMPDIR: input.directories.tmp,
    OUTER_PROCESS_TITLE: OPENCODE_PROCESS_TITLE,
    XDG_DATA_HOME: input.directories.data,
    XDG_STATE_HOME: input.directories.state,
    OPENCODE_CONFIG_DIR: input.directories.config,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(input.config),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    ...(input.claudePath === undefined
      ? {}
      : {
          OPENCODE_CLAUDE_PATH: input.claudePath,
          CLAUDE_CONFIG_DIR: input.directories.claude,
          CLAUDE_CODE_TMPDIR: input.directories.tmp,
        }),
  } satisfies Readonly<Record<string, string>>
}
