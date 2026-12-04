# Saved workflows

`/workflow <request>` creates an authoring Task. The Task writes
`.outer/workflows/<name>.js` and `.outer/workflows/<name>.samples.json` in its
working copy of the Space folder, then dry-runs them with a Code Mode program
child, `place` `"<its place in use>:parent"`, that runs in that working copy
and that it waits on. The sample file is a nonempty JSON array
of inputs.

The JavaScript is a Code Mode program that builds a Task graph using discovered
tools. Use child Tasks for steps, dependencies for ordering, and standing Tasks
with triggers for continuing work. Dry-run graph-tool results are recorded
instead of admitted; do not depend on result fields beyond `ok`. The authoring
Task finishes only after a dry run passes; when one fails, it fixes the files
and dry-runs them again, and after two failures it asks the person.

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

After the authoring Task merges the files, start it with `create_task` and
`executor: { "kind": "program", "saved": "<name>" }`. Plugin workflows also
specify their plugin using the current executor contract. The runtime freezes
saved source at Task creation. A later edit affects later Tasks. Cancelling the
Task removes the triggers it owns.

Plugins may distribute `.outer/workflows/<name>.js`. Keep plugin and Space
ownership explicit. A skill explains how to work; a saved workflow is executable
Task-graph logic. Choose the artifact that matches the user's intended reuse.

Save a workflow when the same several steps run more than once and are known
when it starts, such as a release's build, test and publish. Several steps
needed once are one `create_task` with nodes. One action on a schedule is one
standing Task. Guidance on how to do something, with the agent choosing the
steps, is a skill.
