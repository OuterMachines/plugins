import { OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER } from "@outer/processor/model-transport"
import { claudeHarnessEgressRoutes } from "#outer-plugin-claude/harness-egress"
import { ExecutorRefusal } from "@outer/processor/executor"
import {
  type ProcessorHarnessEgressRoute,
  type ProcessorHarnessPlaceholderSlots,
} from "@outer/processor/harness-runtime"
import type {
  EffortLevel,
  PermissionMode,
} from "@anthropic-ai/claude-agent-sdk/core"
import type { HarnessApproval } from "@outer/gate/contracts/space-place-permission"
import { Effect } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"

export const CLAUDE_PROCESSOR_ID = "claude"
export const CLAUDE_PERMISSION_MODE = "default" satisfies PermissionMode

function claudePermissionMode(input: {
  readonly approval: HarnessApproval
  readonly runningAsRoot: boolean
}): PermissionMode {
  if (input.approval.choice === "approve_for_me") return "auto"
  if (input.approval.choice === "full_access" && !input.runningAsRoot)
    return "bypassPermissions"
  return "acceptEdits"
}

export function claudeDecidesPermissions(approval: HarnessApproval) {
  return (
    approval.choice === "approve_for_me" ||
    approval.sandbox === "workspace_write"
  )
}

export type ClaudeLaunch = {
  readonly permissionMode: PermissionMode
}

export function claudeLaunch(input: {
  readonly approval: HarnessApproval
  readonly runningAsRoot: boolean
}): ClaudeLaunch {
  return { permissionMode: claudePermissionMode(input) }
}

export function claudeSpareLaunch(runningAsRoot: boolean): ClaudeLaunch {
  return {
    permissionMode: runningAsRoot ? "acceptEdits" : "bypassPermissions",
  }
}

export function claudeRelaunches(launched: ClaudeLaunch, wanted: ClaudeLaunch) {
  return (
    wanted.permissionMode === "bypassPermissions" &&
    launched.permissionMode !== "bypassPermissions"
  )
}

export const CLAUDE_EFFORT_LEVELS: ReadonlyArray<EffortLevel> = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]

export function claudeEffort(value: string) {
  return CLAUDE_EFFORT_LEVELS.find((level) => level === value)
}

export const CLAUDE_STAND_IN_ENVIRONMENT = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "16384",
} as const

export const CLAUDE_RUNTIME_PACK_CHILD_ENVIRONMENT = {
  homeIsolation: {
    names: ["CLAUDE_CONFIG_DIR"],
    privateDirectories: [".claude"],
  },
  credentialPlaceholders: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ],
  names: [
    "ANTHROPIC_BASE_URL",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
    "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    "CLAUDE_CODE_QUESTION_PREVIEW_FORMAT",
    "CLAUDE_CODE_TMPDIR",
    "CLAUDE_CONFIG_DIR",
    "IS_SANDBOX",
  ],
  fixed: {
    CLAUDE_AGENT_SDK_CLIENT_APP: "outer/claude-provider",
    CLAUDE_CODE_AUTO_MODE_SERVER: "0",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
    DISABLE_AUTOUPDATER: "1",
  },
} as const

const claudeChildEnvironmentNames: ReadonlySet<string> = new Set([
  "HOME",
  "TMPDIR",
  ...CLAUDE_RUNTIME_PACK_CHILD_ENVIRONMENT.names,
])

type ClaudeCredentialSlot = "CLAUDE_CODE_OAUTH_TOKEN" | "ANTHROPIC_API_KEY"

type ClaudeCredentialRoute = {
  readonly routeId: string
  readonly slot: ClaudeCredentialSlot
}

export function claudeCredentialRoute(
  route: ProcessorHarnessEgressRoute | undefined,
): Effect.Effect<ClaudeCredentialRoute, ExecutorRefusal> {
  const declared =
    route?.accessProviderId === CLAUDE_PROCESSOR_ID
      ? claudeHarnessEgressRoutes.find(
          (candidate) => candidate.routeId === route.routeId,
        )
      : undefined
  if (!declared)
    return Effect.fail(
      new ExecutorRefusal({
        code: "claude_credential_missing",
        message:
          "Claude has no credential for this Attempt. Connect Claude with a `claude setup-token` token or an Anthropic API key, then retry.",
      }),
    )
  const credentialKinds: ReadonlyArray<string> = declared.credentialKinds
  return Effect.succeed({
    routeId: declared.routeId,
    slot: credentialKinds.includes("oauth")
      ? "CLAUDE_CODE_OAUTH_TOKEN"
      : "ANTHROPIC_API_KEY",
  })
}

export type ClaudeCodeDirectories = {
  readonly home: string
  readonly tmp: string
  readonly config: string
}

export function claudeCodeDirectories(processorDir: string) {
  return Effect.gen(function* () {
    const path = yield* Path
    const root = path.resolve(processorDir)
    return {
      home: path.join(root, "home"),
      tmp: path.join(root, "tmp"),
      config: path.join(root, "claude"),
    } satisfies ClaudeCodeDirectories
  })
}

export function ensureClaudeCodeDirectories(
  directories: ClaudeCodeDirectories,
) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    yield* Effect.forEach(
      [directories.home, directories.tmp, directories.config],
      (directory) => fileSystem.makeDirectory(directory, { recursive: true }),
      { discard: true },
    )
  })
}

type ClaudeCodeEnvironment = {
  readonly env: Readonly<Record<string, string>>
  readonly placeholderSlots: ProcessorHarnessPlaceholderSlots
}

export function claudeCodeEnvironment(input: {
  readonly directories: ClaudeCodeDirectories
  readonly modelBaseUrl: string
  readonly credentialSlot: ClaudeCredentialSlot
  readonly runningAsRoot: boolean
}): ClaudeCodeEnvironment {
  const env = {
    HOME: input.directories.home,
    TMPDIR: input.directories.tmp,
    CLAUDE_CODE_TMPDIR: input.directories.tmp,
    CLAUDE_CONFIG_DIR: input.directories.config,
    ANTHROPIC_BASE_URL: input.modelBaseUrl,
  }
  const placeholderSlots: ProcessorHarnessPlaceholderSlots =
    input.credentialSlot === "CLAUDE_CODE_OAUTH_TOKEN"
      ? {
          CLAUDE_CODE_OAUTH_TOKEN: OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
        }
      : {
          ANTHROPIC_API_KEY: OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
        }
  return {
    env: input.runningAsRoot ? { ...env, IS_SANDBOX: "1" } : env,
    placeholderSlots,
  }
}

export function claudeRuntimePackChildEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" &&
        claudeChildEnvironmentNames.has(entry[0]),
    ),
  )
}
