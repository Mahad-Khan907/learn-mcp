#!/usr/bin/env bash
# Architecture Boundary Check for step-17-testing-and-observability
#
# What this static check CANNOT catch:
# - Dynamic property lookups (e.g., env["DATABASE_" + "URL"]) or indirect re-exports
# - Runtime SQL logic bugs or missing WHERE clauses inside allowed tenant transactions
# - Model tool-choice regressions (those are caught by evals/)
# - Runtime D1 membership changes (those are caught by integration tests in test/)

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$ROOT_DIR/src"
WIDGETS_DIR="$ROOT_DIR/widgets"

if [[ ! -d "$SRC_DIR" ]]; then
  echo "FAIL [ARCH-00]: Required directory missing: $SRC_DIR"
  exit 1
fi

if [[ ! -d "$WIDGETS_DIR" ]]; then
  echo "FAIL [ARCH-00]: Required directory missing: $WIDGETS_DIR"
  exit 1
fi

FAILED=0

# ARCH-01: Only src/tenant.ts may import @neondatabase/serverless or call set_config
while IFS= read -r match; do
  file="${match%%:*}"
  if [[ "$file" != "$SRC_DIR/tenant.ts" ]]; then
    echo "FAIL [ARCH-01]: Direct @neondatabase/serverless import outside src/tenant.ts -> $match"
    FAILED=1
  fi
done < <(grep -rn "@neondatabase/serverless" "$SRC_DIR" "$WIDGETS_DIR" || true)

while IFS= read -r match; do
  file="${match%%:*}"
  if [[ "$file" != "$SRC_DIR/tenant.ts" ]]; then
    echo "FAIL [ARCH-01]: Direct set_config('app.org_id') call outside src/tenant.ts -> $match"
    FAILED=1
  fi
done < <(grep -rn "set_config" "$SRC_DIR" || true)

# ARCH-02: idFromName calls in src/ must use tenantObjectName
while IFS= read -r match; do
  if [[ "$match" != *"tenantObjectName"* ]]; then
    echo "FAIL [ARCH-02]: idFromName must use tenantObjectName(...) -> $match"
    FAILED=1
  fi
done < <(grep -rn "\.idFromName(" "$SRC_DIR" || true)

# ARCH-03: Tool input schemas must not declare org_id, orgId, user_id, or userId fields
if grep -rnE "^\s*(org_id|orgId|user_id|userId)\s*:\s*z\." "$SRC_DIR/index.ts" "$SRC_DIR/skills.ts" >/tmp/arch03_hits.txt 2>/dev/null; then
  while IFS= read -r match; do
    echo "FAIL [ARCH-03]: Tenant/user ID field forbidden in tool inputSchema -> $match"
    FAILED=1
  done < /tmp/arch03_hits.txt
fi
rm -f /tmp/arch03_hits.txt

# ARCH-04: Widgets must never reference secrets or dangerouslySetInnerHTML
if grep -rnE "DATABASE_URL|BETTER_AUTH_SECRET|REQUEST_STATE_SECRET|dangerouslySetInnerHTML" "$WIDGETS_DIR" >/tmp/arch04_hits.txt 2>/dev/null; then
  while IFS= read -r match; do
    echo "FAIL [ARCH-04]: Forbidden secret or unsafe HTML reference in widgets/ -> $match"
    FAILED=1
  done < /tmp/arch04_hits.txt
fi
rm -f /tmp/arch04_hits.txt

if [[ "$FAILED" -ne 0 ]]; then
  echo "Architecture check FAILED."
  exit 1
fi

echo "PASS: All architecture boundary checks passed (ARCH-01..ARCH-04)."
