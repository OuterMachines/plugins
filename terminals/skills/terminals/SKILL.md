---
name: terminals
description: Real terminals in this Space's places - open a shell or a long-running program in a place, read its screen, type into it and wait on it across turns. Use for interactive programs, dev servers, REPLs, watchers and anything that needs a terminal or runs on between turns.
---

# Terminals

`terminal_open` opens a terminal in a place, running `command` if you give
one, in `folder`. Name the place as you name it for `bash`. The answer gives
the terminal's id, such as `t-k3m9qa`, and its screen. Every later call names
that id alone: Outer remembers which place holds it.

In a place that asks (Ask for approval or Approve for me) the terminal's
prompt is Outer's, not a shell's: each line you send runs as its own
`bash --norc --noprofile -c <line>`, exactly as a `bash` call runs, and is
judged exactly as `bash` judges it. Between lines Outer keeps only the folder,
exported variables and plain variables (not `IFS`, prompts, `PROMPT_COMMAND`,
`LC_*`, `LANG`, `CDPATH`, `BASH_*` and other names that change how bash reads
a line). Functions, aliases, traps, shell options and `source`d setup do not
survive a line: put what needs them in one line or a script. A line is judged
as a `bash` call with the same text, and its card shows the value of each
carried variable it uses. Programs a line starts keep running between your turns.

In a place on Full access the terminal is an ordinary shell, the person's
login shell with their rc files, and keeps everything. If the place's choice
later asks again, everything you type in that terminal takes a full review.
The person can also choose their own shell for a place in the plugin's Space
settings; there every send is asked about or fully reviewed.

- `terminal_read` reads the screen; `lines` adds scrollback above it.
- `terminal_send` types into the terminal. At its prompt send one whole command
  line as `text` with `keys: ["Enter"]`; nothing else goes there but `C-c` or
  `C-l` alone. Into a running program (a REPL, `ssh`, a prompt) send any `text`
  and `keys` (`Enter`, `C-c`, `C-z`, `Up`, `Tab`, `Escape`): each send is
  reviewed as computer use is, with the screen. Whatever the program does not
  read is discarded when it ends; it never becomes a line. Input to a shell,
  an interpreter's REPL, `ssh`, a container or database shell or a
  multiplexer takes a full review every time, since Outer cannot read what it
  runs, and so does input to an editor or pager (`vim`, `less`, `emacs`,
  `nano`) once what you typed into it could reach its shell escape: prefer
  lines at the prompt, and edit files with your own tools rather than in a
  terminal's editor.
- Job control works at the prompt: `C-z` stops the program in front; `jobs`,
  `fg [%n]`, `bg [%n]` and `wait [%n]` act on what your lines started,
  `cmd &` included, and `kill %n` is judged as `kill` of that job's processes.
- `terminal_wait` waits for `text`, for the program to `exit`, for the
  `prompt`, or for `quiet`. `stalled` means output stopped before that
  happened (the program may be waiting for input); `timed_out` means time ran
  out while it was still writing. Read the screen and decide.
- `terminal_list` lists your terminals in every place, with their jobs and how
  each was opened; `terminal_close` ends one.

Prefer `bash` for a short command whose output you only need once. Use a
terminal for a program that runs on (a dev server, a watcher, a REPL), that
asks questions as it goes, or that you want to watch and type into.

Never type a password or any other secret. A terminal that is reading input it
does not show refuses typing and asks the person to type it themselves; read
the terminal again after they continue. The person can attach to any terminal
with `outer terminal attach <id>`. While they only watch, you keep typing; from
their first keystroke (or `--takeover`) until they detach, your typing is
refused, and once they detach you are told when they held the keyboard and
whether they typed.

Files: what a terminal changes in your Task's files stays in that place until
you call `task_files` `sync` from that place, as for a background job.

Every terminal is your Task's, in every place: you cannot settle while one
runs a program or a job (close it or wait for it), and it ends with your Task.
When the person wants something to keep running, such as a dev server, start
a Task whose job is to run it with `create_task`: a new root Task for what
stays whatever happens, or a detached child for what belongs to this work and
outlives its settle. That Task opens the terminal and holds it; it stays open,
costs nothing while it waits, and ends when the person stops it.

If this Space also has a Rex place, use Rex for the person's own Rex terminals
and sessions, which they watch in Rex; use these terminals for work in this
Space's places.
