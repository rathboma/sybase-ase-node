#!/usr/bin/env bash
# Capture what a reference client puts on the wire for one ad-hoc statement,
# then print the token outline. Use it to answer "how does jConnect encode X?"
# before implementing X.
#
#   tools/capture-sql.sh [-c jconnect|jtds|isql] [-m sql|psql|call] [-p PARAMS]
#                        [-o out.jsonl] [-j] [-x] [-d database] "<SQL>"
#
#   -c  client (default jconnect)
#   -m  JDBC mode: sql = Statement (default), psql = PreparedStatement,
#       call = CallableStatement (see tools/jdbc-capture/Scenarios.java)
#   -p  parameters for psql/call, e.g. 'int:42;;string:hi;;null:VARCHAR;;out:INTEGER'
#   -o  output file (default .cache/captures/<client>-<timestamp>.jsonl)
#   -j  print result sets as JSON (an oracle for our decoder's output)
#   -x  include hex dumps in the outline
#   -d  database (default master)
#
# Examples:
#   tools/capture-sql.sh "select convert(bigdatetime, '2026-01-02 03:04:05.123456')"
#   tools/capture-sql.sh -m psql -p 'timestamp:2026-01-02 03:04:05.5' "select ? as d"
#   tools/capture-sql.sh -c jtds -m call -p 'int:5;;out:VARCHAR' "{call sp_foo(?, ?)}"
set -euo pipefail
. "$(dirname "$0")/lib.sh"

client=jconnect mode=sql params="" out="" json="" hex="" db="master"
while getopts "c:m:p:o:jxd:" o; do
  case "$o" in
    c) client="$OPTARG" ;;
    m) mode="$OPTARG" ;;
    p) params="$OPTARG" ;;
    o) out="$OPTARG" ;;
    j) json=1 ;;
    x) hex=--hex ;;
    d) db="$OPTARG" ;;
    *) sed -n '2,22p' "$0"; exit 1 ;;
  esac
done
shift $((OPTIND - 1))
[ $# -eq 1 ] || { sed -n '2,22p' "$0"; exit 1; }
sql="$1"
out="${out:-$ROOT/.cache/captures/$client-$(date +%Y%m%d-%H%M%S).jsonl}"
port="${PROXY_PORT:-5198}"

case "$client" in
  jconnect|jtds)
    jar=$([ "$client" = jconnect ] && jconnect_jar || jtds_jar)
    with_proxy "$out" "$port" \
      env SQL="$sql" PARAMS="$params" JSON="$json" ASE_DATABASE="$db" \
      java -cp "$jar" "$ROOT/tools/jdbc-capture/Scenarios.java" "$client" 127.0.0.1 "$port" "$mode"
    ;;
  isql)
    gw=$(bridge_gateway)
    docker exec "$ASE_CONTAINER" bash -c "printf 'PROXY\n\tquery tcp ether $gw $port\n\n' > /tmp/interfaces.capture"
    with_proxy "$out" "$port" \
      bash -c "printf '%s\ngo\n' \"\$1\" | docker exec -i '$ASE_CONTAINER' bash -c '. /opt/sap/SYBASE.sh; isql -Usa -P$ASE_SA_PASSWORD -SPROXY -I/tmp/interfaces.capture -D$db -w 300'" _ "$sql"
    ;;
  *) die "unknown client $client" ;;
esac

echo
log "capture: $out"
# Skip the login and driver bootstrap chatter: start at the first message
# containing the start of the SQL text (or of its rewritten form).
needle="$(printf '%s' "$sql" | cut -c1-12)"
if grep -q "$(printf '%s' "$needle" | od -An -tx1 | tr -d ' \n')" "$out"; then
  node "$ROOT/tools/capture-dump.mjs" "$out" --grep "$needle" $hex
else
  node "$ROOT/tools/capture-dump.mjs" "$out" $hex
fi
