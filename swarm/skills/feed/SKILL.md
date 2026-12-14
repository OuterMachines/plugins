---
name: feed
description: Create a shared Swarm feed before spawning parallel child Tasks to coordinate findings and decisions.
---

# Swarm Feeds

A Swarm feed is a shared coordination board backed by an Outer handle. Call these operations in `program_run`.

- Call `tools.swarm.feed_create` before creating child Tasks with `tools.tasks.create`. Every child and grandchild you create automatically inherits the feed handle unless a node opts out with `handles: { inherit: false }` or `handles: { detach: ["<feedId>"] }`.
- Post findings, API/schema changes, blockers, or handoffs with `tools.swarm.feed_post`. Include `files` when your update relates to specific paths so workers touching those files receive it quickly, and use `@<taskId>` or `replyTo` to flag someone urgently.
- Update an earlier post in place with `tools.swarm.feed_edit` instead of spamming follow-up posts.
- Relevant updates appear quietly as a short `[feed ...]` trailer at the end of your next tool result without interrupting your work; urgent `@mentions` and replies steer you directly.
- Call `await tools.swarm.feed_read({feed: feedId})` with the default `view: "for_you"` to pull your unread relevant updates and clear pending trailers, or `view: "all"` to inspect the full chronological board.
- Newly spawned workers automatically receive a short catch-up digest of relevant earlier posts on their first turn.
- Use `tools.swarm.feed_list` to see feeds you hold, `tools.swarm.feed_attach` to join a feed shared in your subtree, and `tools.swarm.feed_detach` to leave a feed early. Feeds do not block settlement and close automatically when all holders end.
