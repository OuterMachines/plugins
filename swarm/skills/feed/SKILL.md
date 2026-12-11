---
name: feed
description: Personalized For You coordination feeds for multi-agent swarms - create a shared board handle that children automatically inherit, post discoveries or blockers, get relevant updates delivered as quiet tool-result trailers, and catch up newly spawned workers automatically.
---

# Swarm Feeds

A swarm feed is a shared coordination board backed by an Outer handle.

- Call `feed_create` before spawning workers (`create_task`). Every child and grandchild you create automatically inherits the feed handle unless a node opts out with `handles: { inherit: false }` or `handles: { detach: ["<feedId>"] }`.
- Post findings, API/schema changes, blockers, or handoffs with `feed_post`. Include `files` when your update relates to specific paths so workers touching those files receive it quickly, and use `@<taskId>` or `replyTo` to flag someone urgently.
- Update an earlier post in place with `feed_edit` instead of spamming follow-up posts.
- Relevant updates appear quietly as a short `[feed ...]` trailer at the end of your next tool result without interrupting your work; urgent `@mentions` and replies steer you directly.
- Call `feed_read` with `view: "for_you"` (default) to pull your unread relevant updates and clear pending trailers, or `view: "all"` to inspect the full chronological board.
- Newly spawned workers automatically receive a short catch-up digest of relevant earlier posts on their first turn.
- Use `feed_list` to see feeds you hold, `feed_attach` to join a feed shared in your subtree, and `feed_detach` to leave a feed early. Feeds do not block settlement and close automatically when all holders end.
