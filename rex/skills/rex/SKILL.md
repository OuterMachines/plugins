---
name: rex
description: Work in the person's Rex, the terminal multiplexer, through a Rex place attached to this Space - open tabs and panes, run commands, read terminal screens, type into terminals and wait on them while the person watches. Use when the person mentions Rex, a Rex session, tab or pane, or asks to run something where they can watch it.
---

# Rex

You are not inside a Rex terminal. You reach the person's Rex through three
tools:

- `rex_look` looks and never asks first. It takes one `op` and only the fields
  that op takes, such as `{"op": "capture", "block": "Tests", "trim": true}`,
  `{"op": "wait", "block": "Tests", "for": "60s"}`,
  `{"op": "block_call", "block": "Tests", "method": "process"}` or
  `{"op": "help", "command": ["window", "new"]}`; its description lists every
  op. Outer builds the rex command itself.
- `rex` runs every other command and may ask the person first. It takes the
  `rex` command's words as `args`: the command path first, then each flag on
  its own (`--name value`, `--name=value` or `-x value`; a boolean bare or
  `=true`/`=false`), and free text after `--`, such as
  `["send", "-b", "Tests", "--", "npm test"]`. Anything else is refused with
  the form to use. `rex do` and Lua are refused, and so is typing other than
  through `send` and `send-key`.
- `rex_hand_over` hands a terminal to the person, such as for a password.

1. Call `rex_look` with `{"op": "skill_show"}` and follow the guide it prints.
   It is Rex's own guide for the version installed. Each command it shows for
   looking (`capture`, `wait`, `ls`, `session inspect`, `window ls`,
   `block ls`, `block inspect`, `block call process`, `api describe`,
   `--help`, and the like) is a `rex_look` op of the same name; every other
   command goes through `rex`. Outer keeps no copy of the guide.
2. Where the guide says to use `$REX_BLOCK` or "your session", Outer has
   already done it: commands without a session act in this Task's own Rex
   session, which the first `rex` call that needs it makes, labelled with the
   Task's name; a call that names a session with `-s`, or only reads Rex as a
   whole, such as `ls` or `version`, makes none.
   Leave out `-b "$REX_BLOCK"`; name a block only to choose
   another pane. Reach one of the person's other sessions only when they name
   it: `-s` for `rex`, `session` for `rex_look`.
3. Never type a password, passphrase, token or any other secret, whether you
   were told it or found it. Typing into a terminal that does not show what is
   typed is refused; call `rex_hand_over` with that terminal and what the
   person should do, wait for them, then read the terminal again.
4. What you start keeps running in Rex after this Task ends, for the person
   to see and close. Tell them which tabs you left running.
