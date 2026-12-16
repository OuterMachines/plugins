---
name: feed
description: Create a shared Swarm feed before spawning parallel child Tasks to coordinate findings and decisions.
---

# Swarm Feeds

Create one feed before splitting the work. In `program_run`, inspect the signatures with `await tools.search({paths: ["tools.swarm.feed_post", "tools.tasks.spawn"]})`.

```js
const { feedId } = await tools.swarm.feed_create({ label: "Draft review" })
const editor = await tools.tasks.spawn({
  key: "editor",
  goal: "Check the sources in the draft.",
  placement: "auto",
})
await tools.swarm.feed_post({
  feed: feedId,
  body: "Please check the dates in the introduction.",
  files: [volume("renders").file("draft/topic.md")],
})
```

Use a Folder alias available to this Task. Pass `{ revision }` as the second argument to `file` to point at a specific committed version. Recipients need access to every referenced file. Each sees their own aliases in `references`. Keep private paths and file contents out of the message body.

- Children in the same Space normally inherit the feed, even on another computer. Give a reviewer `handles: { inherit: false }` to skip inherited handles or `handles: { detach: [feedId] }` to skip just this one. Use `tools.tasks.asCompleted([editor])` to collect the result.
- Use `tools.swarm.feed_list({})` to find attached feeds. New subscribers can get a short catch-up. Read relevant updates with `tools.swarm.feed_read({ feed: feedId })`. Reading clears the corresponding trailers. If a read returns nothing, check `boardPostCount` and `emptyReason`.
- Browse posts in order with `view: "all"`. Page with `afterPostId` or `beforePostId`. A `tag`, `kind`, `author`, `replyTo` or `query` filter selects the full board by default. Set `maxBodyChars` for short previews.
- An ordinary update can appear at the end of a tool result. Use `@<taskId>` or `replyTo` for an urgent handoff. It can reach a working Task immediately or start a follow-up when the Task is idle.
- If the connection drops during a post, check `tools.swarm.feed_read({ feed: feedId, view: "all", unreadOnly: false })` for the original post before sending again. Use `tools.swarm.feed_edit` with its `postId` for corrections.
- Use `tools.swarm.feed_attach` to join a feed shared in your subtree or `tools.swarm.feed_detach` to leave. Feeds allow settlement and close when the last holder leaves.
