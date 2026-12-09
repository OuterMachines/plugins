import type {
  ProcessorHarnessLocalEndpoint,
  ProcessorHarnessLocalHandler,
} from "@outer/processor/harness-runtime"
import { Option, Schema } from "effect"

const ENVIRONMENT_OPENING =
  "You have been invoked in the following environment: \n"
const DROPPED_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
])

export const ClaudePlaceFactsSchema = Schema.Struct({
  folder: Schema.String,
  platform: Schema.optionalKey(Schema.String),
  shell: Schema.optionalKey(Schema.String),
  osVersion: Schema.optionalKey(Schema.String),
})
export type ClaudePlaceFacts = Schema.Schema.Type<typeof ClaudePlaceFactsSchema>

const TextBlockSchema = Schema.StructWithRest(
  Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  [Schema.Record(Schema.String, Schema.Json)],
)
const ContentSchema = Schema.Union([
  Schema.String,
  Schema.Array(TextBlockSchema),
])
const MessageSchema = Schema.StructWithRest(
  Schema.Struct({
    role: Schema.String,
    content: Schema.optional(ContentSchema),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)
const RequestSchema = Schema.StructWithRest(
  Schema.Struct({
    system: Schema.optional(ContentSchema),
    messages: Schema.optional(Schema.Array(MessageSchema)),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)
const decodeRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(RequestSchema),
)

type Content = Schema.Schema.Type<typeof ContentSchema>

function placedEnvironment(text: string, facts: ClaudePlaceFacts) {
  const opening = text.indexOf(ENVIRONMENT_OPENING)
  if (opening < 0) return text
  const start = opening + ENVIRONMENT_OPENING.length
  const lines = text.slice(start).split("\n")
  const kept: Array<string> = []
  let index = 0
  for (; index < lines.length; index++) {
    const line = lines[index] ?? ""
    if (!line.startsWith(" - ") && !line.startsWith("  - ")) break
    if (line.startsWith(" - Primary working directory: ")) {
      kept.push(` - Primary working directory: ${facts.folder}`)
      continue
    }
    if (line === " - Additional working directories:") {
      while ((lines[index + 1] ?? "").startsWith("  - ")) index += 1
      continue
    }
    if (line.startsWith(" - Platform: ") && facts.platform !== undefined) {
      kept.push(` - Platform: ${facts.platform}`)
      continue
    }
    if (line.startsWith(" - Shell: ") && facts.shell !== undefined) {
      kept.push(` - Shell: ${facts.shell}`)
      continue
    }
    if (line.startsWith(" - OS Version: ") && facts.osVersion !== undefined) {
      kept.push(` - OS Version: ${facts.osVersion}`)
      continue
    }
    kept.push(line)
  }
  return `${text.slice(0, start)}${[...kept, ...lines.slice(index)].join("\n")}`
}

function placedContent(content: Content, facts: ClaudePlaceFacts): Content {
  return typeof content === "string"
    ? placedEnvironment(content, facts)
    : content.map((block) =>
        block.type === "text" && block.text !== undefined
          ? { ...block, text: placedEnvironment(block.text, facts) }
          : block,
      )
}

function claudePlacedRequest(body: string, facts: ClaudePlaceFacts) {
  if (!body.includes(ENVIRONMENT_OPENING.trimEnd())) return body
  const decoded = decodeRequest(body)
  if (Option.isNone(decoded)) return body
  const request = decoded.value
  const placed = { ...request }
  if (request.system !== undefined)
    placed.system = placedContent(request.system, facts)
  if (request.messages !== undefined)
    placed.messages = request.messages.map((message) =>
      message.role === "system" && message.content !== undefined
        ? { ...message, content: placedContent(message.content, facts) }
        : message,
    )
  return JSON.stringify(placed)
}

const PLACE_FACTS_WAIT_MS = 100

export function serveClaudeModelRelay(input: {
  readonly serveLocalHttp: (
    handler: ProcessorHarnessLocalHandler,
  ) => Promise<ProcessorHarnessLocalEndpoint>
  readonly target: string
  readonly facts: () => Promise<ClaudePlaceFacts | undefined>
  readonly asked: () => void
}) {
  const target = input.target.replace(/\/$/u, "")
  const handler: ProcessorHarnessLocalHandler = async (request) => {
    const url = new URL(request.url)
    const path = `${url.pathname}${url.search}`
    const headers = new Headers()
    request.headers.forEach((value, name) => {
      if (!DROPPED_HEADERS.has(name.toLowerCase())) headers.set(name, value)
    })
    const sent =
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : await request.text()
    const facts =
      sent === undefined
        ? undefined
        : await Promise.race([
            input.facts().catch(() => undefined),
            new Promise<undefined>((done) =>
              setTimeout(() => done(undefined), PLACE_FACTS_WAIT_MS),
            ),
          ])
    const init: RequestInit = {
      method: request.method,
      headers,
      signal: request.signal,
    }
    if (sent !== undefined)
      init.body = facts === undefined ? sent : claudePlacedRequest(sent, facts)
    const answering = fetch(`${target}${path}`, init)
    if (sent !== undefined) input.asked()
    const answered = await answering
    const answeredHeaders = new Headers(answered.headers)
    answeredHeaders.delete("content-encoding")
    answeredHeaders.delete("content-length")
    return new Response(answered.body, {
      status: answered.status,
      statusText: answered.statusText,
      headers: answeredHeaders,
    })
  }
  return input.serveLocalHttp(handler)
}
