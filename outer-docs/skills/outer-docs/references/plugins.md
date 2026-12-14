# Plugins

To add or remove a plugin for the person, or turn one on or off in a Space,
draft it with `tools.tasks.draftConfig` (subject `app`, which is a plugin), naming the
plugin by its id. Call it a plugin when you write to the person or name a Task,
as the Plugins page does. Read the ids first with
`outer api invoke productPlugins.names`, which lists every plugin this Outer
offers, installed or not, by id and the name the person sees, such as Apple
Linux VM. An added plugin is off in every Space until it is turned on in one,
so `create` takes `spaces`, the slugs of the Spaces to turn it on in: when the
person wants to use it where you are, include this Space. For a plugin already
added, `attach` turns it on in one Space and `detach` turns it off, each with
that Space as `space`. A Task only gets a plugin's tools in a Space where the
plugin is on.

A plugin's accounts, such as exe.dev's API key or a model provider's key or
sign-in (OpenAI's Sign in with ChatGPT, Anthropic's Claude setup token), are
added with `tools.tasks.draftConfig` subject `plugin_account`, action `create`, the
plugin's id as target. `kind` names the kind of account by its id or name;
leave it out for the one the plugin's setup asks for. `label` suggests a name.
The card shows that kind's own form: the person pastes the key or token, or
signs in on the card, and you never see it; the answer says the account's name,
its kind and whether it became the default. The plugin must be added first.
When setting a plugin up, such as "set up exe.dev", draft its account card
first: a later card that needs the account, such as the exe.dev place,
waits for it. A plugin whose setup is an account needs no more than that
account and being on in the Space: `connect` (subject `app`) is only for a
plugin each Space connects on its own, such as a Slack bot, and is refused for
any other.

Plugins distribute capabilities such as providers, commands, folder kinds,
tools, skills, rules and saved workflows. An admin installs a plugin once for this
Outer, and each computer runs the build of it that fits its version of the app.
A line in `.outer/space.json` `plugins` names a plugin this Space uses and holds
its settings for this Space; it names no build. `productPlugins.names` gives
current identifiers; `productPlugins.list` adds each plugin's build, grants and
install progress. Keep unrelated lines and provider selections unchanged when
editing one plugin.

To change a plugin itself, draft it with `tools.tasks.draftConfig` (subject `app`, action
`edit_copy`, with `space`). When the person approves the card, Tasks in that
Space can edit the copy, which is a Folder named `plugin-<plugin id>`. The
Space keeps running the installed build until the person approves an edit, and
from then on it runs that edit and updates leave it alone. The copy of a plugin
the app ships or a marketplace lists holds its built files, skills, rules and
assets, not its source, so edit what is there. Edit nothing but the file that changes:
the Gateway works out the rest when the edit runs.

After an update, verify the plugin's build in the catalog, provider availability
and any required place/runtime-pack capability.
`productPlugins.updateHistory` says what each update pass moved, on which
computer and when. A changed source checkout is not proof that
the running product loaded it. For repository development, follow the
repository's plugin preparation instructions; use the prepared artifact and
its integrity information as evidence.

Outer Docs has its own default plugin. The skill supplies guidance;
the Attempt still needs the relevant capabilities, and a change it makes
through the API is approved like a shell command. Turning off
Outer Docs does not turn off the separate Outer API skill. Disabling or
uninstalling a plugin can remove its contributions from later Attempts and
must follow the existing runtime validation and approval flow.

Each change through the API is reviewed on its own, so make related changes to
one Space in one call. To turn several of a Space's skills on or off, send them
together as one `users.me.spaces.moduleMutations.apply` call, with one
`skill.policy.set` entry per skill in its `mutations` list. A plugin's tools are
its MCP servers, which `users.me.spaces.mcpServers.update` turns on or off.
A change to a Space's rules that an Attempt sends this way is its proposal:
the call answers `applied` false with `space_rules.awaiting_owner`, and the
change applies once the Space's owner allows it on the card that names it.
Where the Space's work runs, its harnesses, models and tools, its retention
and who reviews its permission requests are the person's to change: such a
call is refused with `person_only_setting`, so ask the person instead.

A Space keeps its own changes to one plugin in `.outer/plugins/<plugin id>/`,
never inside the plugin. `<root key>.md` adds the Space's text to a root
that plugin declares, read only by that root after its built-in text, for
example `.outer/plugins/coordinator/conversation.md` for the conversation.
`<name>.js` is the Space's edited copy of the plugin's saved workflow `<name>`,
for example `.outer/plugins/coordinator/chat.js`, and runs in its place when
present. Both are protected like `.outer/space.json`.
