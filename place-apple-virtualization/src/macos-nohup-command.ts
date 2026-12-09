export const APPLE_MACOS_NOHUP_COMMAND_PATH = "shims/nohup"

export const appleMacosNohupCommandScript = `#!/bin/sh
[ "$1" = "--" ] && shift
if [ $# -eq 0 ]; then
  echo "usage: nohup [--] utility [arguments]" >&2
  exit 127
fi
if ! command -v -- "$1" >/dev/null 2>&1; then
  echo "nohup: $1: No such file or directory" >&2
  exit 127
fi
if [ -t 1 ]; then
  if (umask 077 && : >>nohup.out) 2>/dev/null; then
    echo "appending output to nohup.out" >&2
    exec >>nohup.out
  elif [ -n "$HOME" ] && (umask 077 && : >>"$HOME/nohup.out") 2>/dev/null; then
    echo "appending output to $HOME/nohup.out" >&2
    exec >>"$HOME/nohup.out"
  else
    echo "nohup: can't open a nohup.out file" >&2
    exit 127
  fi
fi
[ -t 2 ] && exec 2>&1
trap '' HUP
exec "$@"
`
