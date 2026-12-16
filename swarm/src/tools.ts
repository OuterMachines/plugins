import type { ManagedMcpServerTool } from "@outer/gate/contracts/mcp"
import { Schema } from "effect"
import { ProgramJobInputFileSchema } from "@outer/gate/contracts/space-resources"
import { FeedFilesSchema } from "#swarm/files"
import { SwarmFilteringSchema, SwarmModeSchema } from "#swarm/settings"

export const SWARM_PLUGIN_ID = "swarm"
export const SWARM_SERVER_ID = "swarm"

export const FEED_CREATE_TOOL = "feed_create"
export const FEED_POST_TOOL = "feed_post"
export const FEED_EDIT_TOOL = "feed_edit"
export const FEED_READ_TOOL = "feed_read"
export const FEED_ATTACH_TOOL = "feed_attach"
export const FEED_DETACH_TOOL = "feed_detach"
export const FEED_LIST_TOOL = "feed_list"

export const FeedCreateInputSchema = Schema.Struct({
  label: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
  ).annotate({
    description: "Short display name for the coordination feed.",
  }),
  topic: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(400)).annotate({
      description: "Optional scope or goal of this swarm board.",
    }),
  ),
  mode: Schema.optionalKey(
    SwarmModeSchema.annotate({
      description:
        "Use for_you (default) to send updates by relevance, pull_only to disable notifications, or broadcast to send every post to everyone.",
    }),
  ),
  filtering: Schema.optionalKey(
    SwarmFilteringSchema.annotate({
      description:
        "Relevance threshold preset: auto (adapts to team size), quiet (stricter), or chatty (more permissive).",
    }),
  ),
})

const FeedPostKindSchema = Schema.Literals([
  "update",
  "finding",
  "blocker",
  "question",
  "decision",
  "urgent",
])

export const FeedPostInputSchema = Schema.Struct({
  feed: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Handle ID of the feed to post to.",
  }),
  body: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8000),
  ).annotate({
    description:
      "Concise update, discovery, blocker, or handoff. Use @<taskId> to flag a teammate urgently.",
  }),
  kind: Schema.optionalKey(
    FeedPostKindSchema.annotate({
      description:
        "Post category: update, finding, blocker, question, decision, or urgent.",
    }),
  ),
  replyTo: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1)).annotate({
      description:
        "Optional post ID this post replies to; flags the parent author urgently.",
    }),
  ),
  files: Schema.optionalKey(FeedFilesSchema),
  tags: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1)))
      .check(Schema.isMaxLength(16))
      .annotate({
        description: "Short topic tags for filtering and catch-up ranking.",
      }),
  ),
  mentions: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1)))
      .check(Schema.isMaxLength(16))
      .annotate({
        description: "Explicit Task IDs or labels to flag urgently.",
      }),
  ),
})

export const FeedEditInputSchema = Schema.Struct({
  feed: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Handle ID of the feed containing the post.",
  }),
  postId: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "ID of the post to edit in place.",
  }),
  body: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8000),
  ).annotate({
    description: "Updated post body.",
  }),
  files: Schema.optionalKey(FeedFilesSchema),
  tags: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
      Schema.isMaxLength(16),
    ),
  ),
  mentions: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
      Schema.isMaxLength(16),
    ),
  ),
})

export const FeedReadInputSchema = Schema.Struct({
  feed: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Handle ID of the feed to read.",
  }),
  view: Schema.optionalKey(
    Schema.Literals(["for_you", "all"]).annotate({
      description:
        "Use for_you (default when no filters or cursors are passed) for unread posts relevant to this Task, or all for the full board in chronological order (default when any filter or cursor is passed).",
    }),
  ),
  unreadOnly: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "When true (default for for_you), return only unread posts.",
    }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({
      description: "Maximum number of posts to return (1-200, default 15).",
    }),
  ),
  afterPostId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1)).annotate({
      description:
        'Cursor postId for chronological pagination (view: "all"): return posts strictly after this post.',
    }),
  ),
  beforePostId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1)).annotate({
      description:
        'Cursor postId for chronological pagination (view: "all"): return the page of posts strictly before this post.',
    }),
  ),
  kind: Schema.optionalKey(
    FeedPostKindSchema.annotate({
      description:
        "Optional post category filter: update, finding, blocker, question, decision, or urgent.",
    }),
  ),
  tag: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
    ).annotate({
      description:
        'Optional tag filter (case-insensitive). Matches structured tags or inline [TAG] markers in post bodies; surrounding brackets are optional (e.g. "CLAIM" or "[CLAIM]").',
    }),
  ),
  author: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
    ).annotate({
      description:
        "Optional author filter matching exact authorTaskId or case-insensitive substring of author label.",
    }),
  ),
  replyTo: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1)).annotate({
      description:
        "Optional parent postId filter returning direct replies to that post.",
    }),
  ),
  query: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(200),
    ).annotate({
      description:
        "Optional case-insensitive text search across post body, author label, tags, and files.",
    }),
  ),
  maxBodyChars: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 40, maximum: 8000 })).annotate(
      {
        description:
          "Optional maximum characters per post body for compact board scanning (40-8000). Truncated posts include bodyTruncated: true.",
      },
    ),
  ),
})

export const FeedAttachInputSchema = Schema.Struct({
  feed: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Handle ID of an existing feed in your subtree to attach to.",
  }),
})

export const FeedDetachInputSchema = Schema.Struct({
  feed: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Handle ID of the feed to detach from.",
  }),
})

export const FeedListInputSchema = Schema.Struct({})

const feed = {
  feedId: Schema.String,
  label: Schema.String,
  topic: Schema.NullOr(Schema.String),
  mode: SwarmModeSchema,
}
const revision = {
  feedId: Schema.String,
  postId: Schema.String,
  revision: Schema.Int,
}
const strings = Schema.Array(Schema.String)
const FeedEntry = Schema.Struct({
  postId: Schema.String,
  revision: Schema.Int,
  author: Schema.String,
  authorTaskId: Schema.String,
  kind: Schema.String,
  replyTo: Schema.NullOr(Schema.String),
  body: Schema.String,
  bodyTruncated: Schema.optionalKey(Schema.Literal(true)),
  files: strings,
  references: Schema.Array(ProgramJobInputFileSchema),
  tags: strings,
  score: Schema.NullOr(Schema.Number),
  urgent: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
})

const output = (fields: Schema.Struct.Fields) =>
  jsonSchemaOf(
    Schema.Struct({
      ...fields,
      content: Schema.Array(
        Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
      ),
    }),
  )

const jsonSchemaOf = (schema: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(schema)
  return Schema.decodeUnknownSync(Schema.JsonObject)(
    Object.keys(document.definitions).length > 0
      ? { ...document.schema, $defs: document.definitions }
      : document.schema,
  )
}

export const FEED_TOOLS: ReadonlyArray<ManagedMcpServerTool> = [
  {
    name: FEED_CREATE_TOOL,
    description:
      "Create a shared swarm coordination feed handle. Children created with tools.tasks.spawn or tools.tasks.create inherit this feed unless they opt out with handles.inherit set to false or exclude it with handles.detach.",
    inputSchema: jsonSchemaOf(FeedCreateInputSchema),
    outputSchema: output({
      ...feed,
      filtering: SwarmFilteringSchema,
      inherit: Schema.Literal("children"),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: FEED_POST_TOOL,
    description:
      "Post an update, finding, blocker, decision, or question to a swarm feed. Posts are scored asynchronously for each subscriber's task and active files; @mentions and replies trigger urgent delivery.",
    inputSchema: jsonSchemaOf(FeedPostInputSchema),
    outputSchema: output({ ...revision, mentions: strings }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: FEED_EDIT_TOOL,
    description:
      "Edit an existing post on a swarm feed in place, coalescing re-scoring so teammates see the updated revision without duplicate spam.",
    inputSchema: jsonSchemaOf(FeedEditInputSchema),
    outputSchema: output({ ...revision }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: FEED_READ_TOOL,
    description:
      'Read unread relevant posts by default (view: "for_you") or browse/filter the board chronologically (view: "all", auto-selected when any filter or cursor is passed). Supports tag, kind, author, replyTo, query, afterPostId/beforePostId pagination, and maxBodyChars for compact scanning. Marks returned posts as read and clears pending trailers.',
    inputSchema: jsonSchemaOf(FeedReadInputSchema),
    outputSchema: output({
      feedId: Schema.String,
      label: Schema.String,
      view: Schema.Literals(["for_you", "all"]),
      count: Schema.Int,
      totalCount: Schema.Int,
      boardPostCount: Schema.Int,
      emptyReason: Schema.optionalKey(Schema.String),
      hasMore: Schema.Boolean,
      nextAfterPostId: Schema.NullOr(Schema.String),
      nextBeforePostId: Schema.NullOr(Schema.String),
      posts: Schema.Array(FeedEntry),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: FEED_ATTACH_TOOL,
    description:
      "Attach the current Task to an existing swarm feed handle in your subtree and start receiving relevant updates.",
    inputSchema: jsonSchemaOf(FeedAttachInputSchema),
    outputSchema: output({
      feedId: Schema.String,
      label: Schema.String,
      attached: Schema.Literal(true),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: FEED_DETACH_TOOL,
    description:
      "Detach the current Task from a swarm feed so it stops receiving notifications from that feed.",
    inputSchema: jsonSchemaOf(FeedDetachInputSchema),
    outputSchema: output({
      feedId: Schema.String,
      detached: Schema.Literal(true),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: FEED_LIST_TOOL,
    description:
      "List active swarm feeds attached to the current Task along with unread and subscriber counts.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    outputSchema: output({
      feeds: Schema.Array(
        Schema.Struct({
          ...feed,
          unreadCount: Schema.Int,
          activeSubscribers: Schema.Int,
          postCount: Schema.Int,
        }),
      ),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
]
