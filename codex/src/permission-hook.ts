import { type CodexAppCall, isCodexAppHookTool } from "#codex/codex-apps"
import type { CodexPlace } from "#codex/codex-places"
import type { ExecutorPorts } from "@outer/processor/executor"
import { Cause, Effect, Option, Schema } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import {
  CODEX_APP_TOOL,
  CODEX_COMMAND_TOOL,
  CODEX_IMAGE_GENERATION_HOOK_TOOL,
  CODEX_IMAGE_GENERATION_TOOL,
  CODEX_PATCH_TOOL,
  CODEX_PERMISSION_MCP_SERVER,
  CODEX_SUBAGENT_HOOK_TOOLS,
  CODEX_SUBAGENT_TOOL,
  CODEX_TOOL_SEARCH_TOOL,
  type CodexPermissionServer,
} from "#codex/native-tools"
import * as Crypto from "@outer/utils/crypto"
import * as NodeCrypto from "@outer/utils/node-crypto"

const CODEX_PERMISSION_HOOK_MATCHER = "*"

const CODEX_THREAD_PERMISSIONS = {
  approval_policy: "on-request",
} as const

const HookInput = Schema.Struct({
  session_id: Schema.String,
  tool_name: Schema.String,
  tool_use_id: Schema.optional(Schema.String),
  tool_input: Schema.Record(Schema.String, Schema.Json),
})
const RpcRequest = Schema.Struct({
  id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.String,
  params: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
})
const ApprovalParams = Schema.Struct({
  itemId: Schema.String,
  kind: Schema.optional(Schema.String),
  command: Schema.optional(Schema.NullOr(Schema.String)),
})

const subagentHookTools: ReadonlySet<string> = new Set(
  CODEX_SUBAGENT_HOOK_TOOLS,
)

export type CodexHookDecisions = Map<string, "allow" | "deny">
export type CodexHookCommands = Map<string, string>

type CodexAppCalls = (hookToolName: string) => Effect.Effect<CodexAppCall>

type CodexHookPlaces = () =>
  | {
      readonly placeOf: (id: string | undefined) => CodexPlace | undefined
      readonly prefetch?: (place: CodexPlace, patch: string) => void
      readonly awaitingCheckout?: (
        place: CodexPlace,
        patch: string,
      ) => Promise<string | undefined>
      readonly shown?: (
        place: CodexPlace,
        toolCallId: string,
        patch: string,
      ) => void
    }
  | undefined

const PATCH_ENVIRONMENT_HEADER = "*** Environment ID:"
const PATCH_BEGIN = "*** Begin Patch"
const PATCH_END = "*** End Patch"
const PATCH_HEREDOC_OPENERS: ReadonlySet<string> = new Set([
  "<<EOF",
  "<<'EOF'",
  '<<"EOF"',
])

type PatchEnvironment =
  | { readonly kind: "named"; readonly id: string }
  | { readonly kind: "default" }
  | { readonly kind: "unreadable"; readonly reason: string }

function patchBody(lines: ReadonlyArray<string>) {
  const framed = (body: ReadonlyArray<string>) =>
    body[0]?.trim() === PATCH_BEGIN && body.at(-1)?.trim() === PATCH_END
  if (framed(lines)) return lines
  const inner = lines.slice(1, -1)
  return lines.length >= 4 &&
    PATCH_HEREDOC_OPENERS.has(lines[0] ?? "") &&
    (lines.at(-1) ?? "").endsWith("EOF") &&
    framed(inner)
    ? inner
    : undefined
}

function patchEnvironment(patch: Schema.Json | undefined): PatchEnvironment {
  if (!Schema.is(Schema.String)(patch))
    return { kind: "unreadable", reason: "the patch is not text" }
  const body = patchBody(
    patch
      .trim()
      .split("\n")
      .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line)),
  )
  if (body === undefined)
    return {
      kind: "unreadable",
      reason: `it does not start with ${PATCH_BEGIN} and end with ${PATCH_END}`,
    }
  let named: string | undefined
  for (const line of body.slice(1)) {
    const header = line.trim()
    if (!header.startsWith(PATCH_ENVIRONMENT_HEADER)) break
    if (named !== undefined)
      return { kind: "unreadable", reason: "it names its place twice" }
    named = header.slice(PATCH_ENVIRONMENT_HEADER.length).trim()
    if (named.length === 0)
      return { kind: "unreadable", reason: "its place header is empty" }
  }
  return named === undefined
    ? { kind: "default" }
    : { kind: "named", id: named }
}

const hookTransportTimeoutSeconds = 3_600
const HOOK_ANSWER_MARGIN_SECONDS = 5
const HOOK_ANSWER_WITHIN_MS =
  (hookTransportTimeoutSeconds - HOOK_ANSWER_MARGIN_SECONDS) * 1000

function hookOutput(
  allowed: boolean,
  reason: string,
  updatedInput?: Readonly<Record<string, Schema.Json>>,
) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: allowed ? "allow" : "deny",
      permissionDecisionReason: reason,
      ...(updatedInput === undefined ? {} : { updatedInput }),
    },
  }
}

function changedToolInput(
  toolName: string,
  given: Readonly<Record<string, Schema.Json>>,
  changed: Readonly<Record<string, Schema.Json>> | undefined,
) {
  if (changed === undefined) return undefined
  if (toolName === "Bash") return { ...given, ...changed }
  if (toolName === "apply_patch" && Schema.is(Schema.String)(changed.patch))
    return { ...given, command: changed.patch }
  return undefined
}

export function authorizeCodexHook(
  ports: Pick<ExecutorPorts, "authorizeNativeTool">,
  input: unknown,
  decisions: CodexHookDecisions,
  commands: CodexHookCommands,
  outerTools: ReadonlySet<string>,
  thread: () => string | undefined,
  places: CodexHookPlaces,
  appCalls?: CodexAppCalls,
) {
  return Effect.gen(function* () {
    const decoded = Schema.decodeUnknownOption(HookInput)(input)
    if (Option.isNone(decoded))
      return hookOutput(false, "The permission check could not read the call.")
    const call = decoded.value
    if (call.session_id !== thread())
      return hookOutput(
        false,
        "This permission check belongs to another Codex thread, so it is refused.",
      )
    if (outerTools.has(call.tool_name))
      return hookOutput(true, "Outer's own tool runs under its own checks.")
    if (call.tool_name === CODEX_TOOL_SEARCH_TOOL)
      return hookOutput(
        true,
        "Codex's tool search reads only the declarations of this Task's own tools.",
      )
    const placed = places()
    if (placed !== undefined && call.tool_name === "Bash") {
      if (call.tool_use_id !== undefined)
        decisions.set(call.tool_use_id, "allow")
      return hookOutput(
        true,
        "Outer checks this command by the rules of the place it runs in, as it starts there.",
      )
    }
    const patchHeader =
      placed !== undefined && call.tool_name === "apply_patch"
        ? patchEnvironment(call.tool_input.command)
        : undefined
    if (patchHeader?.kind === "unreadable")
      return hookOutput(
        false,
        `Outer could not tell which place this patch is for, because ${patchHeader.reason}, so it did not run.`,
      )
    const patchPlace =
      placed !== undefined && patchHeader !== undefined
        ? placed.placeOf(
            patchHeader.kind === "named" ? patchHeader.id : undefined,
          )
        : undefined
    if (patchHeader !== undefined && patchPlace === undefined)
      return hookOutput(
        false,
        `This patch names a place this Task does not have: ${patchHeader.kind === "named" ? patchHeader.id : "none"}.`,
      )
    if (
      patchPlace !== undefined &&
      Schema.is(Schema.String)(call.tool_input.command)
    ) {
      const patch = call.tool_input.command
      const awaiting = yield* Effect.promise(
        () =>
          placed?.awaitingCheckout?.(patchPlace, patch) ??
          Promise.resolve(undefined),
      )
      if (awaiting !== undefined)
        return hookOutput(false, awaiting.replace(/\.$/u, ""))
      placed?.prefetch?.(patchPlace, patch)
    }
    const inPlace =
      patchPlace !== undefined ? { placeId: patchPlace.place.placeId } : {}
    const app = isCodexAppHookTool(call.tool_name)
      ? yield* appCalls?.(call.tool_name) ?? Effect.succeed(undefined)
      : undefined
    const native = app
      ? {
          toolName: CODEX_APP_TOOL,
          arguments: {
            ...(app.app === undefined ? {} : { app: app.app }),
            tool: app.tool,
            arguments: call.tool_input,
          },
          ...(app.annotations === undefined
            ? {}
            : { annotations: app.annotations }),
        }
      : call.tool_name === "Bash"
        ? {
            toolName: CODEX_COMMAND_TOOL,
            arguments: call.tool_input,
            runsChangedInput: true as const,
          }
        : call.tool_name === "apply_patch"
          ? {
              toolName: CODEX_PATCH_TOOL,
              arguments: { patch: call.tool_input.command },
              runsChangedInput: true as const,
              ...inPlace,
            }
          : subagentHookTools.has(call.tool_name)
            ? { toolName: CODEX_SUBAGENT_TOOL, arguments: call.tool_input }
            : call.tool_name === CODEX_IMAGE_GENERATION_HOOK_TOOL
              ? {
                  toolName: CODEX_IMAGE_GENERATION_TOOL,
                  arguments: call.tool_input,
                }
              : { toolName: call.tool_name, arguments: call.tool_input }
    const decision = yield* Effect.tryPromise(() =>
      ports.authorizeNativeTool(
        call.tool_use_id === undefined
          ? { ...native, answerWithinMs: HOOK_ANSWER_WITHIN_MS }
          : {
              ...native,
              toolCallId: call.tool_use_id,
              answerWithinMs: HOOK_ANSWER_WITHIN_MS,
            },
      ),
    ).pipe(Effect.option, Effect.map(Option.getOrUndefined))
    const allowed = decision?.decision === "allow"
    if (call.tool_use_id !== undefined)
      decisions.set(call.tool_use_id, allowed ? "allow" : "deny")
    if (
      allowed &&
      patchPlace !== undefined &&
      call.tool_use_id !== undefined &&
      Schema.is(Schema.String)(call.tool_input.command)
    )
      placed?.shown?.(patchPlace, call.tool_use_id, call.tool_input.command)
    const command = call.tool_input.command
    if (
      call.tool_use_id !== undefined &&
      call.tool_name === "Bash" &&
      decision?.decision === "allow" &&
      decision.changedArguments !== undefined &&
      Schema.is(Schema.String)(command)
    )
      commands.set(call.tool_use_id, command)
    return hookOutput(
      allowed,
      decision === undefined
        ? "Place authorization is unavailable."
        : decision.decision === "deny"
          ? decision.message
          : "The place approved this action.",
      decision?.decision === "allow"
        ? changedToolInput(
            call.tool_name,
            call.tool_input,
            decision.changedArguments,
          )
        : undefined,
    )
  })
}

export function codexApprovalDecision(input: {
  readonly ports: Pick<ExecutorPorts, "authorizeNativeTool">
  readonly decisions: CodexHookDecisions
  readonly method: string
  readonly params: unknown
}) {
  return Effect.gen(function* () {
    const params = Schema.decodeUnknownOption(ApprovalParams)(input.params)
    if (Option.isNone(params)) return { decision: "decline" as const }
    const cached = input.decisions.get(params.value.itemId)
    input.decisions.delete(params.value.itemId)
    if (cached !== undefined)
      return cached === "allow"
        ? { decision: "accept" as const }
        : { decision: "decline" as const }
    const command = params.value.command
    if (
      input.method !== "item/commandExecution/requestApproval" ||
      (params.value.kind !== undefined && params.value.kind !== "command") ||
      command === undefined ||
      command === null
    )
      return { decision: "decline" as const }
    const decision = yield* Effect.tryPromise(() =>
      input.ports.authorizeNativeTool({
        toolName: "command_execution",
        arguments: { command },
      }),
    ).pipe(Effect.option)
    return Option.isSome(decision) && decision.value.decision === "allow"
      ? { decision: "accept" as const }
      : { decision: "decline" as const }
  })
}

export function codexPermissionHookArgs(url: string) {
  return [
    "-c",
    "features.hooks=true",
    "-c",
    `mcp_servers.${CODEX_PERMISSION_MCP_SERVER}.url=${JSON.stringify(url)}`,
    "-c",
    `mcp_servers.${CODEX_PERMISSION_MCP_SERVER}.tool_timeout_sec=${hookTransportTimeoutSeconds}`,
    "-c",
    `hooks.PreToolUse=[{matcher=${JSON.stringify(CODEX_PERMISSION_HOOK_MATCHER)},hooks=[{type="mcp_tool",server="${CODEX_PERMISSION_MCP_SERVER}",tool="authorize",timeout=${hookTransportTimeoutSeconds},input={session_id="\${session_id}",tool_name="\${tool_name}",tool_use_id="\${tool_use_id}",tool_input="\${tool_input}"}}]}]`,
  ]
}

export function startCodexPermissionHook(
  ports: Pick<ExecutorPorts, "authorizeNativeTool" | "serveLocalHttp">,
  decisions: CodexHookDecisions,
  commands: CodexHookCommands,
  outerTools: ReadonlySet<string>,
  thread: () => string | undefined,
  places: CodexHookPlaces,
  appCalls?: CodexAppCalls,
) {
  return Effect.gen(function* () {
    const token = yield* Effect.gen(function* () {
      return yield* (yield* Crypto.Crypto).randomUUIDv4
    }).pipe(Effect.provide(NodeCrypto.layer))
    const route = `/permissions/${token}` as const
    const routes = HttpRouter.add("POST", route, (request) =>
      Effect.gen(function* () {
        const rpc = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(RpcRequest)),
        )
        if (rpc.id === undefined)
          return HttpServerResponse.empty({ status: 202 })
        let result: Schema.Json
        if (rpc.method === "initialize")
          result = {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "outer-place-permissions", version: "1" },
          }
        else if (rpc.method === "ping") result = {}
        else if (rpc.method === "tools/list")
          result = {
            tools: [
              {
                name: "authorize",
                description:
                  "Check the current place permission for a native action.",
                inputSchema: {
                  type: "object",
                  properties: {
                    session_id: { type: "string" },
                    tool_name: { type: "string" },
                    tool_use_id: { type: "string" },
                    tool_input: { type: "object" },
                  },
                  required: ["session_id", "tool_name", "tool_input"],
                  additionalProperties: false,
                },
                _meta: { ui: { visibility: ["app"] } },
              },
            ],
          }
        else if (
          rpc.method === "tools/call" &&
          rpc.params?.name === "authorize"
        ) {
          const decision = yield* authorizeCodexHook(
            ports,
            rpc.params.arguments,
            decisions,
            commands,
            outerTools,
            thread,
            places,
            appCalls,
          ).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.succeed(
                    hookOutput(false, "The permission check could not finish."),
                  ),
            ),
          )
          result = {
            content: [{ type: "text", text: JSON.stringify(decision) }],
          }
        } else
          return HttpServerResponse.jsonUnsafe({
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32601, message: "Unknown permission method." },
          })
        return HttpServerResponse.jsonUnsafe({
          jsonrpc: "2.0",
          id: rpc.id,
          result,
        })
      }).pipe(
        Effect.catch(() =>
          Effect.succeed(HttpServerResponse.empty({ status: 400 })),
        ),
      ),
    )
    const web = HttpRouter.toWebHandler(routes, { disableLogger: true })
    const endpoint = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => ports.serveLocalHttp((request) => web.handler(request)),
        catch: (cause) =>
          new Error(
            "Codex permission hooks could not open their local address.",
            {
              cause,
            },
          ),
      }),
      (served) =>
        Effect.promise(() =>
          served.close().then(web.dispose, web.dispose),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Codex's permission hook address did not close.",
              { cause },
            ),
          ),
        ),
    )
    return {
      url: `${endpoint.baseUrl}${route}`,
      tool_timeout_sec: hookTransportTimeoutSeconds,
    } satisfies CodexPermissionServer
  })
}

const HookListing = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      hooks: Schema.Array(
        Schema.Struct({
          key: Schema.String,
          eventName: Schema.String,
          handlerType: Schema.String,
          server: Schema.optional(Schema.String),
          tool: Schema.optional(Schema.String),
          currentHash: Schema.String,
          enabled: Schema.Boolean,
        }),
      ),
    }),
  ),
})

export function codexPermissionHookTrust(
  value: Schema.Schema.Type<typeof Schema.Unknown>,
) {
  return Effect.gen(function* () {
    const listing = yield* Schema.decodeUnknownEffect(HookListing)(value)
    const hooks = listing.data
      .flatMap((entry) => entry.hooks)
      .filter(
        (hook) =>
          hook.eventName === "preToolUse" &&
          hook.handlerType === "mcpTool" &&
          hook.server === CODEX_PERMISSION_MCP_SERVER &&
          hook.tool === "authorize",
      )
    if (hooks.length === 0)
      return yield* Effect.fail(
        new Error("Codex did not load the place permission hook."),
      )
    return {
      ...CODEX_THREAD_PERMISSIONS,
      "features.hooks": true,
      "hooks.state": Object.fromEntries(
        hooks.map((hook) => [
          hook.key,
          { enabled: true, trusted_hash: hook.currentHash },
        ]),
      ),
    }
  })
}
