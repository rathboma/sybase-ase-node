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
# Scenarios are the ones in tools/jdbc-capture/Scenarios.java, plus
# encrypted-password (a jConnect and isql login with the password
# encrypted). isql has only select1, alltypes, multi, error, dml, tx, lob
# and encrypted-password. For one-off queries use tools/capture-sql.sh instead.
#
# Env: ASE_HOST (127.0.0.1) ASE_PORT (5000) ASE_CONTAINER (sybase-ase-node-ase)
#      JCONNECT_JAR (path to jconn4.jar; otherwise extracted from the
#      datagrip/sybase image) PROXY_PORT (5199) OUT (test/fixtures/captures)
set -euo pipefail
. "$(dirname "$0")/lib.sh"

CLIENT="${1:-all}"
shift || true
SCENARIOS=("$@")
[ ${#SCENARIOS[@]} -eq 0 ] && SCENARIOS=(select1 alltypes multi error prepared dml proc tx cancel lob meta encrypted-password)

wanted() { # <scenario>: was it asked for?
  local s
  for s in "${SCENARIOS[@]}"; do [ "$s" = "$1" ] && return 0; done
  return 1
}

PROXY_PORT="${PROXY_PORT:-5199}"
OUT="${OUT:-$ROOT/test/fixtures/captures}"

run_jdbc() { # <kind> <jar>
  local kind="$1" jar="$2"
  for s in "${SCENARIOS[@]}"; do
    [ "$s" = encrypted-password ] && continue
    log "[$kind] $s"
    with_proxy "$OUT/$kind/$s.jsonl" "$PROXY_PORT" \
      java -cp "$jar" "$ROOT/tools/jdbc-capture/Scenarios.java" "$kind" 127.0.0.1 "$PROXY_PORT" "$s"
  done
}

run_jconnect() {
  local jar
  jar="$(jconnect_jar)"
  run_jdbc jconnect "$jar"
  wanted encrypted-password || return 0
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
  if wanted select1; then
    log "[isql] select1"
    with_proxy "$OUT/isql/select1.jsonl" "$PROXY_PORT" \
      docker exec "$ASE_CONTAINER" bash -c "$env printf \"select 1 as one, 'abc' as s, getdate() as d\ngo\n\" | $isql"
  fi
  if wanted encrypted-password; then
    log "[isql] encrypted-password"
    with_proxy "$OUT/isql/encrypted-password.jsonl" "$PROXY_PORT" \
      docker exec "$ASE_CONTAINER" bash -c "$env printf 'select 1\ngo\n' | $isql -X"
  fi
  # The JDBC scenarios of the same names, as isql batches (one per `go`).
  # isql has no prepared statements, so dml and lob insert literals; isql's
  # charset is iso_1, so lob's unitext is built with to_unichar.
  isql_scenario alltypes <<SQL
$(sed -n '/ALL_TYPES_SQL =/,/;$/p' "$ROOT/tools/jdbc-capture/Scenarios.java" | grep -o '"[^"]*"' | tr -d '"' | tr -d '\n')
go
SQL
  isql_scenario multi <<'SQL'
select 1 as a select 'two' as b, 3 as c print 'hello from print' select name from sysdatabases where dbid < 3
go
SQL
  isql_scenario error <<'SQL'
select * from no_such_table
go
SQL
  isql_scenario dml <<'SQL'
create table #t (id int primary key, v varchar(20) null)
go
insert into #t values (0, 'v0')
go
insert into #t values (1, 'v1')
go
insert into #t values (2, 'v2')
go
update #t set v = 'x' where id > 0
go
select * from #t order by id
go
SQL
  isql_scenario tx <<'SQL'
set chained on
go
select @@trancount as tc, @@tranchained as chained
go
rollback
go
set chained off
go
SQL
  isql_scenario lob <<'SQL'
create table #lob (id int, t text null, i image null, u unitext null)
go
insert into #lob values (1, replicate('x', 5000), convert(image, replicate(0x00, 3000)), convert(unitext, 'unitext ' + to_unichar(233) + to_unichar(20013)))
go
select id, datalength(t) as tl, t, i, u from #lob
go
SQL
}

isql_scenario() { # <name>, the isql script on stdin; needs run_isql's $env and $isql
  local script
  script=$(cat)
  wanted "$1" || return 0
  log "[isql] $1"
  with_proxy "$OUT/isql/$1.jsonl" "$PROXY_PORT" \
    docker exec -i "$ASE_CONTAINER" bash -c "$env $isql" <<<"$script"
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
