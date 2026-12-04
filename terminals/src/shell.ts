import { Effect, FileSystem, Path } from "effect"

const OPENING_ENVIRONMENT = "OUTER_TERMINAL_OPENING"
const SHELL_ENVIRONMENT = "OUTER_TERMINAL_SHELL"
const PERSON_ZSH_ENV = `export OUTER_USER_ZDOTDIR="\${OUTER_USER_ZDOTDIR:-$HOME}"
OUTER_SHIM_ZDOTDIR="$ZDOTDIR"
ZDOTDIR="$OUTER_USER_ZDOTDIR"
[[ -f "$ZDOTDIR/.zshenv" ]] && source "$ZDOTDIR/.zshenv"
OUTER_USER_ZDOTDIR="\${ZDOTDIR:-$HOME}"
ZDOTDIR="$OUTER_SHIM_ZDOTDIR"
`

const PERSON_ZSH_RC = `_outer_opening="\${${OPENING_ENVIRONMENT}-}"
_outer_shell="\${${SHELL_ENVIRONMENT}-zsh}"
unset ${OPENING_ENVIRONMENT} ${SHELL_ENVIRONMENT}
ZDOTDIR="$OUTER_USER_ZDOTDIR"
[[ -f "$ZDOTDIR/.zshrc" ]] && source "$ZDOTDIR/.zshrc"
autoload -Uz add-zsh-hook add-zle-hook-widget
typeset -g _outer_marked=0
_outer_precmd() {
  local outer_status=$?
  (( _outer_marked )) && printf '\\e]133;D;%s\\a' "$outer_status"
  _outer_marked=1
  printf '\\e]133;A\\a'
}
_outer_preexec() { printf '\\e]133;C\\a' }
_outer_line_init() { printf '\\e]133;B\\a' }
add-zsh-hook precmd _outer_precmd
add-zsh-hook preexec _outer_preexec
add-zle-hook-widget line-init _outer_line_init
if [[ -n "$_outer_opening" ]]; then
  _outer_marked=1
  printf '\\e]133;C\\a'
  command "$_outer_shell" +o bg_nice -i -c "$_outer_opening"
fi
unset _outer_opening _outer_shell
`

const PERSON_BASH_RC = `_outer_opening="\${${OPENING_ENVIRONMENT}-}"
unset ${OPENING_ENVIRONMENT} ${SHELL_ENVIRONMENT}
[[ -f "$HOME/.bashrc" ]] && source "$HOME/.bashrc"
_outer_marked=0
_outer_running=0
_outer_prompt() {
  local outer_status=$?
  (( _outer_marked )) && printf '\\e]133;D;%s\\a' "$outer_status"
  _outer_marked=1
  _outer_running=0
  printf '\\e]133;A\\a'
}
_outer_command() {
  if (( _outer_marked )) && (( ! _outer_running )) && [[ "$BASH_COMMAND" != _outer_* ]]; then
    _outer_running=1
    printf '\\e]133;C\\a'
  fi
}
trap _outer_command DEBUG
PROMPT_COMMAND="_outer_prompt\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
PS1="$PS1"'\\[\\e]133;B\\a\\]'
if [[ -n "$_outer_opening" ]]; then
  _outer_marked=1
  _outer_running=1
  printf '\\e]133;C\\a'
  "$BASH" -i -c "$_outer_opening"
fi
unset _outer_opening
`

const PLAIN_OPENING = `outer_opening=$${OPENING_ENVIRONMENT}
unset ${OPENING_ENVIRONMENT} ${SHELL_ENVIRONMENT}
"$0" -c "$outer_opening"
unset outer_opening
exec "$0" -i`

const SHELL_READS = new Set([
  "ENV",
  "BASH_ENV",
  "SHELLOPTS",
  "BASHOPTS",
  "BASH_COMPAT",
  "BASH_LOADABLES_PATH",
  "BASH_XTRACEFD",
  "PROMPT_COMMAND",
  "PROMPT_DIRTRIM",
  "PS0",
  "PS1",
  "PS2",
  "PS3",
  "PS4",
  "INPUTRC",
  "POSIXLY_CORRECT",
  "GLOBIGNORE",
  "EXECIGNORE",
  "FIGNORE",
  "CDPATH",
  "HISTFILE",
  "HISTCONTROL",
  "HISTIGNORE",
  "HOSTFILE",
  "IFS",
  "TMOUT",
  "ZDOTDIR",
])

export function cleanShellEnvironment(
  environment: Readonly<Record<string, string>>,
) {
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(environment))
    if (!SHELL_READS.has(name) && !name.startsWith("BASH_FUNC_"))
      kept[name] = value
  return kept
}

type ShellLaunch = {
  readonly argv: ReadonlyArray<string>
  readonly environment: Readonly<Record<string, string>>
}

export function shellLaunch(input: {
  readonly stateFolder: string
  readonly shell: string
  readonly opening: string | null
  readonly person: boolean
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const name = path.basename(input.shell)
    const opened: Record<string, string> =
      input.opening === null
        ? {}
        : {
            [OPENING_ENVIRONMENT]: input.opening,
            [SHELL_ENVIRONMENT]: input.shell,
          }
    if (input.person && name === "zsh") {
      const folder = path.join(input.stateFolder, "zsh")
      yield* fileSystem.makeDirectory(folder, { recursive: true })
      yield* fileSystem.writeFileString(
        path.join(folder, ".zshenv"),
        PERSON_ZSH_ENV,
      )
      yield* fileSystem.writeFileString(
        path.join(folder, ".zshrc"),
        PERSON_ZSH_RC,
      )
      const zsh: ShellLaunch = {
        argv: [input.shell, "-i"],
        environment: { ...opened, ZDOTDIR: folder },
      }
      return zsh
    }
    if (input.person && name === "bash") {
      const file = path.join(input.stateFolder, "bashrc")
      yield* fileSystem.writeFileString(file, PERSON_BASH_RC)
      const bash: ShellLaunch = {
        argv: [input.shell, "--rcfile", file, "-i"],
        environment: { ...opened, BASH_SILENCE_DEPRECATION_WARNING: "1" },
      }
      return bash
    }
    const plain: ShellLaunch = {
      argv:
        input.opening === null
          ? [input.shell, "-i"]
          : [input.shell, "-c", PLAIN_OPENING],
      environment: opened,
    }
    return plain
  })
}

const SUPERVISOR_BASHES = ["/bin/bash", "/usr/bin/bash"]

function firstThere(candidates: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    for (const candidate of candidates)
      if (
        yield* fileSystem
          .exists(candidate)
          .pipe(Effect.orElseSucceed(() => false))
      )
        return candidate
    return null
  })
}

export const supervisorBash = firstThere(SUPERVISOR_BASHES)

export function personShell(environment: Readonly<Record<string, string>>) {
  return firstThere(
    [
      environment.SHELL,
      process.platform === "darwin" ? "/bin/zsh" : "/bin/bash",
      "/bin/zsh",
      "/bin/bash",
      "/usr/bin/bash",
      "/usr/bin/zsh",
    ].filter(
      (candidate): candidate is string =>
        candidate !== undefined && /\/(zsh|bash)$/u.test(candidate),
    ),
  ).pipe(Effect.map((found) => found ?? "/bin/sh"))
}
