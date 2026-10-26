#!/bin/bash
# Entrypoint for the ASE 15.7 container (datagrip/sybase:15.7). The image's
# /entrypoint.sh starts ASE, waits about 30 s for the server process, then
# creates the test login and database once. On a slow host ASE doesn't
# accept logins yet at that point, the init fails, and nothing retries it,
# so the healthcheck never passes. This runs that entrypoint, waits until
# ASE accepts logins, and reruns the image's init SQL if the login is
# missing.

. /opt/sybase/SYBASE.sh >/dev/null 2>&1

/entrypoint.sh &
child=$!
trap 'kill -TERM "$child"; wait "$child"; exit 0' TERM INT

sql() { printf '%s\ngo\n' "$1" | /opt/sybase/OCS-15_0/bin/isql -Usa -Ppassword -SDKSYBASE 2>&1; }
login_exists() {
  sql "select count(*) from master..syslogins where name = '${SYBASE_USER}'" | grep -Eq '^ +1 *$'
}

# Until ASE accepts logins and the image has tried its init (init3.sql is its last step).
for i in $(seq 300); do
  if [ -f /sybase/init3.sql ] && sql 'select 1' | grep -q '1 row'; then break; fi
  if [ "$i" = 120 ]; then
    # Still no login after 2 minutes: show why, in the container's log.
    echo "=============== ASE NOT ACCEPTING LOGINS AFTER 120 s ==============="
    cat /etc/hosts
    echo "open files: soft $(ulimit -Sn), hard $(ulimit -Hn)"
    ps -ef | grep -v grep | grep -i dataserver
    echo "listening (/proc/net/tcp, port 5000 = :1388):"
    grep -i ':1388 ' /proc/net/tcp /proc/net/tcp6
    if (exec 3<>/dev/tcp/dksybase/5000) 2>/dev/null; then echo "TCP connect to dksybase:5000: ok"; else echo "TCP connect to dksybase:5000: failed"; fi
    sql 'select 1'
    tail -n 25 /opt/sybase/ASE-15_0/install/DKSYBASE.log
  fi
  sleep 1
done
# Its init may still be running: give it a moment before running it again.
for _ in $(seq 30); do
  login_exists && break
  sleep 1
done
if ! login_exists; then
  echo "=============== RERUNNING INIT (ASE wasn't accepting logins) ==============="
  for f in init1 init2 init3; do
    /opt/sybase/OCS-15_0/bin/isql -Usa -Ppassword -SDKSYBASE -i"/sybase/$f.sql"
  done
fi

wait "$child"
