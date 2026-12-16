import {
  CLASSIFIER_MCP_METHOD,
  type McpClassifyRequest,
} from "@outer/gate/contracts/classifier"
import {
  HANDLE_ACTIVITY_MCP_METHOD,
  HANDLE_FILES_MCP_METHOD,
  HandleFileViewSchema,
  HANDLE_ATTACHED_MCP_METHOD,
  HANDLE_CLOSED_MCP_METHOD,
  HANDLE_CONTEXT_MCP_METHOD,
  HANDLE_DETACHED_MCP_METHOD,
  HANDLE_META,
  HANDLE_NOTIFY_CLEAR_MCP_METHOD,
  HANDLE_NOTIFY_MCP_METHOD,
  HandleActivityNoticeSchema,
  HandleAttachedAskSchema,
  HandleClosedAskSchema,
  HandleContextAskSchema,
  HandleDetachedAskSchema,
  type HandleNotifyAsk,
  type HandleNotifyClearAsk,
} from "@outer/gate/contracts/handles"
import { PLUGIN_COMMAND_MCP_METHOD } from "@outer/gate/contracts/place-server"
import { canonicalJsonBytes } from "@outer/utils/canonical-json"
import * as Hex from "effect/encoding/Hex"
import * as Crypto from "@outer/utils/crypto"
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Option,
  Queue,
  Result,
  Schema,
  Stdio,
  Stream,
  type Types,
} from "effect"
import {
  adaptiveThreshold,
  extractMentions,
  makeSwarmScorer,
  type SwarmHostBridge,
} from "#swarm/scorer"
import {
  FeedFilesSchema,
  fileQuery,
  resolveFiles,
  visibleFiles,
} from "#swarm/files"
import { parseSwarmSettingsFromEnv } from "#swarm/settings"
import { openSwarmStore, type SwarmStore, type PostRecord } from "#swarm/store"
import {
  FEED_ATTACH_TOOL,
  FEED_CREATE_TOOL,
  FEED_DETACH_TOOL,
  FEED_EDIT_TOOL,
  FEED_LIST_TOOL,
  FEED_POST_TOOL,
  FEED_READ_TOOL,
  FEED_TOOLS,
  FeedAttachInputSchema,
  FeedCreateInputSchema,
  FeedDetachInputSchema,
  FeedEditInputSchema,
  FeedListInputSchema,
  FeedPostInputSchema,
  FeedReadInputSchema,
  SWARM_SERVER_ID,
} from "#swarm/tools"

const SERVER_VERSION = "0.10.0"

const JsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number])
type JsonRpcId = Schema.Schema.Type<typeof JsonRpcIdSchema>

const MessageSchema = Schema.Struct({
  id: Schema.optional(JsonRpcIdSchema),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.JsonObject),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
})
type Message = Schema.Schema.Type<typeof MessageSchema>

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(MessageSchema),
)

const CallToolParamsSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.JsonObject),
  _meta: Schema.optional(Schema.JsonObject),
})

const CommandAskSchema = Schema.Struct({
  argv: Schema.Array(Schema.String),
  person: Schema.optional(Schema.String),
})

type JsonObject = Schema.Schema.Type<typeof Schema.JsonObject>

const listedTools = Schema.decodeUnknownSync(Schema.Json)(FEED_TOOLS)

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

const NotifyResultSchema = Schema.Struct({
  delivered: Schema.optional(Schema.Boolean),
})

const feedResult = (data: JsonObject, meta?: JsonObject): JsonObject => {
  const content = [{ type: "text", text: JSON.stringify(data) }]
  return {
    content,
    structuredContent: { ...data, content },
    ...(meta === undefined ? {} : { _meta: meta }),
  }
}

const errorResult = (message: string): JsonObject => ({
  content: [{ type: "text", text: message }],
  isError: true,
})

const decodeToolArgs = <S extends Schema.Decoder<unknown>>(
  toolName: string,
  schema: S,
  input: unknown,
): Result.Result<S["Type"], string> => {
  const decoded = Schema.decodeUnknownResult(schema)(input, { errors: "all" })
  if (Result.isSuccess(decoded)) return Result.succeed(decoded.success)
  const detail = decoded.failure.message
    .replace(/\n\s*at /gu, " at ")
    .replace(/\s*\n+\s*/gu, "; ")
    .trim()
  return Result.fail(
    detail.length > 0
      ? `Invalid ${toolName} arguments: ${detail}`
      : `Invalid ${toolName} arguments.`,
  )
}

const metaString = (
  meta: JsonObject | undefined,
  key: string,
): string | undefined => {
  const value = meta?.[key]
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined
}

const shortIdOf = (prefix: string, uuid: string) =>
  `${prefix}-${uuid.replace(/-/gu, "").slice(0, 8)}`

type SwarmCommandOutput = {
  readonly handled: boolean
  readonly exitCode: number
  readonly output: string
}

function resolveFeedInSpace(store: SwarmStore, spaceId: string, ref: string) {
  const exact = store.getFeed(ref)
  if (exact !== undefined && exact.spaceId === spaceId) return exact
  const matching = store
    .listFeedsInSpace(spaceId, { includeClosed: true })
    .filter((feed) => feed.label === ref)
  return matching.find((feed) => feed.closedAtMs === null) ?? matching[0]
}

function formatCommandOutput(
  store: SwarmStore,
  spaceId: string,
  argv: ReadonlyArray<string>,
): SwarmCommandOutput {
  const verb = argv[0]?.trim() ?? "ls"
  if (verb === "ls" || verb === "list") {
    const includeAll = argv.includes("--all")
    const feeds = store.listFeedsInSpace(spaceId, { includeClosed: includeAll })
    if (feeds.length === 0) return { handled: true, exitCode: 0, output: "" }
    const lines = feeds.map((feed) => {
      const stats = store.feedStats(feed.feedId)
      const status = feed.closedAtMs === null ? "open" : "closed"
      const subs = stats?.activeSubscriberCount ?? 0
      const posts = stats?.postCount ?? 0
      return `${feed.feedId}  ${feed.label}  [${status}, ${feed.mode}, ${String(subs)} active, ${String(posts)} posts]`
    })
    return { handled: true, exitCode: 0, output: lines.join("\n") }
  }
  if (verb === "tail") {
    const feedRef = argv[1]?.trim()
    if (feedRef === undefined || feedRef.length === 0)
      return {
        handled: true,
        exitCode: 2,
        output: "Usage: outer feed tail <feedId> [--limit N]",
      }
    const feed = resolveFeedInSpace(store, spaceId, feedRef)
    if (feed === undefined)
      return {
        handled: true,
        exitCode: 1,
        output: `Feed ${feedRef} was not found in this Space.`,
      }
    const limitFlag = argv.indexOf("--limit")
    const parsedLimit =
      limitFlag >= 0 ? Number.parseInt(argv[limitFlag + 1] ?? "", 10) : 20
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, 100)
        : 20
    const posts = [...store.recentPostsOf(feed.feedId, limit)].reverse()
    if (posts.length === 0)
      return {
        handled: true,
        exitCode: 0,
        output: `Feed ${feed.feedId} (${feed.label}) has no posts yet.`,
      }
    const lines = posts.map(
      (post) =>
        `${post.postId} [${post.kind}${post.revision > 1 ? ` r${String(post.revision)}` : ""}] ${post.authorLabel}: ${post.body}`,
    )
    return { handled: true, exitCode: 0, output: lines.join("\n") }
  }
  if (verb === "inspect") {
    const feedRef = argv[1]?.trim()
    if (feedRef === undefined || feedRef.length === 0)
      return {
        handled: true,
        exitCode: 2,
        output: "Usage: outer feed inspect <feedId>",
      }
    const feed = resolveFeedInSpace(store, spaceId, feedRef)
    const stats = feed === undefined ? undefined : store.feedStats(feed.feedId)
    if (stats === undefined)
      return {
        handled: true,
        exitCode: 1,
        output: `Feed ${feedRef} was not found in this Space.`,
      }
    const tau = adaptiveThreshold(
      Math.max(1, stats.activeSubscriberCount),
      stats.feed.filtering,
    )
    const dropRate =
      stats.scoredCount === 0
        ? "0%"
        : `${String(Math.round((stats.droppedCount / stats.scoredCount) * 100))}%`
    const lines = [
      `Feed: ${stats.feed.feedId} (${stats.feed.label})`,
      `Status: ${stats.feed.closedAtMs === null ? "open" : "closed"}`,
      `Mode: ${stats.feed.mode} (filtering: ${stats.feed.filtering}, current threshold: ${tau.toFixed(2)})`,
      `Subscribers: ${String(stats.activeSubscriberCount)} active / ${String(stats.subscriberCount)} total`,
      `Posts: ${String(stats.postCount)}`,
      `Scoring: ${String(stats.scoredCount)} scored, ${String(stats.droppedCount)} dropped (${dropRate}), ${String(stats.trailerCount)} trailer, ${String(stats.followUpCount)} follow-up, ${String(stats.steerCount)} steer, ${String(stats.readCount)} read`,
    ]
    return { handled: true, exitCode: 0, output: lines.join("\n") }
  }
  return {
    handled: true,
    exitCode: 2,
    output: `Unknown feed subcommand "${verb}". Use: outer feed ls | tail <feedId> | inspect <feedId>`,
  }
}

export function runSwarmServer() {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope
    const stdio = yield* Stdio.Stdio
    const crypto = yield* Crypto.Crypto
    const stateFolder = process.env.OUTER_HANDLE_STATE ?? "/tmp/outer-swarm"
    const spaceId = process.env.OUTER_SPACE_ID ?? "default"
    const settings = parseSwarmSettingsFromEnv(process.env.OUTER_PLUGIN_OPTIONS)
    const store = yield* openSwarmStore(stateFolder)

    const output = yield* Queue.unbounded<string>()
    yield* Stream.fromQueue(output).pipe(
      Stream.map((line) => `${line}\n`),
      Stream.run(stdio.stdout()),
      Effect.forkScoped,
    )

    const send = (message: JsonObject) =>
      Queue.offerUnsafe(output, JSON.stringify({ jsonrpc: "2.0", ...message }))

    const pending = new Map<string, Deferred.Deferred<Message>>()
    const running = new Map<string, Fiber.Fiber<unknown, unknown>>()
    let nextHostRequest = 0

    const HOST_REQUEST_TIMEOUT = Duration.seconds(60)
    const requestHost = (method: string, params: JsonObject) =>
      Effect.gen(function* () {
        nextHostRequest += 1
        const id = `outer-swarm-${String(nextHostRequest)}`
        const reply = yield* Deferred.make<Message>()
        pending.set(id, reply)
        send({ id, method, params })
        const answered = yield* Deferred.await(reply).pipe(
          Effect.timeoutOrElse({
            duration: HOST_REQUEST_TIMEOUT,
            orElse: () =>
              Effect.fail(new Error(`Swarm host request ${method} timed out.`)),
          }),
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        )
        if (answered.error !== undefined)
          return yield* Effect.fail(new Error(answered.error.message))
        return answered.result
      })

    const hostBridge: SwarmHostBridge = {
      access: (taskId, identity, raw, saved) =>
        Effect.gen(function* () {
          if (!raw.length && !saved.length) return undefined
          const result = yield* requestHost(HANDLE_FILES_MCP_METHOD, {
            taskId,
            ...identity,
            ...fileQuery(raw, saved),
          })
          return yield* Schema.decodeUnknownEffect(HandleFileViewSchema)(result)
        }).pipe(Effect.orElseSucceed(() => undefined)),
      classify: (input) => {
        const params: Types.Mutable<McpClassifyRequest> = {
          handleId: input.handleId,
          rubric: input.rubric,
          subject: input.subject,
          candidates: input.candidates.map((candidate) => ({
            id: candidate.id,
            context: candidate.context,
          })),
        }
        if (input.service !== undefined) params.service = input.service
        if (input.model !== undefined) params.model = input.model
        return requestHost(
          CLASSIFIER_MCP_METHOD,
          Schema.decodeUnknownSync(Schema.JsonObject)(params),
        )
      },
      notify: (input) => {
        const params: Types.Mutable<HandleNotifyAsk> = {
          handleId: input.handleId,
          taskId: input.taskId,
          mode: input.mode,
          text: input.text,
        }
        if (input.fallback !== undefined) params.fallback = input.fallback
        if (input.eventId !== undefined) params.eventId = input.eventId
        if (input.grantRevision !== undefined)
          params.grantRevision = input.grantRevision
        if (input.key !== undefined) params.key = input.key
        return requestHost(
          HANDLE_NOTIFY_MCP_METHOD,
          Schema.decodeUnknownSync(Schema.JsonObject)(params),
        ).pipe(
          Effect.map((response) =>
            Option.match(
              Schema.decodeUnknownOption(NotifyResultSchema)(response),
              {
                onNone: () => false,
                onSome: (parsed) => parsed.delivered === true,
              },
            ),
          ),
          Effect.catchCause(() => Effect.succeed(false)),
        )
      },
      clearNotify: (input) => {
        const params: Types.Mutable<HandleNotifyClearAsk> = {
          handleId: input.handleId,
          taskId: input.taskId,
        }
        if (input.key !== undefined) params.key = input.key
        return requestHost(
          HANDLE_NOTIFY_CLEAR_MCP_METHOD,
          Schema.decodeUnknownSync(Schema.JsonObject)(params),
        ).pipe(Effect.asVoid, Effect.ignore)
      },
    }

    const scorer = makeSwarmScorer({
      store,
      host: hostBridge,
      settings,
      scope,
    })

    for (const post of store.pendingPosts())
      yield* scorer.schedulePostScoring(post.feedId, post.postId, post.revision)

    const answerToolCall = (id: JsonRpcId, params: unknown) =>
      Effect.gen(function* () {
        const call = Schema.decodeUnknownOption(CallToolParamsSchema)(params)
        if (Option.isNone(call))
          return send({
            id,
            error: { code: -32602, message: "Invalid tool call." },
          })
        const name = call.value.name
        const args = call.value.arguments ?? {}
        const meta = call.value._meta
        const taskId = metaString(meta, "outer/task")
        if (taskId === undefined)
          return send({
            id,
            result: errorResult("Feed tools require a calling Task."),
          })
        const taskTitle = metaString(meta, "outer/task_title") ?? null
        const taskGoal = metaString(meta, "outer/task_goal") ?? null
        const authorLabel = taskTitle ?? taskId
        const now = yield* Clock.currentTimeMillis

        const operationUuid = yield* crypto.randomUUIDv4
        const callId = metaString(meta, "outer/call") ?? operationUuid
        const resourced = name === FEED_POST_TOOL || name === FEED_EDIT_TOOL
        const raw =
          resourced && args.files !== undefined
            ? Option.getOrUndefined(
                Schema.decodeUnknownOption(FeedFilesSchema)(args.files),
              )
            : []
        if (!raw)
          return send({
            id,
            result: errorResult(
              "Use a canonical relative path or a Folder alias and path for each file.",
            ),
          })
        const feeds =
          name === FEED_LIST_TOOL
            ? store.listFeedsForTask(taskId).map((feed) => feed.feedId)
            : (name === FEED_READ_TOOL ||
                  name === FEED_EDIT_TOOL ||
                  (name === FEED_POST_TOOL && args.replyTo !== undefined)) &&
                typeof args.feed === "string"
              ? [args.feed]
              : []
        const saved = store.postFiles(feeds)
        const access = yield* hostBridge.access(taskId, { callId }, raw, saved)
        const files = resolveFiles(raw, access)
        if (!files)
          return send({
            id,
            result: errorResult(
              "The Task cannot confirm access to one of the referenced files. Check its Folder alias and revision.",
            ),
          })
        const requestDigest = Hex.encode(
          yield* crypto.digest(
            "SHA-256",
            canonicalJsonBytes({
              name,
              args,
              spaceId,
              taskId,
              grant: access?.revision ?? null,
            }),
          ),
        )
        const after: Array<Effect.Effect<void>> = []
        const posted: Array<PostRecord> = []
        const execute = (): JsonObject => {
          if (name === FEED_CREATE_TOOL) {
            const decoded = decodeToolArgs(name, FeedCreateInputSchema, args)
            if (Result.isFailure(decoded)) return errorResult(decoded.failure)
            const input = decoded.success
            const feedId = shortIdOf("feed", operationUuid)
            const feed = store.createFeed({
              feedId,
              spaceId,
              label: input.label.trim(),
              topic: input.topic?.trim() ?? null,
              mode: input.mode ?? settings.mode,
              filtering: input.filtering ?? settings.filtering,
              createdByTaskId: taskId,
              createdAtMs: now,
            })
            store.upsertSubscriber({
              feedId,
              taskId,
              role: "owner",
              title: taskTitle,
              goal: taskGoal,
              attachedAtMs: now,
            })
            store.markSubscriberUsedFeed(feed.feedId, taskId, now)
            return feedResult(
              {
                feedId: feed.feedId,
                label: feed.label,
                topic: feed.topic,
                mode: feed.mode,
                filtering: feed.filtering,
                inherit: "children",
              },
              {
                [HANDLE_META]: {
                  id: feed.feedId,
                  kind: "feed",
                  action: "create",
                  label: feed.label,
                  inherit: "children",
                },
              },
            )
          }

          if (name === FEED_POST_TOOL) {
            const decoded = decodeToolArgs(name, FeedPostInputSchema, args)
            if (Result.isFailure(decoded)) return errorResult(decoded.failure)
            const input = decoded.success
            const feed = store.getFeed(input.feed)
            if (feed === undefined || feed.closedAtMs !== null)
              return errorResult(
                `Feed ${input.feed} does not exist or is closed.`,
              )
            if (input.replyTo !== undefined) {
              const parent = store.getPost(input.replyTo)
              if (
                parent === undefined ||
                parent.feedId !== feed.feedId ||
                !visibleFiles(parent.files, access)
              )
                return errorResult(
                  `Post ${input.replyTo} was not found in feed ${feed.feedId}.`,
                )
            }
            const existingSub = store.getSubscriber(feed.feedId, taskId)
            const needsAttach =
              existingSub === undefined || existingSub.detachedAtMs !== null
            if (needsAttach)
              store.upsertSubscriber({
                feedId: feed.feedId,
                taskId,
                role: "member",
                title: taskTitle,
                goal: taskGoal,
                attachedAtMs: now,
              })
            store.markSubscriberUsedFeed(feed.feedId, taskId, now)
            const postId = shortIdOf("post", operationUuid)
            const mentions = extractMentions(input.body, input.mentions)
            const post = store.insertPost({
              postId,
              feedId: feed.feedId,
              authorTaskId: taskId,
              authorLabel,
              parentPostId: input.replyTo ?? null,
              kind: input.kind ?? "update",
              body: input.body,
              tags: input.tags ?? [],
              files,
              mentions,
              createdAtMs: now,
            })
            posted.push(post)
            return feedResult(
              {
                postId: post.postId,
                feedId: feed.feedId,
                revision: post.revision,
                mentions: post.mentions,
              },
              needsAttach
                ? {
                    [HANDLE_META]: {
                      id: feed.feedId,
                      kind: "feed",
                      action: "attach",
                      label: feed.label,
                      inherit: "children",
                    },
                  }
                : undefined,
            )
          }

          if (name === FEED_EDIT_TOOL) {
            const decoded = decodeToolArgs(name, FeedEditInputSchema, args)
            if (Result.isFailure(decoded)) return errorResult(decoded.failure)
            const input = decoded.success
            const existing = store.getPost(input.postId)
            if (existing && !visibleFiles(existing.files, access))
              return errorResult("The post is not available to this Task.")
            if (existing === undefined || existing.feedId !== input.feed)
              return errorResult(
                `Post ${input.postId} was not found in feed ${input.feed}.`,
              )
            const feed = store.getFeed(existing.feedId)
            if (feed === undefined || feed.closedAtMs !== null)
              return errorResult(
                `Feed ${input.feed} does not exist or is closed.`,
              )
            if (existing.authorTaskId !== taskId)
              return errorResult(
                "Only the Task that created a post may edit it.",
              )
            const mentions = extractMentions(input.body, input.mentions)
            const updated = store.editPost({
              postId: existing.postId,
              body: input.body,
              tags: input.tags,
              files: input.files === undefined ? undefined : files,
              mentions,
              updatedAtMs: now,
            })
            if (updated === undefined)
              return errorResult("Post could not be updated.")
            posted.push(updated)
            return feedResult({
              postId: updated.postId,
              feedId: updated.feedId,
              revision: updated.revision,
            })
          }

          if (name === FEED_READ_TOOL) {
            const decoded = decodeToolArgs(name, FeedReadInputSchema, args)
            if (Result.isFailure(decoded)) return errorResult(decoded.failure)
            const input = decoded.success
            if (
              input.afterPostId !== undefined &&
              input.beforePostId !== undefined
            )
              return errorResult(
                "feed_read accepts at most one of afterPostId or beforePostId.",
              )
            const hasCursor =
              input.afterPostId !== undefined ||
              input.beforePostId !== undefined
            const hasFilter =
              input.kind !== undefined ||
              input.tag !== undefined ||
              input.author !== undefined ||
              input.replyTo !== undefined ||
              input.query !== undefined
            const view =
              input.view ?? (hasCursor || hasFilter ? "all" : "for_you")
            if (hasCursor && view !== "all")
              return errorResult(
                'feed_read cursor pagination (afterPostId / beforePostId) requires view: "all".',
              )
            const feed = store.getFeed(input.feed)
            if (feed === undefined)
              return errorResult(`Feed ${input.feed} was not found.`)
            const unreadOnly = input.unreadOnly ?? view === "for_you"
            const limit = input.limit ?? 15
            const readResult = store.readFeedPosts({
              access,
              feedId: feed.feedId,
              taskId,
              view,
              unreadOnly,
              limit,
              afterPostId: input.afterPostId,
              beforePostId: input.beforePostId,
              kind: input.kind,
              tag: input.tag,
              author: input.author,
              replyTo: input.replyTo,
              query: input.query,
              markReadAtMs: now,
            })
            if (!readResult.ok) return errorResult(readResult.error)
            store.markSubscriberUsedFeed(feed.feedId, taskId, now)
            after.push(scorer.refreshTrailerAfterRead(feed, taskId))
            const emptyReason = (() => {
              if (
                view !== "for_you" ||
                readResult.posts.length > 0 ||
                readResult.boardPostCount === 0
              )
                return undefined
              if (hasFilter)
                return `No matching unread relevant posts for this Task in view: "for_you" (board has ${readResult.boardPostCount} total ${readResult.boardPostCount === 1 ? "post" : "posts"}). Pass view: "all" (or omit view when filtering) to search the full board.`
              const parts: Array<string> = []
              if (readResult.alreadyReadCount > 0)
                parts.push(`${readResult.alreadyReadCount} already read`)
              if (readResult.filteredOutCount > 0)
                parts.push(
                  `${readResult.filteredOutCount} filtered out by relevance`,
                )
              if (readResult.ownPostCount > 0)
                parts.push(`${readResult.ownPostCount} your own`)
              const breakdown = parts.length > 0 ? ` (${parts.join(", ")})` : ""
              return `No unread relevant posts for this Task, but the board has ${readResult.boardPostCount} ${readResult.boardPostCount === 1 ? "post" : "posts"}${breakdown}. Call feed_read with view: "all" to browse the board, or filter with tag, kind, author, replyTo, or query (and maxBodyChars for compact scanning).`
            })()
            const maxBodyChars = input.maxBodyChars
            return feedResult({
              feedId: feed.feedId,
              label: feed.label,
              view,
              count: readResult.posts.length,
              totalCount: readResult.totalCount,
              boardPostCount: readResult.boardPostCount,
              ...(emptyReason === undefined ? {} : { emptyReason }),
              hasMore: readResult.hasMore,
              nextAfterPostId: readResult.nextAfterPostId,
              nextBeforePostId: readResult.nextBeforePostId,
              posts: readResult.posts.map((entry) => {
                const truncated =
                  maxBodyChars !== undefined &&
                  entry.post.body.length > maxBodyChars
                const body = truncated
                  ? `${entry.post.body.slice(0, Math.max(1, maxBodyChars - 1)).trimEnd()}…`
                  : entry.post.body
                return {
                  postId: entry.post.postId,
                  author: entry.post.authorLabel,
                  authorTaskId: entry.post.authorTaskId,
                  kind: entry.post.kind,
                  revision: entry.post.revision,
                  replyTo: entry.post.parentPostId,
                  body,
                  ...(truncated ? { bodyTruncated: true } : {}),
                  ...visibleFiles(entry.post.files, access),
                  tags: entry.post.tags,
                  score: entry.score,
                  urgent: entry.urgent,
                  reason: entry.reason,
                }
              }),
            })
          }

          if (name === FEED_ATTACH_TOOL) {
            const decoded = decodeToolArgs(name, FeedAttachInputSchema, args)
            if (Result.isFailure(decoded)) return errorResult(decoded.failure)
            const input = decoded.success
            const feed = store.getFeed(input.feed)
            if (feed === undefined || feed.closedAtMs !== null)
              return errorResult(
                `Feed ${input.feed} does not exist or is closed.`,
              )
            store.upsertSubscriber({
              feedId: feed.feedId,
              taskId,
              role: "member",
              title: taskTitle,
              goal: taskGoal,
              attachedAtMs: now,
            })
            store.markSubscriberUsedFeed(feed.feedId, taskId, now)
            return feedResult(
              {
                feedId: feed.feedId,
                label: feed.label,
                attached: true,
              },
              {
                [HANDLE_META]: {
                  id: feed.feedId,
                  kind: "feed",
                  action: "attach",
                  label: feed.label,
                  inherit: "children",
                },
              },
            )
          }

          if (name === FEED_DETACH_TOOL) {
            const decoded = decodeToolArgs(name, FeedDetachInputSchema, args)
            if (Result.isFailure(decoded)) return errorResult(decoded.failure)
            const input = decoded.success
            const existingSub = store.getSubscriber(input.feed, taskId)
            store.detachSubscriber(input.feed, taskId, now)
            after.push(scorer.clearCatchup(input.feed, taskId))
            after.push(
              hostBridge.clearNotify({ handleId: input.feed, taskId }),
              scorer.notifyPeersSettled({
                feedId: input.feed,
                detachedSubscriber: existingSub,
                detachedAtMs: now,
              }),
            )
            return feedResult(
              {
                feedId: input.feed,
                detached: true,
              },
              {
                [HANDLE_META]: {
                  id: input.feed,
                  kind: "feed",
                  action: "detach",
                },
              },
            )
          }

          if (name === FEED_LIST_TOOL) {
            const decoded = decodeToolArgs(name, FeedListInputSchema, args)
            if (Result.isFailure(decoded)) return errorResult(decoded.failure)
            const feeds = store.listFeedsForTask(taskId)
            return feedResult({
              feeds: feeds.map((feed) => {
                const unread = store
                  .unreadScoredFor(feed.feedId, taskId)
                  .filter((item) => visibleFiles(item.post.files, access))
                const stats = store.feedStats(feed.feedId, { access })
                return {
                  feedId: feed.feedId,
                  label: feed.label,
                  topic: feed.topic,
                  mode: feed.mode,
                  unreadCount: unread.length,
                  activeSubscribers: stats?.activeSubscriberCount ?? 0,
                  postCount: stats?.postCount ?? 0,
                }
              }),
            })
          }

          return errorResult(`Unknown tool ${name}.`)
        }
        const outcome = store.perform({
          callId,
          taskId,
          requestDigest,
          run: () => {
            const reply = execute()
            return { reply, post: posted[0] }
          },
        })
        if (!outcome)
          return send({
            id,
            result: errorResult(
              "This feed operation ID was already used for another request.",
            ),
          })
        if (outcome.fresh) {
          for (const post of posted)
            yield* scorer.schedulePostScoring(
              post.feedId,
              post.postId,
              post.revision,
            )
          for (const effect of after) yield* effect
        }
        return send({ id, result: outcome.reply })
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.sync(() =>
                send({ id, result: errorResult(messageOf(cause)) }),
              ),
        ),
      )

    const handleLine = (line: string) =>
      Effect.gen(function* () {
        const decoded = decodeMessage(line)
        if (Option.isNone(decoded)) return
        const message = decoded.value
        if (message.method === undefined) {
          if (message.id === undefined) return
          const waiting = pending.get(String(message.id))
          if (waiting !== undefined) yield* Deferred.succeed(waiting, message)
          return
        }
        if (message.method === "notifications/initialized") return
        if (message.method === "notifications/cancelled") {
          const requestId = Schema.decodeUnknownOption(JsonRpcIdSchema)(
            message.params?.requestId,
          )
          const fiber = Option.isSome(requestId)
            ? running.get(String(requestId.value))
            : undefined
          if (fiber !== undefined) yield* Fiber.interrupt(fiber)
          return
        }
        if (message.method === HANDLE_ACTIVITY_MCP_METHOD) {
          const activity = Schema.decodeUnknownOption(
            HandleActivityNoticeSchema,
          )(message.params)
          if (Option.isSome(activity) && activity.value.files !== undefined)
            store.recordActiveFiles({
              feedId: activity.value.handleId,
              taskId: activity.value.taskId,
              paths: activity.value.files,
            })
          return
        }
        if (message.id === undefined) return
        const id = message.id
        if (message.method === "initialize") {
          send({
            id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: SWARM_SERVER_ID, version: SERVER_VERSION },
            },
          })
          return
        }
        if (message.method === "ping") {
          send({ id, result: {} })
          return
        }
        if (message.method === "tools/list") {
          send({ id, result: { tools: listedTools } })
          return
        }
        if (message.method === HANDLE_ATTACHED_MCP_METHOD) {
          const ask = Schema.decodeUnknownOption(HandleAttachedAskSchema)(
            message.params,
          )
          if (Option.isNone(ask)) {
            send({ id, result: { ok: false } })
            return
          }
          const now = yield* Clock.currentTimeMillis
          store.upsertSubscriber({
            feedId: ask.value.handleId,
            taskId: ask.value.taskId,
            role: ask.value.role,
            title: ask.value.title ?? null,
            goal: ask.value.goal ?? null,
            attachedAtMs: now,
          })
          if (ask.value.inherited)
            yield* scorer.scheduleCatchup(ask.value.handleId, ask.value.taskId)
          send({ id, result: { ok: true } })
          return
        }
        if (message.method === HANDLE_DETACHED_MCP_METHOD) {
          const ask = Schema.decodeUnknownOption(HandleDetachedAskSchema)(
            message.params,
          )
          if (Option.isSome(ask)) {
            const now = yield* Clock.currentTimeMillis
            const existingSub = store.getSubscriber(
              ask.value.handleId,
              ask.value.taskId,
            )
            store.detachSubscriber(ask.value.handleId, ask.value.taskId, now)
            yield* scorer.clearCatchup(ask.value.handleId, ask.value.taskId)
            yield* scorer.notifyPeersSettled({
              feedId: ask.value.handleId,
              detachedSubscriber: existingSub,
              detachedAtMs: now,
            })
          }
          send({ id, result: { ok: true } })
          return
        }
        if (message.method === HANDLE_CLOSED_MCP_METHOD) {
          const ask = Schema.decodeUnknownOption(HandleClosedAskSchema)(
            message.params,
          )
          if (Option.isSome(ask)) {
            const now = yield* Clock.currentTimeMillis
            store.closeFeed(ask.value.handleId, now)
            yield* scorer.cancelFeedWork(ask.value.handleId)
          }
          send({ id, result: { ok: true } })
          return
        }
        if (message.method === HANDLE_CONTEXT_MCP_METHOD) {
          const ask = Schema.decodeUnknownOption(HandleContextAskSchema)(
            message.params,
          )
          if (Option.isNone(ask)) {
            send({ id, result: {} })
            return
          }
          store.markSubscriberStarted(
            ask.value.handleId,
            ask.value.taskId,
            yield* Clock.currentTimeMillis,
          )
          const fiber = yield* scorer
            .awaitCatchup(ask.value.handleId, ask.value.taskId)
            .pipe(
              Effect.map((content) =>
                send({
                  id,
                  result: content === undefined ? {} : { content },
                }),
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.sync(() => send({ id, result: {} })),
              ),
              Effect.ensuring(Effect.sync(() => running.delete(String(id)))),
              Effect.forkIn(scope),
            )
          running.set(String(id), fiber)
          return
        }
        if (message.method === PLUGIN_COMMAND_MCP_METHOD) {
          const ask = Schema.decodeUnknownOption(CommandAskSchema)(
            message.params,
          )
          if (Option.isNone(ask)) {
            send({
              id,
              result: {
                handled: false,
                exitCode: 2,
                output: "Invalid feed command.",
              },
            })
            return
          }
          send({
            id,
            result: formatCommandOutput(store, spaceId, ask.value.argv),
          })
          return
        }
        if (message.method === "tools/call") {
          const fiber = yield* answerToolCall(id, message.params).pipe(
            Effect.ensuring(Effect.sync(() => running.delete(String(id)))),
            Effect.forkIn(scope),
          )
          running.set(String(id), fiber)
          return
        }
        send({
          id,
          error: {
            code: -32601,
            message: `Method not found: ${message.method}`,
          },
        })
      })

    yield* stdio.stdin.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter((line) => line.trim().length > 0),
      Stream.runForEach(handleLine),
      Effect.ignore,
    )
  })
}
