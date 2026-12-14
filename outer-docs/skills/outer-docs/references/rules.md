# Rules

`.outer/rules/*.md` are the person's standing instructions for how this Space's
work runs, such as what each kind of Task runs on, how work is split or checked,
and when it may land. Every `.md` file directly in that folder reaches every
Task's prompt under its path, after `.outer/instructions.md` and in filename order. A file in
a subfolder is not read.

## One purpose per file

Read the folder first. Put a rule in the file whose purpose it serves. When no
file has that purpose, create one named for it, even for a single line, rather
than adding the rule to the nearest file.

| File | Purpose |
| --- | --- |
| `orchestration.md` | The model, reasoning and place each kind of work runs on, as [Orchestration](orchestration.md) says |
| `verification.md` | What a change must show before it is done, for example |
| `landing.md` | When work may land and who approves it, for example |

Only `orchestration.md` is a name Outer reads; choose the others to say what the
file governs. When one request holds two purposes, write two files. When you
find a line in the wrong file, move it in the same edit, and tell the person.

## Write a rule

Say when the rule applies and what to do, in a line or two, and say each thing
once: a file that depends on another's rule names it instead of repeating it.
Every line is read by every Task, so keep only what a Task needs in order to
decide. Put a long procedure in a [skill](skills.md) and name that skill in the
rule.

## What is not a rule

| It is | Put it in |
| --- | --- |
| What this Space is for and how it is laid out | `.outer/instructions.md` |
| Text for one plugin's root only, such as how the conversation replies | `.outer/plugins/<plugin id>/`, as [Plugins](plugins.md) says |
| A procedure a Task reads when it is relevant | A [skill](skills.md) |
| A fact about the person or their world | Memory |
| A limit that must hold whatever a Task does | A setting in `.outer/space.json` |

A rule is guidance. It tells Tasks what to do and nothing enforces it, so when
the person needs a hard limit, say whether a setting can give them one.

## A plugin's rules

A plugin can carry rules of its own. Every `.md` file directly in the plugin's
`rules/` folder reaches every Task's prompt in each Space the plugin is on,
under the plugin's name and before `.outer/instructions.md`, so the Space's own
files read last. They are not in `.outer/rules/` and are not edited there. To
change one, change the plugin, as [Plugins](plugins.md) says. To overrule one in
this Space, write the Space's own rule.

## Change it

Rule files are protected: edit them on your branch of the Space folder with
`tools.files.task` and merge, and the merge becomes one request the person approves,
covering every rule file it changes. It lands once they approve, and the
merge's answer says so, so report what you changed as waiting on that answer. Whoever reads your
result is told how it ended.
