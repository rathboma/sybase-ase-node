#!/usr/bin/env bash
# Regenerates the TLS test certificates in this directory (committed, so the
# compose file and the tests need no setup step). Test-only: never trust
# ca.crt anywhere else.
#
#   docker/tls/gen-certs.sh
#
# Writes:
#   ca.crt         the test CA. Tests validate the server against it.
#   wrong-ca.crt   an unrelated CA that signed nothing, for "wrong CA" tests.
#   DKSYBASE.crt   what ASE loads as $SYBASE/$SYBASE_ASE/certificates/<server>.crt:
#                  the server certificate, then its private key as encrypted
#                  PKCS#8 (password below). ASE 15.7 refuses an unencrypted
#                  key (ErrBadEncoding) and a certificate whose CN isn't the
#                  server name (X509NamesNotEqualErr), see docs/protocol/01 §8.
#                  The SANs let clients verify the host they dial.
#
# The CA's key is thrown away: rerun the script to issue a new set. Every
# certificate expires on 2037-12-31: ASE 15.7's SSL Plus refuses one that
# expires in 2038 or later (ErrBadEncoding), the CA in <server>.txt too
# (2037-12-31 loads, 2038-01-09 doesn't).
# Needs OpenSSL 1.1.1 or later, and GNU or BSD date.
set -euo pipefail

cd "$(dirname "$0")"
SERVER=DKSYBASE
KEY_PASSWORD=ase_tls_test_pw # also in ase157-entrypoint.sh (sp_ssladmin addcert)
# Whole days until 2038-01-01, so the certificates expire on 2037-12-31 at
# the time of day they were made (OpenSSL before 3.4 has no -not_after).
limit=$(date -u -d 2038-01-01 +%s 2>/dev/null || date -u -j -f %Y-%m-%dT%H:%M:%S 2038-01-01T00:00:00 +%s)
DAYS=$(((limit - $(date -u +%s)) / 86400))

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

new_ca() { # <file> <CN>
  openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days "$DAYS" \
    -keyout "$work/$1.key" -out "$1" -subj "/CN=$2" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
}

new_ca ca.crt "sybase-ase-node test CA"
new_ca wrong-ca.crt "sybase-ase-node unrelated test CA"

openssl req -newkey rsa:2048 -sha256 -nodes -keyout "$work/server.key" \
  -out "$work/server.csr" -subj "/CN=$SERVER" 2>/dev/null
cat >"$work/server.ext" <<EOF
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,DNS:dksybase,IP:127.0.0.1,IP:::1
EOF
openssl x509 -req -sha256 -days "$DAYS" -in "$work/server.csr" \
  -CA ca.crt -CAkey "$work/ca.crt.key" -set_serial "0x$(openssl rand -hex 16)" \
  -extfile "$work/server.ext" -out "$work/server.crt" 2>/dev/null
# PBE-SHA1-3DES: the PKCS#8 encryption ASE 15.7's SSL Plus reads.
openssl pkcs8 -topk8 -v1 PBE-SHA1-3DES -in "$work/server.key" \
  -passout "pass:$KEY_PASSWORD" -out "$work/server.p8"
cat "$work/server.crt" "$work/server.p8" >"$SERVER.crt"

openssl verify -CAfile ca.crt "$work/server.crt" >/dev/null
echo "wrote ca.crt, wrong-ca.crt, $SERVER.crt (valid until $(openssl x509 -in ca.crt -noout -enddate | cut -d= -f2))"
