---
name: workflow
description: Save a reusable multi-step program as a workflow (/workflow). Use a trigger or schedule for a single action.
---

# Author a saved workflow

For a single recurring action, create one standing Task with a schedule
trigger. Use a program for a fixed action and an Agent for work that needs
judgment. A detached Task posts in its own thread. Set `resultsTo` to
`"conversation"` if each result should reach the conversation. This spends a
model turn per result. Keep `detached` false only when the creator must act on
each run.

For a reusable process with several steps, use an authoring Task to check
out the Space Folder, edit the workflow and preview the samples. In a
`program_run` script, check out the Space Folder with
`await tools.files.task({ action: "checkout", folders: ["folder"] })`.
Starting a saved workflow requires a separate call.

Use `run()` in this workspace. Use `place(nameOrRequirements).run()` to
choose a Place. A command with declared files or `sandbox: true` runs as a
self-contained job. Use `tools.tasks.spawn()` to delegate a goal to an agent.
For a development server, start a detached workspace command. It runs in a
command child Task.
Time spent waiting in `tools.tasks.asCompleted()` counts against
the program’s time budget. Timing out leaves the child Tasks and their results
available for a later check.

## Write the entry and samples

Choose a short lowercase name made of letters, digits, dots, dashes or
underscores. In the Task working copy, save two files.

- `folder/.outer/workflows/<name>.ts` exports a default function taking one
  input. Use the scoped `tools` global directly. Keep helpers beside the
  entry and use static relative imports such as `./format.ts`.
- `folder/.outer/workflows/<name>.samples.json` holds a JSON array of sample
  inputs. Include a representative success, an empty input and any case
  requiring approval.

For example, save this entry in `folder/.outer/workflows/review.ts`.

```ts
type Review = { goal: { statement: string } }

export default async function review(input: Review) {
  const text = input.goal.statement.trim()
  if (!text) return { skipped: true }
  const child = await tools.tasks.spawn({
    goal: "Review the following change and report risks. " + text,
    placement: "auto",
  })
  for await (const item of tools.tasks.asCompleted([child])) {
    if (item.outcome !== "succeeded") throw new Error(item.outcome)
    return item
  }
}
```

Use `placement: "auto"` only for an independent Agent child. To share the
author’s working copy, set `place` to the current Place name followed by
`:parent` and omit `placement`. Check failed and canceled results before
starting dependent work. Keep any progress needed across later wakes with
`store(key, value)` and `load(key)`.

Use `await tools.search()` to see the current catalog. Narrow it with
`await tools.search({ namespace: "files" })`, `await tools.search({ query: "review" })`
or `await tools.search({ paths: ["tools.tasks.read"] })`. Read each entry’s
`signature` in `items`. Use
`await tools.search.describe({ path: "tools.tasks.read" })` for details
and examples. Check authorized Folder aliases with
`await tools.resources.list({})`.

Use `await run("git status")` in the Task checkout. A Place such as
`const linux = place("firecracker@omarchy")` is chosen on first use. Plain
commands on the same value keep their workspace for this program. For a
finite job in a fresh sandbox, supply files or set `sandbox: true`. Each
sandbox call can choose an eligible worker unless you pin one.

```ts
const footage = folder("footage")
const output = volume("exports")
const handle = await place({ gpu: true }).run(["ffmpeg", "-i", "in.mov", "out.mp4"], {
  inputs: { "in.mov": footage.file("clip.mov") },
  outputs: { "out.mp4": output.file("preview.mp4") },
  detached: true,
})
const result = await wait(handle)
if (result.state !== "completed" || result.exitCode !== 0) throw new Error(result.state)
const staged = result.outputs["out.mp4"]
```

Inputs must be committed. Merge any pending input changes first. Waiting
keeps Volume output private. With approval and publish access, call
`await output.publish(staged)` to publish only if the target still matches.
Versioned output goes on the Task branch for a separate merge. Stage,
merge and publish each require their own permission.

`detached: true` returns a handle. Use `work()` to recover dispatched work,
`wait(handle, { timeoutMs: 0 })` to check it and `cancel(handle)` to ask it to
stop. An offline worker can leave cancellation pending. Check the original
receipt before another run. Reconcile any unconfirmed effects first. The
receipt retains up to 4 KiB from the beginning and end of each output stream
combined. Check `stdoutTruncated`, `stderrTruncated` and `exitCode`.
Older receipts may omit these fields.

An entry may export a constant such as
`export const budget = { maxToolCalls: 8, timeoutMs: 10000 } as const`.
Use a nonnegative whole number of calls and a positive number of milliseconds.
Either field can be omitted. The host and the Space’s `settings.programBudget`
can lower these limits. Check `budget.remaining()` for `toolCalls` and
`activeTimeMs`. If the entry declares its own `budget` constant, call
`globalThis.budget.remaining()`.

## Preview before merging

In the authoring Task, submit a separate TypeScript program with
`program_run`. A file edit alone never starts a workflow.

```ts
export default async function check() {
  const path = "folder/.outer/workflows/review"
  const samples = JSON.parse(
    await tools.files.readText({ path: path + ".samples.json" }),
  )
  if (!Array.isArray(samples) || !samples.length) throw new Error("Supply samples")
  const reports = []
  for (const input of samples) {
    reports.push(await tools.workflows.preview({ file: path + ".ts", input }))
  }
  return reports
}
```

Read each report’s `modules`, `operations`, `missing` and `status`. Preview
runs the same captured modules, evaluates pure code and checks discovery.
It stops at the first request for persistent state, an effect or an external
result. It never starts children, changes files or launches commands.

- `ready` means the sample returned.
- `requires_result` means later steps need a real result. Review the proposal
  and verify those steps with a separately authorized run.
- `unavailable` means a required tool, binding or permission is missing.
  Resolve the gap and preview again.

## Run and recover

After review, use `await tools.files.task({ action: "merge" })` to request a
merge. Start a Task with the
executor `{"kind":"program","saved":"review"}` through `tools.tasks.create`.
Put triggers on the standing Program Task. Cancel that Task to remove its
triggers.

Use `program_resume` with the original ID for a paused execution. It keeps
the captured entry and helpers. A failed ID cannot run edits. Read
**Completed effects** and keep those changes. Reconcile **Unconfirmed
effects** using the original Task and receipts before retrying. Correct the
remaining work and submit a fresh `program_run`.

Existing JavaScript workflows keep their saved format. Keep only one entry
extension per workflow name. A legacy workflow receives new dependency
results in `input.dependencyResults` each time its Task wakes. Persist which
children were started and which failed. A child can settle unsuccessfully,
so check outcomes before taking any follow-up action.
