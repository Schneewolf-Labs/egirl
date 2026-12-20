#!/usr/bin/env bash
# Pack egirl, install the tarball the way a user would (`bun add -g`), and run it from an empty
# directory with a fresh HOME: version, help, setup, doctor, install, update.
#
#   scripts/pack-smoke.sh                                    no model server: setup falls back
#   EGIRL_LOCAL_ENDPOINT=http://127.0.0.1:8195 scripts/pack-smoke.sh   setup finds that one
#
# KEEP=1 keeps the temp directory. EGIRL_PACK_DIRTY=1 packs a modified tree (marked modified).
# Bun's download cache is shared with yours (BUN_INSTALL_CACHE_DIR, else ~/.bun/install/cache):
# the Claude Agent SDK alone is ~750 MB on Linux, and a fresh HOME would fetch it again.
set -uo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/egirl-pack-smoke.XXXXXX")
export BUN_INSTALL_CACHE_DIR="${BUN_INSTALL_CACHE_DIR:-$HOME/.bun/install/cache}"

cleanup() {
  if [ "${KEEP:-}" = 1 ]; then echo "kept: $TMP"; else rm -rf "$TMP"; fi
}
trap cleanup EXIT

declare -a RESULTS=()
FAILED=0
pass() { RESULTS+=("ok    $1"); }
fail() { RESULTS+=("FAIL  $1"); FAILED=1; }
step() { printf '\n\033[38;5;135m== %s\033[0m\n' "$1"; }

step "npm pack"
(cd "$REPO" && npm pack --pack-destination "$TMP" --silent) || { echo "npm pack failed"; exit 1; }
TGZ=$(ls "$TMP"/egirl-agent-*.tgz)
echo "$TGZ"
tar -tzf "$TGZ" >"$TMP/files.txt"
echo "$(wc -l <"$TMP/files.txt") files"
if grep -qx 'package/src/build-info.json' "$TMP/files.txt"; then pass "tarball has src/build-info.json"; else fail "tarball has src/build-info.json"; fi
if grep -qx 'package/egirl.toml' "$TMP/files.txt"; then fail "tarball leaves out the tracked egirl.toml"; else pass "tarball leaves out the tracked egirl.toml"; fi
if [ -e "$REPO/src/build-info.json" ]; then fail "postpack removed src/build-info.json"; else pass "postpack removed src/build-info.json"; fi

export HOME="$TMP/home"
export BUN_INSTALL="$TMP/bun"
export PATH="$BUN_INSTALL/bin:$PATH"
mkdir -p "$HOME" "$TMP/work"
cd "$TMP/work" || exit 1

step "bun add -g"
if bun add -g "$TGZ" >"$TMP/install.log" 2>&1; then
  tail -n 3 "$TMP/install.log"
  pass "bun add -g egirl-agent"
else
  cat "$TMP/install.log"
  fail "bun add -g egirl-agent"
  printf '%s\n' "${RESULTS[@]}"
  exit 1
fi
WHICH=$(command -v egirl)
if [ "$WHICH" = "$BUN_INSTALL/bin/egirl" ]; then pass "egirl on PATH is the installed one"; else fail "egirl on PATH is $WHICH"; fi

step "egirl version"
VERSION_OUT=$(egirl version 2>&1)
echo "$VERSION_OUT"
if echo "$VERSION_OUT" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)? \([0-9a-f]{7}(, modified)?\)$'; then
  pass "version shows a commit ($VERSION_OUT)"
else
  fail "version shows a commit ($VERSION_OUT)"
fi

step "egirl --help"
if egirl --help >"$TMP/help.log" 2>&1 && grep -q setup "$TMP/help.log"; then
  head -n 5 "$TMP/help.log"
  pass "--help"
else
  cat "$TMP/help.log"
  fail "--help"
fi

step "egirl setup --yes --no-doctor${EGIRL_LOCAL_ENDPOINT:+ (EGIRL_LOCAL_ENDPOINT=$EGIRL_LOCAL_ENDPOINT)}"
egirl setup --yes --no-doctor </dev/null 2>&1 | tee "$TMP/setup.log"
SETUP_CODE=${PIPESTATUS[0]}
CONFIG="$HOME/.egirl/egirl.toml"
if [ "$SETUP_CODE" = 0 ] && [ -f "$CONFIG" ]; then pass "setup wrote ~/.egirl/egirl.toml"; else fail "setup wrote ~/.egirl/egirl.toml (exit $SETUP_CODE)"; fi
sed 's/\x1b\[[0-9;]*m//g' "$TMP/setup.log" >"$TMP/setup.plain"
if grep -qx 'Try it:  egirl cli' "$TMP/setup.plain"; then pass "setup says: egirl cli"; else fail "setup says: egirl cli"; fi
if grep -q 'Add .egirl. to your PATH' "$TMP/setup.log"; then fail "setup offered no launcher"; else pass "setup offered no launcher"; fi
if [ -n "${EGIRL_LOCAL_ENDPOINT:-}" ]; then
  if grep -q "endpoint = \"${EGIRL_LOCAL_ENDPOINT%/}\"" "$CONFIG"; then pass "config uses $EGIRL_LOCAL_ENDPOINT"; else fail "config uses $EGIRL_LOCAL_ENDPOINT"; fi
fi

step "egirl doctor"
# Doctor reads the config from ~/.egirl, as egirl cli would. EGIRL_LOCAL_ENDPOINT would
# override the config's endpoint, so it is unset: this checks what setup wrote.
env -u EGIRL_LOCAL_ENDPOINT egirl doctor </dev/null 2>&1 | tee "$TMP/doctor.log"
DOCTOR_CODE=${PIPESTATUS[0]}
if ! grep -q "$CONFIG" "$TMP/doctor.log"; then
  fail "doctor loaded ~/.egirl/egirl.toml"
elif [ -n "${EGIRL_LOCAL_ENDPOINT:-}" ]; then
  if [ "$DOCTOR_CODE" = 0 ]; then pass "doctor passes"; else fail "doctor passes (exit $DOCTOR_CODE)"; fi
else
  # No model server: doctor is expected to flag the operator endpoint and exit 1.
  pass "doctor ran on ~/.egirl/egirl.toml (exit $DOCTOR_CODE; no model server)"
fi

step "egirl install / egirl update"
INSTALL_OUT=$(egirl install 2>&1)
INSTALL_CODE=$?
echo "$INSTALL_OUT"
if [ "$INSTALL_CODE" != 0 ] && echo "$INSTALL_OUT" | grep -q 'already on your PATH'; then pass "install refuses"; else fail "install refuses (exit $INSTALL_CODE)"; fi
if [ -e "$HOME/.local/bin/egirl" ]; then fail "install wrote no launcher"; fi
UPDATE_OUT=$(egirl update 2>&1)
echo "$UPDATE_OUT"
if echo "$UPDATE_OUT" | grep -q 'bun update -g egirl-agent'; then pass "update prints bun update -g egirl-agent"; else fail "update prints bun update -g egirl-agent"; fi

step "summary"
du -sh "$BUN_INSTALL/install/global" 2>/dev/null | awk '{print "installed size: " $1}'
printf '%s\n' "${RESULTS[@]}"
exit "$FAILED"
