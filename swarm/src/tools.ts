import type { ManagedMcpServerTool } from "@outer/gate/contracts/mcp"
import { Schema } from "effect"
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
  files: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1)))
      .check(Schema.isMaxLength(32))
      .annotate({
        description:
          "Relevant file paths so workers touching those files are prioritized.",
      }),
  ),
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
  files: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
      Schema.isMaxLength(32),
    ),
  ),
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
        "Use for_you (default) for posts relevant to this Task or all for the full board in chronological order.",
    }),
  ),
  unreadOnly: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "When true (default for for_you), return only unread posts.",
    }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).annotate({
      description: "Maximum number of posts to return (default 15).",
    }),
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

const FeedListInputSchema = Schema.Struct({})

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
      "Create a shared swarm coordination feed handle. Children spawned with tools.tasks.create automatically inherit this feed unless they opt out with handles: { inherit: false }.",
    inputSchema: jsonSchemaOf(FeedCreateInputSchema),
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
      "Read posts relevant to this Task by default or browse the full board in chronological order. Marks returned posts as read and clears pending trailers.",
    inputSchema: jsonSchemaOf(FeedReadInputSchema),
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
    inputSchema: jsonSchemaOf(FeedListInputSchema),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
]
