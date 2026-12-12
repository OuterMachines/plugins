#!/bin/sh
set -eu
setup=$1
settings=$2
gateway=$3
shift 3
cd /
configuration=$(dirname "$settings")
wrap_key="$configuration/secret-store-wrap-key"
secret() {
  od -An -vtx1 -N32 /dev/urandom | tr -d ' \n'
}
if [ ! -e "$settings" ] && [ -e "$setup" ]; then
  /bin/sh "$setup"
fi
if [ -e "$settings" ]; then
  if [ ! -f "$settings" ]; then
    echo "$settings is not a regular file." >&2
    exit 78
  fi
  set -a
  . "$settings"
  set +a
fi
if [ "${OUTER_BOOT_ENV_CONTRACT:-}" = hosted ] && { [ -z "${OUTER_GATEWAY_INTERNAL_TOKEN:-}" ] || [ -z "${OUTER_GATEWAY_SHUTDOWN_TOKEN:-}" ]; }; then
  tokens="$configuration/gateway-tokens.env"
  if [ ! -e "$tokens" ]; then
    (
      umask 077
      printf 'OUTER_GATEWAY_INTERNAL_TOKEN=%s\nOUTER_GATEWAY_SHUTDOWN_TOKEN=%s\n' "$(secret)" "$(secret)" >"$tokens.partial"
      mv "$tokens.partial" "$tokens"
    )
  fi
  : "${OUTER_GATEWAY_INTERNAL_TOKEN:=$(sed -n 's/^OUTER_GATEWAY_INTERNAL_TOKEN=//p' "$tokens")}"
  : "${OUTER_GATEWAY_SHUTDOWN_TOKEN:=$(sed -n 's/^OUTER_GATEWAY_SHUTDOWN_TOKEN=//p' "$tokens")}"
  if [ -z "$OUTER_GATEWAY_INTERNAL_TOKEN" ] || [ -z "$OUTER_GATEWAY_SHUTDOWN_TOKEN" ]; then
    echo "$tokens holds an empty gateway token; remove the file to make new tokens." >&2
    exit 78
  fi
  export OUTER_GATEWAY_INTERNAL_TOKEN OUTER_GATEWAY_SHUTDOWN_TOKEN
fi
hosted=
manager=
gateway_pid=
restart=
spool=
answers=
install=
updater=
store=
update_spool=
if [ "${OUTER_BOOT_ENV_CONTRACT:-}" = hosted ]; then
  hosted=yes
  logs="$configuration/logs"
  gateway_pid="$configuration/gateway.pid"
  restart="$configuration/gateway.restart"
  mkdir -p "$logs"
  chmod 0700 "$logs"
  rm -f "$gateway_pid" "$restart"
  updater="$(dirname "$0")/outer-gateway-update"
  store=${OUTER_GATEWAY_SQLITE_PATH:-}
  case "$gateway" in
    */gateway/bin/outer) [ ! -x "$updater" ] || [ -z "$store" ] || install=${gateway%/gateway/bin/outer} ;;
  esac
  if [ -n "$install" ]; then
    "$updater" recover "$install" "$configuration" "$store"
  fi
  if [ "$(id -u)" = 0 ]; then
    as_outer() {
      setpriv --reuid=outer --regid=outer --init-groups "$@"
    }
    spool="${OUTER_RUNTIME_ROOT:?OUTER_RUNTIME_ROOT is required}/setup"
    setup_run="$configuration/setup-running"
    update_run="$configuration/update-running"
    mkdir -p "$setup_run" "$update_run"
    chmod 0700 "$setup_run" "$update_run"
    chown root:root "$setup_run" "$update_run"
    rm -f "$setup_run"/*.sh "$setup_run"/*.pid "$update_run"/*.pid
    as_outer mkdir -p "$spool"
    as_outer chmod 0700 "$spool"
    as_outer sh -c 'rm -f "$1"/*.running' sh "$spool"
    OUTER_SETUP_SPOOL=$spool
    export OUTER_SETUP_SPOOL
    if [ -n "$install" ]; then
      update_spool="$OUTER_RUNTIME_ROOT/update-spool"
      as_outer mkdir -p "$update_spool"
      as_outer chmod 0700 "$update_spool"
      if [ -e "$update_spool/apply.running" ]; then
        printf '75\n%s\n' "The update was cut off when this computer's Gateway service restarted; this start put this computer back whole." |
          as_outer sh -c 'cat >"$1.partial" && mv -f "$1.partial" "$1"' sh "$update_spool/apply.failed"
        as_outer rm -f "$update_spool/release.json" "$update_spool/release.json.sig" "$update_spool/gateway.tar.gz" "$update_spool/apply.running"
      fi
      as_outer rm -f "$update_spool/apply.request.partial"
      OUTER_UPDATE_SPOOL=$update_spool
      export OUTER_UPDATE_SPOOL
    fi
    if [ -n "${OUTER_NETWORK_OPTION_SPOOL:-}" ]; then
      as_outer sh -c 'umask 077 && mkdir -p "$1" && chmod 0700 "$1" && rm -f "$1"/*.json' sh "$OUTER_NETWORK_OPTION_SPOOL"
      answers=$OUTER_NETWORK_OPTION_SPOOL
    fi
  fi
  digest() {
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "$1" | cut -d ' ' -f 1
    else
      shasum -a 256 "$1" | cut -d ' ' -f 1
    fi
  }
  cap_log() {
    [ -f "$1" ] || return 0
    size=$(wc -c <"$1" 2>/dev/null || echo 0)
    if [ "$size" -gt 4194304 ] 2>/dev/null; then
      cp -f "$1" "$1.1" 2>/dev/null || :
      : >"$1" 2>/dev/null || :
    fi
  }
  worker_active() {
    for pidfile in "$@"; do
      [ -f "$pidfile" ] || continue
      wpid=$(cat "$pidfile" 2>/dev/null || :)
      case "$wpid" in
        '' | *[!0-9]*) rm -f "$pidfile"; continue ;;
      esac
      if kill -0 "$wpid" 2>/dev/null; then
        return 0
      fi
      rm -f "$pidfile"
    done
    return 1
  }
  rerun() {
    [ -n "$spool" ] || return 0
    if worker_active "$setup_run"/*.pid "$update_run"/apply.pid; then
      return 0
    fi
    for request in "$spool"/*.request; do
      if [ -L "$request" ]; then
        as_outer rm -f "$request"
        continue
      fi
      [ -f "$request" ] || continue
      name=${request##*/}
      name=${name%.request}
      case "$name" in
        place-firecracker | hex)
          ;;
        *)
          as_outer rm -f "$request"
          continue
          ;;
      esac
      staged="$setup_run/$name.sh"
      rm -f "$staged"
      if ! as_outer sh -c 'test ! -L "$1" && test -f "$1" && head -c 524289 "$1"' sh "$request" >"$staged"; then
        rm -f "$staged"
        as_outer rm -f "$request"
        continue
      fi
      req_size=$(wc -c <"$staged" 2>/dev/null || echo 9999999)
      if [ "$req_size" -gt 524288 ] 2>/dev/null; then
        rm -f "$staged"
        as_outer rm -f "$request"
        continue
      fi
      chown root:root "$staged"
      chmod 0600 "$staged"
      sum=$(digest "$staged")
      as_outer mv -f "$request" "$spool/$name.running" || :
      (
        cap_log "$logs/$name-setup.log"
        code=0
        timeout 1800 sh "$staged" </dev/null >>"$logs/$name-setup.log" 2>"$logs/$name-setup.last" || code=$?
        rm -f "$staged"
        cat "$logs/$name-setup.last" >>"$logs/$name-setup.log" || :
        cap_log "$logs/$name-setup.log"
        if [ "$code" = 0 ]; then
          as_outer rm -f "$spool/$name.failed" || :
          printf '%s\n' "$sum" | as_outer sh -c 'cat >"$1.partial" && mv -f "$1.partial" "$1"' sh "$spool/$name.applied" || :
        else
          reason=$(tail -n 1 "$logs/$name-setup.last" | tr -d '\r' | cut -c1-500)
          [ "$code" != 124 ] || reason="The setup script did not finish within half an hour."
          printf '%s\n%s\n%s\n' "$sum" "$code" "$reason" | as_outer sh -c 'cat >"$1.partial" && mv -f "$1.partial" "$1"' sh "$spool/$name.failed" || :
        fi
        as_outer rm -f "$spool/$name.running" || :
        rm -f "$setup_run/$name.pid"
      ) &
      printf '%s\n' "$!" >"$setup_run/$name.pid"
      return 0
    done
  }
  apply_failed() {
    printf '%s\n%s\n' "$1" "$2" | as_outer sh -c 'cat >"$1.partial" && mv -f "$1.partial" "$1"' sh "$update_spool/apply.failed" || :
    as_outer rm -f "$update_spool/release.json" "$update_spool/release.json.sig" "$update_spool/gateway.tar.gz" || :
  }
  update_requests() {
    [ -n "$update_spool" ] || return 0
    if worker_active "$update_run"/apply.pid; then
      return 0
    fi
    if [ ! -L "$update_spool/commit.request" ] && [ -f "$update_spool/commit.request" ]; then
      if [ -f "$install/update/record" ]; then
        cap_log "$logs/update.log"
        "$updater" commit "$install" "$configuration" "$store" </dev/null >>"$logs/update.log" 2>&1 || :
      fi
      as_outer rm -f "$update_spool/commit.request"
    fi
    if [ -L "$update_spool/apply.request" ]; then
      as_outer rm -f "$update_spool/apply.request"
      return 0
    fi
    [ -f "$update_spool/apply.request" ] || return 0
    if worker_active "$setup_run"/*.pid; then
      return 0
    fi
    if [ -e "$install/update/record" ]; then
      apply_failed 75 "Another update of this computer is still in progress."
      as_outer rm -f "$update_spool/apply.request"
      return 0
    fi
    as_outer rm -f "$update_spool/apply.failed"
    as_outer mv -f "$update_spool/apply.request" "$update_spool/apply.running"
    (
      cap_log "$logs/update.log"
      code=0
      timeout 1800 "$updater" apply "$install" "$configuration" "$store" "$update_spool" 900 </dev/null >>"$logs/update.log" 2>"$logs/update.last" || code=$?
      cat "$logs/update.last" >>"$logs/update.log" || :
      cap_log "$logs/update.log"
      if [ "$code" = 0 ]; then
        as_outer rm -f "$update_spool/release.json" "$update_spool/release.json.sig" "$update_spool/gateway.tar.gz" || :
      else
        reason=$(tail -n 1 "$logs/update.last" | tr -d '\r' | cut -c1-500)
        [ "$code" != 124 ] || reason="The update did not finish within half an hour."
        apply_failed "$code" "$reason"
      fi
      as_outer rm -f "$update_spool/apply.running" || :
      rm -f "$update_run/apply.pid"
    ) &
    printf '%s\n' "$!" >"$update_run/apply.pid"
  }
  entry=$$
  (
    cap_log "$logs/service-manager.log"
    exec </dev/null >>"$logs/service-manager.log" 2>&1
    tick=0
    while kill -0 "$entry" 2>/dev/null; do
      rerun
      update_requests
      if [ -n "$install" ] && [ -f "$install/update/record" ] && { [ -z "$update_spool" ] || ! worker_active "$update_run"/apply.pid; }; then
        "$updater" expire "$install" "$configuration" "$store" || :
      fi
      tick=$((tick + 1))
      if [ "$tick" -ge 60 ]; then
        cap_log "$logs/service-manager.log"
        tick=0
      fi
      sleep 1
    done
  ) &
  manager=$!
  while [ ! -f "$wrap_key" ]; do
    sleep 1
  done
fi
start() {
  cd "$(dirname "$(dirname "$gateway")")"
  if [ -n "$install" ] && grep -qx 'phase=swapped' "$install/update/record" 2>/dev/null; then
    OUTER_GATEWAY_UPDATE_PROBATION=true
    export OUTER_GATEWAY_UPDATE_PROBATION
  fi
  if [ -f "$wrap_key" ]; then
    exec 3<"$wrap_key"
    OUTER_SECRET_STORE_WRAP_PASSPHRASE_FILE=/dev/fd/3
    export OUTER_SECRET_STORE_WRAP_PASSPHRASE_FILE
  fi
  unset SHELL
  if [ "$(id -u)" = 0 ]; then
    HOME=$(getent passwd outer | cut -d: -f6)
    export HOME
    exec setpriv --reuid=outer --regid=outer --init-groups "$gateway" "$@"
  fi
  exec "$gateway" "$@"
}
stopping=
child=
trap 'stopping=1; [ -z "$child" ] || kill -TERM "$child" 2>/dev/null || :' TERM INT
trap '[ -z "$manager" ] || kill "$manager" 2>/dev/null || :' EXIT
[ -z "$install" ] || exec 9>"$install/update/lock"
while :; do
  [ -z "$install" ] || flock 9
  while [ -n "$install" ] && [ -e "$install/update/hold" ] && [ -z "$stopping" ]; do
    flock -u 9
    sleep 1
    flock 9
  done
  [ -z "$stopping" ] || exit 0
  [ -z "$answers" ] || as_outer sh -c 'rm -f "$1"/*.json' sh "$answers"
  (
    exec 9>&-
    start "$@"
  ) &
  child=$!
  [ -z "$gateway_pid" ] || echo "$child" >"$gateway_pid"
  [ -z "$install" ] || flock -u 9
  status=0
  wait "$child" || status=$?
  while kill -0 "$child" 2>/dev/null; do
    status=0
    wait "$child" || status=$?
  done
  child=
  if [ -z "$stopping" ] && [ -n "$restart" ] && [ -e "$restart" ]; then
    rm -f "$restart"
    continue
  fi
  if [ -n "$stopping" ] || [ "$status" -eq 0 ] || { [ "$status" -eq 78 ] && { [ -z "$install" ] || [ ! -e "$install/update/record" ]; }; }; then
    exit "$status"
  fi
  echo "The gateway exited with status $status; starting it again." >&2
  sleep 1
  [ -z "$stopping" ] || exit "$status"
done
