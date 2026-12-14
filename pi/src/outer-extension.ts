import type {
  ExecutorAfterCompaction,
  ExecutorPorts,
} from "@outer/processor/executor"
import type { ProcessorHarnessChangedToolArguments } from "@outer/processor/harness-runtime"
import type {
  ContextEvent,
  ExtensionFactory,
  McpExposure,
  ToolCallEvent,
  ToolCallEventResult,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent"
import { Option, Schema } from "effect"
import {
  placeArgumentOf,
  PI_NO_PLACE,
  PI_PLACE_TOOL_NAMES,
  type PiPlaces,
} from "#pi/pi-places"

function blocked(reason: string): ToolCallEventResult {
  return { block: true, reason }
}

function runChangedInput(
  event: ToolCallEvent,
  changed: ProcessorHarnessChangedToolArguments,
) {
  for (const key of Object.keys(event.input))
    if (!Object.hasOwn(changed, key)) Reflect.deleteProperty(event.input, key)
  Object.assign(event.input, changed)
}

const PiToolResultSchema = Schema.Struct({
  content: Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
      Schema.Struct({
        type: Schema.Literal("image"),
        data: Schema.String,
        mimeType: Schema.String,
      }),
    ]),
  ),
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Json),
})

function failedResult(message: string): ToolResultEventResult {
  return { content: [{ type: "text", text: message }], isError: true }
}

type PiContextMessage = ContextEvent["messages"][number]

const PI_FOLDER_INSTRUCTIONS_MESSAGE = "outer-folder-instructions"

function messageHolds(message: PiContextMessage, text: string) {
  if (message.role !== "user" && message.role !== "custom") return false
  return typeof message.content === "string"
    ? message.content.includes(text)
    : message.content.some(
        (part) => part.type === "text" && part.text.includes(text),
      )
}

function withFolderInstructionsAfterCompaction(
  messages: ReadonlyArray<PiContextMessage>,
  afterCompaction: ExecutorAfterCompaction | undefined,
) {
  if (afterCompaction === undefined) return undefined
  const summary = messages
    .map((message) => message.role === "compactionSummary")
    .lastIndexOf(true)
  if (summary < 0) return undefined
  const kept = messages.slice(summary + 1)
  const missing = afterCompaction.given.filter(
    (given) =>
      !kept.some((message) => messageHolds(message, given.heldIfContains)),
  )
  if (missing.length === 0) return undefined
  const given: PiContextMessage = {
    role: "custom",
    customType: PI_FOLDER_INSTRUCTIONS_MESSAGE,
    content: missing.map((entry) => entry.text).join("\n\n"),
    display: false,
    timestamp: Date.now(),
  }
  return [...messages.slice(0, summary + 1), given, ...kept]
}

export function outerGovernanceExtension(input: {
  readonly ports: Pick<
    ExecutorPorts,
    "authorizeNativeTool" | "recordNativeToolResult" | "hookNativeToolResult"
  >
  readonly outerTools: ReadonlyMap<string, McpExposure>
  readonly observe: (toolName: string, toolCallId: string) => void
  readonly afterCompaction: () => ExecutorAfterCompaction | undefined
  readonly places: PiPlaces
}): ExtensionFactory {
  return (pi) => {
    pi.on("context", (event) => {
      const messages = withFolderInstructionsAfterCompaction(
        event.messages,
        input.afterCompaction(),
      )
      return messages === undefined ? undefined : { messages }
    })
    pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.sections.cwd =
        "Relative paths start in the Task's workspace on the selected Place."
      event.systemPromptOptions.sections.docs =
        "Pi runs inside Outer here, with Pi's extensions, prompt templates, themes and terminal interface switched off, so Pi's own documentation and examples are not installed; Outer's instructions say what this Task can use."
    })
    pi.on("tool_call", async (event: ToolCallEvent) => {
      const outerExposure = input.outerTools.get(event.toolName)
      if (outerExposure !== undefined) {
        if (outerExposure !== "direct" && event.parentToolCallId === undefined)
          return blocked(
            `${event.toolName} is reachable only from a program in this Task.`,
          )
        input.observe(event.toolName, event.toolCallId)
        return undefined
      }
      if (event.parentToolCallId === undefined)
        return blocked("Use program_run to work in this Task’s workspace.")
      const placed = PI_PLACE_TOOL_NAMES.includes(event.toolName)
      const place = placed
        ? input.places.target(placeArgumentOf(event.input))
        : undefined
      if (placed && place === undefined) return blocked(PI_NO_PLACE)
      const decision = await input.ports.authorizeNativeTool({
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        arguments: event.input,
        runsChangedInput: true,
        returnsChangedResult: true,
        ...(place === undefined ? {} : { place: place }),
      })
      if (decision.decision !== "allow") return blocked(decision.message)
      if (decision.changedArguments !== undefined)
        runChangedInput(event, decision.changedArguments)
      return undefined
    })
    pi.on(
      "tool_result",
      async (event): Promise<ToolResultEventResult | undefined> => {
        if (input.outerTools.has(event.toolName)) {
          if (
            event.toolName === "places" ||
            event.toolName.endsWith("_places")
          ) {
            input.places.clearFolders()
          }
          return undefined
        }
        const content = event.content
        await input.ports.recordNativeToolResult({
          toolCallId: event.toolCallId,
        })
        const hooked = await input.ports.hookNativeToolResult({
          toolCallId: event.toolCallId,
          result: {
            content,
            isError: event.isError,
            ...(event.structuredContent === undefined
              ? {}
              : { structuredContent: event.structuredContent }),
          },
        })
        if (hooked.kind === "unchanged") return undefined
        if (hooked.kind === "failed") return failedResult(hooked.message)
        const changed = Schema.decodeUnknownOption(PiToolResultSchema)(
          hooked.result,
        )
        if (Option.isNone(changed))
          return failedResult(
            `A plugin's after hook changed this ${event.toolName} call's result into one Pi cannot return, so it was replaced with this error.`,
          )
        return {
          ...changed.value,
          content: changed.value.content.map((part) => ({ ...part })),
        }
      },
    )
  }
}
