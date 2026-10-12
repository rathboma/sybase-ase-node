#!/usr/bin/env bash
# Records the wire traffic of SAP's own clients (jConnect JDBC, Open Client
# isql) and jTDS for a fixed set of scenarios, one JSONL file per scenario:
#
#   test/fixtures/captures/<client>/<scenario>.jsonl
#
# These are the "golden" byte streams the driver is developed against.
# Requirements: a running ASE (tools/ase.sh up), node, java 17+, docker.
#
#   tools/capture-reference.sh [jconnect|jtds|isql|all] [scenario...]
#
# Scenarios are the ones in tools/jdbc-capture/Scenarios.java. For one-off
# queries use tools/capture-sql.sh instead.
#
# Env: ASE_HOST (127.0.0.1) ASE_PORT (5000) ASE_CONTAINER (sybase-ase-node-ase)
#      JCONNECT_JAR (path to jconn4.jar; otherwise extracted from the
#      datagrip/sybase image) PROXY_PORT (5199) OUT (test/fixtures/captures)
set -euo pipefail
. "$(dirname "$0")/lib.sh"

CLIENT="${1:-all}"
shift || true
SCENARIOS=("$@")
[ ${#SCENARIOS[@]} -eq 0 ] && SCENARIOS=(select1 alltypes multi error prepared dml proc tx cancel lob meta)

PROXY_PORT="${PROXY_PORT:-5199}"
OUT="${OUT:-$ROOT/test/fixtures/captures}"

run_jdbc() { # <kind> <jar>
  local kind="$1" jar="$2"
  for s in "${SCENARIOS[@]}"; do
    log "[$kind] $s"
    with_proxy "$OUT/$kind/$s.jsonl" "$PROXY_PORT" \
      java -cp "$jar" "$ROOT/tools/jdbc-capture/Scenarios.java" "$kind" 127.0.0.1 "$PROXY_PORT" "$s"
  done
}

run_jconnect() {
  local jar
  jar="$(jconnect_jar)"
  run_jdbc jconnect "$jar"
  log "[jconnect] encrypted-password"
  with_proxy "$OUT/jconnect/encrypted-password.jsonl" "$PROXY_PORT" \
    env JDBC_PROPS="ENCRYPT_PASSWORD=true" \
    java -cp "$jar" "$ROOT/tools/jdbc-capture/Scenarios.java" jconnect 127.0.0.1 "$PROXY_PORT" select1
}

run_isql() {
  # isql runs inside the ASE container and connects back to the proxy on the
  # docker bridge gateway.
  local gw
  gw=$(bridge_gateway)
  docker exec "$ASE_CONTAINER" bash -c "printf 'PROXY\n\tquery tcp ether $gw $PROXY_PORT\n\n' > /tmp/interfaces.proxy"
  local env=". /opt/sap/SYBASE.sh;"
  local isql="isql -U\${ASE_USER:-sa} -P\${ASE_PASSWORD:-sybase} -SPROXY -I/tmp/interfaces.proxy -w 300"
  log "[isql] select1"
  with_proxy "$OUT/isql/select1.jsonl" "$PROXY_PORT" \
    docker exec "$ASE_CONTAINER" bash -c "$env printf \"select 1 as one, 'abc' as s, getdate() as d\ngo\n\" | $isql"
  log "[isql] encrypted-password"
  with_proxy "$OUT/isql/encrypted-password.jsonl" "$PROXY_PORT" \
    docker exec "$ASE_CONTAINER" bash -c "$env printf 'select 1\ngo\n' | $isql -X"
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
  *) die "unknown client $CLIENT" ;;
esac
log "captures written to $OUT"
