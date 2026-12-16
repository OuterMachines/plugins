import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core"

export const swarmOperations = sqliteTable(
  "swarm_operations",
  {
    taskId: text("task_id").notNull(),
    callId: text("call_id").notNull(),
    requestDigest: text("request_digest").notNull(),
    reply: text("reply").notNull(),
    postId: text("post_id"),
    postRevision: integer("post_revision"),
    pending: integer("pending", { mode: "boolean" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.taskId, table.callId] }),
    index("swarm_pending_idx").on(table.pending, table.postId),
  ],
)

export const swarmFeeds = sqliteTable(
  "swarm_feeds",
  {
    feedId: text("feed_id").primaryKey(),
    spaceId: text("space_id").notNull(),
    label: text("label").notNull(),
    topic: text("topic"),
    mode: text("mode").notNull().default("for_you"),
    filtering: text("filtering").notNull().default("auto"),
    createdByTaskId: text("created_by_task_id").notNull(),
    createdAtMs: integer("created_at_ms").notNull(),
    closedAtMs: integer("closed_at_ms"),
  },
  (table) => [index("swarm_feeds_space_idx").on(table.spaceId)],
)

export const swarmPosts = sqliteTable(
  "swarm_posts",
  {
    postId: text("post_id").primaryKey(),
    feedId: text("feed_id").notNull(),
    authorTaskId: text("author_task_id").notNull(),
    authorLabel: text("author_label").notNull(),
    parentPostId: text("parent_post_id"),
    kind: text("kind").notNull().default("update"),
    body: text("body").notNull(),
    tagsJson: text("tags_json").notNull().default("[]"),
    filesJson: text("files_json").notNull().default("[]"),
    mentionsJson: text("mentions_json").notNull().default("[]"),
    revision: integer("revision").notNull().default(1),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (table) => [
    index("swarm_posts_feed_created_idx").on(table.feedId, table.createdAtMs),
  ],
)

export const swarmSubscribers = sqliteTable(
  "swarm_subscribers",
  {
    feedId: text("feed_id").notNull(),
    taskId: text("task_id").notNull(),
    role: text("role").notNull().default("member"),
    title: text("title"),
    goal: text("goal"),
    activeFilesJson: text("active_files_json").notNull().default("[]"),
    lastReadAtMs: integer("last_read_at_ms").notNull().default(0),
    attachedAtMs: integer("attached_at_ms").notNull(),
    detachedAtMs: integer("detached_at_ms"),
    startedAtMs: integer("started_at_ms"),
    usedFeedAtMs: integer("used_feed_at_ms"),
  },
  (table) => [
    primaryKey({ columns: [table.feedId, table.taskId] }),
    index("swarm_subscribers_task_idx").on(table.taskId),
  ],
)

export const swarmScores = sqliteTable(
  "swarm_scores",
  {
    postId: text("post_id").notNull(),
    postRevision: integer("post_revision").notNull(),
    taskId: text("task_id").notNull(),
    feedId: text("feed_id").notNull(),
    score: real("score").notNull(),
    urgent: integer("urgent", { mode: "boolean" }).notNull().default(false),
    reason: text("reason"),
    deliveryMode: text("delivery_mode").notNull().default("drop"),
    deliveredAtMs: integer("delivered_at_ms"),
    readAtMs: integer("read_at_ms"),
    scoredAtMs: integer("scored_at_ms").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.postId, table.postRevision, table.taskId] }),
    index("swarm_scores_feed_task_idx").on(
      table.feedId,
      table.taskId,
      table.readAtMs,
    ),
  ],
)
