#!/usr/bin/env bash
# Records the wire traffic of SAP's own clients (jConnect JDBC, Open Client
# isql) and jTDS for a fixed set of scenarios, one JSONL file per scenario:
#
#   test/fixtures/captures/<client>/<scenario>.jsonl
#
# These are the "golden" byte streams the driver is developed against.
# Requirements: a running ASE (see docker/), node, java 11+, docker.
#
#   tools/capture-reference.sh [jconnect|jtds|isql|all] [scenario...]
#
# Env: ASE_HOST (127.0.0.1) ASE_PORT (5000) ASE_CONTAINER (sybase-ase-node-ase)
#      JCONNECT_JAR (path to jconn4.jar; otherwise extracted from the
#      datagrip/sybase image) PROXY_PORT (5199) OUT (test/fixtures/captures)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLIENT="${1:-all}"
shift || true
SCENARIOS=("$@")
[ ${#SCENARIOS[@]} -eq 0 ] && SCENARIOS=(select1 alltypes multi error prepared dml proc tx cancel lob meta)

ASE_HOST="${ASE_HOST:-127.0.0.1}"
ASE_PORT="${ASE_PORT:-5000}"
ASE_CONTAINER="${ASE_CONTAINER:-sybase-ase-node-ase}"
PROXY_PORT="${PROXY_PORT:-5199}"
OUT="${OUT:-$ROOT/test/fixtures/captures}"
CACHE="$ROOT/.cache/jars"
mkdir -p "$CACHE"

jtds_jar() {
  local jar="$CACHE/jtds-1.3.1.jar"
  [ -f "$jar" ] || curl -sSfL -o "$jar" https://repo1.maven.org/maven2/net/sourceforge/jtds/jtds/1.3.1/jtds-1.3.1.jar
  echo "$jar"
}

jconnect_jar() {
  if [ -n "${JCONNECT_JAR:-}" ]; then echo "$JCONNECT_JAR"; return; fi
  local jar="$CACHE/jconn4.jar"
  if [ ! -f "$jar" ]; then
    # jConnect is not on Maven Central; the (large) datagrip image ships it.
    local img="${JCONNECT_IMAGE:-mirror.gcr.io/datagrip/sybase:16.0}"
    docker pull -q "$img" >/dev/null
    local cid
    cid=$(docker create "$img")
    docker cp "$cid:/opt/sybase/jConnect-16_0/classes/jconn4.jar" "$jar" >/dev/null
    docker rm "$cid" >/dev/null
  fi
  echo "$jar"
}

with_proxy() { # <outfile> <command...>
  local outfile="$1"; shift
  mkdir -p "$(dirname "$outfile")"
  rm -f "$outfile"
  node "$ROOT/tools/capture-proxy.mjs" --listen "$PROXY_PORT" --target "$ASE_HOST:$ASE_PORT" --out "$outfile" >/dev/null &
  local pid=$!
  sleep 0.5
  "$@" || true
  sleep 0.3
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}

run_jdbc() { # <kind> <jar>
  local kind="$1" jar="$2"
  for s in "${SCENARIOS[@]}"; do
    echo "[$kind] $s"
    with_proxy "$OUT/$kind/$s.jsonl" \
      java -cp "$jar" "$ROOT/tools/jdbc-capture/Scenarios.java" "$kind" 127.0.0.1 "$PROXY_PORT" "$s"
  done
}

run_isql() {
  # isql runs inside the ASE container and connects back to the proxy on the
  # docker bridge gateway.
  local gw
  gw=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
  docker exec "$ASE_CONTAINER" bash -c "printf 'PROXY\n\tquery tcp ether $gw $PROXY_PORT\n\n' > /tmp/interfaces.proxy"
  local env=". /opt/sap/SYBASE.sh;"
  local isql="isql -U\${ASE_USER:-sa} -P\${ASE_PASSWORD:-sybase} -SPROXY -I/tmp/interfaces.proxy -w 300"
  echo "[isql] select1"
  with_proxy "$OUT/isql/select1.jsonl" \
    docker exec "$ASE_CONTAINER" bash -c "$env printf \"select 1 as one, 'abc' as s, getdate() as d\ngo\n\" | $isql"
  echo "[isql] encrypted-password"
  with_proxy "$OUT/isql/encrypted-password.jsonl" \
    docker exec "$ASE_CONTAINER" bash -c "$env printf 'select 1\ngo\n' | $isql -X"
}

run_jconnect() {
  local jar
  jar="$(jconnect_jar)"
  run_jdbc jconnect "$jar"
  echo "[jconnect] encrypted-password"
  with_proxy "$OUT/jconnect/encrypted-password.jsonl" \
    env JDBC_PROPS="ENCRYPT_PASSWORD=true" \
    java -cp "$jar" "$ROOT/tools/jdbc-capture/Scenarios.java" jconnect 127.0.0.1 "$PROXY_PORT" select1
}

case "$CLIENT" in
  jtds) run_jdbc jtds "$(jtds_jar)" ;;
  jconnect) run_jconnect ;;
  isql) run_isql ;;
  all)
    run_isql
    run_jdbc jtds "$(jtds_jar)"
    run_jconnect
    ;;
  *) echo "unknown client $CLIENT" >&2; exit 1 ;;
esac
echo "captures written to $OUT"
