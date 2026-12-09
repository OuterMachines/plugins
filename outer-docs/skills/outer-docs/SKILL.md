---
name: outer-docs
description: Understand and configure Outer itself, including Spaces, account files, Folders, places, skills, saved workflows, plugins, sharing, and artifacts (pages made for the person). Use for requests to create or change an Outer workspace, explain its behavior, inspect why a configuration has not applied, or make a chart, dashboard or other page for the person to open.
---

# Outer Docs

Use the current Space's instructions and the relevant reference below. Read the
current configuration before editing it. This guidance applies to any authorized
Task, including a child Task; it adds no permission or root-only restriction.

When the person wants a Space, a Folder, a Space's agents or default model, a
model provider, a computer, a computer's network options, a plugin or a
Space's place created,
changed, attached, detached, turned on or off in a Space, removed or deleted, draft it with `draft_config`: the person gets a form in your message,
pre-filled with what you know, and makes the change as themselves. Don't ask for
the details in text first; leave out what you don't know, say in `note`, in one
line, why the change is proposed, and end your turn: the form shows its fields,
so don't name them, the form or this skill. An applied answer is the change
made, with its target and what the person submitted; report it from that answer
instead of reading it back to check. The form is the preferred way, not the
only one: a setting no form has, or a change the person asks for as a file
edit, is an edit to the files below, such as the Space's `.outer/space.json`.
Don't refuse a change because a form doesn't offer it.

| Request | Read |
| --- | --- |
| Create, rename, mount, archive or configure a Space, or rename you | [Spaces](references/spaces.md) |
| Register, rename, attach or detach a codebase or service | [Folders](references/folders.md) |
| Choose where agents and programs may execute | [Places](references/places.md) |
| Add or change a standing rule for how the Space's work runs | [Rules](references/rules.md) |
| Change the model, reasoning or place Tasks use, or the Space's default model | [Orchestration](references/orchestration.md) |
| Create Tasks that build on another Task's branch or join its VM, from a closed Task, as new roots, in another Space or on a schedule | [Create Tasks](references/create-task.md) |
| Author reusable guidance, including `/skill` | [Skills](references/skills.md) |
| Author or run a saved program, including `/workflow` | [Workflows](references/workflows.md) |
| Install, enable or update plugin contributions | [Plugins](references/plugins.md) |
| Invite people, change membership or Folder access | [Sharing](references/sharing.md) |
| Change the person's own defaults, MCP servers or groups | [Account](references/account.md) |
| Show the person a page to look at or use, such as a chart, dashboard or calculator | [Artifacts](references/artifacts.md) |

## Space files

Every file a Space folder holds, and where it is explained. The first four are
protected: an agent's edit to one is a request the person approves. An agent's
edit to an account file is a request too.

| File | Holds | Read |
| --- | --- | --- |
| `.outer/instructions.md` | The Space's instructions, in every Task's prompt | [Spaces](references/spaces.md) |
| `.outer/space.json` | Name, settings, the plugins it uses, places, Folders and policies, including the default and allowed models | [Spaces](references/spaces.md), [Orchestration](references/orchestration.md) |
| `.outer/rules/<name>.md` | Space rules every Task reads, one purpose per file; `orchestration.md` is the model, reasoning and place Tasks are created with | [Rules](references/rules.md), [Orchestration](references/orchestration.md) |
| `.outer/plugins/<plugin id>/<file>` | The Space's own changes to one plugin: a root's added text or an edited saved workflow | [Plugins](references/plugins.md) |
| `.outer/skills/<name>/SKILL.md` | The Space's own skills | [Skills](references/skills.md) |
| `.outer/workflows/<name>.js` and `<name>.samples.json` | Saved workflows and their dry-run samples | [Workflows](references/workflows.md) |
| `.outer/artifacts/<name>/page.tsx` and `artifact.json` | Pages made for the person, sent as artifacts | [Artifacts](references/artifacts.md) |
| `.outer/account/settings.json` | The person's defaults and budgets | [Account](references/account.md) |
| `.outer/account/mcp.json` | The person's MCP servers | [Account](references/account.md) |
| `.outer/account/computers.json` | The person's paired computers | [Places](references/places.md) |
| `.outer/account/spaces.json` | The person's Spaces and where each is mounted | [Spaces](references/spaces.md) |
| `.outer/account/folders.json` | The person's Folders | [Folders](references/folders.md) |
| `.outer/account/groups.json` | The groups the person belongs to | [Account](references/account.md) |

Files express configuration; the runtime validates and reconciles accepted
changes through the Journal. An edited file is a proposal until it lands and any
required approval is answered. Report pending requests as pending. Read the
applied configuration and domain state before claiming completion.

For API work, follow the accompanying `outer-api` skill. Use the exact supplied
`OUTER_API_CLIENT` to list operations, describe their current contracts and invoke
them under the current Attempt's grant. Discover operation identifiers and input
shapes; examples in these references do not define API routes. When Outer
refuses with a typed reason other than a stale base, tell the person what was
refused and why, and stop: a refusal is the answer, not a problem to work
around. Never change Space, account or place settings to get around a
refusal unless the person asks for that change.

Prefer a small edit to the existing file over replacing it with a minimal sample.
Keep IDs, revisions, checksums and unrelated fields as read. After a stale-base
refusal, read again and apply only the intended change. Never put secrets in a
configuration file or change authority through an invented configuration key.

For “create a coding Space, attach my repository and run only on exe.dev,” use the
Spaces, Folders and Places references in that order. Establish the
Space ID, register or reuse the intended repository on its owning computer,
attach its Folder ID, restrict both execution lists to the requested
place, and verify all four applied states. Unavailable required execution
is a pending or refused state, never permission to fall back elsewhere.
