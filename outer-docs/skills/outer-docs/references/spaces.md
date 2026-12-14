# Spaces and account files

To create a Space, change its name, avatar or accent color, or delete it for
the person, prefer drafting it with `tools.tasks.draftConfig` (subject `space`). Deleting erases the Space's
conversation, Tasks and files for good, and the person confirms it by typing
the Space's name in the form; Main can't be deleted. Anything the form doesn't
cover, such as a mount, a description change or the Space's rules, or a change
the person asks for as a file edit, is an edit to the files below.

The name the person calls you by, the one your prompt gives you, is the name of
their Main Space. When they ask to rename you, draft `space` `update` with that
Space as target and the new name. Never draft `agent` for it: an agent's name
only labels a set of harnesses and models in the person's settings.

The account Space exposes generated `spaces.json`. An eligible Task reads it in
the account folder named when it starts and changes it as
`.outer/account/spaces.json` in its Space folder. The account files API exposes
the same contract when the Task has the required grant. Read it before choosing
IDs.

- Add a line with only `name` and `mountedUnder` to ask for a new owned Space.
  The parent is the ID of Main or one of the person's bots.
- Change an existing line's `mountedUnder` to move its mount. Keep its other
  generated fields, including mount identity and revision.
- Remove a line to unmount it. For an owned Space this archives it and retains
  its data. Keep `mountSet` as read so stale omissions cannot remove newer mounts.

Agent changes to account files require the person's existing account approval
flow. A person's direct change applies through the same validation. Neither a
file nor a skill adds authority to another person's account.

The Space's own `.outer/space.json` contains its name, accent `color` (a
palette id such as `yellow`), settings, the plugins it uses, places, Folder
references and other rules. `.outer/instructions.md` contains its
instructions. An `AGENTS.md` in the folder is an ordinary file of instructions
for working there, which a Task that starts in that folder gets in its first
message, up to the Space's limit: `folderInstructions.maxBytes` in
`.outer/space.json`, 32768 bytes when it sets none, 262144 at most, and 0 to
give none. A Task given part of a file is told which bytes and headings were
left out. A long conversation, one whose last request carried more than
200000 input tokens, or 60% of its model's context window when that is less,
is compacted by its own harness between turns. Each Task has its own mode,
which a person reads and sets with `task.idleCompaction.get` and
`task.idleCompaction.set`: `on_return`, the default, compacts it when its next
turn arrives after its prompt cache has run out, before that turn runs, and
never while it only sits idle; `before_expiry` compacts it in the background
shortly before that cache runs out, so the next turn does not wait, and right
after the next turn's answer when that could not run in time; `never` leaves it
to the harness, which compacts it when its context fills.
`idleCompaction.enabled` is the mode of the Space's standing conversation, the
default conversation each member talks to, and of no other Task: on, the default, is `before_expiry`, so a person writing in
it never waits for a compaction, and `false` is `never`. `.outer/rules/*.md` are plain-text rules every Task in the Space
reads, one purpose per file, such as `orchestration.md` for the model,
reasoning and place Tasks are created with; [Rules](rules.md) says how to
write them. Read the current schema and
rules rather than copying a full old example. Preserve the read revision when
the operation supports a base condition.

Web access is a setting of each place attached to the Space, kept as
`webAccess` on that place's entry of `permissions` in
`.outer/space.json`. A place whose entry sets none has the web access
its plugin declares: on, except the sandboxed Local Computer, which is off.
`{ "enabled": false }` takes every web tool away from the Tasks that
place runs, such as web search, fetching a page and the browser, and
leaves commands its harness sandboxes without the network. While it is on, the
browser opens any site without asking. `{ "enabled": true,
"commandNetwork": false }` keeps the web tools and takes only the commands'
network away. The Space's execution settings change it with
`configure_web_access`, naming the place; reading them shows each
place's web access under its permissions.

Write files on the Task's branch of its Space folder with `tools.files.task` and
merge them; a merge of a protected file is a request the person approves. A request about another Space first reads that
destination's instructions through the authorized API; do not write to an
unrelated local directory and assume it changed that Space.

After approval and landing, read the account view and Space rules again. Verify
the resulting Space ID, mount, name and requested settings. A write to a Task's
branch alone is not evidence that the runtime applied the change.
