# Saved workflows

`/workflow <request>` starts an authoring Task. In the working copy of the
Space Folder, write `folder/.outer/workflows/<name>.ts` and a nonempty JSON
array of inputs in `folder/.outer/workflows/<name>.samples.json`. A saved
JavaScript entry can keep its `.js` extension. Keep one entry per name.

A workflow uses Code Mode. Export a default function and call authorized
operations directly on `tools`. Use static relative imports for helpers.
For every sample, call `tools.workflows.preview({ file, input })` with the
Task-relative path of the entry. Inspect `operations`, `missing` and `status`.
Preview stops when a step needs a real result or would change state.
Review the plan and run any such step separately with permission.

Use `tools.tasks.spawn` and `tools.tasks.asCompleted` to distribute independent
Agent work and check its outcomes. Use `tools.tasks.create` to declare a graph
with dependencies or a standing Task with triggers. The `workflow` skill
includes examples of both authoring and preview.

Use `run()` in this workspace and `place(nameOrRequirements).run()` to choose
a Place. Supply committed file references or `sandbox: true` for a finite
private job. Use `detached: true` for a handle, `wait(handle)` for the result
and `cancel(handle)` to stop it. For a long-running server, detach a workspace
command. To delegate a goal to an agent, use `tools.tasks.spawn()`.
Time spent waiting in `tools.tasks.asCompleted()` counts against
the program’s time budget. Timing out leaves the child Tasks and their results
available for a later check.

## Existing dependency-based programs

The program runs again each time its Task wakes: early when a step fails, and
again as the other steps settle. Each wake hands it only the results that are
new, in `input.dependencyResults`. A program that does not record that it
started creates its graph again on every wake, and a dry run cannot show this.
A dependency orders steps and does not stop them: a step starts once everything
it waits on has settled, failures included, so one that must not run after a
failure reads `outcome` and throws. A Task whose last run returns reads
succeeded whatever its steps did, so a program that should read failed stores
the failure and throws on every later wake. The `workflow` skill has the shape
to copy.

## Start a saved workflow

After review, merge the files and start a Task with `tools.tasks.create`
and `executor: { "kind": "program", "saved": "<name>" }`. To run a plugin's
workflow, include `plugin` in the executor. A Task keeps the entry and
helpers it captured at creation. Edits affect new Tasks. Cancel the
standing Task to remove its triggers.

Save a workflow when the same several steps run more than once and are known
when it starts, such as a release's build, test and publish. Several steps
needed once are one `tools.tasks.create` with nodes. One action on a schedule is one
standing Task. Guidance on how to do something, with the agent choosing the
steps, is a skill.
