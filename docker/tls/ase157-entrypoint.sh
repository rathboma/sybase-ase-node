#!/bin/bash
# Entrypoint for the ASE 15.7 test server (datagrip/sybase:15.7) that adds an
# SSL listener on port 5443 to the image's own setup (/entrypoint.sh, which
# starts the server and creates ase_test and its database). ASE speaks TLS
# from the first byte there; see docs/protocol/01 §8 for what was found.
#
# Why this server: its Developer Edition license includes ASE_ASM, which SSL
# needs. The ASE 16.0 SP03 Express Edition image has only ASE_CORE and
# refuses ("No license! Cannot enable SSL feature.").
#
# Before boot: install the certificate (docker/tls/gen-certs.sh), set
# `enable ssl` (a static option) in the config file, and add the listener to
# the interfaces file. The first boot can't start the listener, as the key's
# password isn't registered yet: once the server is up, `sp_ssladmin addcert`
# registers it (in master, so a restarted container's boot starts the
# listener itself) and `sp_listener` starts it. /tmp/tls-ready marks a
# handshake that validated against the test CA (the healthcheck waits for
# it).

export SYBASE=/opt/sybase
ASE="$SYBASE/ASE-15_0"
SERVER=DKSYBASE
TLS_PORT=5443
CERTS=/docker-init/tls
KEY_PASSWORD=ase_tls_test_pw # docker/tls/gen-certs.sh

log() { echo "[tls] $*"; }

rm -f /tmp/tls-ready
install -m 0644 "$CERTS/$SERVER.crt" "$ASE/certificates/$SERVER.crt"
# <server>.txt: the CAs the server trusts. ASE won't start an SSL listener
# without it (SSLFileNotFound), even with no client certificates in play.
install -m 0644 "$CERTS/ca.crt" "$ASE/certificates/$SERVER.txt"
sed -i 's/^\tenable ssl = .*/\tenable ssl = 1/' "$ASE/$SERVER.cfg"
# After the plain `query` line: clients (isql, the healthcheck) try an
# entry's lines in order, and would try the SSL port first.
grep -q " $TLS_PORT ssl\$" "$SYBASE/interfaces" ||
  sed -i "/^\tquery tcp ether dksybase 5000\$/a\\	master tcp ether dksybase $TLS_PORT ssl" "$SYBASE/interfaces"

sa_isql() { "$SYBASE/OCS-15_0/bin/isql" -Usa -Ppassword -S"$SERVER" -w 200 "$@"; }

# A TLS 1.0 handshake (all this server speaks) that validates the
# certificate against the test CA. With the image's Python 2.7: Sybase's
# bundled openssl 0.9.8 can't send a ClientHello here, and isql's SSL filter
# fails to connect even to `openssl s_server`.
handshake_ok() {
  timeout 15 /usr/bin/python - "$CERTS/ca.crt" "$TLS_PORT" <<'EOF' >/dev/null 2>&1
import socket, ssl, sys
s = socket.create_connection(('dksybase', int(sys.argv[2])), 10)
ssl.wrap_socket(s, ca_certs=sys.argv[1], cert_reqs=ssl.CERT_REQUIRED,
                ssl_version=ssl.PROTOCOL_TLSv1).close()
EOF
}

configure_tls() {
  for _ in $(seq 1 180); do
    printf 'select 1\ngo\n' | sa_isql >/dev/null 2>&1 && break
    sleep 1
  done
  if ! handshake_ok; then
    printf "sp_ssladmin addcert, '%s', '%s'\ngo\nsp_listener 'start', 'ssltcp:dksybase:%s'\ngo\n" \
      "$ASE/certificates/$SERVER.crt" "$KEY_PASSWORD" "$TLS_PORT" | sa_isql
  fi
  for _ in $(seq 1 10); do
    if handshake_ok; then
      touch /tmp/tls-ready
      log "SSL listener ready on port $TLS_PORT"
      return
    fi
    sleep 1
  done
  # The image doesn't copy the server's log to the container's.
  log "SSL listener on port $TLS_PORT failed. From $ASE/install/$SERVER.log:"
  grep -i -E 'ssl|certificate|listener' "$ASE/install/$SERVER.log" | tail -20
}

# The image's entrypoint runs SYBASE.sh in a subshell, so its server would
# start without SYBASE_ASE, not find the certificates directory, and fail
# with "Could not initialize SSL master context", naming no file.
. "$SYBASE/SYBASE.sh" >/dev/null 2>&1
configure_tls &
exec /entrypoint.sh
