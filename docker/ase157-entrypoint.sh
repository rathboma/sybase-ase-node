#!/bin/bash
# Entrypoint for the ASE 15.7 container (datagrip/sybase:15.7): the image's
# own /entrypoint.sh, with each of its isql calls (the init that creates the
# test login and database) made with isql64 and retried while it can't
# connect. The image's isql is a 32-bit binary, and on Ubuntu 26.04 hosts
# (Docker 29.4) it can't connect under Docker's container confinement
# (seccomp/AppArmor): every ct_connect fails with "connect two endpoints
# failed", so the init ran once, failed, and the healthcheck never passed.
# The same isql run in the container's namespaces without that confinement
# connects, and so does the 64-bit isql64 of the same Open Client under it.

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
