# places

To add a place to a Space or remove one, such as a VM on one of the
person's computers or another of their computers, draft it with `tools.tasks.draftConfig`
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

To add or remove one of the person's computers, draft it with `tools.tasks.draftConfig`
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

A Task's `place` preference applies to each Attempt. If omitted, the Attempt
uses the Space default. In a program, `run("git status")` uses that Place.
Use `tools.places.list({})` to see the other permitted Places. Constructing
`const linux = place("firecracker@omarchy")` is lazy. Calling
`await linux.run("uname")` there leaves the default unchanged.

For a VM, the first operation that needs it takes a hold. A Task can reuse
the VM by name, for example `firecracker@omarchy:vm-3k9`. To take or release
a hold explicitly use `tools.places.list({ claim: name })` or
`tools.places.list({ release: name })`. Settling or cancelling a Task
releases its holds. The last release retires the VM. The local computer,
its sandbox and the Space's always-on macOS VM need no hold.

If a named Place is unavailable, the call fails. To wait for it, use
`tools.places.list({ wait: name })` and end the turn. A Space without
a Place can still take agent Tasks. Use `tools.files.task` for Folder
operations there. Commands require a Place.

For “only exe.dev,” discover the actual exe.dev computer and place, draft
its `attach`, and set both `agents` and `programs` to that target alone. A Task
can still name any permitted attached Place on a call,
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
