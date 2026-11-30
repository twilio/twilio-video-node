#!/usr/bin/env bash
# Checks that a built addon carries the link-time hardening CMakeLists.txt asks
# for: full RELRO and a non-executable stack on Linux, chained fixups on macOS.
#
# Usage: scripts/check-addon-hardening.sh <path to twilio_video_sdk_node*.node>
set -euo pipefail

BIN="${1:?usage: check-addon-hardening.sh <binary>}"
STATUS=0

fail() {
  echo "::error::${BIN}: $1"
  STATUS=1
}

case "$(uname -s)" in
  Linux)
    HEADERS=$(readelf -lW "$BIN")
    DYNAMIC=$(readelf -dW "$BIN")
    grep -q 'GNU_RELRO' <<<"$HEADERS" || fail "no GNU_RELRO segment; link with -z relro."
    # Full RELRO also needs every symbol bound at load, or the GOT stays writable.
    grep -qE 'BIND_NOW|FLAGS_1.*\bNOW\b' <<<"$DYNAMIC" || fail "symbols are bound lazily; link with -z now."
    grep -E 'GNU_STACK' <<<"$HEADERS" | grep -q 'RWE' && fail "the stack is executable; link with -z noexecstack."
    ;;
  Darwin)
    # Chained fixups bind every symbol at load and leave __DATA_CONST read-only.
    otool -l "$BIN" | grep -q 'LC_DYLD_CHAINED_FIXUPS' || fail "no chained fixups; link with -Wl,-fixup_chains."
    ;;
  *)
    echo "::error::unsupported platform $(uname -s)"
    exit 1
    ;;
esac

[ "$STATUS" -eq 0 ] && echo "::notice::${BIN} has the expected hardening."
exit "$STATUS"
