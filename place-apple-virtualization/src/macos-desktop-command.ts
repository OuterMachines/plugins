export const APPLE_MACOS_DESKTOP_COMMAND_PATH = "bin/outer-desktop"

export const appleMacosDesktopCommandScript = `#!/bin/zsh -f
emulate -R zsh
setopt extended_glob
zmodload zsh/net/socket zsh/zselect zsh/parameter

fail() {
  print -ru2 -- "outer-desktop: $1"
  exit \${2:-125}
}

(( $# > 0 )) || fail "usage: outer-desktop <program> [arguments...]
Runs the program on this macOS VM's desktop as its logged-in user, in this folder, and passes on its output and exit status." 2
(( EUID == 0 )) || fail "it runs from a Task's shell in this macOS VM, which runs as root."

tmp_link=\${TMPDIR%/}
tmp_real=\${OUTER_TASK_TEMPORARY%/}
unlinked() {
  REPLY=$1
  [[ -n $tmp_link && -n $tmp_real && $tmp_link != $tmp_real ]] || return 0
  local link
  for link in $tmp_link /private$tmp_link; do
    if [[ $1 == $link ]]; then
      REPLY=$tmp_real
      return 0
    elif [[ $1 == $link/* ]]; then
      REPLY=$tmp_real\${1#$link}
      return 0
    fi
  done
}

unlinked $1
name=$REPLY
shift
mapped=()
for argument in "$@"; do
  if [[ $argument == -[^=]##=?* ]]; then
    unlinked \${argument#*=}
    mapped+=("\${argument%%=*}=$REPLY")
  else
    unlinked $argument
    mapped+=("$REPLY")
  fi
done
set -- "\${mapped[@]}"
unlinked $PWD
[[ $REPLY == $PWD ]] || cd -- $REPLY || fail "it could not enter $REPLY, the folder $PWD leads to."

if [[ $name == */* ]]; then
  program=\${name:a}
else
  program=\${commands[$name]}
  [[ -n $program ]] || fail "$name: command not found" 127
fi
[[ -e $program ]] || fail "$name: no such file or directory" 127
[[ -d $program || ! -x $program ]] && fail "$name: permission denied" 126

uid=$(/usr/bin/stat -f %u /dev/console 2>/dev/null)
user=$(/usr/bin/stat -f %Su /dev/console 2>/dev/null)
[[ $uid == <1-> && $user == [A-Za-z0-9_.-]## ]] || fail "no one is logged in to this macOS VM's desktop yet. Try again in a minute."
home=\${userdirs[$user]:-/Users/$user}

runner=/usr/local/libexec/outer/outer-desktop-runner
socket=/private/tmp/outer-desktop-$uid.sock
folders=/workspace/outer-folders
folders_real=\${folders:A}

start_runner() {
  [[ -x $runner ]] || fail "this macOS VM's image has no desktop runner: it was set up before Outer let a Task use its desktop. Remove the macOS VM on the Computers page and set it up again."
  /bin/launchctl asuser $uid /usr/bin/sudo -n -u "#$uid" -- /bin/launchctl remove ai.outer.desktop-runner 2>/dev/null
  /bin/launchctl asuser $uid /usr/bin/sudo -n -u "#$uid" -- /bin/launchctl submit -l ai.outer.desktop-runner -- $runner desktop-runner 2>/dev/null
  local waited
  for waited in {1..50}; do
    [[ -S $socket ]] && return 0
    zselect -t 10
  done
  fail "this macOS VM's desktop runner did not start."
}

add_entry() {
  /bin/ls -led -- $2 2>/dev/null | /usr/bin/grep -qF -- ": user:$user allow $1" && return 0
  /bin/chmod +a "user:$user allow $1" $2 2>/dev/null
}

granted=()
grant() {
  local target=$1 real task step
  [[ $target == $folders/[^/]##(|/*) ]] || return 0
  real=\${target:A}
  [[ $real == $folders_real/[^/]##(|/*) ]] || return 0
  (( \${granted[(Ie)$real]} )) && return 0
  granted+=($real)
  task=\${(M)real#$folders_real/[^/]##}
  step=$task
  while [[ $step != \${real:h} && \${real:h} == $step/* ]]; do
    add_entry search $step
    step=$step/\${\${real#$step/}%%/*}
  done
  [[ $real != $task ]] && add_entry search \${real:h}
  if [[ -d $real ]]; then
    add_entry list,add_file,search,add_subdirectory,delete_child,readattr,writeattr,readextattr,writeextattr,readsecurity,file_inherit,directory_inherit $real
  else
    add_entry read,write,append,readattr,writeattr,readextattr,writeextattr,readsecurity $real
  fi
}

grant_path() {
  local resolved=\${1:a}
  if [[ -d $resolved ]]; then
    grant $resolved
  elif [[ -d \${resolved:h} ]]; then
    grant \${resolved:h}
    [[ -f $resolved ]] && grant $resolved
  fi
}

grant $PWD
for argument in "$@"; do
  [[ -n $argument && ( $argument == */* || -e $argument ) ]] && grant_path $argument
  [[ $argument == -[^=]##=?* ]] && grant_path \${argument#*=}
done

call=$(/usr/bin/mktemp -d /private/tmp/outer-desktop-call.XXXXXXXX) || fail "it could not make a folder for the call."
readers=()
cleanup() {
  (( \${#readers} )) && kill -KILL $readers 2>/dev/null
  /bin/rm -rf -- $call
}
trap cleanup EXIT

trusted=()
{
  for variable in \${(k)parameters[(R)*export*]}; do
    [[ $variable == [A-Za-z_][A-Za-z0-9_]# ]] || continue
    [[ $variable == (HOME|USER|LOGNAME|SHELL|TMPDIR|PWD|OLDPWD|SHLVL|_|OUTER_*) ]] && continue
    print -r -- "export $variable=\${(qq)\${(P)variable}}"
  done
  for variable in SSL_CERT_FILE CURL_CA_BUNDLE REQUESTS_CA_BUNDLE GIT_SSL_CAINFO NODE_EXTRA_CA_CERTS; do
    trust=\${(P)variable}
    [[ -n $trust && -f $trust && -r $trust ]] || continue
    copy=\${trusted[(Ie)$trust]}
    if (( copy == 0 )); then
      /bin/cp -- $trust $call/trust-$(( \${#trusted} + 1 )).pem 2>/dev/null || continue
      trusted+=($trust)
      copy=\${#trusted}
    fi
    print -r -- "export $variable=\${(qq)call}/trust-$copy.pem"
  done
  print -r -- "export HOME=\${(qq)home} USER=\${(qq)user} LOGNAME=\${(qq)user}"
} > $call/environment

{
  print -r -- 'trap : INT TERM HUP'
  print -r -- 'zmodload zsh/zselect'
  print -r -- "{ while /bin/ps -p $$ >/dev/null 2>&1; do zselect -t 100; done; kill -TERM 0 } </dev/null >/dev/null 2>&1 &"
  print -r -- 'watcher=$!'
  print -r -- "cd -- \${(qq)call} || exit 125"
  print -r -- '. ./environment; /bin/rm -f ./environment'
  print -r -- 'exec >./out 2>./err'
  print -r -- "cd -- \${(qq)PWD} && \${(qq)program} \${(j: :)\${(qq)@}}"
  print -r -- 'code=$?'
  print -r -- 'kill $watcher 2>/dev/null'
  print -r -- 'exec >&- 2>&-'
  print -r -- "print -r -- \\$code > \${(qq)call}/status.part && /bin/mv \${(qq)call}/status.part \${(qq)call}/status"
  print -r -- "/bin/ps -p $$ >/dev/null 2>&1 || /bin/rm -rf -- \${(qq)call}"
} > $call/run

/usr/bin/mkfifo -m 600 $call/out $call/err || fail "it could not make the call's pipes."
/usr/sbin/chown $uid $call/out $call/err $call/run $call/environment || fail "it could not give the call's files to $user."
/bin/chmod 711 $call || fail "it could not set the call folder mode."

pending=()
pid=
forward() {
  if [[ -n $pid ]]; then
    /usr/bin/sudo -n -u "#$uid" -- /bin/kill -s $1 -- -$pid 2>/dev/null
  else
    pending+=($1)
  fi
}
trap 'forward INT' INT
trap 'forward TERM' TERM
trap 'forward HUP' HUP

( trap '' INT TERM HUP; exec /usr/bin/sudo -n -u "#$uid" -- /bin/cat -- $call/out ) &
readers+=($!)
( trap '' INT TERM HUP; exec /usr/bin/sudo -n -u "#$uid" -- /bin/cat -- $call/err >&2 ) &
readers+=($!)

answer=
ask() {
  zsocket $socket 2>/dev/null || return 1
  local connection=$REPLY
  print -r -u $connection -- "{\\"argv\\":[\\"/bin/zsh\\",\\"-f\\",\\"$call/run\\"]}"
  answer=
  read -r -t 10 -u $connection answer
  exec {connection}>&-
  [[ -n $answer ]]
}

[[ -S $socket ]] || start_runner
ask || { start_runner; ask } || fail "this macOS VM's desktop runner did not answer."
if [[ $answer == (#b)*'"pid":'([0-9]##)* ]]; then
  pid=$match[1]
elif [[ $answer == (#b)*'"error":"'(*)'"'* ]]; then
  fail "this macOS VM's desktop runner did not start $name: \${\${match[1]//\\\\\\"/\\"}//\\\\\\\\/\\\\}"
else
  fail "this macOS VM's desktop runner gave no answer for $name."
fi
for signal in $pending; do
  forward $signal
done

while [[ ! -e $call/status ]]; do
  zselect -t 10
  if [[ ! -e $call/status ]] && ! kill -0 $pid 2>/dev/null; then
    zselect -t 20
    [[ -e $call/status ]] || fail "$name ended on the desktop without an exit status."
  fi
done
code=
if [[ ! -L $call/status && -f $call/status ]]; then
  code=$(/usr/bin/sudo -n -u "#$uid" -- /usr/bin/head -c 16 -- $call/status 2>/dev/null | /usr/bin/tr -d '\r\n')
fi
[[ $code == [0-9]## ]] || code=125

alive() {
  local reader
  for reader in $readers; do
    kill -0 $reader 2>/dev/null && return 0
  done
  return 1
}
for waited in {1..40}; do
  alive || break
  zselect -t 5
done
exit \${code:-125}
`
