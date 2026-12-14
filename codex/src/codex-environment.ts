import { OPENAI_OAUTH_JWT_PLACEHOLDER } from "@outer/plugin-helpers/model-endpoint"
import { type ProcessorHarnessPlaceholderSlots } from "@outer/processor/harness-runtime"
import {
  OUTER_MODEL_TRANSPORT_ACCOUNT_PLACEHOLDER,
  OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
} from "@outer/processor/model-transport"
import { Data, Effect, Option, Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import {
  CODEX_CHATGPT_ROUTE_ID,
  CODEX_OPENAI_API_KEY_ROUTE_ID,
  codexHarnessEgressRoutes,
} from "#codex/harness-egress"
import * as Base64Url from "effect/encoding/Base64Url"

const CODEX_MODEL_PROVIDER_ID = "outer"
const CODEX_API_KEY_ENVIRONMENT_NAME = "OPENAI_API_KEY"
export const CODEX_HOME_ENVIRONMENT_NAME = "CODEX_HOME"
export const CODEX_CONNECTORS_TOKEN_ENVIRONMENT_NAME = "CODEX_CONNECTORS_TOKEN"
const CODEX_REFRESH_TOKEN_URL_ENVIRONMENT_NAME =
  "CODEX_REFRESH_TOKEN_URL_OVERRIDE"
export const CODEX_CHILD_ENVIRONMENT_NAMES = [
  CODEX_HOME_ENVIRONMENT_NAME,
  CODEX_REFRESH_TOKEN_URL_ENVIRONMENT_NAME,
] as const
const CODEX_PROCESS_TITLE = "Outer Codex"
export const CODEX_HOST_UNROUTED_URL =
  "http://127.0.0.1:9/thread-route-required"
const CODEX_CONFIG_FILE_NAME = "config.toml"
const CODEX_AUTH_FILE_NAME = "auth.json"
const CODEX_ENVIRONMENTS_FILE_NAME = "environments.toml"
const CODEX_PLACES_ONLY_ENVIRONMENTS =
  'default = "none"\ninclude_local = false\n'
const CODEX_PLACEHOLDER_USER = "outer-model-transport-user.v1"

const [PLACEHOLDER_JWT_HEADER, , PLACEHOLDER_JWT_SIGNATURE] =
  OPENAI_OAUTH_JWT_PLACEHOLDER.split(".")

export const codexPlaceholderTokens = {
  id_token: [
    PLACEHOLDER_JWT_HEADER,
    Base64Url.encode(
      JSON.stringify({
        "https://api.openai.com/auth": {
          chatgpt_account_id: OUTER_MODEL_TRANSPORT_ACCOUNT_PLACEHOLDER,
          chatgpt_user_id: CODEX_PLACEHOLDER_USER,
        },
      }),
    ),
    PLACEHOLDER_JWT_SIGNATURE,
  ].join("."),
  access_token: OPENAI_OAUTH_JWT_PLACEHOLDER,
  refresh_token: OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
} as const

const AMBIENT_ENVIRONMENT_NAMES = [
  "HOME",
  "LANG",
  "LC_ALL",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TZ",
  "USER",
] as const

export const CODEX_AMBIENT_HOST_ENVIRONMENT_NAMES = [
  ...AMBIENT_ENVIRONMENT_NAMES,
  CODEX_HOME_ENVIRONMENT_NAME,
] as const

export type CodexAuthMode = "chatgpt" | "api_key"

export class CodexEnvironmentError extends Data.TaggedError(
  "CodexEnvironmentError",
)<{
  readonly reason:
    | "route_unsupported"
    | "route_unavailable"
    | "endpoint_unavailable"
    | "config_invalid"
    | "config_mismatch"
    | "home_unavailable"
    | "write_failed"
  readonly message: string
  readonly mismatches?: ReadonlyArray<string>
  readonly cause?: unknown
}> {}

type JsonValue = Schema.Schema.Type<typeof Schema.Json>
const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
type JsonRecord = Schema.Schema.Type<typeof JsonRecordSchema>
const decodeJsonRecordOption = Schema.decodeUnknownOption(JsonRecordSchema)

function jsonRecord(value: JsonValue | undefined): JsonRecord | undefined {
  return Option.getOrUndefined(decodeJsonRecordOption(value))
}

type CodexOuterModelProvider = {
  readonly name: "Outer"
  readonly base_url: string
  readonly wire_api: "responses"
  readonly requires_openai_auth: boolean
  readonly supports_websockets: false
  readonly supports_standalone_web_search: true
  readonly env_key?: typeof CODEX_API_KEY_ENVIRONMENT_NAME
}

export const CODEX_PERMISSIONS_PROFILE = "outer"

const CODEX_READ_ONLY_SYSTEM_FOLDERS = ["/System", "/proc"] as const

type CodexIsolatedConfig = {
  readonly model_provider: typeof CODEX_MODEL_PROVIDER_ID
  readonly model_providers: {
    readonly outer: CodexOuterModelProvider
  }
  readonly check_for_update_on_startup: false
  readonly analytics: { readonly enabled: false }
  readonly feedback: { readonly enabled: false }
  readonly web_search: "disabled"
  readonly approval_policy: "on-request"
  readonly default_permissions: typeof CODEX_PERMISSIONS_PROFILE
  readonly permissions: {
    readonly [CODEX_PERMISSIONS_PROFILE]: {
      readonly filesystem: Readonly<Record<string, "read" | "write">>
      readonly network: { readonly enabled: true }
    }
  }
  readonly cli_auth_credentials_store: "file"
  readonly chatgpt_base_url?: string
}

export type CodexSpawnEnvironment = {
  readonly env: Readonly<Record<string, string>>
  readonly placeholderSlots?: ProcessorHarnessPlaceholderSlots
}

type CodexIsolatedDirectories = {
  readonly home: string
  readonly tmp: string
  readonly codexHome: string
}

export function codexAuthModeForRoute(
  routeId: string,
): Effect.Effect<CodexAuthMode, CodexEnvironmentError> {
  if (routeId === CODEX_CHATGPT_ROUTE_ID) return Effect.succeed("chatgpt")
  if (routeId === CODEX_OPENAI_API_KEY_ROUTE_ID)
    return Effect.succeed("api_key")
  return Effect.fail(
    new CodexEnvironmentError({
      reason: "route_unsupported",
      message: `Codex cannot run on the model route "${routeId}"; it supports only its ChatGPT and OpenAI API key routes.`,
    }),
  )
}

function codexRouteBase(endpointBaseUrl: string, authMode: CodexAuthMode) {
  const routeId =
    authMode === "chatgpt"
      ? CODEX_CHATGPT_ROUTE_ID
      : CODEX_OPENAI_API_KEY_ROUTE_ID
  const declared = codexHarnessEgressRoutes.find(
    (route) => route.routeId === routeId,
  )
  const basePath =
    declared === undefined
      ? ""
      : new URL(declared.baseUrl).pathname.replace(/\/+$/u, "")
  return `${endpointBaseUrl.replace(/\/+$/u, "")}${basePath}`
}

function codexModelProviderBaseUrl(
  endpointBaseUrl: string,
  authMode: CodexAuthMode,
): string {
  const base = codexRouteBase(endpointBaseUrl, authMode)
  return authMode === "chatgpt" ? `${base}/codex` : base
}

export function codexThreadModelRoute(
  endpointBaseUrl: string,
  authMode: CodexAuthMode,
) {
  const route = {
    [`model_providers.${CODEX_MODEL_PROVIDER_ID}.base_url`]:
      codexModelProviderBaseUrl(endpointBaseUrl, authMode),
  }
  return authMode === "chatgpt"
    ? {
        ...route,
        chatgpt_base_url: codexRouteBase(endpointBaseUrl, authMode),
      }
    : route
}

function codexRefreshTokenUrl(endpointBaseUrl: string): string {
  return `${endpointBaseUrl.replace(/\/+$/u, "")}/oauth/token`
}

export function codexIsolatedConfig(
  endpointBaseUrl: string,
  authMode: CodexAuthMode,
): CodexIsolatedConfig {
  const provider: CodexOuterModelProvider =
    authMode === "chatgpt"
      ? {
          name: "Outer",
          base_url: codexModelProviderBaseUrl(endpointBaseUrl, authMode),
          wire_api: "responses",
          requires_openai_auth: true,
          supports_websockets: false,
          supports_standalone_web_search: true,
        }
      : {
          name: "Outer",
          base_url: codexModelProviderBaseUrl(endpointBaseUrl, authMode),
          wire_api: "responses",
          requires_openai_auth: false,
          supports_websockets: false,
          supports_standalone_web_search: true,
          env_key: CODEX_API_KEY_ENVIRONMENT_NAME,
        }
  const base: CodexIsolatedConfig = {
    model_provider: CODEX_MODEL_PROVIDER_ID,
    model_providers: { outer: provider },
    check_for_update_on_startup: false,
    analytics: { enabled: false },
    feedback: { enabled: false },
    web_search: "disabled",
    approval_policy: "on-request",
    default_permissions: CODEX_PERMISSIONS_PROFILE,
    permissions: {
      [CODEX_PERMISSIONS_PROFILE]: {
        filesystem: {
          ":root": "write",
          ...Object.fromEntries(
            CODEX_READ_ONLY_SYSTEM_FOLDERS.map((folder) => [folder, "read"]),
          ),
        },
        network: { enabled: true },
      },
    },
    cli_auth_credentials_store: "file",
  }
  return authMode === "chatgpt"
    ? { ...base, chatgpt_base_url: codexRouteBase(endpointBaseUrl, authMode) }
    : base
}

const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/u
const TOML_FORBIDDEN_STRING_CHARACTER = /[\u0000-\u0008\u000a-\u001f\u007f]/u

function tomlKey(key: string): string {
  return TOML_BARE_KEY.test(key) ? key : JSON.stringify(key)
}

function tomlScalar(
  path: string,
  value: JsonValue,
): Effect.Effect<string, CodexEnvironmentError> {
  if (Schema.is(Schema.Boolean)(value))
    return Effect.succeed(value ? "true" : "false")
  if (Schema.is(Schema.String)(value)) {
    return TOML_FORBIDDEN_STRING_CHARACTER.test(value)
      ? Effect.fail(
          new CodexEnvironmentError({
            reason: "config_invalid",
            message: `Codex config value ${path} contains a control character.`,
          }),
        )
      : Effect.succeed(JSON.stringify(value))
  }
  return Effect.fail(
    new CodexEnvironmentError({
      reason: "config_invalid",
      message: `Codex config value ${path} must be a string or boolean.`,
    }),
  )
}

function renderTomlTable(
  table: JsonRecord,
  path: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, CodexEnvironmentError> {
  return Effect.gen(function* () {
    const scalarLines: string[] = []
    const nested: string[] = []
    for (const key of Object.keys(table)) {
      const value = table[key]
      if (value === undefined) continue
      const child = jsonRecord(value)
      if (child !== undefined) {
        const rendered = yield* renderTomlTable(child, [...path, key])
        if (rendered.length > 0 && nested.length > 0) nested.push("")
        nested.push(...rendered)
        continue
      }
      scalarLines.push(
        `${tomlKey(key)} = ${yield* tomlScalar([...path, key].join("."), value)}`,
      )
    }
    const header =
      path.length > 0 && scalarLines.length > 0
        ? [`[${path.map(tomlKey).join(".")}]`]
        : []
    const section = [...header, ...scalarLines]
    return section.length > 0 && nested.length > 0
      ? [...section, "", ...nested]
      : [...section, ...nested]
  })
}

function renderCodexConfigToml(
  config: CodexIsolatedConfig,
): Effect.Effect<string, CodexEnvironmentError> {
  return Effect.gen(function* () {
    const record = jsonRecord(config)
    if (record === undefined)
      return yield* new CodexEnvironmentError({
        reason: "config_invalid",
        message: "Codex config must be a table.",
      })
    const entries = Object.entries(record)
    const topLevel = Object.fromEntries(
      entries.filter(([, value]) => jsonRecord(value) === undefined),
    )
    const tables = Object.fromEntries(
      entries.filter(([, value]) => jsonRecord(value) !== undefined),
    )
    const lines = [
      ...(yield* renderTomlTable(topLevel, [])),
      "",
      ...(yield* renderTomlTable(tables, [])),
    ]
    return `${lines.join("\n").trim()}\n`
  })
}

function codexPlaceholderAuthJson(lastRefresh: string): string {
  return `${JSON.stringify(
    {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        ...codexPlaceholderTokens,
        account_id: OUTER_MODEL_TRANSPORT_ACCOUNT_PLACEHOLDER,
      },
      last_refresh: lastRefresh,
    },
    null,
    2,
  )}\n`
}

export function codexIsolatedDirectories(
  pathApi: Path,
  folder: string,
): CodexIsolatedDirectories {
  return {
    home: pathApi.join(folder, "codex-home"),
    tmp: pathApi.join(folder, "codex-tmp"),
    codexHome: pathApi.join(folder, "codex"),
  }
}

export function codexIsolatedEnvironment(
  directories: CodexIsolatedDirectories,
  authMode: CodexAuthMode,
  tokenEndpointBaseUrl: string,
): CodexSpawnEnvironment {
  const base = {
    HOME: directories.home,
    TMPDIR: directories.tmp,
    [CODEX_HOME_ENVIRONMENT_NAME]: directories.codexHome,
    OUTER_PROCESS_TITLE: CODEX_PROCESS_TITLE,
  }
  if (authMode === "chatgpt")
    return {
      env: {
        ...base,
        [CODEX_REFRESH_TOKEN_URL_ENVIRONMENT_NAME]:
          codexRefreshTokenUrl(tokenEndpointBaseUrl),
      },
      placeholderSlots: {
        [CODEX_CONNECTORS_TOKEN_ENVIRONMENT_NAME]:
          OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
      },
    }
  return {
    env: base,
    placeholderSlots: {
      [CODEX_API_KEY_ENVIRONMENT_NAME]:
        OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
    },
  }
}

export function codexAmbientEnvironment(
  hostEnvironment: Readonly<Record<string, string | undefined>>,
): Effect.Effect<CodexSpawnEnvironment, CodexEnvironmentError> {
  const home = hostEnvironment.HOME?.trim()
  if (!home)
    return Effect.fail(
      new CodexEnvironmentError({
        reason: "home_unavailable",
        message:
          "Codex on this Mac needs the owner's home directory to find its own sign-in.",
      }),
    )
  const inherited = AMBIENT_ENVIRONMENT_NAMES.flatMap((name) => {
    const value = hostEnvironment[name]
    return value === undefined || value === "" ? [] : [[name, value] as const]
  })
  const codexHome = hostEnvironment[CODEX_HOME_ENVIRONMENT_NAME]?.trim()
  return Effect.succeed({
    env: {
      ...Object.fromEntries(inherited),
      ...(codexHome?.startsWith("/")
        ? { [CODEX_HOME_ENVIRONMENT_NAME]: codexHome }
        : {}),
      OUTER_PROCESS_TITLE: CODEX_PROCESS_TITLE,
    },
  })
}

export function prepareCodexIsolatedHome(
  directories: CodexIsolatedDirectories,
  config: CodexIsolatedConfig,
  authMode: CodexAuthMode,
  lastRefresh: string,
): Effect.Effect<void, CodexEnvironmentError, FileSystem | Path> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const pathApi = yield* Path
    const rendered = yield* renderCodexConfigToml(config)
    const authPath = pathApi.join(directories.codexHome, CODEX_AUTH_FILE_NAME)
    yield* Effect.gen(function* () {
      for (const directory of [
        directories.home,
        directories.tmp,
        directories.codexHome,
      ])
        yield* fileSystem.makeDirectory(directory, {
          recursive: true,
          mode: 0o700,
        })
      yield* fileSystem.writeFileString(
        pathApi.join(directories.codexHome, CODEX_CONFIG_FILE_NAME),
        rendered,
        { mode: 0o600 },
      )
      if (authMode === "chatgpt")
        yield* fileSystem.writeFileString(
          authPath,
          codexPlaceholderAuthJson(lastRefresh),
          { mode: 0o600 },
        )
      else yield* fileSystem.remove(authPath, { force: true })
    }).pipe(
      Effect.mapError(
        (cause) =>
          new CodexEnvironmentError({
            reason: "write_failed",
            message: "Outer could not prepare Codex's isolated home.",
            cause,
          }),
      ),
    )
  })
}

export function prepareCodexPlacesOnly(
  codexHome: string,
): Effect.Effect<void, CodexEnvironmentError, FileSystem | Path> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const pathApi = yield* Path
    yield* fileSystem.makeDirectory(codexHome, { recursive: true, mode: 0o700 })
    yield* fileSystem.writeFileString(
      pathApi.join(codexHome, CODEX_ENVIRONMENTS_FILE_NAME),
      CODEX_PLACES_ONLY_ENVIRONMENTS,
      { mode: 0o600 },
    )
  }).pipe(
    Effect.mapError(
      (cause) =>
        new CodexEnvironmentError({
          reason: "write_failed",
          message:
            "Outer could not tell Codex to act only in this Task's places.",
          cause,
        }),
    ),
  )
}
