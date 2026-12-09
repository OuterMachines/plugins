# places

To add a place to a Space or remove one, such as a VM on one of the
person's computers or another of their computers, draft it with `draft_config`
(subject `place`, action `attach` or `detach`, target the Space). The
`place` value is its name, such as Apple Linux VM, or its `placeId`
from the Space's execution settings, with `@` and the computer's id when
more than one computer offers it;
`default` `yes` also makes an added one the first the Space's Tasks run in. An
Attempt's own API call to attach or detach one is refused; the person adds or
removes it from the form, as themselves. A place whose plugin still needs an
account, such as exe.dev Sandbox VMs without an exe.dev key, is drafted after
that plugin's `plugin_account` card; its card waits until the place is
offered.

To add or remove one of the person's computers, draft it with `draft_config`
(subject `computer`); adding one takes the code shown on the new computer.

Read account `computers.json`, the available place catalog and the Space's
current rules. Place IDs and computer IDs come from those views. Provision
or configure the requested provider through its documented authorized API if it
does not yet offer a usable place; a file cannot fabricate a computer.

`.outer/space.json` has `places.attached`, whose entries identify
`placeId` and `node`, with supported network, VM size or setup settings.
The `agents` and `programs` arrays order the Space's own list, from which a
Task that names no place picks the first that is up. Use current contracts for
their exact fields. Keep the attached list sorted and unique by place and
computer.

A Task's calls go to the place they name, or else to its place in use, which
starts as the Task's `place` from `create_task` or the Space's list, and which
it changes with `places use`, as a shell changes its current folder. Places
belong to no Task: any of the person's Tasks in the Space can work in the same
one, each in a working copy of its own branch. In a place that makes VMs, such
as Firecracker or the Apple VMs, each VM has its own name, such as
`firecracker@omarchy:vm-3k9`, and is kept while some Task holds it:
`places use` holds it for the Task's life, a call naming a place is one-shot,
`places claim` and `places release` hold and let go, and settling or
cancelling releases what a Task holds. A VM nobody holds is thrown away. The
local computer, its sandbox and the Space's always-on macOS VM are single
places with nothing to hold. A place that is off fails only the calls to it,
and nothing runs anywhere else instead; `places wait` ends the turn until it is
up. A Space with no place still takes agent Tasks, which read, write and merge
with `task_files`, and their commands are refused.

For “only exe.dev,” discover the actual exe.dev computer and place, draft
its `attach`, and set both `agents` and `programs` to that target alone. A Task
can still name any attached place it may use on a call or with `places use`,
so detach a place the Space's work must not use. Preserve the required
isolation and network policy. Verify the applied lists and an eligible
execution selection. If the target is offline, unavailable or refuses
the work, report that state; do not add local execution as a fallback.

In `local-computer-sandboxed` a command or MCP server may read and run the
system's programs, the developer tools and, on a computer with Homebrew,
Homebrew's installed tools; it never writes there and never reads the person's
home folder. A Homebrew tool exists only on the computer that installed it: a
VM, another computer and the hosted image do not have it. Work that must run
wherever it is placed uses a runtime pack.

Settings identify desired execution. Provider credentials, provisioning,
capability checks, reservations and permission decisions remain runtime/API
operations. A Task's checkout or a successful file parse does not prove the
place has been provisioned or an Attempt has executed there.
