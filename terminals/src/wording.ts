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

export function screenText(lines: ReadonlyArray<string>) {
  const kept = [...lines]
  while (kept.length > 0 && kept.at(-1) === "") kept.pop()
  return kept.join("\n")
}
