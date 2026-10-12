#!/usr/bin/env bash
# Manage the integration-test ASE server (docker/docker-compose.yml).
#
#   tools/ase.sh up            start dockerd if needed, pull (with mirror fallback), start, wait until ready
#   tools/ase.sh down          stop and remove the container (data is not persisted)
#   tools/ase.sh restart       down + up (fresh server)
#   tools/ase.sh status        container state + a test query
#   tools/ase.sh isql [args]   run isql in the container; SQL on stdin, or -q "<sql>" for one batch
#                              default login sa/sybase; pass -U/-P to override, e.g. -Uase_test -Pase_test_pw1
#   tools/ase.sh shell         bash inside the container with SYBASE env loaded
#   tools/ase.sh logs          follow the ASE error log
#
# Env: ASE_IMAGE (blieusong/ase-server:latest), ASE_PORT (5000)
#
# Examples:
#   tools/ase.sh isql -q "select @@version"
#   printf 'select 1\ngo\nselect 2\ngo\n' | tools/ase.sh isql
set -euo pipefail
. "$(dirname "$0")/lib.sh"

ASE_IMAGE="${ASE_IMAGE:-blieusong/ase-server:latest}"

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }

cmd="${1:-status}"
shift || true

case "$cmd" in
  up)
    ensure_docker
    ASE_IMAGE="$(pull_image "$ASE_IMAGE")"
    export ASE_IMAGE
    log "starting $ASE_IMAGE on port $ASE_PORT"
    compose up -d --wait
    log "ready: $ASE_HOST:$ASE_PORT  sa/$ASE_SA_PASSWORD  ase_test/ase_test_pw1 (db ase_node_test)"
    ;;
  down)
    compose down
    ;;
  restart)
    "$0" down
    "$0" up
    ;;
  status)
    docker ps --filter "name=$ASE_CONTAINER" --format '{{.Names}}  {{.Image}}  {{.Status}}  {{.Ports}}'
    printf 'select @@servername as server, @@version_number as version, db_name() as db\ngo\n' |
      ase_isql "-Usa -P$ASE_SA_PASSWORD"
    ;;
  isql)
    args=()
    query=""
    user_given=0
    while [ $# -gt 0 ]; do
      case "$1" in
        -q) query="$2"; shift 2 ;;
        -U*) user_given=1; args+=("$1"); shift ;;
        *) args+=("$1"); shift ;;
      esac
    done
    [ "$user_given" = 1 ] || args+=("-Usa" "-P$ASE_SA_PASSWORD")
    if [ -n "$query" ]; then
      printf '%s\ngo\n' "$query" | ase_isql "${args[*]}"
    else
      ase_isql "${args[*]}"
    fi
    ;;
  shell)
    docker exec -it "$ASE_CONTAINER" bash -c '. /opt/sap/SYBASE.sh; cd $SYBASE; exec bash'
    ;;
  logs)
    docker exec "$ASE_CONTAINER" bash -c '. /opt/sap/SYBASE.sh; tail -f $SYBASE/$SYBASE_ASE/install/DB_TEST.log'
    ;;
  *)
    sed -n '2,20p' "$0"
    exit 1
    ;;
esac
