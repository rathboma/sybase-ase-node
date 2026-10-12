# Shared helpers for the shell tools in this directory. Source it:
#   . "$(dirname "$0")/lib.sh"
# shellcheck shell=bash

ROOT="${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
COMPOSE_FILE="$ROOT/docker/docker-compose.yml"
ASE_CONTAINER="${ASE_CONTAINER:-sybase-ase-node-ase}"
ASE_HOST="${ASE_HOST:-127.0.0.1}"
ASE_PORT="${ASE_PORT:-5000}"
ASE_SA_PASSWORD="${ASE_SA_PASSWORD:-sybase}"
ASE_SERVER_NAME="${ASE_SERVER_NAME:-DB_TEST}"
JAR_CACHE="$ROOT/.cache/jars"

log() { printf '\033[2m[%s]\033[0m %s\n' "$(basename "$0")" "$*" >&2; }
die() { log "error: $*"; exit 1; }

# Make sure a Docker daemon is reachable. In cloud sandboxes the daemon is
# installed but not started; start it in the background when we're root.
ensure_docker() {
  docker info >/dev/null 2>&1 && return 0
  command -v dockerd >/dev/null 2>&1 || die "docker daemon not reachable and dockerd not installed"
  [ "$(id -u)" = 0 ] || die "docker daemon not running (start it, or run as root so this script can)"
  log "starting dockerd"
  mkdir -p "$ROOT/.cache"
  nohup dockerd >"$ROOT/.cache/dockerd.log" 2>&1 &
  for _ in $(seq 1 30); do
    docker info >/dev/null 2>&1 && return 0
    sleep 1
  done
  die "dockerd did not come up; see .cache/dockerd.log"
}

# Pull an image from Docker Hub, falling back to Google's Docker Hub mirror
# (Docker Hub rate-limits anonymous pulls, and cloud sandboxes share IPs).
# Prints the image reference that worked.
pull_image() {
  local img="$1"
  if docker image inspect "$img" >/dev/null 2>&1; then echo "$img"; return 0; fi
  if docker pull -q "$img" >/dev/null 2>&1; then echo "$img"; return 0; fi
  case "$img" in
    mirror.gcr.io/*) ;;
    */*)
      log "pull of $img failed, trying mirror.gcr.io"
      docker pull -q "mirror.gcr.io/$img" >/dev/null && docker tag "mirror.gcr.io/$img" "$img" && { echo "$img"; return 0; }
      ;;
  esac
  die "could not pull $img"
}

# Run SQL with isql inside the ASE container. SQL comes from stdin.
#   ase_isql [isql args...] <<< "select 1
#   go"
ase_isql() {
  docker exec -i "$ASE_CONTAINER" bash -c ". /opt/sap/SYBASE.sh; isql -S$ASE_SERVER_NAME -w 400 $*"
}

jtds_jar() {
  local jar="$JAR_CACHE/jtds-1.3.1.jar"
  mkdir -p "$JAR_CACHE"
  [ -f "$jar" ] || curl -sSfL -o "$jar" https://repo1.maven.org/maven2/net/sourceforge/jtds/jtds/1.3.1/jtds-1.3.1.jar
  echo "$jar"
}

# jConnect (SAP's JDBC driver) isn't on Maven Central. The datagrip/sybase
# image ships it, so extract it from there (a one-time 3.3 GB pull), unless
# JCONNECT_JAR points at a copy.
jconnect_jar() {
  if [ -n "${JCONNECT_JAR:-}" ]; then echo "$JCONNECT_JAR"; return; fi
  local jar="$JAR_CACHE/jconn4.jar"
  mkdir -p "$JAR_CACHE"
  if [ ! -f "$jar" ]; then
    local img cid
    img=$(pull_image "${JCONNECT_IMAGE:-datagrip/sybase:16.0}")
    cid=$(docker create "$img")
    docker cp "$cid:/opt/sybase/jConnect-16_0/classes/jconn4.jar" "$jar" >/dev/null
    docker rm "$cid" >/dev/null
    log "extracted jConnect to $jar (you can now 'docker rmi $img' to reclaim 3 GB)"
  fi
  echo "$jar"
}

# Gateway IP of the default bridge network: how a process inside the ASE
# container (isql) reaches a capture proxy listening on the host.
bridge_gateway() {
  docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'
}

# Run a command while tools/capture-proxy.mjs records traffic to <outfile>.
#   with_proxy <outfile> <proxy-port> <command...>
with_proxy() {
  local outfile="$1" port="$2"
  shift 2
  mkdir -p "$(dirname "$outfile")" "$ROOT/.cache"
  rm -f "$outfile"
  local plog="$ROOT/.cache/capture-proxy-$port.log"
  node "$ROOT/tools/capture-proxy.mjs" --listen "$port" --target "$ASE_HOST:$ASE_PORT" --out "$outfile" >"$plog" 2>&1 &
  local pid=$!
  # Wait for the "listening" line rather than probing the port, so the
  # probe doesn't show up as a connection in the capture.
  for _ in $(seq 1 50); do
    grep -q '^capture proxy' "$plog" 2>/dev/null && break
    kill -0 "$pid" 2>/dev/null || { cat "$plog" >&2; die "capture proxy failed to start"; }
    sleep 0.1
  done
  "$@" || true
  sleep 0.3
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}
