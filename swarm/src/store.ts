import {
  type FeedFile,
  fileKey,
  parseFiles,
  visibleFiles,
  type FileView,
} from "#swarm/files"
import { currentSchemaModuleFromDrizzleTables } from "@outer/effect-drizzle-sqlite/current-schema"
import { Database } from "bun:sqlite"
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import {
  swarmFeeds,
  swarmPosts,
  swarmScores,
  swarmOperations,
  swarmSubscribers,
} from "#swarm/schema"
import type { SwarmFiltering, SwarmMode } from "#swarm/settings"

const ACTIVE_FILES_LIMIT = 24

const decodeStringArray = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
)

const parseStringArray = (json: string): ReadonlyArray<string> =>
  Option.getOrElse(decodeStringArray(json), () => [])

const storage = currentSchemaModuleFromDrizzleTables({
  id: "swarm",
  owner: "swarm",
  tables: [
    swarmFeeds,
    swarmPosts,
    swarmSubscribers,
    swarmScores,
    swarmOperations,
  ],
  ifNotExists: true,
})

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
  readonly files: ReadonlyArray<FeedFile>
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
  readonly activeFiles: ReadonlyArray<FeedFile>
  readonly lastReadAtMs: number
  readonly attachedAtMs: number
  readonly detachedAtMs: number | null
  readonly startedAtMs: number | null
  readonly usedFeedAtMs: number | null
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

type ReadFeedPostsResult =
  | {
      readonly ok: true
      readonly posts: ReadonlyArray<ScoredPostView>
      readonly totalCount: number
      readonly boardPostCount: number
      readonly alreadyReadCount: number
      readonly filteredOutCount: number
      readonly ownPostCount: number
      readonly hasMore: boolean
      readonly nextAfterPostId: string | null
      readonly nextBeforePostId: string | null
    }
  | {
      readonly ok: false
      readonly error: string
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
    files: parseFiles(row.filesJson),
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
    activeFiles: parseFiles(row.activeFilesJson),
    lastReadAtMs: row.lastReadAtMs,
    attachedAtMs: row.attachedAtMs,
    detachedAtMs: row.detachedAtMs,
    startedAtMs: row.startedAtMs,
    usedFeedAtMs: row.usedFeedAtMs,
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
      for (const { statement } of storage.statements) tx.run(statement)
      const cols = Option.getOrElse(
        Schema.decodeUnknownOption(
          Schema.Array(Schema.Struct({ name: Schema.String })),
        )(client.query("PRAGMA table_info(swarm_subscribers)").all()),
        () => [],
      )
      const colNames = new Set(cols.map((c) => c.name))
      if (!colNames.has("started_at_ms"))
        tx.run(
          sql.raw(
            "ALTER TABLE swarm_subscribers ADD COLUMN started_at_ms INTEGER",
          ),
        )
      if (!colNames.has("used_feed_at_ms"))
        tx.run(
          sql.raw(
            "ALTER TABLE swarm_subscribers ADD COLUMN used_feed_at_ms INTEGER",
          ),
        )
    })

    const perform = (input: {
      readonly callId: string
      readonly taskId: string
      readonly requestDigest: string
      readonly run: () => {
        readonly reply: Schema.JsonObject
        readonly post: PostRecord | undefined
      }
    }) =>
      db.transaction(
        (tx) => {
          const { taskId, callId, requestDigest } = input
          const prior = tx
            .select()
            .from(swarmOperations)
            .where(
              and(
                eq(swarmOperations.taskId, taskId),
                eq(swarmOperations.callId, callId),
              ),
            )
            .get()
          if (prior) {
            if (prior.requestDigest !== requestDigest) return undefined
            return {
              fresh: false,
              reply: Schema.decodeUnknownSync(
                Schema.fromJsonString(Schema.JsonObject),
              )(prior.reply),
            }
          }
          const { reply, post } = input.run()
          if (post)
            tx.update(swarmOperations)
              .set({ pending: false })
              .where(
                and(
                  eq(swarmOperations.postId, post.postId),
                  eq(swarmOperations.pending, true),
                ),
              )
              .run()
          tx.insert(swarmOperations)
            .values({
              taskId,
              callId,
              requestDigest,
              reply: JSON.stringify(reply),
              postId: post?.postId ?? null,
              postRevision: post?.revision ?? null,
              pending: post !== undefined,
            })
            .run()
          return { fresh: true, reply }
        },
        { behavior: "immediate" },
      )

    const pendingPosts = () =>
      db
        .select({
          feedId: swarmPosts.feedId,
          postId: swarmPosts.postId,
          revision: swarmPosts.revision,
        })
        .from(swarmOperations)
        .innerJoin(
          swarmPosts,
          and(
            eq(swarmPosts.postId, swarmOperations.postId),
            eq(swarmPosts.revision, swarmOperations.postRevision),
          ),
        )
        .where(eq(swarmOperations.pending, true))
        .all()

    const scored = (postId: string, revision: number) => {
      db.update(swarmOperations)
        .set({ pending: false })
        .where(
          and(
            eq(swarmOperations.postId, postId),
            eq(swarmOperations.postRevision, revision),
          ),
        )
        .run()
    }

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
          startedAtMs: null,
          usedFeedAtMs: null,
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

    const markSubscriberStarted = (
      feedId: string,
      taskId: string,
      startedAtMs: number,
    ): void => {
      db.update(swarmSubscribers)
        .set({ startedAtMs })
        .where(
          and(
            eq(swarmSubscribers.feedId, feedId),
            eq(swarmSubscribers.taskId, taskId),
            isNull(swarmSubscribers.startedAtMs),
          ),
        )
        .run()
    }

    const markSubscriberUsedFeed = (
      feedId: string,
      taskId: string,
      usedFeedAtMs: number,
    ): void => {
      db.update(swarmSubscribers)
        .set({ usedFeedAtMs })
        .where(
          and(
            eq(swarmSubscribers.feedId, feedId),
            eq(swarmSubscribers.taskId, taskId),
          ),
        )
        .run()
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

    const subscribersOf = (feedId: string): ReadonlyArray<SubscriberRecord> =>
      db
        .select()
        .from(swarmSubscribers)
        .where(eq(swarmSubscribers.feedId, feedId))
        .all()
        .map(toSubscriberRecord)

    const recordActiveFiles = (input: {
      readonly feedId: string
      readonly taskId: string
      readonly paths: ReadonlyArray<FeedFile>
    }): void => {
      if (input.paths.length === 0) return
      const existing = getSubscriber(input.feedId, input.taskId)
      if (existing === undefined || existing.detachedAtMs !== null) return
      const merged: Array<FeedFile> = []
      const seen = new Set<string>()
      for (const candidate of [...input.paths, ...existing.activeFiles]) {
        const key = fileKey(candidate)
        if (!key || seen.has(key)) continue
        seen.add(key)
        merged.push(candidate)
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
      readonly files: ReadonlyArray<FeedFile>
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
      readonly files?: ReadonlyArray<FeedFile> | undefined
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
        input.files === undefined ? parseFiles(existing.filesJson) : input.files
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

    const normalizeTagToken = (value: string): string => {
      const trimmed = value.trim()
      const unwrapped =
        trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length > 2
          ? trimmed.slice(1, -1).trim()
          : trimmed
      return unwrapped.toLowerCase()
    }

    const postFiles = (feeds: readonly string[]) =>
      feeds.length === 0
        ? []
        : db
            .select({ files: swarmPosts.filesJson })
            .from(swarmPosts)
            .where(inArray(swarmPosts.feedId, [...feeds]))
            .all()
            .flatMap((row) => parseFiles(row.files))

    const readFeedPosts = (input: {
      readonly access: FileView
      readonly feedId: string
      readonly taskId: string
      readonly view: "for_you" | "all"
      readonly unreadOnly: boolean
      readonly limit: number
      readonly afterPostId?: string | undefined
      readonly beforePostId?: string | undefined
      readonly kind?: string | undefined
      readonly tag?: string | undefined
      readonly author?: string | undefined
      readonly replyTo?: string | undefined
      readonly query?: string | undefined
      readonly markReadAtMs: number
    }): ReadFeedPostsResult => {
      const postRows = db
        .select({
          row: swarmPosts,
          rowid: sql<number>`rowid`,
        })
        .from(swarmPosts)
        .where(eq(swarmPosts.feedId, input.feedId))
        .orderBy(asc(swarmPosts.createdAtMs), asc(sql<number>`rowid`))
        .all()
        .flatMap((item) => {
          const post = toPostRecord(item.row)
          const visible = visibleFiles(post.files, input.access)
          return visible
            ? [{ post, rowid: item.rowid, files: visible.files }]
            : []
        })
      const boardPostCount = postRows.length
      const cursorPostId = input.afterPostId ?? input.beforePostId
      const cursorRow =
        cursorPostId === undefined
          ? undefined
          : postRows.find((entry) => entry.post.postId === cursorPostId)
      if (cursorPostId !== undefined && cursorRow === undefined)
        return {
          ok: false,
          error: `Post ${cursorPostId} was not found in feed ${input.feedId}.`,
        }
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
      const normalizedTag =
        input.tag === undefined ? undefined : normalizeTagToken(input.tag)
      const normalizedAuthor = input.author?.trim().toLowerCase()
      const normalizedReplyTo = input.replyTo?.trim()
      const normalizedQuery = input.query?.trim().toLowerCase()
      const hasFilters =
        input.kind !== undefined ||
        (normalizedTag !== undefined && normalizedTag.length > 0) ||
        (normalizedAuthor !== undefined && normalizedAuthor.length > 0) ||
        (normalizedReplyTo !== undefined && normalizedReplyTo.length > 0) ||
        (normalizedQuery !== undefined && normalizedQuery.length > 0)
      let ownPostCount = 0
      let filteredOutCount = 0
      let alreadyReadCount = 0
      const entries: Array<{
        readonly view: ScoredPostView
        readonly rowid: number
      }> = []
      for (const { post, rowid, files } of postRows) {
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
          if (post.authorTaskId === input.taskId) {
            ownPostCount += 1
            continue
          }
          if (
            activeScore !== undefined &&
            activeScore.deliveryMode === "drop"
          ) {
            filteredOutCount += 1
            continue
          }
          if (input.unreadOnly && !unread) {
            alreadyReadCount += 1
            continue
          }
        } else if (input.unreadOnly && !unread) {
          alreadyReadCount += 1
          continue
        }
        if (input.kind !== undefined && post.kind !== input.kind) continue
        if (normalizedTag !== undefined && normalizedTag.length > 0) {
          const tagMatches =
            post.tags.some(
              (candidate) => normalizeTagToken(candidate) === normalizedTag,
            ) || post.body.toLowerCase().includes(`[${normalizedTag}]`)
          if (!tagMatches) continue
        }
        if (normalizedAuthor !== undefined && normalizedAuthor.length > 0) {
          const authorMatches =
            post.authorTaskId.toLowerCase() === normalizedAuthor ||
            post.authorLabel.toLowerCase().includes(normalizedAuthor)
          if (!authorMatches) continue
        }
        if (normalizedReplyTo !== undefined && normalizedReplyTo.length > 0) {
          if (post.parentPostId !== normalizedReplyTo) continue
        }
        if (normalizedQuery !== undefined && normalizedQuery.length > 0) {
          const queryMatches =
            post.body.toLowerCase().includes(normalizedQuery) ||
            post.authorLabel.toLowerCase().includes(normalizedQuery) ||
            post.tags.some((candidate) =>
              candidate.toLowerCase().includes(normalizedQuery),
            ) ||
            files.some((candidate) =>
              candidate.toLowerCase().includes(normalizedQuery),
            )
          if (!queryMatches) continue
        }
        entries.push({
          view: {
            post,
            score: activeScore?.score ?? null,
            urgent: activeScore?.urgent ?? false,
            reason: activeScore?.reason ?? null,
            deliveryMode: activeScore?.deliveryMode ?? null,
            unread,
          },
          rowid,
        })
      }
      if (input.view === "for_you")
        entries.sort((left, right) => {
          if (left.view.urgent !== right.view.urgent)
            return left.view.urgent ? -1 : 1
          const leftScore = left.view.score ?? 0.5
          const rightScore = right.view.score ?? 0.5
          if (leftScore !== rightScore) return rightScore - leftScore
          return right.view.post.updatedAtMs - left.view.post.updatedAtMs
        })
      const totalCount = entries.length
      let slicedRows: ReadonlyArray<{
        readonly view: ScoredPostView
        readonly rowid: number
      }>
      let hasMore = false
      let nextAfterPostId: string | null = null
      let nextBeforePostId: string | null = null
      if (input.afterPostId !== undefined && cursorRow !== undefined) {
        const afterEntries = entries.filter(
          (entry) =>
            entry.view.post.createdAtMs > cursorRow.post.createdAtMs ||
            (entry.view.post.createdAtMs === cursorRow.post.createdAtMs &&
              entry.rowid > cursorRow.rowid),
        )
        slicedRows = afterEntries.slice(0, input.limit)
        hasMore = afterEntries.length > slicedRows.length
        const last = slicedRows[slicedRows.length - 1]
        nextAfterPostId =
          hasMore && last !== undefined ? last.view.post.postId : null
      } else if (input.beforePostId !== undefined && cursorRow !== undefined) {
        const beforeEntries = entries.filter(
          (entry) =>
            entry.view.post.createdAtMs < cursorRow.post.createdAtMs ||
            (entry.view.post.createdAtMs === cursorRow.post.createdAtMs &&
              entry.rowid < cursorRow.rowid),
        )
        const start = Math.max(0, beforeEntries.length - input.limit)
        slicedRows = beforeEntries.slice(start)
        hasMore = start > 0
        const first = slicedRows[0]
        nextBeforePostId =
          hasMore && first !== undefined ? first.view.post.postId : null
      } else {
        slicedRows = entries.slice(0, input.limit)
        hasMore = entries.length > slicedRows.length
        const last = slicedRows[slicedRows.length - 1]
        nextAfterPostId =
          input.view === "all" && hasMore && last !== undefined
            ? last.view.post.postId
            : null
      }
      const sliced = slicedRows.map((entry) => entry.view)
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
      if (
        sub !== undefined &&
        !hasMore &&
        !hasFilters &&
        input.beforePostId === undefined
      )
        db.update(swarmSubscribers)
          .set({ lastReadAtMs: input.markReadAtMs })
          .where(
            and(
              eq(swarmSubscribers.feedId, input.feedId),
              eq(swarmSubscribers.taskId, input.taskId),
            ),
          )
          .run()
      return {
        ok: true,
        posts: sliced,
        totalCount,
        boardPostCount,
        alreadyReadCount,
        filteredOutCount,
        ownPostCount,
        hasMore,
        nextAfterPostId,
        nextBeforePostId,
      }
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

    const feedStats = (
      feedId: string,
      visibility?: { readonly access: FileView },
    ): FeedStats | undefined => {
      const feed = getFeed(feedId)
      if (feed === undefined) return undefined
      const subs = db
        .select()
        .from(swarmSubscribers)
        .where(eq(swarmSubscribers.feedId, feedId))
        .all()
      const posts = db
        .select({ postId: swarmPosts.postId, files: swarmPosts.filesJson })
        .from(swarmPosts)
        .where(eq(swarmPosts.feedId, feedId))
        .all()
        .filter(
          (row) =>
            !visibility ||
            visibleFiles(parseFiles(row.files), visibility.access),
        )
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
      perform,
      pendingPosts,
      scored,
      createFeed,
      getFeed,
      listFeedsInSpace,
      listFeedsForTask,
      closeFeed,
      upsertSubscriber,
      markSubscriberStarted,
      markSubscriberUsedFeed,
      detachSubscriber,
      getSubscriber,
      activeSubscribersOf,
      subscribersOf,
      recordActiveFiles,
      insertPost,
      editPost,
      getPost,
      recentPostsOf,
      postFiles,
      upsertScore,
      unreadScoredFor,
      readFeedPosts,
      markPostsRead,
      feedStats,
    }
  })
}

export type SwarmStore = Effect.Success<ReturnType<typeof openSwarmStore>>
