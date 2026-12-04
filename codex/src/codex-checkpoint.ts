import type { CodexAppServerConnection } from "#codex/codex-app-server"
import { processorFailure } from "#codex/codex-harness"
import { asRecord, trimmedString } from "#codex/codex-transcript"
import {
  RunnerHarnessCheckpointSchema,
  type RunnerHarnessCheckpoint,
} from "@outer/processor/executor"
import { Effect, FileSystem, Option, Schema } from "effect"

const CODEX_CHECKPOINT_FORMAT = "codex.response-items.v1"
const CHECKPOINT_READ_BYTES = 2_097_152
const ResponseItemsSchema = Schema.Array(
  Schema.Record(Schema.String, Schema.Json),
)
const CompactedLineSchema = Schema.Struct({
  type: Schema.Literal("compacted"),
  payload: Schema.Struct({
    message: Schema.String,
    replacement_history: Schema.NullOr(ResponseItemsSchema),
  }),
})
const decodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
)
const decodeJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json))
const decodeKinds = Schema.decodeUnknownOption(Schema.Array(Schema.String))
const CODEX_STARTING_TOOLS_ITEM = "additional_tools"
const CODEX_STARTING_CONTEXT_KINDS = new Set([
  "model.base_instructions",
  "generic.developer_instructions",
  "managed_config.developer_instructions",
  "permissions.instructions",
  "permissions.approved_command_prefix_saved",
  "collaboration_mode.instructions",
  "persistent_mode.instructions",
  "multi_agent.role_instructions",
  "multi_agent.mode_instructions",
  "multi_agent.usage_hint",
  "multi_agent.model_catalog",
  "environments.environment_context",
  "environments.instructions",
  "agents_md.instructions",
  "apps.instructions",
  "plugins.usage_instructions",
  "plugins.recommendations",
  "skills.catalog",
  "skills.instructions",
  "host_skills.instructions",
  "cloud_skills.instructions",
  "git_attribution.instructions",
  "memories.instructions",
  "tools.deferred_namespaces",
  "token_budget.context_window",
  "token_budget.context_window_guidance",
  "notes.thread_hint",
])

function jsonArray(
  value: typeof Schema.Json.Type | undefined,
): ReadonlyArray<typeof Schema.Json.Type> {
  return Option.getOrElse(decodeJsonArray(value), () => [])
}

function withoutCodexStartingContext(
  item: (typeof ResponseItemsSchema.Type)[number],
) {
  if (item.type === CODEX_STARTING_TOOLS_ITEM) return []
  const metadata = asRecord(item.internal_chat_message_metadata_passthrough)
  const kinds = Option.getOrElse(
    decodeKinds(metadata.content_item_kinds),
    () => [],
  )
  const content = jsonArray(item.content)
  if (
    item.type !== "message" ||
    content.length !== kinds.length ||
    !kinds.some((kind) => CODEX_STARTING_CONTEXT_KINDS.has(kind))
  )
    return [item]
  const kept = content.flatMap((part, index) => {
    const kind = kinds[index]
    return kind === undefined || CODEX_STARTING_CONTEXT_KINDS.has(kind)
      ? []
      : [{ part, kind, index }]
  })
  if (kept.length === 0) return []
  const partMetadata = jsonArray(metadata.content_item_metadata)
  const passthrough = {
    ...metadata,
    content_item_kinds: kept.map(({ kind }) => kind),
  }
  return [
    {
      ...item,
      content: kept.map(({ part }) => part),
      internal_chat_message_metadata_passthrough:
        partMetadata.length === content.length
          ? {
              ...passthrough,
              content_item_metadata: kept.map(
                ({ index }) => partMetadata[index] ?? null,
              ),
            }
          : passthrough,
    },
  ]
}

function closeCodexInterruptedCalls(items: typeof ResponseItemsSchema.Type) {
  const answered = new Set(
    items.flatMap((item) =>
      item.type === "function_call_output" ||
      item.type === "custom_tool_call_output"
        ? [item.call_id]
        : [],
    ),
  )
  return [
    ...items,
    ...items.flatMap((item) => {
      const callId = trimmedString(item.call_id)
      if (
        callId === undefined ||
        (item.type !== "function_call" &&
          item.type !== "custom_tool_call" &&
          item.type !== "local_shell_call") ||
        answered.has(callId)
      )
        return []
      return [
        {
          type:
            item.type === "custom_tool_call"
              ? "custom_tool_call_output"
              : "function_call_output",
          call_id: callId,
          output:
            "This call was interrupted without a result and may have run. Check its effect before making a new call. It is not rerun.",
        },
      ]
    }),
  ]
}

export function captureCodexCheckpoint(
  connection: Pick<CodexAppServerConnection, "request">,
  threadId: string,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const thread = asRecord(
      asRecord(
        yield* connection.request("thread/read", {
          threadId,
          includeTurns: false,
        }),
      ).thread,
    )
    const path = trimmedString(thread.path)
    if (path === undefined)
      return yield* processorFailure(
        "Codex did not expose its native checkpoint path.",
      )
    const text = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(path)
        const info = yield* file.stat
        const offset =
          info.size > BigInt(CHECKPOINT_READ_BYTES)
            ? info.size - BigInt(CHECKPOINT_READ_BYTES)
            : 0n
        yield* file.seek(offset, "start")
        const chunk = yield* file.readAlloc(CHECKPOINT_READ_BYTES)
        const tail = Option.isNone(chunk)
          ? ""
          : new TextDecoder().decode(chunk.value)
        return offset === 0n ? tail : tail.slice(tail.indexOf("\n") + 1)
      }),
    )
    for (const line of text.split("\n").reverse()) {
      const parsed = decodeLine(line)
      if (Option.isNone(parsed) || parsed.value.type !== "compacted") continue
      const compacted = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(CompactedLineSchema),
      )(line)
      const items = compacted.payload.replacement_history
      if (items === null)
        return yield* processorFailure(
          "Codex's compaction has no restorable native context.",
        )
      const data = JSON.stringify(closeCodexInterruptedCalls(items))
      if (new TextEncoder().encode(data).byteLength > 1_048_576)
        return yield* processorFailure(
          "Codex's native compaction checkpoint exceeds its byte limit.",
        )
      const checkpoint = yield* Schema.decodeUnknownEffect(
        RunnerHarnessCheckpointSchema,
      )({
        format: CODEX_CHECKPOINT_FORMAT,
        data,
      })
      return {
        summary: compacted.payload.message,
        firstKeptEntryId: null,
        retainedContext: "",
        checkpoint,
      }
    }
    return yield* processorFailure(
      "Codex's compaction checkpoint is absent from the bounded native tail.",
    )
  })
}

export function restoreCodexCheckpoint(
  connection: Pick<CodexAppServerConnection, "request">,
  threadId: string,
  checkpoint: RunnerHarnessCheckpoint,
) {
  return Effect.gen(function* () {
    if (checkpoint.format !== CODEX_CHECKPOINT_FORMAT)
      return yield* processorFailure(
        `Codex cannot restore checkpoint format ${checkpoint.format}.`,
      )
    const items = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(ResponseItemsSchema),
    )(checkpoint.data)
    yield* connection.request("thread/inject_items", {
      threadId,
      items: closeCodexInterruptedCalls(
        items.flatMap(withoutCodexStartingContext),
      ),
    })
    return yield* Effect.void
  })
}
