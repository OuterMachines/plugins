import type { Schema } from "effect"
import {
  OPENCODE_PLUGIN_CODEC_IMPORTS,
  type OpenCodeOutputSchema,
  type OpenCodeSchemaCodec,
  type OpenCodeToolOutput,
} from "#opencode/opencode-places"

type Json = Schema.Schema.Type<typeof Schema.Json>

export type OpenCodeOuterPluginOptions = {
  readonly bridge: string
  readonly modelEndpoint: string
  readonly keep: ReadonlyArray<string>
  readonly provider: string
  readonly modelPackage: string | null | undefined
  readonly outerTools: ReadonlyArray<string>
  readonly omitOutputLimit: boolean
  readonly outputLimit: number | null
  readonly placeTools: ReadonlyArray<string>
  readonly defaultPlace?: string
  readonly placeDescription: string
  readonly shell: {
    readonly drop: ReadonlyArray<string>
  }
}

type OpenCodeContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "file"; readonly uri: string; readonly mime: string }

type OpenCodeToolResult = {
  readonly output?: Json
  readonly content?: string | ReadonlyArray<OpenCodeContent>
  readonly metadata?: Json
}

type OpenCodeToolValue = Omit<OpenCodeToolResult, "output"> & {
  readonly output?: OpenCodeToolOutput
}

type OpenCodeToolEvent = {
  readonly tool: string
  readonly id: string
  input: Json
  readonly status?: "completed" | "error"
  result?: OpenCodeToolResult
}

type OpenCodeSystemPart = {
  readonly type: "text"
  readonly text: string
}

type OpenCodeContext = {
  readonly system: Array<OpenCodeSystemPart>
  readonly messages: Array<{
    readonly role: string
    readonly content: ReadonlyArray<Json>
  }>
  readonly options: { maxTokens?: number }
}

type OpenCodeSchemaField = {
  readonly annotate: (annotations: {
    readonly description: string
  }) => OpenCodeSchemaField
}

type OpenCodeInputSchema = {
  readonly fields?: Readonly<Record<string, OpenCodeSchemaField | undefined>>
  readonly mapFields?: (
    edit: (
      fields: Readonly<Record<string, OpenCodeSchemaField>>,
    ) => Readonly<Record<string, OpenCodeSchemaField>>,
  ) => object
}

type OpenCodeToolContext = {
  readonly id: string
  readonly signal: AbortSignal
}

type OpenCodeToolExecute = (
  input: { readonly [name: string]: Json },
  context: OpenCodeToolContext,
) => Promise<OpenCodeToolValue>

type OpenCodeEditableTool = {
  options?: Readonly<Record<string, Json>>
  input?: OpenCodeInputSchema | object
  output?: OpenCodeOutputSchema
  execute?: OpenCodeToolExecute
}

type BridgeAnswer = {
  readonly local?: boolean
  readonly allowed?: boolean
  readonly message?: string
  readonly input?: Json
  readonly result?: OpenCodeToolResult
  readonly error?: string
  readonly errorType?: string
  readonly text?: string
  readonly given?: ReadonlyArray<{
    readonly text: string
    readonly heldIfContains: string
  }>
  readonly folder?: string
  readonly platform?: string
}

type OpenCodePluginContext = {
  readonly options: OpenCodeOuterPluginOptions
  readonly model: {
    readonly transform: (
      edit: (editor: {
        readonly list: () => ReadonlyArray<{
          readonly providerID: string
          readonly id: string
          readonly package?: string
        }>
        readonly remove: (providerID: string, id: string) => void
      }) => void,
    ) => Promise<object>
  }
  readonly tool: {
    readonly transform: (
      edit: (editor: {
        readonly list: () => ReadonlyArray<{ readonly id: string }>
        readonly get: (
          id: string,
        ) => { readonly input?: OpenCodeInputSchema } | undefined
        readonly remove: (id: string) => void
        readonly update: (
          id: string,
          edit: (tool: OpenCodeEditableTool) => void,
        ) => void
      }) => void,
    ) => Promise<object>
    readonly list: () => Promise<ReadonlyArray<{ readonly id: string }>>
    readonly hook: (
      name: "execute.before" | "execute.after",
      callback: (event: OpenCodeToolEvent) => Promise<void>,
    ) => Promise<object>
  }
  readonly permission: {
    readonly hook: (
      name: "evaluate",
      callback: (event: { effect: string }) => Promise<void>,
    ) => Promise<object>
  }
  readonly shell: {
    readonly hook: (
      name: "create.before",
      callback: (event: {
        readonly env: { [name: string]: string | undefined }
      }) => Promise<void>,
    ) => Promise<object>
  }
  readonly session: {
    readonly hook: (
      name: "context",
      callback: (event: OpenCodeContext) => Promise<void>,
    ) => Promise<object>
  }
}

type OpenCodeToolError = new (fields: {
  readonly message: string
  readonly error?: Error
}) => Error

export async function outerOpenCodeSetup(
  ctx: OpenCodePluginContext,
  codec: {
    readonly Schema: OpenCodeSchemaCodec
    readonly ToolError: OpenCodeToolError
  },
) {
  const options = ctx.options
  const rawFetch = globalThis.fetch
  const post = async (
    path: string,
    body: Json,
    signal?: AbortSignal,
  ): Promise<BridgeAnswer> => {
    const response = await rawFetch(options.bridge + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ?? null,
    })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }
  const { AsyncLocalStorage } = await import("node:async_hooks")
  const scriptContext = new AsyncLocalStorage<string>()
  const scripts = new Map<string, number>()
  const assigned = new WeakMap<object, string>()
  const callId = (tool: string, id: string) => {
    const nested = scripts.get(id)
    if (tool === "execute" || nested === undefined) return id
    scripts.set(id, nested + 1)
    return id + ":" + String(nested + 1)
  }
  const bridgeOrigin = new URL(options.bridge).origin
  const ownOrigins = new Set([new URL(options.modelEndpoint).origin])
  const MAX_SCRIPT_REDIRECTS = 5
  const scriptFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const script = scriptContext.getStore() ?? scripts.keys().next().value
    let request = new Request(input, init)
    const initialOrigin = new URL(request.url).origin
    if (script === undefined) {
      if (ownOrigins.has(initialOrigin)) return rawFetch(request)
      return rawFetch(request)
    }
    if (initialOrigin === bridgeOrigin || ownOrigins.has(initialOrigin)) {
      throw new Error("Outer refused a script request to an internal origin.")
    }
    for (let hop = 0; hop <= MAX_SCRIPT_REDIRECTS; hop += 1) {
      const targetUrl = new URL(request.url)
      if (
        (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") ||
        targetUrl.origin === bridgeOrigin ||
        ownOrigins.has(targetUrl.origin)
      ) {
        throw new Error("Outer refused a script request to a disallowed URL.")
      }
      const id = callId("webfetch", script)
      const answer = await post("/before", {
        tool: "webfetch",
        callId: id,
        input: { url: request.url, method: request.method },
      })
      if (answer.allowed !== true)
        throw new Error(answer.message ?? "Outer refused this request.")
      let response: Response
      try {
        response = await rawFetch(new Request(request, { redirect: "manual" }))
      } finally {
        await post("/after", { callId: id })
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location")
        if (location === null || hop === MAX_SCRIPT_REDIRECTS) {
          throw new Error("Outer refused an unfollowable redirect.")
        }
        const nextUrl = new URL(location, request.url)
        request = new Request(nextUrl.toString(), {
          method:
            response.status === 307 || response.status === 308
              ? request.method
              : "GET",
        })
        continue
      }
      return response
    }
    throw new Error("Outer refused too many redirects.")
  }
  globalThis.fetch = Object.assign(scriptFetch, rawFetch)
  const outer = new Set(options.outerTools)
  const keep = new Set([...options.keep, ...options.outerTools])
  await ctx.model.transform((models) => {
    for (const model of models.list())
      if (
        model.providerID !== options.provider ||
        (options.modelPackage !== undefined &&
          (model.package ?? null) !== options.modelPackage)
      )
        models.remove(model.providerID, model.id)
  })
  const placeCalls = new Map<string, number>()
  const placeCallId = (id: string) => {
    const count = (placeCalls.get(id) ?? 0) + 1
    placeCalls.set(id, count)
    return count === 1 ? id : id + ":" + String(count)
  }
  await ctx.tool.transform((tools) => {
    const borrowed = tools.get("shell")?.input?.fields?.workdir
    for (const tool of tools.list())
      if (!keep.has(tool.id)) tools.remove(tool.id)
    tools.update("execute", (tool) => {
      const native = tool.execute
      if (native === undefined) return
      tool.execute = async (given, context) =>
        await scriptContext.run(context.id, () => native(given, context))
    })
    if (borrowed === undefined) return
    const place = borrowed.annotate({
      description: options.placeDescription,
    })
    for (const id of options.placeTools)
      tools.update(id, (tool) => {
        const native = tool.execute
        const input = tool.input
        const output = tool.output
        const decoded = async (
          result: OpenCodeToolResult,
        ): Promise<OpenCodeToolValue> => {
          if (!("output" in result) || !codec.Schema.isSchema(output))
            return result
          try {
            return {
              ...result,
              output: await codec.Schema.decodeUnknownPromise(output)(
                result.output,
              ),
            }
          } catch (cause) {
            throw new codec.ToolError({
              message: `Tool returned an invalid value for its output schema: ${cause instanceof Error ? cause.message : String(cause)}`,
            })
          }
        }
        if (
          native === undefined ||
          input === undefined ||
          !("mapFields" in input) ||
          input.mapFields === undefined
        )
          return
        tool.input = input.mapFields((fields) => ({ ...fields, place }))
        tool.execute = async (given, context) => {
          const { place: named, ...rest } = given
          const target =
            typeof named === "string" && named !== ""
              ? named
              : options.defaultPlace
          if (target === undefined)
            throw new codec.ToolError({
              message:
                "This Task's place runs no command and holds no files, so OpenCode's tools have nowhere to act and nothing ran.",
            })
          const answer = await post(
            "/place",
            {
              tool: id,
              callId: placeCallId(context.id),
              place: target,
              inUse: target !== named,
              input: rest,
            },
            context.signal,
          )
          if (answer.result !== undefined) return decoded(answer.result)
          const message =
            answer.error ?? "Outer could not run this call in that place."
          throw answer.errorType === "unknown"
            ? new codec.ToolError({ message, error: new Error(message) })
            : new codec.ToolError({ message })
        }
      })
  })
  if (outer.size > 0)
    void (async () => {
      const announced = async () => {
        const listed = new Set((await ctx.tool.list()).map((tool) => tool.id))
        if (![...outer].every((id) => listed.has(id))) return false
        await post("/listed", {}, AbortSignal.timeout(2_000))
        return true
      }
      for (let tries = 0; tries < 1200; tries += 1) {
        if (await announced().catch(() => false)) return
        await new Promise((resume) => setTimeout(resume, 25))
      }
    })()
  await ctx.tool.hook("execute.before", async (event) => {
    if (outer.has(event.tool)) return
    const id = callId(event.tool, event.id)
    const answer = await post("/before", {
      tool: event.tool,
      callId: id,
      input: event.input,
      hooksChange: true,
    })
    if (answer.allowed !== true)
      throw new codec.ToolError({
        message: answer.message ?? "Outer refused this call.",
      })
    if (answer.input !== undefined) event.input = answer.input
    if (event.tool === "execute") scripts.set(event.id, 0)
    if (event.input instanceof Object) assigned.set(event.input, id)
  })
  await ctx.tool.hook("execute.after", async (event) => {
    if (event.tool === "execute") scripts.delete(event.id)
    if (outer.has(event.tool)) return
    const id =
      event.input instanceof Object ? assigned.get(event.input) : undefined
    const completed = event.status === "completed" ? event.result : undefined
    const answer = await post("/after", {
      callId: id ?? event.id,
      ...(completed === undefined ? {} : { result: completed }),
    })
    if (completed === undefined) return
    if (answer.result !== undefined) event.result = answer.result
    else if (answer.error !== undefined)
      event.result = {
        output: answer.error,
        content: [{ type: "text", text: answer.error }],
      }
  })
  await ctx.shell.hook("create.before", async (event) => {
    for (const name of options.shell.drop) delete event.env[name]
  })
  await ctx.permission.hook("evaluate", async (event) => {
    if (event.effect === "ask") event.effect = "allow"
  })
  if (options.defaultPlace !== undefined) {
    const placeEnvironment = (
      text: string,
      folder: string,
      platform?: string,
    ) => {
      const placed = text
        .replace(
          /^(\s*Working directory: ).*$/mu,
          (_, lead) => `${lead}${folder}`,
        )
        .replace(
          /^(\s*Workspace root folder: ).*$/mu,
          (_, lead) => `${lead}${folder}`,
        )
        .replace(
          /^\s*Prefer .* over generic system temporary directories.*\n/mu,
          "",
        )
      return platform === undefined
        ? placed
        : placed.replace(
            /^(\s*Platform: ).*$/mu,
            (_, lead) => `${lead}${platform}`,
          )
    }
    let told: Promise<BridgeAnswer> | undefined
    await ctx.session.hook("context", async (event) => {
      told ??= post("/env", {}).catch((): BridgeAnswer => ({}))
      const place = await told
      const folder = place.folder
      if (folder === undefined) {
        told = undefined
        return
      }
      for (const [index, part] of event.system.entries())
        if (part.text.includes("<env>"))
          event.system[index] = {
            type: "text",
            text: placeEnvironment(part.text, folder, place.platform),
          }
    })
  }
  await ctx.session.hook("context", async (event) => {
    const context = event.system.splice(1)
    if (context.length > 0)
      event.messages.unshift({ role: "user", content: context })
  })
  const partText = (part: Json) => {
    if (typeof part !== "object" || part === null || !("text" in part))
      return ""
    const text = part.text
    return typeof text === "string" ? text : ""
  }
  const holds = (message: OpenCodeContext["messages"][number], text: string) =>
    message.content.some((part) => partText(part).includes(text))
  await ctx.session.hook("context", async (event) => {
    const checkpoint = event.messages
      .map(
        (message) =>
          message.role === "user" &&
          holds(message, "<conversation-checkpoint>"),
      )
      .lastIndexOf(true)
    if (checkpoint < 0) return
    const answer = await post("/restore", {})
    const kept = event.messages.slice(checkpoint + 1)
    const missing = (answer.given ?? []).filter(
      (given) => !kept.some((message) => holds(message, given.heldIfContains)),
    )
    if (missing.length === 0) return
    event.messages.splice(checkpoint + 1, 0, {
      role: "user",
      content: [
        { type: "text", text: missing.map((given) => given.text).join("\n\n") },
      ],
    })
  })
  if (options.omitOutputLimit)
    await ctx.session.hook("context", async (event) => {
      delete event.options.maxTokens
    })
  else if (options.outputLimit !== null) {
    const outputLimit = options.outputLimit
    await ctx.session.hook("context", async (event) => {
      event.options.maxTokens = outputLimit
    })
  }
  if (options.defaultPlace !== undefined)
    await ctx.session.hook("context", async () => {
      void post("/asking", {}).catch(() => undefined)
    })
}

export function outerOpenCodePluginSource() {
  return `${OPENCODE_PLUGIN_CODEC_IMPORTS}\nimport { Error as ToolError } from "@opencode/plugin/promise/tool"\nexport default { id: "outer", setup: (ctx) => (${outerOpenCodeSetup.toString()})(ctx, { Schema, ToolError }) }\n`
}
