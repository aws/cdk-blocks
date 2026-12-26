#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

# Generates API.md reports for all publishable packages using API Extractor.
# Packages whose inputs did not change since their last report are skipped
# (see api-report-inputs.mjs).
#
# The packages are independent (each run reads its own dist/ and writes its own
# API.md), so they run in parallel, one per CPU (API_REPORT_JOBS overrides).
# Each package's output is buffered and printed in package order at the end.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
JOBS="${API_REPORT_JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
LOGS="$(mktemp -d)"
trap 'rm -rf "$LOGS"' EXIT

# Writes <pkg>.log, and <pkg>.failed when the package fails.
report() {
  local dir="$1" pkg
  pkg="$(basename "$dir")"
  (cd "$dir" && npx api-extractor run --local && tr -d '\r' < API.api.md > API.md && rm -f API.api.md) \
    >"$LOGS/$pkg.log" 2>&1 || touch "$LOGS/$pkg.failed"
}
export -f report
export LOGS

STALE="$LOGS/stale"
node "$ROOT/scripts/api-report-inputs.mjs" stale "$LOGS/inputs.json" >"$STALE"
xargs -P "$JOBS" -I{} bash -c 'report "$1"' _ {} <"$STALE"

failed=0
unchanged=0
finished=()
for config in "$ROOT"/packages/*/api-extractor.json; do
  dir="$(dirname "$config")"
  pkg="$(basename "$dir")"
  if [ ! -e "$LOGS/$pkg.log" ]; then
    unchanged=$((unchanged + 1))
    continue
  fi
  echo "→ $pkg"
  cat "$LOGS/$pkg.log"
  if [ -e "$LOGS/$pkg.failed" ]; then
    echo "  ✗ FAILED: $pkg"
    failed=1
  else
    finished+=("$dir")
  fi
done
[ ${#finished[@]} -eq 0 ] || node "$ROOT/scripts/api-report-inputs.mjs" save "$LOGS/inputs.json" "${finished[@]}"
[ $unchanged -eq 0 ] || echo "$unchanged packages unchanged, not extracted."

if [ $failed -ne 0 ]; then
  echo ""
  echo "Some packages failed. See output above."
  exit 1
fi

echo ""
echo "✓ All API reports generated."
