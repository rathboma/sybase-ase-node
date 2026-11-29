#!/usr/bin/env bash
# One-shot setup of a fresh dev/agent machine (e.g. a cloud sandbox):
#   - starts the Docker daemon if it isn't running
#   - starts the ASE 16.0 test server (tools/ase.sh up)
#   - downloads jTDS into .cache/jars (small)
#   - optionally: --tshark     installs tshark (apt) for independent TDS decoding
#                 --jconnect   extracts SAP jConnect from datagrip/sybase:16.0 (3.3 GB pull)
#                 --ase157     also starts the ASE 15.7 utf8 server and its TLS listener (compose profile)
#   - runs `npm ci` when package.json exists
#
#   tools/dev-setup.sh [--tshark] [--jconnect] [--ase157]
set -euo pipefail
. "$(dirname "$0")/lib.sh"

want_tshark=0 want_jconnect=0 want_ase157=0
for a in "$@"; do
  case "$a" in
    --tshark) want_tshark=1 ;;
    --jconnect) want_jconnect=1 ;;
    --ase157) want_ase157=1 ;;
    *) sed -n '2,12p' "$0"; exit 1 ;;
  esac
done

command -v node >/dev/null || die "node is required"
command -v java >/dev/null || log "java not found: tools/capture-*.sh with jconnect/jtds won't work (needs Java 17+)"

ensure_docker
"$ROOT/tools/ase.sh" up

if [ "$want_ase157" = 1 ]; then
  img=$(pull_image "${ASE157_IMAGE:-datagrip/sybase:15.7}")
  ASE157_IMAGE="$img" docker compose -f "$COMPOSE_FILE" --profile ase157 up -d --wait ase157
  log "ASE 15.7 ready on port ${ASE157_PORT:-5015} (sa/password, ase_test/ase_test_pw1), TLS on ${ASE157_TLS_PORT:-5443} (CA docker/tls/ca.crt)"
fi

log "jTDS: $(jtds_jar)"
[ "$want_jconnect" = 1 ] && log "jConnect: $(jconnect_jar)"

if [ "$want_tshark" = 1 ] && ! command -v tshark >/dev/null; then
  if [ "$(id -u)" = 0 ] && command -v apt-get >/dev/null; then
    log "installing tshark"
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q tshark >/dev/null 2>&1 ||
      { apt-get update -q >/dev/null 2>&1 && DEBIAN_FRONTEND=noninteractive apt-get install -y -q tshark >/dev/null; }
  else
    log "install tshark with your package manager"
  fi
fi

if [ -f "$ROOT/package.json" ]; then
  (cd "$ROOT" && npm ci)
fi

log "done. Try: tools/ase.sh isql -q 'select @@version'"
