import { Database } from "bun:sqlite"
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import {
  swarmFeeds,
  swarmPosts,
  swarmScores,
  swarmSubscribers,
} from "#swarm/schema"
import type { SwarmFiltering, SwarmMode } from "#swarm/settings"

const ACTIVE_FILES_LIMIT = 24

const decodeStringArray = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
)

const parseStringArray = (json: string): ReadonlyArray<string> =>
  Option.getOrElse(decodeStringArray(json), () => [])

const SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS swarm_feeds (
    feed_id TEXT PRIMARY KEY NOT NULL,
    space_id TEXT NOT NULL,
    label TEXT NOT NULL,
    topic TEXT,
    mode TEXT NOT NULL DEFAULT 'for_you',
    filtering TEXT NOT NULL DEFAULT 'auto',
    created_by_task_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    closed_at_ms INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS swarm_feeds_space_idx ON swarm_feeds (space_id)`,
  `CREATE TABLE IF NOT EXISTS swarm_posts (
    post_id TEXT PRIMARY KEY NOT NULL,
    feed_id TEXT NOT NULL,
    author_task_id TEXT NOT NULL,
    author_label TEXT NOT NULL,
    parent_post_id TEXT,
    kind TEXT NOT NULL DEFAULT 'update',
    body TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    files_json TEXT NOT NULL DEFAULT '[]',
    mentions_json TEXT NOT NULL DEFAULT '[]',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS swarm_posts_feed_created_idx ON swarm_posts (feed_id, created_at_ms)`,
  `CREATE TABLE IF NOT EXISTS swarm_subscribers (
    feed_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    title TEXT,
    goal TEXT,
    active_files_json TEXT NOT NULL DEFAULT '[]',
    last_read_at_ms INTEGER NOT NULL DEFAULT 0,
    attached_at_ms INTEGER NOT NULL,
    detached_at_ms INTEGER,
    PRIMARY KEY (feed_id, task_id)
  )`,
  `CREATE INDEX IF NOT EXISTS swarm_subscribers_task_idx ON swarm_subscribers (task_id)`,
  `CREATE TABLE IF NOT EXISTS swarm_scores (
    post_id TEXT NOT NULL,
    post_revision INTEGER NOT NULL,
    task_id TEXT NOT NULL,
    feed_id TEXT NOT NULL,
    score REAL NOT NULL,
    urgent INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    delivery_mode TEXT NOT NULL DEFAULT 'drop',
    delivered_at_ms INTEGER,
    read_at_ms INTEGER,
    scored_at_ms INTEGER NOT NULL,
    PRIMARY KEY (post_id, post_revision, task_id)
  )`,
  `CREATE INDEX IF NOT EXISTS swarm_scores_feed_task_idx ON swarm_scores (feed_id, task_id, read_at_ms)`,
]

export type FeedRecord = {
  readonly feedId: string
  readonly spaceId: string
  readonly label: string
  readonly topic: string | null
  readonly mode: SwarmMode
  readonly filtering: SwarmFiltering
  readonly createdByTaskId: string
  readonly createdAtMs: number
  readonly closedAtMs: number | null
}

export type PostRecord = {
  readonly postId: string
  readonly feedId: string
  readonly authorTaskId: string
  readonly authorLabel: string
  readonly parentPostId: string | null
  readonly kind: string
  readonly body: string
  readonly tags: ReadonlyArray<string>
  readonly files: ReadonlyArray<string>
  readonly mentions: ReadonlyArray<string>
  readonly revision: number
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export type SubscriberRecord = {
  readonly feedId: string
  readonly taskId: string
  readonly role: string
  readonly title: string | null
  readonly goal: string | null
  readonly activeFiles: ReadonlyArray<string>
  readonly lastReadAtMs: number
  readonly attachedAtMs: number
  readonly detachedAtMs: number | null
}

type ScoreRecord = {
  readonly postId: string
  readonly postRevision: number
  readonly taskId: string
  readonly feedId: string
  readonly score: number
  readonly urgent: boolean
  readonly reason: string | null
  readonly deliveryMode: string
  readonly deliveredAtMs: number | null
  readonly readAtMs: number | null
  readonly scoredAtMs: number
}

type ScoredPostView = {
  readonly post: PostRecord
  readonly score: number | null
  readonly urgent: boolean
  readonly reason: string | null
  readonly deliveryMode: string | null
  readonly unread: boolean
}

type FeedStats = {
  readonly feed: FeedRecord
  readonly subscriberCount: number
  readonly activeSubscriberCount: number
  readonly postCount: number
  readonly scoredCount: number
  readonly droppedCount: number
  readonly trailerCount: number
  readonly followUpCount: number
  readonly steerCount: number
  readonly readCount: number
}

function toFeedRecord(row: typeof swarmFeeds.$inferSelect): FeedRecord {
  const mode: SwarmMode =
    row.mode === "pull_only" || row.mode === "broadcast" ? row.mode : "for_you"
  const filtering: SwarmFiltering =
    row.filtering === "quiet" || row.filtering === "chatty"
      ? row.filtering
      : "auto"
  return {
    feedId: row.feedId,
    spaceId: row.spaceId,
    label: row.label,
    topic: row.topic,
    mode,
    filtering,
    createdByTaskId: row.createdByTaskId,
    createdAtMs: row.createdAtMs,
    closedAtMs: row.closedAtMs,
  }
}

function toPostRecord(row: typeof swarmPosts.$inferSelect): PostRecord {
  return {
    postId: row.postId,
    feedId: row.feedId,
    authorTaskId: row.authorTaskId,
    authorLabel: row.authorLabel,
    parentPostId: row.parentPostId,
    kind: row.kind,
    body: row.body,
    tags: parseStringArray(row.tagsJson),
    files: parseStringArray(row.filesJson),
    mentions: parseStringArray(row.mentionsJson),
    revision: row.revision,
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
  }
}

function toSubscriberRecord(
  row: typeof swarmSubscribers.$inferSelect,
): SubscriberRecord {
  return {
    feedId: row.feedId,
    taskId: row.taskId,
    role: row.role,
    title: row.title,
    goal: row.goal,
    activeFiles: parseStringArray(row.activeFilesJson),
    lastReadAtMs: row.lastReadAtMs,
    attachedAtMs: row.attachedAtMs,
    detachedAtMs: row.detachedAtMs,
  }
}

function toScoreRecord(row: typeof swarmScores.$inferSelect): ScoreRecord {
  return {
    postId: row.postId,
    postRevision: row.postRevision,
    taskId: row.taskId,
    feedId: row.feedId,
    score: row.score,
    urgent: row.urgent,
    reason: row.reason,
    deliveryMode: row.deliveryMode,
    deliveredAtMs: row.deliveredAtMs,
    readAtMs: row.readAtMs,
    scoredAtMs: row.scoredAtMs,
  }
}

export function openSwarmStore(stateFolder: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(stateFolder, { recursive: true, mode: 0o700 })
    const dbPath = path.join(stateFolder, "swarm.sqlite")
    const client = new Database(dbPath, { create: true })
    yield* Effect.addFinalizer(() => Effect.sync(() => client.close()))
    const db = drizzle({ client })
    client.run("PRAGMA journal_mode = WAL")
    client.run("PRAGMA busy_timeout = 5000")
    db.transaction((tx) => {
      for (const statement of SCHEMA_STATEMENTS) tx.run(sql.raw(statement))
    })

    const createFeed = (input: {
      readonly feedId: string
      readonly spaceId: string
      readonly label: string
      readonly topic: string | null
      readonly mode: SwarmMode
      readonly filtering: SwarmFiltering
      readonly createdByTaskId: string
      readonly createdAtMs: number
    }): FeedRecord => {
      db.insert(swarmFeeds)
        .values({
          feedId: input.feedId,
          spaceId: input.spaceId,
          label: input.label,
          topic: input.topic,
          mode: input.mode,
          filtering: input.filtering,
          createdByTaskId: input.createdByTaskId,
          createdAtMs: input.createdAtMs,
          closedAtMs: null,
        })
        .run()
      return { ...input, closedAtMs: null }
    }

    const getFeed = (feedId: string): FeedRecord | undefined => {
      const row = db
        .select()
        .from(swarmFeeds)
        .where(eq(swarmFeeds.feedId, feedId))
        .get()
      return row === undefined ? undefined : toFeedRecord(row)
    }

    const listFeedsInSpace = (
      spaceId: string,
      options?: { readonly includeClosed?: boolean | undefined },
    ): ReadonlyArray<FeedRecord> =>
      db
        .select()
        .from(swarmFeeds)
        .where(
          options?.includeClosed === true
            ? eq(swarmFeeds.spaceId, spaceId)
            : and(
                eq(swarmFeeds.spaceId, spaceId),
                isNull(swarmFeeds.closedAtMs),
              ),
        )
        .orderBy(desc(swarmFeeds.createdAtMs))
        .all()
        .map(toFeedRecord)

    const listFeedsForTask = (taskId: string): ReadonlyArray<FeedRecord> => {
      const subs = db
        .select()
        .from(swarmSubscribers)
        .where(
          and(
            eq(swarmSubscribers.taskId, taskId),
            isNull(swarmSubscribers.detachedAtMs),
          ),
        )
        .all()
      if (subs.length === 0) return []
      const feedIds = subs.map((sub) => sub.feedId)
      return db
        .select()
        .from(swarmFeeds)
        .where(
          and(
            inArray(swarmFeeds.feedId, feedIds),
            isNull(swarmFeeds.closedAtMs),
          ),
        )
        .orderBy(desc(swarmFeeds.createdAtMs))
        .all()
        .map(toFeedRecord)
    }

    const closeFeed = (feedId: string, closedAtMs: number): void => {
      db.transaction((tx) => {
        tx.update(swarmFeeds)
          .set({ closedAtMs })
          .where(
            and(eq(swarmFeeds.feedId, feedId), isNull(swarmFeeds.closedAtMs)),
          )
          .run()
        tx.update(swarmSubscribers)
          .set({ detachedAtMs: closedAtMs })
          .where(
            and(
              eq(swarmSubscribers.feedId, feedId),
              isNull(swarmSubscribers.detachedAtMs),
            ),
          )
          .run()
      })
    }

    const upsertSubscriber = (input: {
      readonly feedId: string
      readonly taskId: string
      readonly role: string
      readonly title: string | null
      readonly goal: string | null
      readonly attachedAtMs: number
    }): SubscriberRecord => {
      const existing = db
        .select()
        .from(swarmSubscribers)
        .where(
          and(
            eq(swarmSubscribers.feedId, input.feedId),
            eq(swarmSubscribers.taskId, input.taskId),
          ),
        )
        .get()
      if (existing === undefined) {
        db.insert(swarmSubscribers)
          .values({
            feedId: input.feedId,
            taskId: input.taskId,
            role: input.role,
            title: input.title,
            goal: input.goal,
            activeFilesJson: "[]",
            lastReadAtMs: 0,
            attachedAtMs: input.attachedAtMs,
            detachedAtMs: null,
          })
          .run()
        return {
          feedId: input.feedId,
          taskId: input.taskId,
          role: input.role,
          title: input.title,
          goal: input.goal,
          activeFiles: [],
          lastReadAtMs: 0,
          attachedAtMs: input.attachedAtMs,
          detachedAtMs: null,
        }
      }
      db.update(swarmSubscribers)
        .set({
          role: input.role,
          title: input.title ?? existing.title,
          goal: input.goal ?? existing.goal,
          detachedAtMs: null,
        })
        .where(
          and(
            eq(swarmSubscribers.feedId, input.feedId),
            eq(swarmSubscribers.taskId, input.taskId),
          ),
        )
        .run()
      return {
        ...toSubscriberRecord(existing),
        role: input.role,
        title: input.title ?? existing.title,
        goal: input.goal ?? existing.goal,
        detachedAtMs: null,
      }
    }

    const detachSubscriber = (
      feedId: string,
      taskId: string,
      detachedAtMs: number,
    ): void => {
      db.update(swarmSubscribers)
        .set({ detachedAtMs })
        .where(
          and(
            eq(swarmSubscribers.feedId, feedId),
            eq(swarmSubscribers.taskId, taskId),
          ),
        )
        .run()
    }

    const getSubscriber = (
      feedId: string,
      taskId: string,
    ): SubscriberRecord | undefined => {
      const row = db
        .select()
        .from(swarmSubscribers)
        .where(
          and(
            eq(swarmSubscribers.feedId, feedId),
            eq(swarmSubscribers.taskId, taskId),
          ),
        )
        .get()
      return row === undefined ? undefined : toSubscriberRecord(row)
    }

    const activeSubscribersOf = (
      feedId: string,
    ): ReadonlyArray<SubscriberRecord> =>
      db
        .select()
        .from(swarmSubscribers)
        .where(
          and(
            eq(swarmSubscribers.feedId, feedId),
            isNull(swarmSubscribers.detachedAtMs),
          ),
        )
        .all()
        .map(toSubscriberRecord)

    const recordActiveFiles = (input: {
      readonly feedId: string
      readonly taskId: string
      readonly paths: ReadonlyArray<string>
    }): void => {
      if (input.paths.length === 0) return
      const existing = getSubscriber(input.feedId, input.taskId)
      if (existing === undefined || existing.detachedAtMs !== null) return
      const merged: Array<string> = []
      const seen = new Set<string>()
      for (const candidate of [...input.paths, ...existing.activeFiles]) {
        const trimmed = candidate.trim()
        if (trimmed.length === 0 || seen.has(trimmed)) continue
        seen.add(trimmed)
        merged.push(trimmed)
        if (merged.length >= ACTIVE_FILES_LIMIT) break
      }
      db.update(swarmSubscribers)
        .set({ activeFilesJson: JSON.stringify(merged) })
        .where(
          and(
            eq(swarmSubscribers.feedId, input.feedId),
            eq(swarmSubscribers.taskId, input.taskId),
          ),
        )
        .run()
    }

    const insertPost = (input: {
      readonly postId: string
      readonly feedId: string
      readonly authorTaskId: string
      readonly authorLabel: string
      readonly parentPostId: string | null
      readonly kind: string
      readonly body: string
      readonly tags: ReadonlyArray<string>
      readonly files: ReadonlyArray<string>
      readonly mentions: ReadonlyArray<string>
      readonly createdAtMs: number
    }): PostRecord => {
      db.insert(swarmPosts)
        .values({
          postId: input.postId,
          feedId: input.feedId,
          authorTaskId: input.authorTaskId,
          authorLabel: input.authorLabel,
          parentPostId: input.parentPostId,
          kind: input.kind,
          body: input.body,
          tagsJson: JSON.stringify(input.tags),
          filesJson: JSON.stringify(input.files),
          mentionsJson: JSON.stringify(input.mentions),
          revision: 1,
          createdAtMs: input.createdAtMs,
          updatedAtMs: input.createdAtMs,
        })
        .run()
      return {
        ...input,
        revision: 1,
        updatedAtMs: input.createdAtMs,
      }
    }

    const editPost = (input: {
      readonly postId: string
      readonly body: string
      readonly tags?: ReadonlyArray<string> | undefined
      readonly files?: ReadonlyArray<string> | undefined
      readonly mentions: ReadonlyArray<string>
      readonly updatedAtMs: number
    }): PostRecord | undefined => {
      const existing = db
        .select()
        .from(swarmPosts)
        .where(eq(swarmPosts.postId, input.postId))
        .get()
      if (existing === undefined) return undefined
      const nextRevision = existing.revision + 1
      const nextTags =
        input.tags === undefined
          ? parseStringArray(existing.tagsJson)
          : input.tags
      const nextFiles =
        input.files === undefined
          ? parseStringArray(existing.filesJson)
          : input.files
      db.update(swarmPosts)
        .set({
          body: input.body,
          tagsJson: JSON.stringify(nextTags),
          filesJson: JSON.stringify(nextFiles),
          mentionsJson: JSON.stringify(input.mentions),
          revision: nextRevision,
          updatedAtMs: input.updatedAtMs,
        })
        .where(eq(swarmPosts.postId, input.postId))
        .run()
      return {
        ...toPostRecord(existing),
        body: input.body,
        tags: nextTags,
        files: nextFiles,
        mentions: input.mentions,
        revision: nextRevision,
        updatedAtMs: input.updatedAtMs,
      }
    }

    const getPost = (postId: string): PostRecord | undefined => {
      const row = db
        .select()
        .from(swarmPosts)
        .where(eq(swarmPosts.postId, postId))
        .get()
      return row === undefined ? undefined : toPostRecord(row)
    }

    const recentPostsOf = (
      feedId: string,
      limit: number,
    ): ReadonlyArray<PostRecord> =>
      db
        .select()
        .from(swarmPosts)
        .where(eq(swarmPosts.feedId, feedId))
        .orderBy(desc(swarmPosts.updatedAtMs), desc(swarmPosts.createdAtMs))
        .limit(limit)
        .all()
        .map(toPostRecord)

    const upsertScore = (input: ScoreRecord): void => {
      db.insert(swarmScores)
        .values({
          postId: input.postId,
          postRevision: input.postRevision,
          taskId: input.taskId,
          feedId: input.feedId,
          score: input.score,
          urgent: input.urgent,
          reason: input.reason,
          deliveryMode: input.deliveryMode,
          deliveredAtMs: input.deliveredAtMs,
          readAtMs: input.readAtMs,
          scoredAtMs: input.scoredAtMs,
        })
        .onConflictDoUpdate({
          target: [
            swarmScores.postId,
            swarmScores.postRevision,
            swarmScores.taskId,
          ],
          set: {
            score: input.score,
            urgent: input.urgent,
            reason: input.reason,
            deliveryMode: input.deliveryMode,
            deliveredAtMs: input.deliveredAtMs,
            scoredAtMs: input.scoredAtMs,
          },
        })
        .run()
    }

    const unreadScoredFor = (
      feedId: string,
      taskId: string,
    ): ReadonlyArray<{
      readonly post: PostRecord
      readonly score: ScoreRecord
    }> => {
      const scores = db
        .select()
        .from(swarmScores)
        .where(
          and(
            eq(swarmScores.feedId, feedId),
            eq(swarmScores.taskId, taskId),
            isNull(swarmScores.readAtMs),
          ),
        )
        .orderBy(desc(swarmScores.urgent), desc(swarmScores.score))
        .all()
        .map(toScoreRecord)
      if (scores.length === 0) return []
      const latestByPost = new Map<string, ScoreRecord>()
      for (const entry of scores) {
        if (entry.deliveryMode === "drop") continue
        const prior = latestByPost.get(entry.postId)
        if (prior === undefined || entry.postRevision > prior.postRevision)
          latestByPost.set(entry.postId, entry)
      }
      if (latestByPost.size === 0) return []
      const posts = db
        .select()
        .from(swarmPosts)
        .where(inArray(swarmPosts.postId, [...latestByPost.keys()]))
        .all()
        .map(toPostRecord)
      const postById = new Map(posts.map((post) => [post.postId, post]))
      const paired: Array<{
        readonly post: PostRecord
        readonly score: ScoreRecord
      }> = []
      for (const score of latestByPost.values()) {
        const post = postById.get(score.postId)
        if (post === undefined || post.revision !== score.postRevision) continue
        paired.push({ post, score })
      }
      paired.sort((left, right) => {
        if (left.score.urgent !== right.score.urgent)
          return left.score.urgent ? -1 : 1
        if (left.score.score !== right.score.score)
          return right.score.score - left.score.score
        return right.post.updatedAtMs - left.post.updatedAtMs
      })
      return paired
    }

    const readFeedPosts = (input: {
      readonly feedId: string
      readonly taskId: string
      readonly view: "for_you" | "all"
      readonly unreadOnly: boolean
      readonly limit: number
      readonly markReadAtMs: number
    }): ReadonlyArray<ScoredPostView> => {
      const allPosts = db
        .select()
        .from(swarmPosts)
        .where(eq(swarmPosts.feedId, input.feedId))
        .orderBy(desc(swarmPosts.updatedAtMs), desc(swarmPosts.createdAtMs))
        .limit(Math.max(input.limit * 4, 100))
        .all()
        .map(toPostRecord)
      const scoreRows = db
        .select()
        .from(swarmScores)
        .where(
          and(
            eq(swarmScores.feedId, input.feedId),
            eq(swarmScores.taskId, input.taskId),
          ),
        )
        .all()
        .map(toScoreRecord)
      const scoreByPost = new Map<string, ScoreRecord>()
      for (const row of scoreRows) {
        const prior = scoreByPost.get(row.postId)
        if (prior === undefined || row.postRevision > prior.postRevision)
          scoreByPost.set(row.postId, row)
      }
      const sub = getSubscriber(input.feedId, input.taskId)
      const lastRead = sub?.lastReadAtMs ?? 0
      const entries: Array<ScoredPostView> = []
      for (const post of allPosts) {
        const matched = scoreByPost.get(post.postId)
        const activeScore =
          matched !== undefined && matched.postRevision === post.revision
            ? matched
            : undefined
        const unread =
          activeScore !== undefined
            ? activeScore.readAtMs === null
            : post.authorTaskId !== input.taskId && post.updatedAtMs > lastRead
        if (input.view === "for_you") {
          if (post.authorTaskId === input.taskId) continue
          if (activeScore !== undefined && activeScore.deliveryMode === "drop")
            continue
          if (input.unreadOnly && !unread) continue
        } else if (input.unreadOnly && !unread) {
          continue
        }
        entries.push({
          post,
          score: activeScore?.score ?? null,
          urgent: activeScore?.urgent ?? false,
          reason: activeScore?.reason ?? null,
          deliveryMode: activeScore?.deliveryMode ?? null,
          unread,
        })
      }
      if (input.view === "for_you")
        entries.sort((left, right) => {
          if (left.urgent !== right.urgent) return left.urgent ? -1 : 1
          const leftScore = left.score ?? 0.5
          const rightScore = right.score ?? 0.5
          if (leftScore !== rightScore) return rightScore - leftScore
          return right.post.updatedAtMs - left.post.updatedAtMs
        })
      const sliced = entries.slice(0, input.limit)
      const returnedIds = sliced.map((entry) => entry.post.postId)
      if (returnedIds.length > 0)
        db.update(swarmScores)
          .set({ readAtMs: input.markReadAtMs })
          .where(
            and(
              eq(swarmScores.feedId, input.feedId),
              eq(swarmScores.taskId, input.taskId),
              inArray(swarmScores.postId, returnedIds),
              isNull(swarmScores.readAtMs),
            ),
          )
          .run()
      if (sub !== undefined && entries.length <= sliced.length)
        db.update(swarmSubscribers)
          .set({ lastReadAtMs: input.markReadAtMs })
          .where(
            and(
              eq(swarmSubscribers.feedId, input.feedId),
              eq(swarmSubscribers.taskId, input.taskId),
            ),
          )
          .run()
      return sliced
    }

    const markPostsRead = (input: {
      readonly feedId: string
      readonly taskId: string
      readonly postIds: ReadonlyArray<string>
      readonly readAtMs: number
    }): void => {
      if (input.postIds.length === 0) return
      db.update(swarmScores)
        .set({ readAtMs: input.readAtMs })
        .where(
          and(
            eq(swarmScores.feedId, input.feedId),
            eq(swarmScores.taskId, input.taskId),
            inArray(swarmScores.postId, [...input.postIds]),
            isNull(swarmScores.readAtMs),
          ),
        )
        .run()
    }

    const feedStats = (feedId: string): FeedStats | undefined => {
      const feed = getFeed(feedId)
      if (feed === undefined) return undefined
      const subs = db
        .select()
        .from(swarmSubscribers)
        .where(eq(swarmSubscribers.feedId, feedId))
        .all()
      const posts = db
        .select({ postId: swarmPosts.postId })
        .from(swarmPosts)
        .where(eq(swarmPosts.feedId, feedId))
        .all()
      const scores = db
        .select()
        .from(swarmScores)
        .where(eq(swarmScores.feedId, feedId))
        .all()
      let droppedCount = 0
      let trailerCount = 0
      let followUpCount = 0
      let steerCount = 0
      let readCount = 0
      for (const score of scores) {
        if (score.deliveryMode === "drop") droppedCount += 1
        else if (score.deliveryMode === "trailer") trailerCount += 1
        else if (score.deliveryMode === "followUp") followUpCount += 1
        else if (score.deliveryMode === "steer") steerCount += 1
        if (score.readAtMs !== null) readCount += 1
      }
      return {
        feed,
        subscriberCount: subs.length,
        activeSubscriberCount: subs.filter((sub) => sub.detachedAtMs === null)
          .length,
        postCount: posts.length,
        scoredCount: scores.length,
        droppedCount,
        trailerCount,
        followUpCount,
        steerCount,
        readCount,
      }
    }

    return {
      createFeed,
      getFeed,
      listFeedsInSpace,
      listFeedsForTask,
      closeFeed,
      upsertSubscriber,
      detachSubscriber,
      getSubscriber,
      activeSubscribersOf,
      recordActiveFiles,
      insertPost,
      editPost,
      getPost,
      recentPostsOf,
      upsertScore,
      unreadScoredFor,
      readFeedPosts,
      markPostsRead,
      feedStats,
    }
  })
}

export type SwarmStore = Effect.Success<ReturnType<typeof openSwarmStore>>
