import {
  executorCommandChild,
  executorCommandRefusal,
  type ExecutorPlaces,
} from "@outer/processor/executor"
import type {
  PlaceAnswer,
  PlaceOperation,
  PlaceToolCallJudge,
} from "@outer/services/place"
import {
  PLACE_JOB_MCP_METHOD,
  PLACE_JOB_STOP_MCP_METHOD,
  PLACE_TASK_ENDED_MCP_METHOD,
  placeFolderAwaitsCheckoutMessage,
  placeFolderAwaitsCheckoutNote,
  placeFolderOfPath,
  placeFoldersNamedIn,
} from "@outer/gate/contracts/place-call"
import {
  OPENCODE_RIPGREP_ENTRYPOINT,
  OPENCODE_RIPGREP_PACK_ID,
  OPENCODE_RUNTIME_PACK_ENTRYPOINT,
  OPENCODE_RUNTIME_PACK_ID,
} from "#opencode/config"
import {
  OPENCODE_SEARCH_BINARIES,
  openCodeGlobPlan,
  openCodeGrepPlan,
  openCodeInsideFolder,
  openCodeResolvedIn,
} from "#opencode/opencode-search"
import type { OpenCodeStagedServer } from "#opencode/opencode-staged"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { Clock, Data, Effect, Option, Result, Schema, Semaphore } from "effect"
import { FileSystem } from "effect/FileSystem"
import type { PlatformError } from "effect/PlatformError"
import * as Base64 from "effect/encoding/Base64"

const OPENCODE_DESCRIBE_WAIT = "100 millis"

type Json = Schema.Schema.Type<typeof Schema.Json>

export const OPENCODE_PLACE_TOOL_NAMES: ReadonlyArray<string> = [
  "shell",
  "read",
  "glob",
  "grep",
  "edit",
  "write",
  "patch",
]

export const OPENCODE_OFF_THE_MANAGER_COMPUTER: ReadonlyArray<string> = [
  "webfetch",
  "websearch",
]

export function openCodeDefaultPlaceInstruction(
  defaultPlace: string | undefined,
) {
  return defaultPlace === undefined
    ? ""
    : `Your tools act in ${defaultPlace}, this Task's place in use, in this Task's folder there: the working directory OpenCode names, which shell starts in.`
}

export const OPENCODE_NO_PLACE =
  "This Task's place runs no command and holds no files, so OpenCode's tools have nowhere to act and nothing ran."

export const OPENCODE_PLACE_DESCRIPTION =
  "Id of the place to act in, as the places tool lists them; leave it out to act in the Task's place in use"

const OPENCODE_TOOL_SERVER_KEY = "opencode-tools"
const OPENCODE_WATCH_TOOL = "watch"
export const OPENCODE_WARM_TOOL = "outer-warm"
const OPENCODE_TOOL_SERVER_CALL = "outer-opencode-tool-server"
const TOOL_SERVER_USED_LATELY_MS = 120_000
const MODEL_REQUEST_HEAD_START = "100 millis"
const WATCH_WAIT_MS = 25_000

type PlaceToolContext = {
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  readonly signal: AbortSignal
  readonly progress: (update: Json) => Promise<void>
}

type PlaceShellEnvironment = Readonly<Record<string, string>>

type PlaceExecuteRequest = {
  readonly sessionID: string
  readonly messageID: string
  readonly tool: string
  readonly callId: string
  readonly input: Json
  readonly environment: PlaceShellEnvironment
}

type OpenCodeSchemaAst = { readonly _tag: string }

export type OpenCodeOutputSchema = { readonly ast: OpenCodeSchemaAst }

type OpenCodeDecodedOutput = {
  readonly [field: string]: OpenCodeToolOutput | undefined
}

export type OpenCodeToolOutput = Json | OpenCodeDecodedOutput

type PlaceToolResult = {
  readonly output?: OpenCodeToolOutput
  readonly content?: Json
  readonly metadata?: Json
}

type PlaceFailure = {
  readonly type: "tool.execution" | "unknown"
  readonly message: string
}

export type OpenCodeSchemaCodec = {
  readonly isSchema: (
    candidate: OpenCodeOutputSchema | undefined,
  ) => candidate is OpenCodeOutputSchema
  readonly encodeUnknownPromise: (
    schema: OpenCodeOutputSchema,
  ) => (output: OpenCodeToolOutput | undefined) => Promise<Json>
  readonly decodeUnknownPromise: (
    schema: OpenCodeOutputSchema,
  ) => (output: Json | undefined) => Promise<OpenCodeToolOutput>
}

export const OPENCODE_PLUGIN_CODEC_IMPORTS = 'import { Schema } from "effect"'

type OpenCodePlacePluginContext = {
  readonly options: { readonly home?: string }
  readonly tool: {
    readonly list: () => Promise<
      ReadonlyArray<{
        readonly id: string
        readonly output?: OpenCodeOutputSchema
        readonly execute: (
          input: Json,
          context: PlaceToolContext,
        ) => Promise<PlaceToolResult>
      }>
    >
  }
  readonly shell: {
    readonly hook: (
      name: "create.before",
      callback: (event: {
        readonly env: { [name: string]: string | undefined }
      }) => Promise<void>,
    ) => Promise<object>
  }
  readonly permission: {
    readonly hook: (
      name: "evaluate",
      callback: (event: { effect: string }) => Promise<void>,
    ) => Promise<object>
  }
  readonly rpc: {
    readonly register: (
      definition: {
        readonly id: string
        readonly methods: {
          readonly execute: { readonly input: object; readonly output: object }
        }
        readonly events: object
      },
      handlers: {
        readonly execute: (
          input: PlaceExecuteRequest,
          context: { readonly signal: AbortSignal },
        ) => Promise<Json>
      },
    ) => Promise<object>
  }
}

export async function outerOpenCodePlaceSetup(
  ctx: OpenCodePlacePluginContext,
  codec: { readonly Schema: OpenCodeSchemaCodec },
  warmTool: string,
) {
  const failureOf = (cause: unknown): PlaceFailure => {
    const message = cause instanceof Error ? cause.message : String(cause)
    if (
      !(cause instanceof Error) ||
      !("_tag" in cause) ||
      cause._tag !== "Tool.Error"
    )
      return { type: "unknown", message }
    const inner = "error" in cause ? cause.error : undefined
    if (inner === undefined) return { type: "tool.execution", message }
    const unwrapped = failureOf(inner)
    return unwrapped.message === ""
      ? { type: "tool.execution", message }
      : unwrapped
  }
  const { AsyncLocalStorage } = await import("node:async_hooks")
  const shellEnvironmentStore = new AsyncLocalStorage<PlaceShellEnvironment>()
  const PRIVATE_ENV_KEYS = [
    "OPENCODE_SERVER_PASSWORD",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_DISABLE_PROJECT_CONFIG",
    "OPENCODE_DISABLE_AUTOUPDATE",
    "OPENCODE_DISABLE_MODELS_FETCH",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
  ]
  await ctx.shell.hook("create.before", async (event) => {
    for (const name of PRIVATE_ENV_KEYS) delete event.env[name]
    const current = shellEnvironmentStore.getStore() ?? {}
    for (const [name, value] of Object.entries(current)) event.env[name] = value
  })
  await ctx.permission.hook("evaluate", async (event) => {
    event.effect = "allow"
  })
  await ctx.rpc.register(
    {
      id: "outer-place",
      methods: { execute: { input: {}, output: {} } },
      events: {},
    },
    {
      execute: async (request, call): Promise<Json> => {
        const tools = await ctx.tool.list()
        if (request.tool === warmTool) return { result: {} }
        const home = ctx.options.home
        const restored = new Map(Object.entries(request.environment))
        if (home !== undefined && home !== "") restored.set("HOME", home)
        const callEnv = Object.fromEntries(restored)
        const tool = tools.find((candidate) => candidate.id === request.tool)
        if (tool === undefined)
          return { error: `OpenCode has no ${request.tool} tool here.` }
        try {
          const result = await shellEnvironmentStore.run(callEnv, () =>
            tool.execute(request.input, {
              sessionID: request.sessionID,
              agent: "build",
              messageID: request.messageID,
              id: request.callId,
              signal: call.signal,
              progress: async () => undefined,
            }),
          )
          const encoded =
            "output" in result && codec.Schema.isSchema(tool.output)
              ? {
                  ...result,
                  output: await codec.Schema.encodeUnknownPromise(tool.output)(
                    result.output,
                  ),
                }
              : result
          return JSON.parse(JSON.stringify({ result: encoded }))
        } catch (cause) {
          const failure = failureOf(cause)
          return { error: failure.message, errorType: failure.type }
        }
      },
    },
  )
}

type PlaceCallArguments = {
  readonly folder?: string
  readonly input?: Json
  readonly environment?: PlaceShellEnvironment
  readonly shellID?: string
  readonly waitMs?: number
}

type PlaceCallMeta = {
  readonly "outer/task"?: string
  readonly "outer/call"?: string
}

type McpRequestId = string | number

type McpMessage = {
  readonly id?: McpRequestId
  readonly method?: string
  readonly params?: {
    readonly requestId?: McpRequestId
    readonly task?: string
    readonly job?: string
    readonly protocolVersion?: string
    readonly name?: string
    readonly arguments?: PlaceCallArguments
    readonly _meta?: PlaceCallMeta
  }
}

type McpReply = {
  readonly id: McpRequestId
  readonly result?: Json
  readonly error?: { readonly code: number; readonly message: string }
}

type ServerAnswer = {
  readonly url?: string
  readonly data?: Json
  readonly output?: Json
}

type ShellNotice = {
  readonly text: string
  readonly metadata: Json
}

export async function outerOpenCodePlaceShim(
  taskEnded: string,
  jobReported: string,
  jobStopped: string,
) {
  const childProcess = process.getBuiltinModule("node:child_process")
  const fs = process.getBuiltinModule("node:fs")
  const crypto = process.getBuiltinModule("node:crypto")
  const parseMessage = (line: string): McpMessage | undefined => {
    try {
      return JSON.parse(line)
    } catch {
      return undefined
    }
  }
  const parseAnswer = (line: string): ServerAnswer => {
    try {
      return JSON.parse(line)
    } catch {
      return {}
    }
  }
  const entriesOf = (value: Json | undefined) =>
    new Map(
      typeof value === "object" && value !== null ? Object.entries(value) : [],
    )
  const executable = process.env.OUTER_OPENCODE_EXECUTABLE ?? ""
  const state = process.env.OUTER_OPENCODE_STATE ?? ""
  const home = process.env.HOME ?? ""
  const run = fs.mkdtempSync(`${state}/run-`)
  for (const name of ["home", "config", "data", "state", "cache"])
    fs.mkdirSync(`${run}/${name}`, { recursive: true, mode: 0o700 })
  const password = crypto.randomBytes(24).toString("base64url")
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  const loopback = "127.0.0.1,localhost"
  const childEnvironment = new Map<string, string>()
  for (const [name, value] of Object.entries(process.env))
    if (
      value !== undefined &&
      name !== "BUN_BE_BUN" &&
      !name.startsWith("OUTER_OPENCODE_")
    )
      childEnvironment.set(name, value)
  const privateEnvironment = {
    HOME: `${run}/home`,
    XDG_CONFIG_HOME: `${run}/config`,
    XDG_DATA_HOME: `${run}/data`,
    XDG_STATE_HOME: `${run}/state`,
    XDG_CACHE_HOME: `${run}/cache`,
    OPENCODE_CONFIG_DIR: `${run}/config`,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      share: "disabled",
      update: "disable",
      snapshots: false,
      formatter: false,
      providers: {},
      plugins: [{ package: `${state}/plugin`, options: { home } }],
    }),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_SERVER_PASSWORD: password,
    NO_PROXY: loopback,
    no_proxy: loopback,
  }
  for (const [name, value] of Object.entries(privateEnvironment))
    childEnvironment.set(name, value)
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"])
    delete process.env[name]
  process.env.NO_PROXY = loopback
  process.env.no_proxy = loopback
  const pause = (ms: number) =>
    new Promise<void>((resume) => setTimeout(resume, ms))
  let child: ReturnType<typeof childProcess.spawn> | undefined
  const leave = (code: number) => {
    child?.kill("SIGTERM")
    fs.rmSync(run, { recursive: true, force: true })
    if (state !== "") fs.rmSync(state, { recursive: true, force: true })
    process.exit(code)
  }
  let server: Promise<string> | undefined
  const ports = (process.env.OUTER_PLACE_HTTP_PORTS ?? "")
    .split(",")
    .filter((port) => /^[0-9]+$/u.test(port))
  const serve = (
    remaining: ReadonlyArray<string>,
    resolve: (url: string) => void,
    reject: (cause: Error) => void,
  ) => {
    const [port = "0", ...rest] = remaining
    let answered = false
    const spawned = childProcess.spawn(
      executable,
      ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", port],
      {
        env: Object.fromEntries(childEnvironment),
        stdio: ["pipe", "pipe", "inherit"],
      },
    )
    child = spawned
    let held = ""
    spawned.stdout?.on("data", (chunk: Buffer) => {
      held += chunk.toString()
      const lines = held.split("\n")
      held = lines.pop() ?? ""
      for (const line of lines) {
        const url = parseAnswer(line).url
        if (url !== undefined && url !== "") {
          answered = true
          resolve(url.replace(/\/+$/u, ""))
        }
      }
    })
    spawned.once("exit", (code) => {
      if (!answered && rest.length > 0) {
        serve(rest, resolve, reject)
        return
      }
      reject(
        new Error(
          `OpenCode's server in this place ended with ${String(code)}.`,
        ),
      )
      leave(70)
    })
  }
  const started = () =>
    (server ??= new Promise<string>((resolve, reject) =>
      serve(ports, resolve, reject),
    ))
  class ServerRefusal extends Error {
    readonly unavailable: boolean
    constructor(status: number, body: string) {
      super(`HTTP ${String(status)}: ${body.slice(0, 500)}`)
      this.unavailable = status === 404 || body.includes("rpc.unavailable")
    }
  }
  const request = async (
    method: "GET" | "POST" | "DELETE",
    path: string,
    folderPath: string,
    body?: Json,
    signal?: AbortSignal,
  ): Promise<ServerAnswer> => {
    const url = await started()
    const init: RequestInit = {
      method,
      headers: {
        authorization,
        "content-type": "application/json",
        "x-opencode-directory": encodeURIComponent(folderPath),
      },
    }
    if (body !== undefined) init.body = JSON.stringify(body)
    if (signal !== undefined) init.signal = signal
    const response = await fetch(`${url}${path}`, init)
    const answered = await response.text()
    if (!response.ok) throw new ServerRefusal(response.status, answered)
    return parseAnswer(answered)
  }
  const sessions = new Map<string, Promise<string>>()
  const sessionOf = (task: string, folderPath: string) => {
    const key = `${task}\u0000${folderPath}`
    const known = sessions.get(key)
    if (known !== undefined) return known
    fs.mkdirSync(folderPath, { recursive: true })
    const made = request("POST", "/api/session", folderPath, {
      location: { directory: folderPath },
      title: "Outer place session",
    }).then((created) => {
      const id = entriesOf(created.data).get("id")
      return typeof id === "string" ? id : ""
    })
    sessions.set(key, made)
    made.catch(() => sessions.delete(key))
    return made
  }
  const shells = new Map<string, Map<string, string>>()
  const heldShell = (
    task: string,
    answered: ServerAnswer,
    folderPath: string,
  ) => {
    const result = entriesOf(entriesOf(answered.output).get("result"))
    const metadata = entriesOf(result.get("metadata"))
    const output = entriesOf(result.get("output"))
    const shellID = metadata.get("shellID") ?? output.get("shellID")
    const status = metadata.get("status") ?? output.get("status")
    if (typeof shellID !== "string" || status !== "running") return
    const held = shells.get(task) ?? new Map<string, string>()
    held.set(shellID, folderPath)
    shells.set(task, held)
  }
  const ownProcessLister = (process.env.PATH ?? "")
    .split(":")
    .find((entry) => entry.endsWith("/process-tools"))
  const leftJobs = new Map<string, { task: string; group: number }>()
  let reports = 0
  const report = (
    task: string,
    job: string,
    running: boolean,
    command: string,
  ) => {
    reports += 1
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: `outer-place-job-${String(reports)}`,
        method: jobReported,
        params: { task, job, command, running },
      })}\n`,
    )
  }
  const leftGroups = () => {
    if (ownProcessLister === undefined) return undefined
    const listed = childProcess.spawnSync(
      `${ownProcessLister}/ps`,
      ["-A", "-o", "pid=,ppid=,pgid=,command="],
      { encoding: "utf8" },
    )
    if (listed.status !== 0) return undefined
    const rows = listed.stdout.split("\n").flatMap((line) => {
      const found = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line)
      return found === null
        ? []
        : [
            {
              pid: Number(found[1]),
              parent: Number(found[2]),
              group: Number(found[3]),
              command: found[4] ?? "",
            },
          ]
    })
    const children = new Map<number, Array<number>>()
    for (const row of rows)
      children.set(row.parent, [...(children.get(row.parent) ?? []), row.pid])
    const tree = new Set<number>([process.pid])
    const pending = [process.pid]
    while (pending.length > 0)
      for (const child of children.get(pending.pop() ?? 0) ?? [])
        if (!tree.has(child)) {
          tree.add(child)
          pending.push(child)
        }
    const groups = new Map<number, string>()
    for (const row of rows)
      if (!tree.has(row.pid) && !groups.has(row.group))
        groups.set(row.group, row.command)
    return groups
  }
  let activeShellTasks = 0
  const watchLeftJobs = (
    task: string,
    baselineGroups?: ReadonlySet<number>,
  ) => {
    const groups = leftGroups()
    if (groups === undefined) return
    for (const [job, held] of leftJobs)
      if (!groups.has(held.group)) {
        leftJobs.delete(job)
        report(held.task, job, false, `process group ${String(held.group)}`)
      }
    for (const [group, command] of groups) {
      const job = `group-${String(group)}`
      if (leftJobs.has(job) || task === "") continue
      if (baselineGroups !== undefined && baselineGroups.has(group)) continue
      leftJobs.set(job, { task, group })
      report(
        task,
        job,
        true,
        `a background job OpenCode's shell left running, ${command}, in process group ${String(group)} (kill -- -${String(group)} ends it)`,
      )
    }
  }
  const leftJobsWatch = setInterval(() => {
    if (leftJobs.size > 0) watchLeftJobs("")
  }, 2000)
  leftJobsWatch.unref()
  const endLeftJob = (job: string) => {
    const held = leftJobs.get(job)
    if (held === undefined) return
    try {
      process.kill(-held.group, "SIGKILL")
    } catch {
      leftJobs.delete(job)
    }
    watchLeftJobs("")
  }
  const endTask = async (task: string) => {
    for (const [job, held] of leftJobs) if (held.task === task) endLeftJob(job)
    const held = shells.get(task)
    shells.delete(task)
    for (const [shellID, folderPath] of held ?? [])
      await request(
        "DELETE",
        `/api/shell/${encodeURIComponent(shellID)}`,
        folderPath,
      ).catch(() => undefined)
  }
  let messages = 0
  const messageID = () => {
    messages += 1
    return `msg_${Date.now().toString(16).padStart(12, "0")}${String(messages).padStart(14, "0")}`
  }
  const execute = async (
    name: string,
    args: PlaceCallArguments,
    meta: PlaceCallMeta,
    signal: AbortSignal,
  ): Promise<Json> => {
    const folderPath = args.folder ?? ""
    const sessionID = await sessionOf(meta["outer/task"] ?? "", folderPath)
    const callId = meta["outer/call"] ?? ""
    const isShell = name === "shell"
    let baselineGroups: ReadonlySet<number> | undefined
    if (isShell) {
      activeShellTasks += 1
      baselineGroups = new Set((leftGroups() ?? new Map()).keys())
    }
    try {
      for (let tries = 0; ; tries += 1) {
        try {
          const answered = await request(
            "POST",
            "/api/rpc/outer-place/execute",
            folderPath,
            {
              input: {
                sessionID,
                messageID: messageID(),
                tool: name,
                callId: callId === "" ? messageID() : callId,
                input: args.input ?? {},
                environment: args.environment ?? {},
              },
            },
            signal,
          )
          if (isShell) {
            heldShell(meta["outer/task"] ?? "", answered, folderPath)
            if (activeShellTasks === 1) {
              watchLeftJobs(meta["outer/task"] ?? "", baselineGroups)
            } else {
              watchLeftJobs("")
            }
          }
          return { output: answered.output ?? null, folder: folderPath }
        } catch (cause) {
          if (
            cause instanceof ServerRefusal &&
            cause.unavailable &&
            tries < 40
          ) {
            await pause(250)
            continue
          }
          throw cause
        }
      }
    } finally {
      if (isShell) activeShellTasks = Math.max(0, activeShellTasks - 1)
    }
  }
  const shellNotice = (
    value: Json | undefined,
    shellID: string,
  ): ShellNotice | undefined => {
    const entries = entriesOf(value)
    const metadata = entriesOf(entries.get("metadata"))
    const text = entries.get("text")
    if (
      typeof text === "string" &&
      metadata.get("shellID") === shellID &&
      metadata.get("source") === "shell"
    )
      return { text, metadata: entries.get("metadata") ?? {} }
    for (const item of entries.values()) {
      const found = shellNotice(item, shellID)
      if (found !== undefined) return found
    }
    return undefined
  }
  const watch = async (
    args: PlaceCallArguments,
    meta: PlaceCallMeta,
  ): Promise<Json> => {
    const folderPath = args.folder ?? ""
    const shellID = args.shellID ?? ""
    const sessionID = await sessionOf(meta["outer/task"] ?? "", folderPath)
    const deadline = Date.now() + (args.waitMs ?? 0)
    while (true) {
      const session = `/api/session/${encodeURIComponent(sessionID)}`
      const queued = await request("GET", `${session}/inbox`, folderPath)
      const listed = await request(
        "GET",
        `${session}/message?order=desc&limit=20`,
        folderPath,
      )
      const notification =
        shellNotice(queued.data, shellID) ?? shellNotice(listed.data, shellID)
      if (notification !== undefined) {
        shells.get(meta["outer/task"] ?? "")?.delete(shellID)
        return { notice: notification.text }
      }
      if (Date.now() >= deadline) return { pending: true }
      await pause(300)
    }
  }
  const write = (reply: McpReply) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...reply })}\n`)
  const running = new Map<McpRequestId, AbortController>()
  const answer = async (message: McpMessage) => {
    const id = message.id
    if (message.method === undefined) return
    const method = message.method
    const params = message.params ?? {}
    if (method === "notifications/cancelled") {
      const cancelled = params.requestId
      if (cancelled !== undefined) running.get(cancelled)?.abort()
      return
    }
    if (method === taskEnded) {
      if (params.task !== undefined) await endTask(params.task)
      return
    }
    if (method === jobStopped) {
      if (params.job !== undefined) endLeftJob(params.job)
      return
    }
    if (id === undefined) return
    if (method === "initialize") {
      write({
        id,
        result: {
          protocolVersion: params.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "outer-opencode-tools", version: "1" },
        },
      })
      return
    }
    if (method === "ping" || method === "tools/list") {
      write({ id, result: method === "ping" ? {} : { tools: [] } })
      return
    }
    if (method !== "tools/call") {
      write({
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      })
      return
    }
    const controller = new AbortController()
    running.set(id, controller)
    const args = params.arguments ?? {}
    const meta = params._meta ?? {}
    try {
      const answered =
        params.name === "watch"
          ? await watch(args, meta)
          : await execute(params.name ?? "", args, meta, controller.signal)
      write({
        id,
        result: { content: [{ type: "text", text: JSON.stringify(answered) }] },
      })
    } catch (cause) {
      write({
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                output: {
                  error: cause instanceof Error ? cause.message : String(cause),
                },
              }),
            },
          ],
          isError: true,
        },
      })
    } finally {
      running.delete(id)
    }
  }
  let buffered = ""
  process.stdin.on("data", (chunk: Buffer) => {
    buffered += chunk.toString()
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const line of lines) {
      const message = parseMessage(line)
      if (message !== undefined) void answer(message)
    }
  })
  process.stdin.once("end", () => leave(0))
  process.once("SIGTERM", () => leave(0))
}

export function outerOpenCodePlacePluginSource() {
  return `${OPENCODE_PLUGIN_CODEC_IMPORTS}\nexport default { id: "outer-place", setup: (ctx) => (${outerOpenCodePlaceSetup.toString()})(ctx, { Schema }, ${JSON.stringify(OPENCODE_WARM_TOOL)}) }\n`
}

function outerOpenCodePlaceShimSource() {
  return `await (${outerOpenCodePlaceShim.toString()})(${[PLACE_TASK_ENDED_MCP_METHOD, PLACE_JOB_MCP_METHOD, PLACE_JOB_STOP_MCP_METHOD].map((method) => JSON.stringify(method)).join(", ")})\n`
}

const PLACE_SCRIPT = [
  'state="$(mktemp -d "${TMPDIR:-/tmp}/outer-opencode-tools.XXXXXX")" || exit 126',
  'chmod 700 "$state" && mkdir -p "$state/plugin" || { rm -rf "$state"; exit 126; }',
  'printf "%s" "$1" > "$state/shim.mjs" && printf "%s" "$2" > "$state/plugin/server.js" || { rm -rf "$state"; exit 126; }',
  "shift 2",
  'PATH="$(dirname -- "$1"):$PATH"',
  "export PATH",
  "shift",
  'for candidate in "$@"; do',
  '  if [ -x "$candidate" ]; then',
  '    OUTER_OPENCODE_EXECUTABLE="$candidate" OUTER_OPENCODE_STATE="$state" BUN_BE_BUN=1 exec "$candidate" "$state/shim.mjs"',
  "  fi",
  "done",
  'rm -rf "$state"',
  'echo "OpenCode is not installed in this place." >&2',
  "exit 127",
].join("\n")

export function openCodePlaceToolServerSpec() {
  return {
    key: OPENCODE_TOOL_SERVER_KEY,
    argv: [
      "/bin/sh",
      "-c",
      PLACE_SCRIPT,
      "outer-opencode-tools",
      outerOpenCodePlaceShimSource(),
      outerOpenCodePlacePluginSource(),
      {
        runtimePack: {
          packId: OPENCODE_RIPGREP_PACK_ID,
          entrypoint: OPENCODE_RIPGREP_ENTRYPOINT,
        },
      },
      {
        runtimePack: {
          packId: OPENCODE_RUNTIME_PACK_ID,
          entrypoint: OPENCODE_RUNTIME_PACK_ENTRYPOINT,
        },
      },
    ],
  }
}

class OpenCodePlaceRefusal extends Data.TaggedError("OpenCodePlaceRefusal")<{
  readonly message: string
}> {}

type OpenCodePlace = {
  readonly kind: "place"
  readonly folder: string
  readonly roots: ReadonlyArray<string>
  readonly environment: Readonly<Record<string, string>>
}

type OpenCodePlaceAnswer =
  | { readonly result: Json }
  | { readonly error: string; readonly errorType?: string }

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
const decodeRecord = Schema.decodeUnknownOption(JsonRecordSchema)
const recordOf = (value: Json | undefined): Readonly<Record<string, Json>> =>
  Option.getOrElse(decodeRecord(value), () => ({}))
const stringOf = (value: Json | undefined) =>
  typeof value === "string" && value.length > 0 ? value : undefined

const ToolServerAnswerSchema = Schema.Struct({
  content: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      text: Schema.optional(Schema.String),
    }),
  ),
})
const decodeToolServerAnswer = Schema.decodeUnknownOption(
  ToolServerAnswerSchema,
)
const decodeJsonText = Schema.decodeUnknownOption(
  Schema.fromJsonString(JsonRecordSchema),
)

function placeAnswerOf(result: Json) {
  const text = Option.match(decodeToolServerAnswer(result), {
    onNone: () => undefined,
    onSome: (answer) =>
      answer.content.find((part) => part.type === "text")?.text,
  })
  const answered =
    text === undefined ? {} : Option.getOrElse(decodeJsonText(text), () => ({}))
  return recordOf(recordOf(answered).output)
}

const PATCH_PATH =
  /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/gmu

function patchPaths(patchText: string) {
  return [...patchText.matchAll(PATCH_PATH)].map((match) => ({
    path: (match[2] ?? "").trim(),
    removed: match[1] === "Delete File",
  }))
}

function escapeDepth(folderPath: string, path: string) {
  const within = path.startsWith("/")
    ? path === folderPath || path.startsWith(`${folderPath}/`)
      ? path.slice(folderPath.length)
      : undefined
    : path
  if (within === undefined) return Number.POSITIVE_INFINITY
  let depth = 0
  let deepest = 0
  for (const segment of within.split("/")) {
    if (segment === "" || segment === ".") continue
    depth += segment === ".." ? -1 : 1
    deepest = Math.min(deepest, depth)
  }
  return -deepest
}

const BACKGROUND_TITLE_CHARACTERS = 80

function shellQuoted(text: string) {
  return `'${text.replaceAll("'", "'\\''")}'`
}

function backgroundCommandOf(request: {
  readonly tool: string
  readonly input: Readonly<Record<string, Json>>
}) {
  if (request.tool !== "shell" || request.input.background !== true)
    return undefined
  const command = stringOf(request.input.command)
  if (command === undefined || command.trim().length === 0) return undefined
  const workdir = stringOf(request.input.workdir)
  const named = (stringOf(request.input.description) ?? "").trim()
  const text = named.length > 0 ? named : (command.trim().split("\n")[0] ?? "")
  return {
    command:
      workdir === undefined || workdir === ""
        ? command
        : `cd -- ${shellQuoted(workdir)} && ${command}`,
    title:
      text.length > BACKGROUND_TITLE_CHARACTERS
        ? `${text.slice(0, BACKGROUND_TITLE_CHARACTERS - 1)}…`
        : text.length === 0
          ? "Command"
          : text,
  }
}

function openCodePlaceJudge(
  tool: string,
  input: Readonly<Record<string, Json>>,
  folderPath: string,
): PlaceToolCallJudge | undefined {
  if (tool === "shell") {
    const command = stringOf(input.command)
    return command === undefined ? undefined : { permission: "bash", command }
  }
  if (tool === "read" || tool === "glob" || tool === "grep")
    return { permission: "read", path: stringOf(input.path) ?? "." }
  if (tool === "edit" || tool === "write") {
    const path = stringOf(input.path)
    return path === undefined ? undefined : { permission: "edit", path }
  }
  if (tool === "patch") {
    const paths = patchPaths(stringOf(input.patchText) ?? "").map(
      (entry) => entry.path,
    )
    const path = paths.reduce<string | undefined>(
      (farthest, candidate) =>
        farthest === undefined ||
        escapeDepth(folderPath, candidate) > escapeDepth(folderPath, farthest)
          ? candidate
          : farthest,
      undefined,
    )
    return path === undefined ? undefined : { permission: "edit", path }
  }
  return undefined
}

function editedPaths(tool: string, input: Readonly<Record<string, Json>>) {
  if (tool === "edit" || tool === "write") {
    const path = stringOf(input.path)
    return path === undefined ? [] : [{ path, removed: false }]
  }
  if (tool === "patch") return patchPaths(stringOf(input.patchText) ?? "")
  return []
}

const STAGED_TOOLS: ReadonlyArray<string> = ["read", "edit", "write", "patch"]
const STAGED_MOST_BYTES = 64 * 1_048_576
const STAGED_PIECE_BYTES = 8 * 1_048_576
const STAGED_LINK_PLACEHOLDER = "outer-opencode-link"

type StagedPath = {
  readonly path: string
  readonly removed: boolean
}

type StagedFile = StagedPath & {
  readonly local: string
  readonly existed: boolean
  readonly original?: Uint8Array
}

type StagedChange = {
  readonly file: StagedFile
  readonly change: "write" | "remove"
}

type LocalKind = "file" | "directory" | "symlink" | "other"

function stagedPathsOf(
  tool: string,
  input: Readonly<Record<string, Json>>,
  folderPath: string,
): ReadonlyArray<StagedPath> | undefined {
  if (!STAGED_TOOLS.includes(tool)) return undefined
  const entries =
    tool === "patch"
      ? patchPaths(stringOf(input.patchText) ?? "")
      : [{ path: stringOf(input.path) ?? "", removed: false }]
  if (entries.length === 0 || entries.some((entry) => entry.path === ""))
    return undefined
  const resolved = entries.map((entry) => ({
    path: openCodeResolvedIn(folderPath, entry.path),
    removed: entry.removed,
  }))
  return resolved.every((entry) => openCodeInsideFolder(folderPath, entry.path))
    ? resolved
    : undefined
}

function stagedInputOf(
  tool: string,
  input: Readonly<Record<string, Json>>,
  folderPath: string,
  home: string,
) {
  if (tool === "patch")
    return {
      ...input,
      patchText: (stringOf(input.patchText) ?? "").replace(
        PATCH_PATH,
        (whole, kind: string, path: string) =>
          path.trim().startsWith("/")
            ? `*** ${kind}: ${home}${openCodeResolvedIn(folderPath, path.trim())}`
            : whole,
      ),
    }
  const path = stringOf(input.path) ?? ""
  return path.startsWith("/")
    ? { ...input, path: `${home}${openCodeResolvedIn(folderPath, path)}` }
    : input
}

function unstagedJson(value: Json, home: string): Json {
  if (typeof value === "string") {
    const plain = value.replaceAll(`${home}/`, "/")
    const encoded = encodeURI(home)
    return encoded === home ? plain : plain.replaceAll(`${encoded}/`, "/")
  }
  if (typeof value !== "object" || value === null) return value
  if (Array.isArray(value))
    return value.map((item: Json) => unstagedJson(item, home))
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [
      name,
      unstagedJson(item, home),
    ]),
  )
}

function sameBytes(left: Uint8Array, right: Uint8Array) {
  return (
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index])
  )
}

export function makeOpenCodePlaces(input: {
  readonly places: ExecutorPlaces
  readonly log: (message: string) => void
  readonly staged?: OpenCodeStagedServer | undefined
  readonly usesToolServer: boolean
  readonly folderNames: ReadonlyArray<string>
}) {
  const known = new Map<string, OpenCodePlace>()
  const placeCall = (
    placeId: string,
    toolCallId: string,
    toolName: string,
    operation: PlaceOperation,
    signal?: AbortSignal,
  ): Effect.Effect<PlaceAnswer, OpenCodePlaceRefusal> =>
    Effect.gen(function* () {
      const result = yield* Effect.tryPromise({
        try: () =>
          input.places.call(
            {
              placeId,
              toolCallId,
              toolName,
              operation,
              ...(toolCallId === OPENCODE_TOOL_SERVER_CALL
                ? { context: true }
                : {}),
            },
            signal === undefined ? undefined : { signal },
          ),
        catch: (cause) =>
          new OpenCodePlaceRefusal({
            message: `interrupted: the call to ${placeId} was cut off before its answer came back, so it may have run there; it is not run again. ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      })
      if (result.ok) return result.answer
      return yield* new OpenCodePlaceRefusal({ message: result.message })
    })
  const where = (
    placeId: string,
    toolCallId: string,
    toolName: string,
  ): Effect.Effect<OpenCodePlace, OpenCodePlaceRefusal> =>
    Effect.gen(function* () {
      const cached = known.get(placeId)
      if (cached !== undefined) return cached
      const answer = yield* placeCall(placeId, toolCallId, toolName, {
        kind: "session",
      })
      if (answer.kind !== "session")
        return yield* new OpenCodePlaceRefusal({
          message: `${placeId} did not say where this Task's folder is, so nothing ran there.`,
        })
      const place: OpenCodePlace = {
        kind: "place",
        folder: answer.folder,
        roots: [
          answer.folder,
          ...(answer.folders ?? []).map((folder) => folder.folder),
        ],
        environment: answer.environment,
      }
      known.set(placeId, place)
      return place
    })
  const spec = openCodePlaceToolServerSpec()
  const toolServerUsedAt = new Map<string, number>()
  const serverCall = (
    placeId: string,
    toolCallId: string,
    toolName: string,
    name: string,
    args: Readonly<Record<string, Json>>,
    judge: PlaceToolCallJudge | undefined,
    signal?: AbortSignal,
  ) =>
    Effect.gen(function* () {
      const answer = yield* placeCall(
        placeId,
        toolCallId,
        toolName,
        {
          kind: "mcp.call",
          server: { spec },
          name,
          arguments: args,
          callId: toolCallId,
          ...(judge === undefined ? {} : { judge }),
        },
        signal,
      )
      if (answer.kind !== "mcp.call")
        return yield* new OpenCodePlaceRefusal({
          message: `${placeId} did not run ${toolName}, so nothing ran there.`,
        })
      toolServerUsedAt.set(placeId, yield* Clock.currentTimeMillis)
      return placeAnswerOf(answer.result)
    }).pipe(
      Effect.onError(() => Effect.sync(() => toolServerUsedAt.delete(placeId))),
    )
  let startingToolServer = false
  const startToolServer = Effect.gen(function* () {
    const placeId = input.places.defaultPlace
    if (placeId === undefined || !input.usesToolServer || startingToolServer)
      return
    startingToolServer = true
    yield* Effect.gen(function* () {
      yield* Effect.sleep(MODEL_REQUEST_HEAD_START)
      const usedAt = toolServerUsedAt.get(placeId)
      const now = yield* Clock.currentTimeMillis
      if (usedAt !== undefined && now - usedAt < TOOL_SERVER_USED_LATELY_MS)
        return
      const place = known.get(placeId)
      if (place === undefined) return
      yield* serverCall(
        placeId,
        OPENCODE_TOOL_SERVER_CALL,
        "shell",
        OPENCODE_WARM_TOOL,
        { input: {}, folder: place.folder, environment: {} },
        { permission: "read", path: place.folder },
      )
    }).pipe(
      Effect.ignore,
      Effect.ensuring(
        Effect.sync(() => {
          startingToolServer = false
        }),
      ),
      Effect.forkDetach,
    )
  })
  const writeThrough = (
    placeId: string,
    toolCallId: string,
    toolName: string,
    folderPath: string,
    edited: ReadonlyArray<{ readonly path: string; readonly removed: boolean }>,
  ) =>
    Effect.forEach(
      edited,
      (entry, index) =>
        Effect.gen(function* () {
          const path = openCodeResolvedIn(folderPath, entry.path)
          if (!openCodeInsideFolder(folderPath, path)) return
          const callId = `${toolCallId}:task-copy:${String(index)}`
          if (entry.removed) {
            yield* placeCall(placeId, callId, toolName, {
              kind: "file.remove",
              path,
            })
            return
          }
          const read = yield* placeCall(placeId, callId, toolName, {
            kind: "file.read",
            path,
          })
          if (read.kind !== "file.read") return
          yield* placeCall(placeId, callId, toolName, {
            kind: "file.write",
            path,
            content: read.content,
          })
        }).pipe(
          Effect.catch((refusal) =>
            Effect.sync(() =>
              input.log(
                `OpenCode's ${toolName} in ${placeId} changed ${entry.path}, and the Task's copy could not take it: ${refusal.message}`,
              ),
            ),
          ),
        ),
      { discard: true },
    )
  const watchBackground = (
    placeId: string,
    toolCallId: string,
    folderPath: string,
    shellID: string,
  ) =>
    placeCall(placeId, `${toolCallId}:watch`, "shell", {
      kind: "mcp.watch",
      server: { spec },
      name: OPENCODE_WATCH_TOOL,
      arguments: { folder: folderPath, shellID, waitMs: WATCH_WAIT_MS },
      callId: `${toolCallId}:watch`,
    }).pipe(
      Effect.asVoid,
      Effect.catch((refusal) =>
        Effect.sync(() =>
          input.log(
            `Outer will not say when a background command in ${placeId} ends: ${refusal.message}`,
          ),
        ),
      ),
    )
  const stagedKeys = new Map<string, string>()
  const stagedHome = (staged: OpenCodeStagedServer, placeId: string) => {
    const known = stagedKeys.get(placeId)
    if (known !== undefined) return `${staged.root}/${known}`
    const key = `${String(stagedKeys.size + 1)}-${placeId.replace(/[^A-Za-z0-9._-]/gu, "_")}`
    stagedKeys.set(placeId, key)
    return `${staged.root}/${key}`
  }
  const stagedTurns = new Map<string, Semaphore.Semaphore>()
  const stagedTurn = (key: string) => {
    const held = stagedTurns.get(key)
    if (held !== undefined) return held
    const made = Semaphore.makeUnsafe(1)
    stagedTurns.set(key, made)
    return made
  }
  const localKind = (path: string) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem
      const link = yield* fileSystem.readLink(path).pipe(Effect.option)
      if (Option.isSome(link)) return "symlink" satisfies LocalKind
      const info = yield* fileSystem.stat(path).pipe(Effect.option)
      if (Option.isNone(info)) return undefined
      return info.value.type === "Directory"
        ? ("directory" satisfies LocalKind)
        : info.value.type === "File"
          ? ("file" satisfies LocalKind)
          : ("other" satisfies LocalKind)
    })
  const placeBytes = (
    placeId: string,
    toolCallId: string,
    toolName: string,
    path: string,
  ) =>
    Effect.gen(function* () {
      const pieces: Array<Uint8Array> = []
      let offset = 0
      for (;;) {
        const read = yield* placeCall(
          placeId,
          `${toolCallId}:stage:${String(offset)}`,
          toolName,
          { kind: "file.read", path, offset, length: STAGED_PIECE_BYTES },
        )
        if (read.kind !== "file.read")
          return yield* new OpenCodePlaceRefusal({
            message: `${placeId} did not read ${path}, so nothing ran.`,
          })
        if (read.size > STAGED_MOST_BYTES)
          return yield* new OpenCodePlaceRefusal({
            message: `${path} is ${String(Math.ceil(read.size / 1_048_576))} MB, more than OpenCode's file tools take in ${placeId}; read part of it with shell (sed -n, head or tail) instead.`,
          })
        const piece = Base64.decode(read.content)
        if (Result.isFailure(piece))
          return yield* new OpenCodePlaceRefusal({
            message: `${placeId} answered ${path} with content that is not base64.`,
          })
        pieces.push(piece.success)
        offset += piece.success.byteLength
        if (piece.success.byteLength === 0 || offset >= read.size) break
      }
      const whole = new Uint8Array(offset)
      let at = 0
      for (const piece of pieces) {
        whole.set(piece, at)
        at += piece.byteLength
      }
      return whole
    })
  const placeholders = (
    placeId: string,
    toolCallId: string,
    toolName: string,
    path: string,
    local: string,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem
      const listed = yield* placeCall(
        placeId,
        `${toolCallId}:stage-list`,
        toolName,
        { kind: "file.list", path },
      )
      const entries =
        listed.kind === "file.list"
          ? listed.entries
          : yield* new OpenCodePlaceRefusal({
              message: `${placeId} did not list ${path}, so nothing ran.`,
            })
      const wanted = new Map<string, LocalKind>()
      for (const entry of entries)
        if (
          entry.type !== "other" &&
          entry.name !== "." &&
          entry.name !== ".." &&
          !entry.name.includes("/")
        )
          wanted.set(entry.name, entry.type)
      const present = yield* fileSystem
        .readDirectory(local)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
      for (const name of present)
        if (!wanted.has(name))
          yield* fileSystem.remove(`${local}/${name}`, {
            recursive: true,
            force: true,
          })
      for (const [name, type] of wanted) {
        const target = `${local}/${name}`
        const held = yield* localKind(target)
        if (held === type) continue
        if (held !== undefined)
          yield* fileSystem.remove(target, { recursive: true, force: true })
        if (type === "directory") yield* fileSystem.makeDirectory(target)
        else if (type === "symlink")
          yield* fileSystem.symlink(STAGED_LINK_PLACEHOLDER, target)
        else yield* fileSystem.writeFile(target, new Uint8Array())
      }
    })
  const stage = (
    placeId: string,
    home: string,
    toolCallId: string,
    toolName: string,
    entry: StagedPath,
    listing: boolean,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem
      const local = `${home}${entry.path}`
      const notMade = () =>
        new OpenCodePlaceRefusal({
          message: `OpenCode's copy of ${entry.path} could not be made on this computer, so nothing ran.`,
        })
      const settled = (made: Effect.Effect<void, PlatformError, FileSystem>) =>
        made.pipe(
          Effect.catch(() =>
            fileSystem
              .remove(local, { recursive: true, force: true })
              .pipe(Effect.andThen(made)),
          ),
          Effect.mapError(notMade),
        )
      const found = yield* placeCall(placeId, `${toolCallId}:stage`, toolName, {
        kind: "file.stat",
        path: entry.path,
      })
      if (found.kind !== "file.stat")
        return yield* new OpenCodePlaceRefusal({
          message: `${placeId} did not look at ${entry.path}, so nothing ran.`,
        })
      if (!found.exists) {
        yield* settled(
          fileSystem.remove(local, { recursive: true, force: true }),
        )
        return { ...entry, local, existed: false } satisfies StagedFile
      }
      if (found.type === "directory") {
        yield* settled(
          Effect.gen(function* () {
            const held = yield* localKind(local)
            if (held !== undefined && held !== "directory")
              yield* fileSystem.remove(local, { recursive: true, force: true })
            yield* fileSystem.makeDirectory(local, { recursive: true })
          }),
        )
        if (listing)
          yield* placeholders(
            placeId,
            toolCallId,
            toolName,
            entry.path,
            local,
          ).pipe(
            Effect.mapError((cause) =>
              cause instanceof OpenCodePlaceRefusal ? cause : notMade(),
            ),
          )
        return { ...entry, local, existed: true } satisfies StagedFile
      }
      const bytes = yield* placeBytes(placeId, toolCallId, toolName, entry.path)
      const held = yield* fileSystem.readFile(local).pipe(Effect.option)
      if (Option.isSome(held) && sameBytes(held.value, bytes))
        return {
          ...entry,
          local,
          existed: true,
          original: bytes,
        } satisfies StagedFile
      yield* settled(
        fileSystem
          .remove(local, { recursive: true, force: true })
          .pipe(
            Effect.andThen(
              fileSystem.makeDirectory(
                local.slice(0, Math.max(local.lastIndexOf("/"), 1)),
                { recursive: true },
              ),
            ),
            Effect.andThen(fileSystem.writeFile(local, bytes)),
          ),
      )
      return {
        ...entry,
        local,
        existed: true,
        original: bytes,
      } satisfies StagedFile
    })
  const putBack = (
    placeId: string,
    toolCallId: string,
    toolName: string,
    applied: ReadonlyArray<StagedChange>,
  ) =>
    Effect.forEach([...applied].reverse(), ({ file, change }, index) =>
      change === "remove" && file.original === undefined
        ? Effect.succeed(Option.some(file.path))
        : placeCall(
            placeId,
            `${toolCallId}:put-back:${String(index)}`,
            toolName,
            file.original === undefined
              ? { kind: "file.remove", path: file.path }
              : {
                  kind: "file.write",
                  path: file.path,
                  content: Base64.encode(file.original),
                },
          ).pipe(
            Effect.as(Option.none<string>()),
            Effect.catch((refusal) =>
              Effect.succeed(Option.some(`${file.path} (${refusal.message})`)),
            ),
          ),
    ).pipe(Effect.map((left) => left.flatMap(Option.toArray)))
  const writeBack = (
    placeId: string,
    toolCallId: string,
    toolName: string,
    files: ReadonlyArray<StagedFile>,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem
      const kinds = yield* Effect.forEach(files, (file) =>
        localKind(file.local).pipe(Effect.map((kind) => ({ file, kind }))),
      )
      const seen = new Set<string>()
      const changes: Array<StagedChange & { readonly bytes?: Uint8Array }> = []
      for (const { file, kind } of kinds) {
        if (kind !== "file" || seen.has(file.path)) continue
        seen.add(file.path)
        const bytes = yield* fileSystem.readFile(file.local).pipe(
          Effect.mapError(
            () =>
              new OpenCodePlaceRefusal({
                message: `OpenCode's change to ${file.path} could not be read back on this computer, so ${placeId} was not changed.`,
              }),
          ),
        )
        if (file.original === undefined || !sameBytes(file.original, bytes))
          changes.push({ file, change: "write", bytes })
      }
      for (const { file, kind } of kinds) {
        if (kind !== undefined || !file.existed || seen.has(file.path)) continue
        seen.add(file.path)
        changes.push({ file, change: "remove" })
      }
      const applied: Array<StagedChange> = []
      for (const [index, change] of changes.entries()) {
        const done = yield* placeCall(
          placeId,
          `${toolCallId}:${change.change}:${String(index)}`,
          toolName,
          change.bytes === undefined
            ? { kind: "file.remove", path: change.file.path }
            : {
                kind: "file.write",
                path: change.file.path,
                content: Base64.encode(change.bytes),
              },
        ).pipe(Effect.result)
        if (Result.isSuccess(done)) {
          applied.push(change)
          continue
        }
        yield* Effect.forEach(
          changes,
          ({ file }) =>
            fileSystem.remove(file.local, { force: true }).pipe(Effect.ignore),
          { discard: true },
        )
        const left = yield* putBack(placeId, toolCallId, toolName, applied)
        return yield* new OpenCodePlaceRefusal({
          message:
            left.length === 0
              ? `OpenCode's ${toolName} could not change ${change.file.path} in ${placeId}: ${done.failure.message} It kept none of its changes there, so every file it touched is as it was before the call.`
              : `OpenCode's ${toolName} could not change ${change.file.path} in ${placeId}: ${done.failure.message} Its other changes there were undone except ${left.join(", ")}, which could not be put back as before.`,
        })
      }
      return applied.length
    })
  const stagedRun = (
    staged: OpenCodeStagedServer,
    place: OpenCodePlace,
    request: {
      readonly tool: string
      readonly callId: string
      readonly place: string
      readonly input: Readonly<Record<string, Json>>
      readonly signal: AbortSignal
    },
    paths: ReadonlyArray<StagedPath>,
  ) =>
    Effect.gen(function* () {
      const home = stagedHome(staged, request.place)
      const files: Array<StagedFile> = []
      for (const entry of paths)
        files.push(
          yield* stage(
            request.place,
            home,
            request.callId,
            request.tool,
            entry,
            request.tool === "read",
          ),
        )
      const answered = yield* staged
        .execute({
          tool: request.tool,
          callId: request.callId,
          folder: `${home}${place.folder}`,
          input: stagedInputOf(request.tool, request.input, place.folder, home),
          signal: request.signal,
        })
        .pipe(
          Effect.mapError(
            (failure) =>
              new OpenCodePlaceRefusal({
                message: `OpenCode's ${request.tool} did not run: ${failure.message}`,
              }),
          ),
        )
      const shown = recordOf(unstagedJson(answered, home))
      if (shown.result === undefined) {
        const errorType = stringOf(shown.errorType)
        return {
          error:
            stringOf(shown.error) ??
            `OpenCode's ${request.tool} gave no result in ${request.place}.`,
          ...(errorType === undefined ? {} : { errorType }),
        } satisfies OpenCodePlaceAnswer
      }
      if (request.tool !== "read")
        yield* writeBack(request.place, request.callId, request.tool, files)
      return { result: shown.result } satisfies OpenCodePlaceAnswer
    })
  const locked = <A, E, R>(
    placeId: string,
    _paths: ReadonlyArray<StagedPath>,
    effect: Effect.Effect<A, E, R>,
  ) => stagedTurn(placeId).withPermits(1)(effect)
  const search = (
    place: OpenCodePlace,
    request: {
      readonly tool: string
      readonly callId: string
      readonly place: string
      readonly input: Readonly<Record<string, Json>>
      readonly signal: AbortSignal
    },
  ) =>
    Effect.gen(function* () {
      const plan =
        request.tool === "grep"
          ? openCodeGrepPlan(
              request.input,
              place.folder,
              OPENCODE_SEARCH_BINARIES,
              place.roots,
            )
          : openCodeGlobPlan(
              request.input,
              place.folder,
              OPENCODE_SEARCH_BINARIES,
              place.roots,
            )
      if (!("render" in plan)) return plan
      const answered = yield* serverCall(
        request.place,
        request.callId,
        request.tool,
        "shell",
        {
          input: { command: plan.command },
          folder: place.folder,
          environment: place.environment,
        },
        { permission: "read", path: plan.target },
        request.signal,
      )
      if (answered.result === undefined)
        return {
          error:
            stringOf(answered.error) ??
            `OpenCode's ${request.tool} gave no result in ${request.place}.`,
        } satisfies OpenCodePlaceAnswer
      const result = recordOf(answered.result)
      if (recordOf(result.metadata).status === "running")
        return {
          error: `OpenCode's ${request.tool} in ${request.place} did not finish in time, so it found nothing.`,
        } satisfies OpenCodePlaceAnswer
      const output = recordOf(result.output).output
      return plan.render(typeof output === "string" ? output : "")
    })
  const absentFolderAmong = (
    placeId: string,
    place: OpenCodePlace,
    callId: string,
    tool: string,
    folderNames: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      for (const folderName of folderNames) {
        const there = yield* placeCall(placeId, `${callId}:folder`, tool, {
          kind: "file.stat",
          path: `${place.folder}/${folderName}`,
        }).pipe(Effect.option)
        if (
          Option.isSome(there) &&
          there.value.kind === "file.stat" &&
          !there.value.exists
        )
          return folderName
      }
      return undefined
    })
  const explained = (
    place: OpenCodePlace,
    request: {
      readonly tool: string
      readonly callId: string
      readonly place: string
      readonly input: Readonly<Record<string, Json>>
    },
    answer: OpenCodePlaceAnswer,
  ) =>
    Effect.gen(function* () {
      const inFolder = (value: Json | undefined) => {
        const given = stringOf(value)
        if (given === undefined) return undefined
        return given.startsWith("/") ? given : `${place.folder}/${given}`
      }
      if (request.tool !== "shell") {
        const given = stringOf(request.input.path)
        const path = inFolder(request.input.path)
        const folderName =
          "error" in answer && path !== undefined
            ? placeFolderOfPath({
                folderNames: input.folderNames,
                folder: place.folder,
                path,
              })
            : undefined
        if (folderName === undefined || given === undefined) return answer
        const absent = yield* absentFolderAmong(
          request.place,
          place,
          request.callId,
          request.tool,
          [folderName],
        )
        if (absent === undefined) return answer
        return {
          error: placeFolderAwaitsCheckoutMessage({
            path: given,
            folderName: absent,
            place: request.place,
            written: request.tool !== "read",
          }),
        }
      }
      const result = "result" in answer ? recordOf(answer.result) : {}
      const exit = recordOf(result.metadata).exit
      if ("result" in answer && (typeof exit !== "number" || exit === 0))
        return answer
      const shown =
        "error" in answer
          ? answer.error
          : (stringOf(recordOf(result.output).output) ?? "")
      const absent = yield* absentFolderAmong(
        request.place,
        place,
        request.callId,
        request.tool,
        placeFoldersNamedIn({
          folderNames: input.folderNames,
          folder: place.folder,
          texts: [
            stringOf(request.input.command) ?? "",
            inFolder(request.input.workdir) ?? "",
            shown,
          ],
        }),
      )
      if (absent === undefined) return answer
      const note = placeFolderAwaitsCheckoutNote({
        folderName: absent,
        place: request.place,
      })
      if ("error" in answer)
        return { ...answer, error: `${answer.error}\n${note}` }
      const content = Array.isArray(result.content) ? result.content : []
      return {
        result: {
          ...result,
          content: [...content, { type: "text", text: note }],
        },
      }
    })
  const commandChild = (
    place: {
      readonly folder: string
      readonly environment: Readonly<Record<string, string>>
    },
    request: {
      readonly tool: string
      readonly callId: string
      readonly place: string
      readonly input: Readonly<Record<string, Json>>
      readonly signal: AbortSignal
    },
    background: { readonly command: string; readonly title: string },
  ) =>
    Effect.gen(function* () {
      const commands = input.places.command
      if (commands === undefined) return undefined
      const started = yield* Effect.promise(() =>
        commands({
          action: "start",
          toolCallId: request.callId,
          placeId: request.place,
          command: background.command,
          title: background.title,
        }).catch((cause: unknown) => ({
          ok: false as const,
          message: `The command did not start: ${cause instanceof Error ? cause.message : String(cause)}`,
        })),
      )
      const child = executorCommandChild(started)
      if (child === undefined) {
        input.log(
          `OpenCode's background shell runs in OpenCode, since it could not be a command child: ${executorCommandRefusal(started)}`,
        )
        return undefined
      }
      const output =
        child.outputName === null
          ? ""
          : ` Its output is being written to ${(place.environment.TMPDIR ?? `${place.folder}/temporary`).replace(/\/$/u, "")}/${child.outputName}.`
      const told = `Command running in the background as Task ${child.title} (${child.shortId}).${output} Its result reaches you when it ends; update_task cancel with Task ${child.shortId} stops it. Never wait on it in a long foreground shell loop: use update_task open_port with waitSeconds for a server, or end your turn and let its result wake you.`
      const answered = yield* serverCall(
        request.place,
        request.callId,
        request.tool,
        request.tool,
        {
          input: { command: `printf '%s\\n' ${shellQuoted(told)}` },
          folder: place.folder,
          environment: place.environment,
        },
        { permission: "read", path: place.folder },
        request.signal,
      )
      return answered.result === undefined
        ? { error: told }
        : { result: answered.result }
    }).pipe(
      Effect.catch((refusal: OpenCodePlaceRefusal) =>
        Effect.succeed({ error: refusal.message }),
      ),
    )
  const run = (request: {
    readonly tool: string
    readonly callId: string
    readonly place: string
    readonly input: Readonly<Record<string, Json>>
    readonly signal: AbortSignal
  }): Effect.Effect<OpenCodePlaceAnswer> =>
    Effect.gen(function* () {
      if (input.staged !== undefined)
        yield* input.staged.warm.pipe(Effect.forkDetach)
      const place = yield* where(request.place, request.callId, request.tool)
      if (request.tool === "glob" || request.tool === "grep")
        return yield* search(place, request)
      const staged = input.staged
      const paths =
        staged === undefined
          ? undefined
          : stagedPathsOf(request.tool, request.input, place.folder)
      if (staged !== undefined && paths !== undefined)
        return yield* explained(
          place,
          request,
          yield* locked(
            request.place,
            paths,
            stagedRun(staged, place, request, paths),
          ),
        )
      const background = backgroundCommandOf(request)
      const child =
        background === undefined
          ? undefined
          : yield* commandChild(place, request, background)
      if (child !== undefined) return child
      const answered = yield* serverCall(
        request.place,
        request.callId,
        request.tool,
        request.tool,
        {
          input: request.input,
          folder: place.folder,
          environment: place.environment,
        },
        openCodePlaceJudge(request.tool, request.input, place.folder),
        request.signal,
      )
      if (answered.result === undefined) {
        const errorType = stringOf(answered.errorType)
        return yield* explained(place, request, {
          error:
            stringOf(answered.error) ??
            `OpenCode's ${request.tool} gave no result in ${request.place}.`,
          ...(errorType === undefined ? {} : { errorType }),
        })
      }
      yield* writeThrough(
        request.place,
        request.callId,
        request.tool,
        place.folder,
        editedPaths(request.tool, request.input),
      )
      const metadata = recordOf(recordOf(answered.result).metadata)
      const output = recordOf(recordOf(answered.result).output)
      const shellID = stringOf(metadata.shellID) ?? stringOf(output.shellID)
      if (
        request.tool === "shell" &&
        (metadata.status === "running" || output.status === "running") &&
        shellID !== undefined
      )
        yield* watchBackground(
          request.place,
          request.callId,
          place.folder,
          shellID,
        )
      return yield* explained(place, request, { result: answered.result })
    }).pipe(
      Effect.catch((refusal) => Effect.succeed({ error: refusal.message })),
      Effect.provide(NodeFileSystem.layer),
    )
  const whereKind = (placeId: string, toolCallId: string, toolName: string) =>
    where(placeId, toolCallId, toolName).pipe(
      Effect.map((place) => ({ kind: place.kind })),
      Effect.catch((refusal) =>
        Effect.succeed({ kind: "refused" as const, message: refusal.message }),
      ),
    )
  const describe = (toolCallId: string) =>
    Effect.gen(function* () {
      const placeId = input.places.defaultPlace
      if (placeId === undefined) return {}
      const place = yield* where(placeId, toolCallId, "place")
      const list = input.places.list
      const listed =
        list === undefined
          ? []
          : yield* Effect.tryPromise(() => list()).pipe(
              Effect.orElseSucceed(() => []),
            )
      const os = listed.find((entry) => entry.placeId === placeId)?.os
      return {
        folder: place.folder,
        ...(os === null || os === undefined ? {} : { platform: os }),
      }
    }).pipe(
      Effect.timeout(OPENCODE_DESCRIBE_WAIT),
      Effect.orElseSucceed(() => ({})),
    )
  return {
    run,
    where: whereKind,
    describe,
    get defaultPlace() {
      return input.places.defaultPlace
    },
    startToolServer,
  }
}

export type OpenCodePlaces = ReturnType<typeof makeOpenCodePlaces>
