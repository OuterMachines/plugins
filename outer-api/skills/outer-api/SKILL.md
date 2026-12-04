---
name: outer-api
description: Discover and invoke Outer Gateway API operations through the supplied client. Every Attempt has the API as the person it works for; a change asks for approval the way a shell command does.
---

Run the client as `outer`: the Attempt's PATH starts with the folder holding
it, the same executable as `OUTER_API_CLIENT`, from the current Attempt's
Runtime Pack provision. Its connection is supplied through
`OUTER_CLIENT_CONFIG`, or through `OUTER_API_PROCESS_CONTEXT` in a warm
conversation process. The latter resolves the current Attempt each time the
client runs and is unavailable between Attempts. If the executable or both
connection settings are absent, this computer gave the Attempt no API route.

Discover operation identifiers with `outer api list`. Inspect an operation's
current input and output contract with `outer api describe <operationId>`.
The Gateway owns these contracts; this Skill does not define routes or an API
schema.

`task.get` and `task.transcript` read any Task you can see. Any Task's id is
the root of its own subtree: `task.snapshot`, `task.authorizations`,
`task.interruptions` and `task.goalRevisions` answer for that Task and the
Tasks under it, and `task.command` renames it, revises its goal or deletes
it. Deleting a Task that is not a root first cancels it and the Tasks under
it, so a Task waiting on it is woken with it canceled, then erases them; the
rest of the tree stays. It is refused while the tree has a retention hold or
while a Task in it is held on another computer. Every other command that acts
on the whole Task tree, such as retaining, expiring, viewer filing or result
selection, takes the tree's root; given another Task's id it refuses with
`not_root` and names the root.

Invoke a discovered operation with `outer api invoke <operationId> --input
'<json>'`. Use the exact documented structured path, query, and body fields.
Write it as a plain command: the literal word `outer`, the JSON in single
quotes, and only `&&`, `||`, `;` or `|` between commands. A plain `outer api`
command never asks as a shell command; a variable, `$(...)`, a redirection or
any command that needs a decision makes the whole script ask first. Use
`"$OUTER_API_CLIENT"` only when `outer` is not found.

The call runs as the person this Task works for and reaches whatever they can
reach, in any Space and Task they can see. A read runs at once. An operation
that changes something is held until it is approved, exactly like a shell
command that needs a decision: under Full access it runs, under Approve for me
the reviewer decides and passes to the person what it does not approve, and
under Ask me the person decides. The client waits for the answer, up to 30
minutes for a change; give a shell timeout that long when you invoke one. If
your turn ends while the person has not answered, do not ask them to tell you
when they have: their answer wakes you as the result of that request, and once
approved, the same call made again exactly as before runs once without asking.
A refused change comes back with the reason. The Space's rules may forbid
operations outright; follow them. Read the current object before proposing a
change.

Some operations are never callable from an Attempt: anything that carries or
changes a credential, pairs a computer, or answers, approves, grants or
revokes a decision. Ask the person in the conversation instead.

The protected client configuration binds the Gateway audience and this exact
Attempt. The host broker retains the credential. Do not copy configuration
or handles to another Attempt, override the Gateway, substitute a raw route,
read a host credential, or run any client other than this Attempt's.

Inspect the structured success or refusal response and retain its request
correlation and domain receipt identifiers in the Task result. A timeout is
not proof of failure: inspect the operation's documented state or receipt
before retrying a change. Respect documented idempotency rules. On expiry,
missing material or a stale audience, stop that call and continue in a newly
admitted Attempt. Never retry a refused change with a broader principal.

Processor shell and Code Mode use the same supplied executable through their
already-authorized shell surface. Avoid printing protected configuration or
placing client handles in prompts, transcripts, artifacts, or diagnostics.
