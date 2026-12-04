import type { LocalAgentStore } from "@cursor/sdk"
import {
  RunnerHarnessCheckpointSchema,
  type RunnerHarnessCheckpoint,
} from "@outer/processor/executor"
import { Effect, Schema } from "effect"
import * as Base64 from "effect/encoding/Base64"

const FORMAT = "cursor.local-agent-store.v1"
const AgentSchema = Schema.StructWithRest(
  Schema.Struct({
    agentId: Schema.String,
    cwd: Schema.String,
    status: Schema.Literals(["idle", "running", "error", "archived"]),
    createdAt: Schema.Number,
    updatedAt: Schema.Number,
    latestCheckpoint: Schema.Struct({
      schemaVersion: Schema.Literal(1),
      rootBlobId: Schema.String,
    }),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)
const SnapshotSchema = Schema.Struct({
  agent: AgentSchema,
  blobs: Schema.Array(
    Schema.Struct({ id: Schema.NonEmptyString, data: Schema.String }),
  ).check(Schema.isMaxLength(4_096)),
})

export function captureCursorCheckpoint(
  store: LocalAgentStore,
  agentId: string,
) {
  return Effect.gen(function* () {
    const agent = yield* Effect.tryPromise(() => store.agents.get({ agentId }))
    const parsed = yield* Schema.decodeUnknownEffect(AgentSchema)(agent)
    const ids = yield* Effect.tryPromise(() =>
      store.checkpoints.list({ filter: { agentIds: [agentId], limit: 4_097 } }),
    )
    if (ids.nextCursor !== undefined || ids.items.length > 4_096)
      return yield* Effect.fail(
        new Error("Cursor's checkpoint has too many blobs."),
      )
    const blobs: Array<{ id: string; data: string }> = []
    let bytes = new TextEncoder().encode(JSON.stringify(parsed)).byteLength
    for (const id of ids.items) {
      const data = yield* Effect.tryPromise(() =>
        store.checkpoints.get({ agentId, blobId: id }),
      )
      if (data === null)
        return yield* Effect.fail(
          new Error("Cursor's checkpoint blob is missing."),
        )
      bytes += data.byteLength + id.length
      if (bytes > 786_000)
        return yield* Effect.fail(
          new Error("Cursor's checkpoint exceeds its byte limit."),
        )
      blobs.push({ id, data: Base64.encode(data) })
    }
    const data = JSON.stringify({
      agent: { ...parsed, status: "idle", activeRunId: null },
      blobs,
    })
    if (new TextEncoder().encode(data).byteLength > 1_048_576)
      return yield* Effect.fail(
        new Error("Cursor's checkpoint exceeds its byte limit."),
      )
    return yield* Schema.decodeUnknownEffect(RunnerHarnessCheckpointSchema)({
      format: FORMAT,
      data,
    })
  })
}

export function restoreCursorCheckpoint(
  store: LocalAgentStore,
  checkpoint: RunnerHarnessCheckpoint,
  agentId: string,
  cwd: string,
) {
  return Effect.gen(function* () {
    if (
      checkpoint.format !== FORMAT ||
      new TextEncoder().encode(checkpoint.data).byteLength > 1_048_576
    )
      return yield* Effect.fail(
        new Error("Cursor's checkpoint format or size is invalid."),
      )
    const snapshot = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(SnapshotSchema),
    )(checkpoint.data)
    if (snapshot.agent.agentId !== agentId)
      return yield* Effect.fail(
        new Error("Cursor's checkpoint belongs to another agent."),
      )
    if (
      !snapshot.blobs.some(
        (blob) => blob.id === snapshot.agent.latestCheckpoint.rootBlobId,
      )
    )
      return yield* Effect.fail(
        new Error("Cursor's checkpoint root is missing."),
      )
    const blobs = yield* Effect.forEach(snapshot.blobs, (blob) =>
      Effect.fromResult(Base64.decode(blob.data)).pipe(
        Effect.map((data) => ({ id: blob.id, data })),
      ),
    )
    for (const blob of blobs)
      yield* Effect.tryPromise(() =>
        store.checkpoints.create({ agentId, blobId: blob.id, data: blob.data }),
      )
    const agent = {
      ...snapshot.agent,
      agentId,
      cwd,
      status: "idle" as const,
      activeRunId: null,
    }
    const existing = yield* Effect.tryPromise(() =>
      store.agents.get({ agentId }),
    )
    yield* Effect.tryPromise(() =>
      existing === null
        ? store.agents.create({ agent })
        : store.agents.update({ agent }),
    )
    return yield* Effect.void
  })
}
