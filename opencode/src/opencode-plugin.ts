import type { Schema } from "effect"
type Json = Schema.Schema.Type<typeof Schema.Json>

export type OpenCodeOuterPluginOptions = {
  readonly bridge: string
  readonly provider: string
  readonly modelPackage: string | null | undefined
  readonly outerTools: ReadonlyArray<string>
  readonly omitOutputLimit: boolean
  readonly outputLimit: number | null
  readonly shell: {
    readonly drop: ReadonlyArray<string>
  }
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

type BridgeAnswer = {
  readonly given?: ReadonlyArray<{
    readonly text: string
    readonly heldIfContains: string
  }>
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
        readonly remove: (id: string) => void
      }) => void,
    ) => Promise<object>
    readonly list: () => Promise<ReadonlyArray<{ readonly id: string }>>
    readonly hook: (
      name: "execute.before",
      callback: (event: { readonly tool: string }) => Promise<void>,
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
  const outer = new Set(options.outerTools)
  await ctx.model.transform((models) => {
    for (const model of models.list())
      if (
        model.providerID !== options.provider ||
        (options.modelPackage !== undefined &&
          (model.package ?? null) !== options.modelPackage)
      )
        models.remove(model.providerID, model.id)
  })
  await ctx.tool.transform((tools) => {
    for (const tool of tools.list())
      if (!outer.has(tool.id)) tools.remove(tool.id)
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
    throw new codec.ToolError({
      message: "Use an authorized Outer program in this Task.",
    })
  })
  await ctx.shell.hook("create.before", async (event) => {
    for (const name of options.shell.drop) delete event.env[name]
  })
  await ctx.permission.hook("evaluate", async (event) => {
    if (event.effect === "ask") event.effect = "allow"
  })
  await ctx.session.hook("context", async (event) => {
    for (const [index, part] of event.system.entries()) {
      if (!part.text.includes("<env>")) continue
      event.system[index] = {
        type: "text",
        text: part.text
          .replace(
            /^\s*(?:Working directory|Workspace root folder|Platform): .*$/gmu,
            "",
          )
          .replace(
            /^\s*Prefer .* over generic system temporary directories.*\n/mu,
            "",
          ),
      }
    }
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
}

export function outerOpenCodePluginSource() {
  return `import { Error as ToolError } from "@opencode/plugin/promise/tool"\nexport default { id: "outer", setup: (ctx) => (${outerOpenCodeSetup.toString()})(ctx, { ToolError }) }\n`
}
