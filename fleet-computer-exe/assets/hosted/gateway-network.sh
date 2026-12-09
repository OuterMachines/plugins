#!/bin/sh
set -eu
option=${1:-}
case "$option" in
  '' | *[!a-z0-9-]*)
    echo "outer-gateway-network: name the network option, in lowercase letters, digits and dashes." >&2
    exit 64
    ;;
esac
spool=${OUTER_NETWORK_OPTION_SPOOL:-/var/lib/outer/network-options}
wrap_key=/etc/outer/secret-store-wrap-key
answer="$spool/$option.json"
IFS= read -r key || key=
IFS= read -r credential || credential=
as_outer() {
  if [ "$(id -u)" = 0 ]; then
    setpriv --reuid=outer --regid=outer --init-groups "$@"
  else
    "$@"
  fi
}
as_outer sh -c 'umask 077 && mkdir -p "$1" && chmod 0700 "$1"' sh "$spool"
if [ -n "$credential" ]; then
  printf '%s\n' "$credential" | as_outer sh -c 'umask 077 && cat >"$1.partial" && mv -f "$1.partial" "$1"' sh "$spool/$option.credential"
fi
credential=
if [ -n "$key" ] && [ ! -e "$wrap_key" ]; then
  (
    umask 077
    printf '%s\n' "$key" >"$wrap_key.partial"
    mv -f "$wrap_key.partial" "$wrap_key"
  )
fi
key=
waited=0
while ! as_outer test -s "$answer" && [ "$waited" -lt 20 ]; do
  sleep 1
  waited=$((waited + 1))
done
if as_outer test -s "$answer"; then
  as_outer head -n 1 "$answer"
else
  printf '%s\n' '{"state":"starting","message":"Outer on this computer is still starting."}'
fi
