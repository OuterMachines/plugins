# Orchestration

Which model, reasoning and place each kind of work runs on.

| Request | Change |
| --- | --- |
| "Use X for tasks", "run coding tasks on X in a Linux VM" | `.outer/rules/orchestration.md` |
| "Make X the default", "run this Space on X" | The default model of the Space's agent, drafted with `tools.tasks.draftConfig`; with no agent, `policies.executionDefaults.default` in `.outer/space.json` |
| "Use X wherever I haven't said" | `defaults` in `.outer/account/settings.json`, for Spaces that name no default |

A Space's models live on the agent it uses. To change the agent's default,
auto-approval or voice model, its harnesses or its label in the person's
settings, draft it with `tools.tasks.draftConfig` (subject `agent`); every Space using that
agent follows. That label is never your name: the name the person calls you by
is their Main Space's, which [Spaces](spaces.md) says how to change.
To change which agent a Space uses, use subject `space_agents`; to connect or
disconnect a model provider, use subject `provider`.

## Find the model

Read `policies.executionDefaults` in `.outer/space.json`. `default` is the
execution every Task that names none runs on: `processorId` (the harness),
`modelRouteRef`, `reasoning` and `speed`. `modelSelection` lists the models
this Space allows by `modelRouteRef`; `mode: "all"` allows every model its
harnesses offer. Your own harness and model are in your prompt. The Gateway
API's `users.me.spaces.executionSettings.get` lists what this Space can run
right now, with each model's harness, route and reasoning levels.

Match the person's words to one of those models. A nickname such as "astra
light" may not be a model name: when no allowed model matches plainly, or two
match, ask the person which one they mean. Never take a model id from a
provider's website; a model Outer does not offer is refused.

## Find the place

Your prompt lists this Space's places by id, in the order its Tasks try
them. A rule can only place Tasks in one of those: when the person names one
that is not attached, such as a Linux VM, draft its attach too, as
[Places](places.md) says. When a rule says nothing about
place, Tasks use that order.

## Change it

`.outer/rules/orchestration.md` is plain text every Task in the Space reads
when it creates Tasks, and some of them, such as the Space's conversation, have
no files or API to look a model up with. So give each kind of work one line
naming the exact values `tools.tasks.create` takes, and leave out what the person did
not ask for, for example
`Coding Tasks: harness claude, provider claude, route claude-opus-5-5, reasoning high, speed standard, place apple-virtualization-linux.`
These are the values of `tools.tasks.create`'s `model` and `place`. An older
line that names processorId, accessProviderId and routeId means the same
harness, provider and route.
Replace an older line for the same work rather than adding a second one, and
keep the lines for other work. This file holds only what work runs on; any
other rule goes in a file of its own, as [Rules](rules.md) says. When the Space
still has `.outer/rules/models.md`, move
its lines here and remove that file in the same edit, so the two cannot
disagree.

The rule also decides how work sent here from another Space runs. A Task
in another Space reads it with `tools.resources.spaces` and sends one piece of work with the
model and place it names. Work sent without a model starts on this Space's
default; it uses what the person asked for in their messages and this rule for
the rest, and when that differs from what it runs on, it creates one child with
those values and waits on it.

The Space default must stay inside the allowed lists. Change only `default`,
keeping every other field as read.

Both files are protected: edit them on your branch of the Space folder with
`tools.files.task` and merge, and the merge becomes a request the person approves.
Report it as pending until it lands; that one edit and its merge are the whole
change.
