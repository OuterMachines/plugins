#!/bin/sh
set -eu
umask 022
step=${1:?a step is required}
install=${2:?the install folder is required}
updates="$install/update"
record="$updates/record"
hold="$updates/hold"
link="$install/gateway"
targets="$install/targets"

refuse() {
  echo "$1" >&2
  exit 65
}

fail() {
  echo "$1" >&2
  exit 1
}

field() {
  sed -n "s/^$1=//p" "$record" | head -n 1
}

write_record() {
  printf 'previous=%s\nnext=%s\nphase=%s\ndeadline=%s\nrestarts=%s\n' "$1" "$2" "$3" "$4" "${5:-0}" >"$record.partial"
  sync
  mv -f "$record.partial" "$record"
  sync
}

point() {
  ln -sfn "$1" "$link.next"
  mv -fT "$link.next" "$link"
  sync
}

locked() {
  mkdir -p "$updates"
  exec 9>"$updates/lock"
  flock -w 120 9 || {
    echo "Another step of this computer's update still holds its lock." >&2
    exit 75
  }
}

as_outer() {
  if [ "$(id -u)" = 0 ]; then
    setpriv --reuid=outer --regid=outer --init-groups "$@"
  else
    "$@"
  fi
}

stop_gateway() {
  : >"$hold"
  : >"$configuration/gateway.restart"
  waited=0
  while pid=$(cat "$configuration/gateway.pid" 2>/dev/null) && [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; do
    if [ "$waited" -eq 0 ]; then kill -TERM "$pid" 2>/dev/null || :; fi
    if [ "$waited" -eq 60 ]; then kill -KILL "$pid" 2>/dev/null || :; fi
    [ "$waited" -lt 90 ] || return 1
    sleep 1
    waited=$((waited + 1))
  done
}

copy_store() {
  rm -rf "$updates/store" "$updates/store.partial"
  mkdir -p "$updates/store.partial"
  for suffix in "" -wal -shm; do
    if as_outer sh -c 'test ! -L "$1" && test -f "$1"' sh "$store$suffix"; then
      as_outer sh -c 'test ! -L "$1" && test -f "$1" && cat "$1"' sh "$store$suffix" >"$updates/store.partial/store$suffix"
      if [ "$(id -u)" = 0 ]; then
        chown outer:outer "$updates/store.partial/store$suffix"
      fi
      chmod 0600 "$updates/store.partial/store$suffix"
    fi
  done
  sync
  mv "$updates/store.partial" "$updates/store"
  sync
}

restore_store() {
  for suffix in "" -wal -shm .before-update .before-update.copying; do
    as_outer rm -f "$store$suffix"
  done
  for suffix in "" -wal -shm; do
    if [ -e "$updates/store/store$suffix" ]; then as_outer cp -p "$updates/store/store$suffix" "$store$suffix"; fi
  done
  sync
}

finish() {
  previous=$(field previous)
  rm -rf "$updates/store"
  case "$previous" in
    "$targets"/*) [ "$previous" = "$(readlink -f "$link")" ] || rm -rf "$previous" ;;
  esac
  rm -f "$record"
  sync
  rm -f "$hold"
}

roll_back() {
  phase=$(field phase)
  if [ "$phase" = committed ]; then
    [ "$1" != running ] || stop_gateway || :
    finish
    return 0
  fi
  previous=$(field previous)
  next=$(field next)
  [ -n "$previous" ] && [ -d "$previous" ] || fail "The update record names no previous Gateway to put back."
  if [ "$1" = running ]; then
    stop_gateway || fail "The Gateway did not stop within 90 seconds, so the previous Gateway was not put back yet."
  else
    : >"$hold"
  fi
  if [ "$phase" = swapped ]; then restore_store; fi
  point "$previous"
  rm -f "$record"
  sync
  rm -rf "$updates/store"
  case "$next" in
    "$targets"/*) [ "$next" = "$previous" ] || rm -rf "$next" ;;
  esac
  rm -f "$hold"
}

valid_name() {
  case "$1" in
    '' | .* | *[!A-Za-z0-9._-]*) refuse "The staged Gateway name $1 is not allowed." ;;
  esac
}

begin_staging() {
  rm -rf "$updates/staging/$1" "$updates/staging/$1.roster" "$updates/staging/$1.parts" \
    "$updates/staging/$1.archive" "$updates/staging/$1.unpacked" "$updates/staging/$1.wanted" \
    "$updates/staging/$1.assembled"
  mkdir -p "$updates/staging/$1"
}

valid_probation() {
  case "$1" in
    '' | *[!0-9]*) refuse "The probation bound $1 is not a number of seconds." ;;
  esac
}

in_progress() {
  [ ! -e "$record" ] || {
    echo "Another update of this computer is still in progress." >&2
    exit 75
  }
}

install_staged() {
  staged="$updates/staging/$1"
  roster="$updates/staging/$1.roster"
  discard() {
    rm -rf "$staged" "$roster"
    refuse "$1"
  }
  sed 's/^[0-9a-f]\{64\}  //' "$roster" | LC_ALL=C sort >"$roster.listed"
  (cd "$staged" && find . -type f | sed 's|^\./||' | LC_ALL=C sort) >"$roster.present"
  if ! cmp -s "$roster.listed" "$roster.present"; then
    rm -f "$roster.listed" "$roster.present"
    discard "The staged Gateway holds other files than its roster names; nothing was changed."
  fi
  rm -f "$roster.listed" "$roster.present"
  [ -z "$(find "$staged" ! -type f ! -type d)" ] || discard "The staged Gateway holds an entry that is not a file; nothing was changed."
  (cd "$staged" && sha256sum --check --strict --status "$roster") || discard "The staged Gateway's files do not match the digests its roster names; nothing was changed."
  [ -x "$staged/bin/outer" ] || discard "The staged Gateway has no executable bin/outer; nothing was changed."
  next="$targets/$1"
  if [ ! -e "$link" ] && [ ! -L "$link" ]; then
    mkdir -p "$targets"
    rm -rf "$next"
    mv "$staged" "$next"
    rm -f "$roster"
    point "$next"
    return 0
  fi
  previous=$(readlink -f "$link")
  [ "$previous" != "$next" ] || discard "This computer already runs $1; nothing was changed."
  mkdir -p "$targets"
  rm -rf "$next"
  mv "$staged" "$next"
  rm -f "$roster"
  deadline=$(($(date +%s) + $2))
  write_record "$previous" "$next" swapping "$deadline"
  if ! stop_gateway; then
    rm -f "$record"
    rm -rf "$next"
    rm -f "$hold"
    fail "The running Gateway did not stop within 90 seconds; nothing was changed."
  fi
  copy_store
  point "$next"
  write_record "$previous" "$next" swapped "$deadline"
  rm -f "$hold"
}

as_nobody() {
  if [ "$(id -u)" = 0 ]; then
    setpriv --reuid=nobody --regid="$(id -g nobody)" --clear-groups \
      env -i PATH="$PATH" HOME=/nonexistent LANG=C.UTF-8 OUTER_BOOT_ENV_CONTRACT=hosted "$@"
  else
    "$@"
  fi
}

root_held() {
  [ "$(id -u)" = 0 ] || return 0
  held=$(readlink -f "$1")
  while :; do
    set -- $(stat -c '%u %a' "$held")
    [ "$1" = 0 ] || return 1
    case "$2" in
      *[2367]? | *[2367]) return 1 ;;
    esac
    [ "$held" != / ] || return 0
    held=$(dirname "$held")
  done
}

receive_staged() {
  staged="$updates/staging/$1"
  [ -d "$staged" ] || refuse "No update of $1 was begun."
  while IFS=' ' read -r digest mode size path; do
    case "/$path/" in
      //* | *//* | */./* | */../*) refuse "The file path $path is not allowed." ;;
    esac
    case "$path" in
      *[!A-Za-z0-9._@+/-]*) refuse "The file path $path is not allowed." ;;
    esac
    case "$mode" in
      [0-7][0-7][0-7]) ;;
      *) refuse "The file mode $mode is not allowed." ;;
    esac
    case "$size" in
      '' | *[!0-9]*) refuse "The size of $path is not a number of bytes." ;;
    esac
    case "$digest" in
      *[!0-9a-f]*) refuse "The digest of $path is not a SHA-256 digest." ;;
    esac
    [ "${#digest}" -eq 64 ] || refuse "The digest of $path is not a SHA-256 digest."
    mkdir -p "$(dirname "$staged/$path")"
    head -c "$size" >"$staged/$path.partial"
    if [ "$(wc -c <"$staged/$path.partial")" -ne "$size" ] ||
      ! printf '%s  %s\n' "$digest" "$staged/$path.partial" | sha256sum --check --strict --status; then
      rm -rf "$staged"
      refuse "The bytes of $path do not match the digest this computer's paired computer named; nothing was changed."
    fi
    chmod "$mode" "$staged/$path.partial"
    mv -f "$staged/$path.partial" "$staged/$path"
  done
}

case "$step" in
  begin)
    name=${3:?a name is required}
    valid_name "$name"
    locked
    in_progress
    begin_staging "$name"
    ;;
  part)
    name=${3:?a name is required}
    index=${4:?a part number is required}
    digest=${5:?a part digest is required}
    valid_name "$name"
    case "$index" in
      '' | *[!0-9]*) refuse "The part number $index is not a number." ;;
    esac
    case "$digest" in
      *[!0-9a-f]*) refuse "The digest of part $index is not a SHA-256 digest." ;;
    esac
    [ "${#digest}" -eq 64 ] || refuse "The digest of part $index is not a SHA-256 digest."
    locked
    [ -d "$updates/staging/$name" ] || refuse "No update of $name was begun."
    parts="$updates/staging/$name.parts"
    mkdir -p "$parts"
    cat >"$parts/$index.partial"
    if ! printf '%s  %s\n' "$digest" "$parts/$index.partial" | sha256sum --check --strict --status; then
      rm -f "$parts/$index.partial"
      echo "Part $index did not arrive whole; send it again." >&2
      exit 74
    fi
    mv -f "$parts/$index.partial" "$parts/$index"
    ;;
  assemble)
    name=${3:?a name is required}
    count=${4:?a part count is required}
    valid_name "$name"
    case "$count" in
      '' | *[!0-9]*) refuse "The part count $count is not a number." ;;
    esac
    [ "$count" -ge 1 ] || refuse "The part count $count must be at least 1."
    locked
    parts="$updates/staging/$name.parts"
    [ ! -e "$updates/staging/$name.assembled" ] || exit 0
    index=0
    while [ "$index" -lt "$count" ]; do
      [ -f "$parts/$index" ] || refuse "Part $index of $name has not arrived."
      index=$((index + 1))
    done
    assemble_err="$updates/staging/$name.assemble.err"
    rm -f "$assemble_err"
    (
      index=0
      while [ "$index" -lt "$count" ]; do
        if ! cat "$parts/$index"; then
          : >"$assemble_err"
          exit 1
        fi
        index=$((index + 1))
      done
    ) | receive_staged "$name"
    if [ -e "$assemble_err" ]; then
      rm -f "$assemble_err"
      refuse "A part of $name could not be read while assembling; nothing was changed."
    fi
    : >"$updates/staging/$name.assembled"
    rm -rf "$parts"
    ;;
  fetch)
    name=${3:?a name is required}
    address=${4:?an address is required}
    digest=${5:?an archive digest is required}
    valid_name "$name"
    case "$address" in
      https://*) ;;
      *) refuse "The Gateway archive address is not an https address." ;;
    esac
    case "$address" in
      *[!A-Za-z0-9._~:/%+@=-]*) refuse "The Gateway archive address is not allowed." ;;
    esac
    case "$digest" in
      *[!0-9a-f]*) refuse "The archive digest is not a SHA-256 digest." ;;
    esac
    [ "${#digest}" -eq 64 ] || refuse "The archive digest is not a SHA-256 digest."
    for tool in curl tar gzip; do
      command -v "$tool" >/dev/null 2>&1 || {
        echo "This computer has no $tool, so it cannot fetch the Gateway itself." >&2
        exit 69
      }
    done
    locked
    staged="$updates/staging/$name"
    [ -d "$staged" ] || refuse "No update of $name was begun."
    wanted="$updates/staging/$name.wanted"
    archive="$updates/staging/$name.archive"
    unpacked="$updates/staging/$name.unpacked"
    cat >"$wanted"
    rm -rf "$unpacked"
    dropped() {
      rm -rf "$archive" "$unpacked" "$wanted"
      echo "$1" >&2
      exit "${2:-69}"
    }
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --max-redirs 5 --connect-timeout 20 --max-time 600 --retry 2 --retry-all-errors \
      --continue-at - --output "$archive" "$address" ||
      dropped "The Gateway archive could not be fetched from $address."
    printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --strict --status ||
      dropped "The fetched Gateway archive does not match the digest this computer's paired computer named; nothing was changed." 65
    mkdir -p "$unpacked"
    chmod 0700 "$unpacked"
    if [ "$(id -u)" = 0 ]; then
      chown nobody "$unpacked"
      setpriv --reuid=nobody --regid="$(id -g nobody)" --clear-groups \
        tar -xzf - -C "$unpacked" --no-same-owner --no-same-permissions <"$archive" ||
        dropped "The fetched Gateway archive could not be unpacked; nothing was changed." 65
      chown -R 0:0 "$unpacked"
    else
      tar -xzf - -C "$unpacked" --no-same-owner --no-same-permissions <"$archive" ||
        dropped "The fetched Gateway archive could not be unpacked; nothing was changed." 65
    fi
    rm -f "$archive"
    [ -z "$(find "$unpacked" ! -type f ! -type d)" ] ||
      dropped "The fetched Gateway archive holds an entry that is not a file; nothing was changed." 65
    while IFS=' ' read -r mode path; do
      case "/$path/" in
        //* | *//* | */./* | */../*) dropped "The file path $path is not allowed." 65 ;;
      esac
      case "$path" in
        *[!A-Za-z0-9._@+/-]*) dropped "The file path $path is not allowed." 65 ;;
      esac
      case "$mode" in
        [0-7][0-7][0-7]) ;;
        *) dropped "The file mode $mode is not allowed." 65 ;;
      esac
      [ -f "$unpacked/$path" ] || dropped "The fetched Gateway archive lacks $path; nothing was changed." 65
      mkdir -p "$(dirname "$staged/$path")"
      chmod "$mode" "$unpacked/$path"
      mv -f "$unpacked/$path" "$staged/$path"
    done <"$wanted"
    rm -rf "$unpacked" "$wanted"
    ;;
  receive)
    name=${3:?a name is required}
    valid_name "$name"
    locked
    receive_staged "$name"
    ;;
  install)
    configuration=${3:?the configuration folder is required}
    store=${4:?the store path is required}
    name=${5:?a name is required}
    probation=${6:?a probation bound is required}
    valid_name "$name"
    valid_probation "$probation"
    locked
    in_progress
    [ -d "$updates/staging/$name" ] || refuse "No update of $name was begun."
    cat >"$updates/staging/$name.roster"
    install_staged "$name" "$probation"
    ;;
  apply)
    configuration=${3:?the configuration folder is required}
    store=${4:?the store path is required}
    spool=${5:?the update spool is required}
    probation=${6:?a probation bound is required}
    valid_probation "$probation"
    for tool in tar gzip stat; do
      command -v "$tool" >/dev/null 2>&1 || {
        echo "This computer has no $tool, so it cannot update itself." >&2
        exit 69
      }
    done
    locked
    in_progress
    verifier="$link/bin/outer"
    [ -x "$verifier" ] || fail "This computer runs no Gateway that can check an update."
    root_held "$verifier" || refuse "This computer's Gateway is not held by root, so it cannot be trusted to check an update; nothing was changed."
    incoming="$updates/incoming"
    trap 'rm -rf "$incoming"' EXIT
    refused_by_verifier() {
      reason=$(tail -n 1 "$incoming/refusal" | tr -d '\r' | cut -c1-500)
      refuse "${reason:-$1}"
    }
    rm -rf "$incoming"
    mkdir -p "$incoming"
    chmod 0700 "$incoming"
    for file in release.json release.json.sig gateway.tar.gz; do
      case "$file" in
        gateway.tar.gz) max_bytes=1073741824 ;;
        *) max_bytes=262144 ;;
      esac
      limit=$((max_bytes + 1))
      as_outer sh -c 'test ! -L "$1" && test -f "$1"' sh "$spool/$file" ||
        refuse "The update spool holds no regular $file; nothing was changed."
      as_outer sh -c 'test ! -L "$1" && test -f "$1" && head -c "$2" "$1"' sh "$spool/$file" "$limit" >"$incoming/$file" ||
        refuse "The update spool's $file could not be read; nothing was changed."
      copied_bytes=$(wc -c <"$incoming/$file" 2>/dev/null || echo "$limit")
      if [ "$copied_bytes" -gt "$max_bytes" ] 2>/dev/null; then
        refuse "The update spool's $file exceeds its size bound; nothing was changed."
      fi
    done
    if [ "$(id -u)" = 0 ]; then
      chgrp "$(id -g nobody)" "$incoming"
      chmod 0750 "$incoming"
    fi
    as_nobody "$verifier" release-verify note --note "$incoming/release.json" \
      --signature "$incoming/release.json.sig" --archive "$incoming/gateway.tar.gz" >"$incoming/note" 2>"$incoming/refusal" ||
      refused_by_verifier "The update's signed release was refused; nothing was changed."
    name=$(sed -n 's/^name=//p' "$incoming/note" | head -n 1)
    version=$(sed -n 's/^version=//p' "$incoming/note" | head -n 1)
    valid_name "$name"
    case "$version" in
      '' | *[!A-Za-z0-9.+-]*) refuse "The update's release version $version is not allowed." ;;
    esac
    begin_staging "$name"
    staged="$updates/staging/$name"
    unpacked="$incoming/unpacked"
    mkdir -p "$unpacked"
    chmod 0700 "$unpacked"
    if [ "$(id -u)" = 0 ]; then
      chown nobody "$unpacked"
      setpriv --reuid=nobody --regid="$(id -g nobody)" --clear-groups \
        tar -xzf - -C "$unpacked" --no-same-owner --no-same-permissions <"$incoming/gateway.tar.gz" ||
        refuse "The update's Gateway archive could not be unpacked; nothing was changed."
      chown -R 0:0 "$unpacked"
      chgrp "$(id -g nobody)" "$unpacked"
      chmod 0750 "$unpacked"
    else
      tar -xzf - -C "$unpacked" --no-same-owner --no-same-permissions <"$incoming/gateway.tar.gz" ||
        refuse "The update's Gateway archive could not be unpacked; nothing was changed."
    fi
    rm -f "$incoming/gateway.tar.gz"
    [ -z "$(find "$unpacked" ! -type f ! -type d)" ] ||
      refuse "The update's Gateway archive holds an entry that is not a file; nothing was changed."
    as_nobody "$verifier" release-verify roster --unpacked "$unpacked" --version "$version" >"$incoming/roster" 2>"$incoming/refusal" ||
      refused_by_verifier "The update's Gateway files do not match their signed roster; nothing was changed."
    roster="$updates/staging/$name.roster"
    : >"$roster"
    while IFS=' ' read -r digest mode path; do
      case "/$path/" in
        //* | *//* | */./* | */../*) refuse "The file path $path is not allowed." ;;
      esac
      case "$path" in
        *[!A-Za-z0-9._@+/-]*) refuse "The file path $path is not allowed." ;;
      esac
      case "$mode" in
        [0-7][0-7][0-7]) ;;
        *) refuse "The file mode $mode is not allowed." ;;
      esac
      case "$digest" in
        *[!0-9a-f]*) refuse "The digest of $path is not a SHA-256 digest." ;;
      esac
      [ "${#digest}" -eq 64 ] || refuse "The digest of $path is not a SHA-256 digest."
      [ -f "$unpacked/$path" ] || refuse "The update's Gateway archive lacks $path; nothing was changed."
      mkdir -p "$(dirname "$staged/$path")"
      chmod "$mode" "$unpacked/$path"
      mv -f "$unpacked/$path" "$staged/$path"
      printf '%s  %s\n' "$digest" "$path" >>"$roster"
    done <"$incoming/roster"
    [ -s "$roster" ] || refuse "The update's Gateway roster names no files; nothing was changed."
    rm -rf "$incoming"
    install_staged "$name" "$probation"
    ;;
  commit)
    configuration=${3:?the configuration folder is required}
    store=${4:?the store path is required}
    locked
    [ -f "$record" ] || fail "No update is on probation here, so there is nothing to keep."
    phase=$(field phase)
    case "$phase" in
      swapped | committed) ;;
      *) fail "The update is not running its new Gateway yet, so it cannot be kept." ;;
    esac
    [ "$(readlink -f "$link")" = "$(field next)" ] || fail "This computer does not run the updated Gateway, so the update cannot be kept."
    write_record "$(field previous)" "$(field next)" committed "$(field deadline)"
    stopped=yes
    stop_gateway || stopped=no
    finish
    [ "$stopped" = yes ] || fail "The update is kept, but the Gateway did not stop within 90 seconds; its probation ends when it next starts."
    ;;
  rollback)
    configuration=${3:?the configuration folder is required}
    store=${4:?the store path is required}
    locked
    if [ -f "$record" ]; then roll_back running; fi
    ;;
  expire)
    configuration=${3:?the configuration folder is required}
    store=${4:?the store path is required}
    locked
    [ -f "$record" ] || exit 0
    [ "$(date +%s)" -ge "$(field deadline)" ] || exit 0
    echo "The update did not finish within its probation; putting this computer back whole." >&2
    roll_back running
    ;;
  recover)
    configuration=${3:?the configuration folder is required}
    store=${4:?the store path is required}
    locked
    rm -rf "$updates/staging" "$updates/incoming"
    if [ -f "$record" ]; then
      restarts=$(field restarts)
      case "$restarts" in '' | *[!0-9]*) restarts=0 ;; esac
      if [ "$(field phase)" = swapped ] &&
        [ "$(date +%s)" -lt "$(field deadline)" ] &&
        [ "$(readlink -f "$link")" = "$(field next)" ] &&
        [ "$restarts" -lt 2 ]; then
        write_record "$(field previous)" "$(field next)" swapped "$(field deadline)" $((restarts + 1))
        echo "This computer's Gateway started again while its update is on probation; it goes on running the update until it is kept or its probation ends." >&2
      else
        echo "An update was cut off; this start puts this computer back whole." >&2
        roll_back stopped
      fi
    fi
    rm -f "$hold"
    ;;
  *)
    fail "Unknown update step $step."
    ;;
esac
