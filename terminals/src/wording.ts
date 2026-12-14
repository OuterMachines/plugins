import { HOST_PROTOCOL } from "@outermachines/terminals/protocol"
import type { ToolTexts } from "@outermachines/terminals/tools"
import type { Wording } from "@outermachines/terminals/host"

export const OWN_SHELL_REASONS = {
  full_access: "opened under Full access: Outer cannot read this shell's state",
  yours: "this place's terminals use your shell, which Outer cannot read",
  no_bash: "this place has no bash, so Outer cannot run its prompt",
} as const

export const OWN_SHELL_SENTENCES = {
  full_access:
    "opened under Full access: Outer cannot read this shell's state, so it keeps its own shell and, once the place asks again, everything typed in it takes a full review",
  yours:
    "this place's terminals use your shell, which Outer cannot read, so everything typed in it follows the place's choice in full: a card or a full review for every send",
  no_bash:
    "this place has no bash, so Outer cannot run its prompt and its terminals use your shell, so everything typed in it follows the place's choice in full: a card or a full review for every send",
} as const

export const NO_TERMINAL_HERE =
  "There is no terminal of this Task in this place; terminal_open opens one."

export const OUTER_WORDING: Wording = {
  attach: (id) => `outer terminal attach ${id}`,
  lostState: (line) =>
    `The line ${JSON.stringify(line.slice(0, 80))} did not hand back its folder and variables (it replaced Outer's exit trap, or exec'd another program), so the next line starts with them as they were before it.`,
  changed: (id, state) =>
    `${id} changed between Outer judging this call and typing it (it is now ${state}), so nothing was typed; read it and send again.`,
}

export const OUTER_TOOL_TEXTS: ToolTexts = {
  terminal:
    "The terminal's id from tools.terminals.terminal_open or tools.terminals.terminal_list; the id alone reaches it in whichever place it is.",
  open: "Open a terminal in a place: a shell, or a shell running command. It stays open between turns; later calls name only its id.",
  send: 'Type into a terminal. At its prompt send one whole command line as text with keys ["Enter"] (each line runs as its own bash -c; folder and variables carry; jobs, fg, bg, wait and kill %n work); a running program takes any text and keys such as "Enter", "C-c", "C-z", "Up", "Tab", "Escape".',
  list: "List this Task's terminals in every place, or in the place named.",
}

export function otherBuildSentence(protocol: number) {
  return protocol < HOST_PROTOCOL
    ? "opened by an older Outer: close and reopen it"
    : "opened by a newer Outer: close and reopen it"
}
