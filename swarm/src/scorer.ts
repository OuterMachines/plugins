import {
  McpClassifyResultSchema,
  type McpClassifyScore,
} from "@outer/gate/contracts/classifier"
import type {
  HandleNotifyFallback,
  HandleNotifyMode,
} from "@outer/gate/contracts/handles"
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Option,
  Schema,
  type Scope,
} from "effect"
import * as Semaphore from "effect/Semaphore"
import {
  type FeedFile,
  type FeedFilesSchema,
  type FileView,
  fileKey,
  visibleFiles,
} from "#swarm/files"
import type { ResolvedSwarmSettings, SwarmFiltering } from "#swarm/settings"
import type {
  FeedRecord,
  PostRecord,
  SubscriberRecord,
  SwarmStore,
} from "#swarm/store"

const CATCHUP_TIMEOUT = Duration.millis(1_800)
const CATCHUP_RECENT_POSTS = 40
const CATCHUP_MAX_ITEMS = 6
const CLASSIFY_BATCH_SIZE = 24
const SCORE_CONCURRENCY = 4

const MENTION_PATTERN = /(?:^|[^\w.])@([a-zA-Z0-9][a-zA-Z0-9._:/-]{0,63})/gu

const decodeClassifyResult = Schema.decodeUnknownOption(McpClassifyResultSchema)

export type SwarmHostBridge = {
  readonly access: (
    taskId: string,
    identity: { readonly callId: string } | { readonly handleId: string },
    raw: typeof FeedFilesSchema.Type,
    saved: readonly FeedFile[],
  ) => Effect.Effect<FileView>
  readonly classify: (input: {
    readonly handleId: string
    readonly rubric: string
    readonly subject: string
    readonly candidates: ReadonlyArray<{
      readonly id: string
      readonly context: string
    }>
    readonly service?: string | undefined
    readonly model?: string | undefined
  }) => Effect.Effect<Schema.Json | undefined, Error>
  readonly notify: (input: {
    readonly handleId: string
    readonly taskId: string
    readonly mode: HandleNotifyMode
    readonly eventId?: string
    readonly grantRevision?: string | undefined
    readonly fallback?: HandleNotifyFallback | undefined
    readonly key?: string | undefined
    readonly text: string
  }) => Effect.Effect<boolean>
  readonly clearNotify: (input: {
    readonly handleId: string
    readonly taskId: string
    readonly key?: string | undefined
  }) => Effect.Effect<void>
}

export function extractMentions(
  body: string,
  explicit?: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const found = new Set<string>()
  for (const item of explicit ?? []) {
    const trimmed = item
      .trim()
      .replace(/^@/u, "")
      .replace(/[.,:;!?)]+$/u, "")
    if (trimmed.length >= 2) found.add(trimmed)
  }
  for (const match of body.matchAll(MENTION_PATTERN)) {
    const token = match[1]?.trim().replace(/[.,:;!?)]+$/u, "")
    if (token !== undefined && token.length >= 2) found.add(token)
  }
  return [...found]
}

export function adaptiveThreshold(
  activeSubscriberCount: number,
  filtering: SwarmFiltering,
): number {
  const base = 0.35 + 0.11 * Math.log2(Math.max(1, activeSubscriberCount / 8))
  const shift = filtering === "quiet" ? 0.1 : filtering === "chatty" ? -0.1 : 0
  return Math.min(0.78, Math.max(0.35, base + shift))
}

function normalizedSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
}

function matchesMention(
  mention: string,
  subscriber: SubscriberRecord,
): boolean {
  const needle = mention.trim().toLowerCase()
  if (needle.length === 0) return false
  const taskLower = subscriber.taskId.toLowerCase()
  if (needle === taskLower) return true
  if (
    needle.length >= 4 &&
    (taskLower.endsWith(`:${needle}`) ||
      taskLower.endsWith(`_${needle}`) ||
      taskLower.endsWith(`-${needle}`))
  )
    return true
  if (subscriber.title !== null) {
    const titleLower = subscriber.title.trim().toLowerCase()
    if (needle === titleLower || needle === normalizedSlug(titleLower))
      return true
  }
  return false
}

function previewOf(body: string, max = 140): string {
  const compact = body.replace(/\s+/gu, " ").trim()
  return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`
}

function postSubjectText(post: PostRecord): string {
  const parts = [
    `[${post.kind}] ${post.authorLabel}:`,
    post.body,
    ...(post.tags.length === 0 ? [] : [`Tags: ${post.tags.join(", ")}`]),
  ]
  return parts.join("\n")
}

function subscriberCandidateText(subscriber: SubscriberRecord): string {
  const parts = [
    ...(subscriber.title === null ? [] : [`Title: ${subscriber.title}`]),
    ...(subscriber.goal === null ? [] : [`Goal: ${subscriber.goal}`]),
  ]
  return parts.length === 0 ? `Task ${subscriber.taskId}` : parts.join("\n")
}

function fallbackLexicalRelevance(
  subject: string,
  candidate: string,
): McpClassifyScore {
  const tokens = (text: string) =>
    new Set(
      (text.toLowerCase().match(/[a-z0-9_.-]{3,}/gu) ?? []).filter(
        (token) => token.length >= 3,
      ),
    )
  const left = tokens(subject)
  const right = tokens(candidate)
  if (left.size === 0 || right.size === 0) return { id: "", score: 0 }
  let overlap = 0
  for (const token of left) if (right.has(token)) overlap += 1
  const score = Math.min(
    1,
    (overlap / Math.max(3, Math.min(left.size, right.size))) * 0.9,
  )
  return {
    id: "",
    score,
    ...(overlap > 0 ? { reason: `${String(overlap)} shared terms` } : {}),
  }
}

function fileOverlap(post: PostRecord, subscriber: SubscriberRecord) {
  const keys = new Set(subscriber.activeFiles.map(fileKey))
  return post.files.some((file) => {
    const key = fileKey(file)
    return key !== null && keys.has(key)
  })
}

const POST_FANOUT_RUBRIC =
  "Score how relevant this swarm board post is to each subscriber agent's current goal and active files (0.0 irrelevant noise, 1.0 directly impacts their work or files). Mark urgent only for contradictions, blockers, regressions, or explicit stop/revert instructions affecting that subscriber."

const CATCHUP_RUBRIC =
  "Score how important each earlier swarm board post is for a newly spawned worker agent catching up on context for its task goal (0.0 irrelevant, 1.0 essential context, decisions, or blockers)."

export function makeSwarmScorer(input: {
  readonly store: SwarmStore
  readonly host: SwarmHostBridge
  readonly settings: ResolvedSwarmSettings
  readonly scope: Scope.Scope
}) {
  const catchups = new Map<string, Deferred.Deferred<string | undefined>>()
  const grants = new Map<
    string,
    { readonly revision: string; readonly files: readonly FeedFile[] }
  >()
  const accessFor = (
    feedId: string,
    taskId: string,
    files: readonly FeedFile[],
  ) => input.host.access(taskId, { handleId: feedId }, [], files)
  const visiblePosts = (
    feedId: string,
    taskId: string,
    posts: readonly PostRecord[],
  ) =>
    Effect.gen(function* () {
      const files = posts.flatMap((post) => post.files)
      const access = yield* accessFor(feedId, taskId, files)
      return {
        posts: posts.filter((post) => visibleFiles(post.files, access)),
        access,
        files,
      }
    })
  const catchupFibers = new Map<string, Fiber.Fiber<void>>()
  const catchupGenerations = new Map<string, number>()
  const catchupKey = (feedId: string, taskId: string) =>
    `${feedId}\u0000${taskId}`

  const runClassify = (params: {
    readonly handleId: string
    readonly rubric: string
    readonly subject: string
    readonly candidates: ReadonlyArray<{
      readonly id: string
      readonly context: string
    }>
  }): Effect.Effect<ReadonlyMap<string, McpClassifyScore>> =>
    Effect.gen(function* () {
      const results = new Map<string, McpClassifyScore>()
      for (
        let offset = 0;
        offset < params.candidates.length;
        offset += CLASSIFY_BATCH_SIZE
      ) {
        const batch = params.candidates.slice(
          offset,
          offset + CLASSIFY_BATCH_SIZE,
        )
        const classifyInput: Parameters<SwarmHostBridge["classify"]>[0] = {
          handleId: params.handleId,
          rubric: params.rubric,
          subject: params.subject,
          candidates: batch,
          service: input.settings.classifierService,
          model: input.settings.classifierModel,
        }
        const raw = yield* input.host
          .classify(classifyInput)
          .pipe(Effect.option)
        const decoded = Option.flatMap(raw, decodeClassifyResult)
        if (Option.isSome(decoded)) {
          for (const score of decoded.value.scores) {
            if (!Number.isFinite(score.score)) continue
            results.set(score.id, {
              ...score,
              score: Math.min(1, Math.max(0, score.score)),
            })
          }
        }
        for (const candidate of batch) {
          if (results.has(candidate.id)) continue
          const lexical = fallbackLexicalRelevance(
            params.subject,
            candidate.context,
          )
          results.set(candidate.id, { ...lexical, id: candidate.id })
        }
      }
      return results
    })

  const buildTrailerNotice = (feed: FeedRecord, taskId: string) =>
    Effect.gen(function* () {
      const entries = input.store.unreadScoredFor(feed.feedId, taskId)
      const access = yield* accessFor(
        feed.feedId,
        taskId,
        entries.flatMap((entry) => entry.post.files),
      )
      const unread = entries.filter((entry) =>
        visibleFiles(entry.post.files, access),
      )
      if (unread.length === 0) return null
      const top = unread[0]
      if (top === undefined) return null
      const extra = unread.length - 1
      const suffix =
        extra === 0
          ? ""
          : ` (+${String(extra)} more; call tools.swarm.feed_read({feed: "${feed.feedId}"}))`
      const hasFollowUp = unread.some(
        (entry) =>
          entry.score.deliveryMode === "followUp" ||
          entry.score.deliveryMode === "steer",
      )
      return {
        text: `[feed ${feed.feedId} (${feed.label})] ${top.post.authorLabel}: ${previewOf(top.post.body)}${suffix}`,
        eventId: JSON.stringify(
          unread.map((entry) => [entry.post.postId, entry.post.revision]),
        ),
        fallback: hasFollowUp ? ("followUp" as const) : ("drop" as const),
        grantRevision: unread.some((entry) => entry.post.files.length > 0)
          ? access?.revision
          : undefined,
      }
    })

  const scoreAndDeliverPost = (
    feedId: string,
    postId: string,
    revision: number,
  ) =>
    Effect.gen(function* () {
      const feed = input.store.getFeed(feedId)
      if (feed === undefined || feed.closedAtMs !== null) return
      const current = input.store.getPost(postId)
      if (current === undefined || current.revision !== revision) return
      if (feed.mode === "pull_only") return
      const candidates = input.store
        .activeSubscribersOf(feedId)
        .filter((subscriber) => subscriber.taskId !== current.authorTaskId)
      const revisions = new Map<string, string>()
      const subscribers: SubscriberRecord[] = []
      for (const sub of candidates) {
        const access = yield* accessFor(feedId, sub.taskId, current.files)
        if (!visibleFiles(current.files, access)) continue
        if (access) revisions.set(sub.taskId, access.revision)
        subscribers.push(sub)
      }
      if (subscribers.length === 0) return
      const now = yield* Clock.currentTimeMillis
      const parentPost =
        current.parentPostId === null
          ? undefined
          : input.store.getPost(current.parentPostId)
      const tau = adaptiveThreshold(subscribers.length + 1, feed.filtering)
      const followUpThreshold = Math.min(0.75, tau + 0.25)

      if (feed.mode === "broadcast") {
        for (const subscriber of subscribers) {
          input.store.upsertScore({
            postId: current.postId,
            postRevision: current.revision,
            taskId: subscriber.taskId,
            feedId,
            score: 1,
            urgent: false,
            reason: "broadcast mode",
            deliveryMode: "followUp",
            deliveredAtMs: now,
            readAtMs: null,
            scoredAtMs: now,
          })
          const notice = yield* buildTrailerNotice(feed, subscriber.taskId)
          if (notice !== null)
            yield* input.host.notify({
              handleId: feedId,
              taskId: subscriber.taskId,
              mode: "trailer",
              fallback: "followUp",
              key: `feed:${feedId}`,
              text: notice.text,
              eventId: notice.eventId,
              grantRevision: notice.grantRevision,
            })
        }
        return
      }

      const fastUrgent = new Map<string, string>()
      const toScore: Array<SubscriberRecord> = []
      for (const subscriber of subscribers) {
        if (
          parentPost !== undefined &&
          parentPost.authorTaskId === subscriber.taskId
        ) {
          fastUrgent.set(subscriber.taskId, "reply to your post")
          continue
        }
        if (
          current.mentions.some((mention) =>
            matchesMention(mention, subscriber),
          )
        ) {
          fastUrgent.set(subscriber.taskId, "direct @mention")
          continue
        }
        toScore.push(subscriber)
      }

      const scored =
        toScore.length === 0
          ? new Map<string, McpClassifyScore>()
          : yield* runClassify({
              handleId: feedId,
              rubric: POST_FANOUT_RUBRIC,
              subject: postSubjectText(current),
              candidates: toScore.map((subscriber) => ({
                id: subscriber.taskId,
                context:
                  subscriberCandidateText(subscriber) +
                  (fileOverlap(current, subscriber)
                    ? "\nThis post references a file this subscriber is using."
                    : ""),
              })),
            })

      const latestFeed = input.store.getFeed(feedId)
      if (latestFeed === undefined || latestFeed.closedAtMs !== null) return
      const latest = input.store.getPost(postId)
      if (latest === undefined || latest.revision !== revision) return

      for (const subscriber of subscribers) {
        const liveSub = input.store.getSubscriber(feedId, subscriber.taskId)
        if (liveSub === undefined || liveSub.detachedAtMs !== null) continue
        const urgentReason = fastUrgent.get(subscriber.taskId)
        const modelScore = scored.get(subscriber.taskId)
        const revisionAtScore = revisions.get(subscriber.taskId)
        if (
          revisionAtScore &&
          (yield* accessFor(feedId, subscriber.taskId, current.files))
            ?.revision !== revisionAtScore
        )
          continue
        const touchesFile = fileOverlap(current, liveSub)
        let score = urgentReason !== undefined ? 1 : (modelScore?.score ?? 0)
        if (touchesFile && score < 0.72) score = Math.min(1, score + 0.25)
        const urgent =
          urgentReason !== undefined ||
          modelScore?.urgent === true ||
          ((current.kind === "urgent" || current.kind === "blocker") &&
            (touchesFile || score >= 0.72))
        const reason =
          urgentReason ??
          modelScore?.reason ??
          (touchesFile ? "active file overlap" : null)

        let deliveryMode: "drop" | "trailer" | "followUp" | "steer" = "drop"
        if (urgent && input.settings.urgentInterrupts) deliveryMode = "steer"
        else if (urgent || score >= followUpThreshold) deliveryMode = "followUp"
        else if (score >= tau) deliveryMode = "trailer"

        input.store.upsertScore({
          postId: current.postId,
          postRevision: current.revision,
          taskId: subscriber.taskId,
          feedId,
          score,
          urgent,
          reason,
          deliveryMode,
          deliveredAtMs: deliveryMode === "drop" ? null : now,
          readAtMs: null,
          scoredAtMs: now,
        })

        const stillOpen = input.store.getFeed(feedId)
        const stillSub = input.store.getSubscriber(feedId, subscriber.taskId)
        if (
          stillOpen === undefined ||
          stillOpen.closedAtMs !== null ||
          stillSub === undefined ||
          stillSub.detachedAtMs !== null
        )
          continue

        if (deliveryMode === "steer") {
          yield* input.host.notify({
            handleId: feedId,
            taskId: subscriber.taskId,
            mode: "steer",
            grantRevision: revisionAtScore,
            key: `feed:${feedId}:urgent:${current.postId}:r${String(current.revision)}`,
            text: `[urgent feed ${feedId} (${feed.label})${reason === null ? "" : ` — ${reason}`}] ${current.authorLabel}: ${previewOf(current.body, 320)}\nCall tools.swarm.feed_read({feed: "${feedId}"}) for full thread context.`,
          })
        } else if (deliveryMode === "followUp" || deliveryMode === "trailer") {
          const notice = yield* buildTrailerNotice(feed, subscriber.taskId)
          if (notice !== null)
            yield* input.host.notify({
              handleId: feedId,
              taskId: subscriber.taskId,
              mode: "trailer",
              fallback: notice.fallback,
              key: `feed:${feedId}`,
              text: notice.text,
              eventId: notice.eventId,
              grantRevision: notice.grantRevision,
            })
        }
      }
    }).pipe(
      Effect.tap(() => Effect.sync(() => input.store.scored(postId, revision))),
      Effect.ignore,
    )

  const inFlightPosts = new Map<
    string,
    { readonly feedId: string; readonly fiber: Fiber.Fiber<void> }
  >()
  const postGenerations = new Map<string, number>()
  const scorePermits = Semaphore.makeUnsafe(SCORE_CONCURRENCY)

  const schedulePostScoring = (
    feedId: string,
    postId: string,
    revision: number,
  ) =>
    Effect.gen(function* () {
      const generation = (postGenerations.get(postId) ?? 0) + 1
      postGenerations.set(postId, generation)
      const prior = inFlightPosts.get(postId)
      if (prior !== undefined) yield* Fiber.interrupt(prior.fiber)
      if (postGenerations.get(postId) !== generation) return
      const fiber = yield* scorePermits
        .withPermits(1)(scoreAndDeliverPost(feedId, postId, revision))
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (inFlightPosts.get(postId)?.fiber === fiber)
                inFlightPosts.delete(postId)
            }),
          ),
          Effect.forkIn(input.scope),
        )
      inFlightPosts.set(postId, { feedId, fiber })
    })

  const buildCatchupDigest = (
    feed: FeedRecord,
    subscriber: SubscriberRecord,
    generation: number,
  ) =>
    Effect.gen(function* () {
      const key = catchupKey(feed.feedId, subscriber.taskId)
      const liveFeedBefore = input.store.getFeed(feed.feedId)
      const liveSubBefore = input.store.getSubscriber(
        feed.feedId,
        subscriber.taskId,
      )
      if (
        liveFeedBefore === undefined ||
        liveFeedBefore.closedAtMs !== null ||
        liveSubBefore === undefined ||
        liveSubBefore.detachedAtMs !== null
      )
        return undefined
      const {
        posts: recent,
        access,
        files,
      } = yield* visiblePosts(
        feed.feedId,
        subscriber.taskId,
        input.store
          .recentPostsOf(feed.feedId, CATCHUP_RECENT_POSTS)
          .filter((post) => post.authorTaskId !== subscriber.taskId),
      )
      if (catchupGenerations.get(key) !== generation) return undefined
      if (access) grants.set(key, { revision: access.revision, files })
      if (recent.length === 0)
        return `Attached to swarm feed ${feed.feedId} (${feed.label})${feed.topic === null ? "" : ` — ${feed.topic}`}. No prior posts yet; use tools.swarm.feed_post to share findings and tools.swarm.feed_read to pull updates.`
      const now = yield* Clock.currentTimeMillis
      const subject = subscriberCandidateText(subscriber)
      const scores =
        feed.mode === "for_you"
          ? yield* runClassify({
              handleId: feed.feedId,
              rubric: CATCHUP_RUBRIC,
              subject,
              candidates: recent.map((post) => ({
                id: post.postId,
                context: postSubjectText(post),
              })),
            })
          : new Map<string, McpClassifyScore>(
              recent.map((post) => [
                post.postId,
                { id: post.postId, score: 1 },
              ]),
            )
      if (
        access &&
        (yield* accessFor(feed.feedId, subscriber.taskId, files))?.revision !==
          access.revision
      )
        return undefined
      const liveFeedAfter = input.store.getFeed(feed.feedId)
      const liveSubAfter = input.store.getSubscriber(
        feed.feedId,
        subscriber.taskId,
      )
      if (
        catchupGenerations.get(key) !== generation ||
        liveFeedAfter === undefined ||
        liveFeedAfter.closedAtMs !== null ||
        liveSubAfter === undefined ||
        liveSubAfter.detachedAtMs !== null
      )
        return undefined
      const activeCount = Math.max(
        1,
        input.store.activeSubscribersOf(feed.feedId).length,
      )
      const tau = adaptiveThreshold(activeCount, feed.filtering)
      const ranked = recent
        .map((post) => {
          const hit = scores.get(post.postId)
          const mentioned = post.mentions.some((mention) =>
            matchesMention(mention, subscriber),
          )
          const score = mentioned ? 1 : (hit?.score ?? 0)
          const urgent = mentioned || hit?.urgent === true
          return { post, score, urgent, reason: hit?.reason ?? null }
        })
        .filter((entry) => entry.urgent || entry.score >= tau * 0.85)
        .sort((left, right) => {
          if (left.urgent !== right.urgent) return left.urgent ? -1 : 1
          if (left.score !== right.score) return right.score - left.score
          return right.post.updatedAtMs - left.post.updatedAtMs
        })
        .slice(0, CATCHUP_MAX_ITEMS)

      if (ranked.length === 0)
        return `Attached to swarm feed ${feed.feedId} (${feed.label}). ${String(recent.length)} earlier post${recent.length === 1 ? "" : "s"} on board (none directly matched your task); call tools.swarm.feed_read({feed: "${feed.feedId}", view: "all"}) if you want the full board.`

      for (const entry of ranked)
        input.store.upsertScore({
          postId: entry.post.postId,
          postRevision: entry.post.revision,
          taskId: subscriber.taskId,
          feedId: feed.feedId,
          score: entry.score,
          urgent: entry.urgent,
          reason: entry.reason ?? "catch-up",
          deliveryMode: "trailer",
          deliveredAtMs: now,
          readAtMs: now,
          scoredAtMs: now,
        })

      const lines = [
        `Swarm feed ${feed.feedId} (${feed.label}) — catch-up (${String(ranked.length)} of ${String(recent.length)} prior post${recent.length === 1 ? "" : "s"} relevant to your task):`,
        ...ranked.map(
          (entry) =>
            `- [${entry.post.postId}${entry.urgent ? " URGENT" : ""}] ${entry.post.authorLabel}: ${previewOf(entry.post.body, 220)}`,
        ),
        `Use tools.swarm.feed_read({feed: "${feed.feedId}", view: "all"}) to read full posts or filter by tag/kind/author/replyTo/query, tools.swarm.feed_read({feed: "${feed.feedId}"}) for new updates, and tools.swarm.feed_post({feed: "${feed.feedId}", body}) to share findings.`,
      ]
      return lines.join("\n")
    })

  const scheduleCatchup = (feedId: string, taskId: string) =>
    Effect.gen(function* () {
      const feed = input.store.getFeed(feedId)
      const subscriber = input.store.getSubscriber(feedId, taskId)
      if (
        feed === undefined ||
        feed.closedAtMs !== null ||
        subscriber === undefined ||
        subscriber.detachedAtMs !== null
      )
        return
      const key = catchupKey(feedId, taskId)
      const generation = (catchupGenerations.get(key) ?? 0) + 1
      catchupGenerations.set(key, generation)
      const priorFiber = catchupFibers.get(key)
      if (priorFiber !== undefined) yield* Fiber.interrupt(priorFiber)
      if (catchupGenerations.get(key) !== generation) return
      grants.delete(key)
      const deferred = yield* Deferred.make<string | undefined>()
      catchups.set(key, deferred)
      const fiber = yield* buildCatchupDigest(
        feed,
        subscriber,
        generation,
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.succeed<string | undefined>(undefined),
        ),
        Effect.flatMap((digest) => Deferred.succeed(deferred, digest)),
        Effect.asVoid,
        Effect.ensuring(
          Effect.sync(() => {
            if (catchupFibers.get(key) === fiber) catchupFibers.delete(key)
          }),
        ),
        Effect.forkIn(input.scope),
      )
      catchupFibers.set(key, fiber)
    })

  const awaitCatchup = (feedId: string, taskId: string) =>
    Effect.gen(function* () {
      const feedBefore = input.store.getFeed(feedId)
      const subBefore = input.store.getSubscriber(feedId, taskId)
      if (
        feedBefore === undefined ||
        feedBefore.closedAtMs !== null ||
        subBefore === undefined ||
        subBefore.detachedAtMs !== null
      )
        return undefined
      const key = catchupKey(feedId, taskId)
      const existing = catchups.get(key)
      if (existing !== undefined) {
        const ready = yield* Deferred.await(existing).pipe(
          Effect.timeoutOption(CATCHUP_TIMEOUT),
        )
        catchups.delete(key)
        const feedNow = input.store.getFeed(feedId)
        const subNow = input.store.getSubscriber(feedId, taskId)
        if (
          feedNow === undefined ||
          feedNow.closedAtMs !== null ||
          subNow === undefined ||
          subNow.detachedAtMs !== null
        )
          return undefined
        const grant = grants.get(key)
        grants.delete(key)
        if (
          Option.isSome(ready) &&
          (!grant ||
            (yield* accessFor(feedId, taskId, grant.files))?.revision ===
              grant.revision)
        )
          return ready.value
      }
      const feed = input.store.getFeed(feedId)
      const subscriber = input.store.getSubscriber(feedId, taskId)
      if (
        feed === undefined ||
        feed.closedAtMs !== null ||
        subscriber === undefined ||
        subscriber.detachedAtMs !== null
      )
        return undefined
      const { posts: recent } = yield* visiblePosts(
        feedId,
        taskId,
        input.store
          .recentPostsOf(feedId, CATCHUP_MAX_ITEMS)
          .filter((post) => post.authorTaskId !== taskId),
      )
      if (recent.length === 0)
        return `Attached to swarm feed ${feed.feedId} (${feed.label}). Use tools.swarm.feed_post to share findings and tools.swarm.feed_read to pull updates.`
      const lines = [
        `Swarm feed ${feed.feedId} (${feed.label}) — recent posts:`,
        ...recent.map(
          (post) =>
            `- [${post.postId}] ${post.authorLabel}: ${previewOf(post.body, 200)}`,
        ),
      ]
      return lines.join("\n")
    })

  const clearCatchup = (feedId: string, taskId: string) =>
    Effect.gen(function* () {
      const key = catchupKey(feedId, taskId)
      catchupGenerations.set(key, (catchupGenerations.get(key) ?? 0) + 1)
      catchups.delete(key)
      grants.delete(key)
      const fiber = catchupFibers.get(key)
      if (fiber !== undefined) {
        catchupFibers.delete(key)
        yield* Fiber.interrupt(fiber).pipe(Effect.ignore)
      }
    })

  const cancelFeedWork = (feedId: string) =>
    Effect.gen(function* () {
      const fibers: Array<Fiber.Fiber<void>> = []
      for (const [postId, entry] of inFlightPosts.entries()) {
        if (entry.feedId !== feedId) continue
        postGenerations.set(postId, (postGenerations.get(postId) ?? 0) + 1)
        inFlightPosts.delete(postId)
        fibers.push(entry.fiber)
      }
      const prefix = `${feedId}\u0000`
      for (const key of catchups.keys()) {
        if (!key.startsWith(prefix)) continue
        catchupGenerations.set(key, (catchupGenerations.get(key) ?? 0) + 1)
        catchups.delete(key)
        grants.delete(key)
      }
      for (const [key, fiber] of catchupFibers.entries()) {
        if (!key.startsWith(prefix)) continue
        catchupGenerations.set(key, (catchupGenerations.get(key) ?? 0) + 1)
        catchupFibers.delete(key)
        fibers.push(fiber)
      }
      if (fibers.length > 0)
        yield* Effect.forEach(
          fibers,
          (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore),
          { discard: true },
        )
    })

  const refreshTrailerAfterRead = (feed: FeedRecord, taskId: string) =>
    Effect.gen(function* () {
      const notice = yield* buildTrailerNotice(feed, taskId)
      if (notice === null) {
        yield* input.host.clearNotify({
          handleId: feed.feedId,
          taskId,
        })
        return
      }
      yield* input.host.notify({
        handleId: feed.feedId,
        taskId,
        mode: "trailer",
        fallback: notice.fallback,
        key: `feed:${feed.feedId}`,
        text: notice.text,
        eventId: notice.eventId,
        grantRevision: notice.grantRevision,
      })
    })

  const isCoordinatorSubscriber = (
    feed: FeedRecord,
    subscriber: { readonly taskId: string; readonly role: string },
  ) => subscriber.role === "owner" || subscriber.taskId === feed.createdByTaskId

  const notifyPeersSettled = (params: {
    readonly feedId: string
    readonly detachedSubscriber: SubscriberRecord | undefined
    readonly detachedAtMs: number
  }) =>
    Effect.gen(function* () {
      const prior = params.detachedSubscriber
      if (prior === undefined || prior.detachedAtMs !== null) return
      const feed = input.store.getFeed(params.feedId)
      if (feed === undefined || feed.closedAtMs !== null) return
      if (isCoordinatorSubscriber(feed, prior)) return
      if (prior.startedAtMs === null && prior.usedFeedAtMs === null) return
      const subscribers = input.store.subscribersOf(params.feedId)
      const activePeers = subscribers.filter(
        (sub) =>
          sub.detachedAtMs === null && !isCoordinatorSubscriber(feed, sub),
      )
      const detachedPeers = subscribers.filter(
        (sub) =>
          sub.detachedAtMs !== null &&
          !isCoordinatorSubscriber(feed, sub) &&
          (sub.startedAtMs !== null || sub.usedFeedAtMs !== null),
      )
      if (activePeers.length !== 1 || detachedPeers.length === 0) return
      const remaining = activePeers[0]
      if (remaining === undefined) return
      const access = yield* accessFor(
        params.feedId,
        remaining.taskId,
        input.store.postFiles([params.feedId]),
      )
      const stats = input.store.feedStats(params.feedId, { access })
      const hasActivity =
        (stats?.postCount ?? 0) > 0 ||
        remaining.usedFeedAtMs !== null ||
        remaining.lastReadAtMs > 0
      if (!hasActivity) return
      const labels = detachedPeers
        .map((sub) => sub.title ?? sub.taskId)
        .slice(0, 6)
      const extraCount = detachedPeers.length - labels.length
      const summary =
        extraCount > 0
          ? `${labels.join(", ")}, +${String(extraCount)} more`
          : labels.join(", ")
      const noticeText = `[feed ${feed.feedId} (${feed.label})] All other peer subscribers have detached or settled (${summary}). You are the only remaining non-coordinator subscriber. Call tools.swarm.feed_read({feed: "${feed.feedId}"}) to review any unread posts, then wrap up and settle your Task.`
      yield* Effect.gen(function* () {
        const delivered = yield* input.host.notify({
          handleId: feed.feedId,
          taskId: remaining.taskId,
          mode: "steer",
          key: `feed:${feed.feedId}:peers-settled:${remaining.taskId}:${prior.taskId}:${String(params.detachedAtMs)}`,
          text: noticeText,
        })
        if (!delivered)
          yield* input.host.notify({
            handleId: feed.feedId,
            taskId: remaining.taskId,
            mode: "trailer",
            fallback: "followUp",
            key: `feed:${feed.feedId}:peers-settled`,
            text: noticeText,
          })
      }).pipe(Effect.ignore, Effect.forkIn(input.scope))
    })

  return {
    schedulePostScoring,
    scheduleCatchup,
    awaitCatchup,
    clearCatchup,
    cancelFeedWork,
    refreshTrailerAfterRead,
    notifyPeersSettled,
  }
}
