import type { ExecutorPorts } from "@outer/processor/executor"
import { Effect, Option, Schedule, Schema } from "effect"
import { asRecord, trimmedString } from "#codex/codex-transcript"
import {
  CODEX_IMAGE_GENERATION_TOOL,
  CODEX_WEB_SEARCH_TOOL,
} from "#codex/native-tools"

type ProviderTool =
  | typeof CODEX_IMAGE_GENERATION_TOOL
  | typeof CODEX_WEB_SEARCH_TOOL

const operation = (path: string): ProviderTool | undefined => {
  if (path.endsWith("/alpha/search")) return CODEX_WEB_SEARCH_TOOL
  if (path.endsWith("/images/generations") || path.endsWith("/images/edits"))
    return CODEX_IMAGE_GENERATION_TOOL
  return undefined
}

const refused = (message: string) =>
  Response.json(
    {
      error: {
        message,
        type: "permission_denied",
        code: "outer_provider_refused",
      },
    },
    { status: 403 },
  )

const decodeRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
)

function providerArguments(name: ProviderTool, body: ArrayBuffer | undefined) {
  if (!body) return undefined
  const decoded = decodeRequest(new TextDecoder().decode(body))
  if (Option.isNone(decoded)) return undefined
  const input = decoded.value
  if (name === CODEX_WEB_SEARCH_TOOL) {
    const commands = asRecord(input.commands)
    return Object.keys(commands).length > 0 ? commands : undefined
  }
  if (typeof input.prompt !== "string") return undefined
  return {
    prompt: input.prompt,
    transparent_background: input.background === "transparent",
    ...(Array.isArray(input.images)
      ? { num_last_images_to_include: input.images.length }
      : {}),
  }
}

export class CodexHostedCalls {
  readonly #enabled: ReadonlySet<string>
  readonly #pending = new Map<string, ProviderTool>()
  readonly #outcomes = new Map<string, string | null>()
  constructor(enabled: ReadonlySet<string>) {
    this.#enabled = enabled
  }

  observe(
    method: string,
    params: Schema.Schema.Type<typeof Schema.Json> | undefined,
  ) {
    if (method === "turn/completed") {
      this.#pending.clear()
      this.#outcomes.clear()
    }
    const item = asRecord(asRecord(params).item)
    const id = trimmedString(item.id)
    if (!id) return undefined
    if (
      method === "item/completed" &&
      (item.type === "webSearch" || item.type === "imageGeneration")
    ) {
      this.#pending.delete(id)
      const result = this.#outcomes.get(id)
      this.#outcomes.delete(id)
      if (result === undefined)
        return "The provider did not confirm this operation."
      return result ?? undefined
    }
    if (method !== "item/started") return undefined
    if (item.type === "webSearch") this.#pending.set(id, CODEX_WEB_SEARCH_TOOL)
    if (item.type === "imageGeneration")
      this.#pending.set(id, CODEX_IMAGE_GENERATION_TOOL)
    return undefined
  }

  #claim(tool: ProviderTool) {
    const waiting = [...this.#pending].filter(([, name]) => name === tool)
    if (waiting.length > 1) {
      for (const [id] of waiting) this.#pending.delete(id)
      return null
    }
    const id = waiting[0]?.[0]
    if (id) this.#pending.delete(id)
    return id
  }

  async send(
    ports: ExecutorPorts,
    request: Request,
    path: string,
    body: ArrayBuffer | undefined,
    dispatch: () => Promise<Response>,
  ) {
    const toolName = operation(path)
    if (!toolName) return dispatch()
    if (request.method !== "POST" || !this.#enabled.has(toolName))
      return refused("The Task does not have this provider capability.")
    const args = providerArguments(toolName, body)
    if (!args) return refused("Outer could not check this provider operation.")
    const toolCallId = await Effect.runPromise(
      Effect.suspend(() => {
        const id = this.#claim(toolName)
        return id === undefined ? Effect.fail("missing") : Effect.succeed(id)
      }).pipe(
        Effect.retry({ times: 40, schedule: Schedule.spaced(25) }),
        Effect.option,
        Effect.map(Option.getOrUndefined),
      ),
      { signal: request.signal },
    )
    if (!toolCallId)
      return refused(
        "This provider operation has no unambiguous pending Codex call.",
      )
    this.#outcomes.set(
      toolCallId,
      "The provider did not confirm this operation.",
    )
    const approval = await ports.authorizeNativeTool({
      toolName,
      toolCallId,
      arguments: args,
    })
    if (
      approval.decision === "deny" ||
      request.signal.aborted ||
      !this.#outcomes.has(toolCallId)
    ) {
      const message =
        approval.decision === "deny"
          ? approval.message
          : "The Task stopped this provider call."
      if (this.#outcomes.has(toolCallId))
        this.#outcomes.set(toolCallId, message)
      return refused(message)
    }
    const response = await dispatch()
    if (this.#outcomes.has(toolCallId))
      this.#outcomes.set(
        toolCallId,
        response.ok
          ? null
          : `The provider refused this operation (HTTP ${response.status}).`,
      )
    return response
  }
}
