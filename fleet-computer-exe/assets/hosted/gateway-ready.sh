#!/bin/bash
set -eu
host=127.0.0.1
port=${OUTER_GATEWAY_PORT:-4040}
for route in /gateway/ready /gateway/v1/auth/setup; do
  exec 3<>"/dev/tcp/$host/$port"
  printf 'GET %s HTTP/1.1\r\nHost: %s:%s\r\nConnection: close\r\n\r\n' "$route" "$host" "$port" >&3
  IFS=' ' read -r -t 4 _ status _ <&3
  exec 3<&-
  test "$status" = 200
done
printf '{"ready":true}\n'
