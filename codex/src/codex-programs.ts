import type { ExecutorPorts, ExecutorToolSpec } from "@outer/processor/executor"
import { isProgramTool } from "@outer/processor/program-settle-rule"
import { Option, Schema } from "effect"
import { asRecord } from "#codex/codex-transcript"

const decodeProgramCall = Schema.decodeUnknownOption(
  Schema.Struct({
    callId: Schema.NonEmptyString,
    tool: Schema.NonEmptyString,
    namespace: Schema.optional(Schema.Null),
    arguments: Schema.Record(Schema.String, Schema.Json),
    turnId: Schema.NonEmptyString,
    threadId: Schema.NonEmptyString,
  }),
)

export function codexPrograms(tools: ReadonlyArray<ExecutorToolSpec>) {
  return tools
    .filter((t) => isProgramTool(t.name))
    .map((t) => ({
      type: "function",
      name: t.name,
      description: t.description ?? t.name,
      inputSchema: Schema.decodeUnknownSync(Schema.Json)(t.parameters),
      deferLoading: false,
    }))
}

function codexProgramContent(part: Schema.Json): Schema.Json {
  const p = asRecord(part)
  if (
    p.type === "input_image" &&
    typeof p.imageUrl === "string" &&
    p.imageUrl.startsWith("data:image/")
  )
    return { type: "inputImage", imageUrl: p.imageUrl }
  if (
    (p.type === "image" || p.type === "audio") &&
    typeof p.mimeType === "string" &&
    p.mimeType.startsWith(p.type + "/") &&
    typeof p.data === "string"
  ) {
    const url = `data:${p.mimeType};base64,${p.data}`
    return p.type === "image"
      ? { type: "inputImage", imageUrl: url }
      : { type: "inputAudio", audioUrl: url }
  }
  return {
    type: "inputText",
    text:
      typeof p.text === "string"
        ? p.text
        : typeof part === "string"
          ? part
          : JSON.stringify(part),
  }
}

export async function answerCodexProgram(input: {
  readonly params: Schema.Json | undefined
  readonly threadId: string | undefined
  readonly turnId: string | undefined
  readonly programs: ReadonlySet<string>
  readonly ports: Pick<ExecutorPorts, "callTool">
  readonly running: Set<AbortController>
}): Promise<Record<string, Schema.Json>> {
  const call = decodeProgramCall(input.params)
  if (
    Option.isNone(call) ||
    call.value.threadId !== input.threadId ||
    call.value.turnId !== input.turnId ||
    !input.programs.has(call.value.tool) ||
    !isProgramTool(call.value.tool)
  )
    return {
      success: false,
      errorMessage: "This program is not available in the current Task turn.",
    }
  const controller = new AbortController()
  input.running.add(controller)
  try {
    const result = await input.ports.callTool({
      name: call.value.tool,
      toolCallId: call.value.callId,
      arguments: call.value.arguments,
      signal: controller.signal,
    })
    const record = asRecord(result)
    const parts = Array.isArray(record.content) ? record.content : [result]
    return {
      success: record.isError !== true,
      contentItems: parts.map(codexProgramContent),
    }
  } catch (error) {
    return {
      success: false,
      errorMessage:
        error instanceof Error
          ? error.message
          : "Outer could not finish this program.",
    }
  } finally {
    input.running.delete(controller)
  }
}
