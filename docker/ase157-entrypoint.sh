#!/bin/bash
# Entrypoint for the ASE 15.7 container (datagrip/sybase:15.7): the image's
# own /entrypoint.sh, with each of its isql calls (the init that creates the
# test login and database) made with isql64 and retried while it can't
# connect. The image's isql is a 32-bit binary that can't connect to the
# server on Ubuntu 26.04 hosts (kernel 7.0, Docker 29.4), so the init failed
# once and the healthcheck never passed; the 64-bit build of the same Open
# Client can.

cat > /tmp/entrypoint.sh <<'PRELUDE'
isql_retry() {
  local out
  for _ in $(seq 60); do
    out=$(/opt/sybase/OCS-15_0/bin/isql64 "$@" 2>&1)
    if ! grep -q 'CT-LIBRARY error' <<<"$out"; then
      printf '%s\n' "$out"
      return 0
    fi
    sleep 2
  done
  printf '%s\n' "$out"
  return 1
}
PRELUDE
sed 's#/opt/sybase/OCS-15_0/bin/isql #isql_retry #' /entrypoint.sh >> /tmp/entrypoint.sh
exec /bin/bash /tmp/entrypoint.sh
