---
name: rex
description: Work inside the person's Rex terminal multiplexer (tabs, panes, commands, screens) when requested.
---

# Rex

Use these three operations inside `program_run` to reach the person's Rex.

- `tools.rex.rex_look` looks and never asks first. It takes one `op` and only the fields
  that op takes, such as `{"op": "capture", "block": "Tests", "trim": true}`,
  `{"op": "wait", "block": "Tests", "for": "60s"}`,
  `{"op": "block_call", "block": "Tests", "method": "process"}` or
  `{"op": "help", "command": ["window", "new"]}`; its description lists every
  op. Outer builds the rex command itself.
- `tools.rex.rex` runs every other command and may ask the person first. It takes the
  `rex` command's words as `args`: the command path first, then each flag on
  its own (`--name value`, `--name=value` or `-x value`; a boolean bare or
  `=true`/`=false`), and free text after `--`, such as
  `["send", "-b", "Tests", "--", "npm test"]`. Anything else is refused with
  the form to use. `rex do` and Lua are refused, and so is typing other than
  through `send` and `send-key`.
- `tools.rex.rex_hand_over` hands a terminal to the person, such as for a password.

1. Call `await tools.rex.rex_look({op: "skill_show"})` and follow its guide.
   It is Rex's own guide for the version installed. Each command it shows for
   looking (`capture`, `wait`, `ls`, `session inspect`, `window ls`,
   `block ls`, `block inspect`, `block call process`, `api describe`,
   `--help`, and the like) is a `tools.rex.rex_look` op of the same name; every other
   command goes through `tools.rex.rex`. Outer keeps no copy of the guide.
2. Where the guide says to use `$REX_BLOCK` or "your session", Outer has
   already done it: commands without a session act in this Task's own Rex
   session, which the first `tools.rex.rex` call that needs it makes, labelled with the
   Task's name; a call that names a session with `-s`, or only reads Rex as a
   whole, such as `ls` or `version`, makes none.
   Leave out `-b "$REX_BLOCK"`; name a block only to choose
   another pane. Reach one of the person's other sessions only when they name
   it: `-s` for `tools.rex.rex`, `session` for `tools.rex.rex_look`.
3. Never type a password, passphrase, token or any other secret, whether you
   were told it or found it. Typing into a terminal that does not show what is
   typed is refused; call `tools.rex.rex_hand_over` with that terminal and what the
   person should do, wait for them, then read the terminal again.
4. What you start keeps running in Rex after this Task ends, for the person
   to see and close. Tell them which tabs you left running.
