#!/usr/bin/env bash
# The code signing identity of the Frida that build-frida-ios-simulator.yml builds. macOS lets the runner's user attach
# to the simulator's apps only with a frida-helper signed by an identity it trusts for code signing; with an ad hoc
# signature the attach fails with PermissionDenied.
#
#   create <dir>  creates a self-signed identity for the build, writes its certificate to <dir>/codesign.cer and trusts
#                 it; its private key stays in a keychain of this runner
#   trust <dir>   trusts the certificate of <dir>/codesign.cer, before a job attaches with the cached build
set -euo pipefail

# MACOS_CERTID of build-frida-ios-simulator.yml
NAME="frooky-frida-codesign"
KEYCHAIN="$HOME/Library/Keychains/frooky-frida-codesign.keychain-db"
# protects nothing: the keychain and the PKCS#12 file only live on this runner
PASSWORD="frooky"

trust() {
  sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain "$1"
  # taskgated decides whether a process may attach to another one and caches its decisions
  sudo pkill -f /usr/libexec/taskgated || true
}

create() {
  local dir="$1" tmp
  mkdir -p "$dir"
  tmp="$(mktemp -d)"
  cat >"$tmp/codesign.cnf" <<EOF
[ req ]
distinguished_name = dn
prompt = no
[ dn ]
CN = $NAME
[ ext ]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF
  # /usr/bin/openssl is LibreSSL, whose PKCS#12 files `security import` reads; OpenSSL 3's need -legacy
  /usr/bin/openssl req -new -x509 -newkey rsa:2048 -nodes -days 3650 -config "$tmp/codesign.cnf" -extensions ext \
    -keyout "$tmp/codesign.key" -out "$dir/codesign.cer"
  /usr/bin/openssl pkcs12 -export -inkey "$tmp/codesign.key" -in "$dir/codesign.cer" -out "$tmp/codesign.p12" \
    -passout "pass:$PASSWORD"

  security create-keychain -p "$PASSWORD" "$KEYCHAIN"
  security set-keychain-settings "$KEYCHAIN"
  security unlock-keychain -p "$PASSWORD" "$KEYCHAIN"
  security import "$tmp/codesign.p12" -k "$KEYCHAIN" -P "$PASSWORD" -T /usr/bin/codesign
  # codesign may use the key without asking
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$PASSWORD" "$KEYCHAIN" >/dev/null
  # shellcheck disable=SC2046 # one keychain per word
  security list-keychains -d user -s "$KEYCHAIN" $(security list-keychains -d user | tr -d '"')
  rm -rf "$tmp"

  trust "$dir/codesign.cer"
  security find-identity -v -p codesigning "$KEYCHAIN"
  security find-identity -v -p codesigning "$KEYCHAIN" | grep -q "\"$NAME\"" || {
    echo "::error::The identity $NAME isn't valid for code signing"
    exit 1
  }
}

case "${1:-}" in
  create) create "$2" ;;
  trust) trust "$2/codesign.cer" ;;
  *)
    echo "usage: $0 create|trust <dir>" >&2
    exit 2
    ;;
esac
