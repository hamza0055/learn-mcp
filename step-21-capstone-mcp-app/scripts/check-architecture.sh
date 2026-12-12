#!/usr/bin/env bash
# Architecture check for step 21 (ARCHITECTURE.md is the source of the rules).
#
# Searches src/ and widgets/ for each rule a text search can check and FAILS,
# naming the rule, file and line, when it finds the forbidden thing outside
# the files the rule allows. CI runs it on every push (.github/workflows).
#
#   bash scripts/check-architecture.sh        (from the step folder)
#
# It fails, never passes, when a folder it needs is missing or a search
# itself errors, so a renamed folder can't turn the check into a silent pass.
#
# WHAT IT CANNOT CATCH (a search reads text, not meaning):
#   - code that reaches a forbidden thing indirectly: a re-export, a dynamic
#     import with a computed name, an alias (const p = "p" + "g"), or a helper
#     in an allowed file that hands the raw client to someone else;
#   - comments are skipped, so a rule broken on a line that also starts with
#     // or * is missed;
#   - rule R6 (no tool input takes a company or user id): envelopes and output
#     schemas legitimately contain orgId, so text can't tell an input schema
#     from them. test/tenancy/tenancy.test.ts checks every input schema from
#     tools/list instead, and CI runs it;
#   - whether the code is CORRECT: that's the tests' job. This only guards the
#     shape: who is allowed to touch what.
set -u
cd "$(dirname "$0")/.." || { echo "architecture check: cannot enter the step folder"; exit 2; }

failures=0
for dir in src widgets; do
  if [ ! -d "$dir" ]; then
    echo "FAIL setup: folder $dir is missing, so the rules can't be checked"
    exit 2
  fi
done

# search RULE "allowed-file-regex" "pattern" "what is forbidden"
#   Searches src/ and widgets/ (TypeScript and TSX) for an extended regex.
#   Lines in files matching allowed-file-regex, and comment lines, are fine.
search() {
  local rule="$1" allowed="$2" pattern="$3" what="$4" out rc
  out=$(grep -rnE --include='*.ts' --include='*.tsx' -e "$pattern" src widgets 2>&1)
  rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "FAIL $rule: the search itself failed: $out"
    failures=$((failures + 1))
    return
  fi
  [ "$rc" -eq 1 ] && return # nothing found anywhere
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    local file="${line%%:*}" rest="${line#*:}"
    local lineno="${rest%%:*}" code="${rest#*:}"
    # Skip comment lines (//, /*, * ...).
    if [[ "$code" =~ ^[[:space:]]*(//|/\*|\*) ]]; then continue; fi
    if [ -n "$allowed" ] && [[ "$file" =~ $allowed ]]; then continue; fi
    echo "FAIL $rule: $what"
    echo "     $file:$lineno: $(echo "$code" | sed 's/^[[:space:]]*//' | cut -c1-140)"
    failures=$((failures + 1))
  done <<< "$out"
}

# R1. Only the tenant data module (src/db.ts) imports the database driver
#     and opens a transaction or sets the tenant.
search R1 '^src/db\.ts$' "(from|import\\()[[:space:]]*['\"]pg['\"]|require\\(['\"]pg['\"]\\)" \
  "imports the database driver 'pg' (only src/db.ts may; use forTenant())"
search R1 '^src/db\.ts$' "set_config|['\"\`](BEGIN|COMMIT|ROLLBACK)['\"\`;]" \
  "opens a transaction or sets the tenant (only src/db.ts may)"

# R2. Tenant names (KV keys, Durable Object names, log keys) are built only by
#     the tenant helpers in src/tenant.ts: tenantKey() and tenantObjectName().
search R2 '^src/tenant\.ts$' "[\`'\"]org:" \
  "builds an org:... name by hand (use tenantKey() or tenantObjectName() from src/tenant.ts)"
# R2b. Every Durable Object name comes straight from a tenant helper. grep -E
#      has no lookahead, so this rule reads every idFromName( line itself.
out=$(grep -rnE --include='*.ts' "idFromName\\(" src 2>&1); rc=$?
if [ "$rc" -gt 1 ]; then echo "FAIL R2: the search itself failed: $out"; failures=$((failures + 1)); fi
if [ "$rc" -eq 0 ]; then
  while IFS= read -r line; do
    code="${line#*:*:}"
    [[ "$code" =~ ^[[:space:]]*(//|/\*|\*) ]] && continue
    if ! [[ "$code" =~ idFromName\((tenantKey|tenantObjectName)\( ]]; then
      echo "FAIL R2: names a Durable Object without tenantKey()/tenantObjectName()"
      echo "     ${line%%:*}:$(echo "$line" | cut -d: -f2): $(echo "$code" | sed 's/^[[:space:]]*//' | cut -c1-140)"
      failures=$((failures + 1))
    fi
  done <<< "$out"
fi

# R3. Stockroom Inventory has no Workers KV at all (settings live in Neon,
#     under row-level security): nothing may read or write KV.
search R3 '' "\\b(cache|kv|CACHE|KV)\\.(get|put|delete|list)\\(" \
  "reads or writes Workers KV (Step 21 has no KV; company settings are in Neon)"

# R4. Secrets are read from env in one place each.
search R4 '^src/auth\.ts$' "env\\.BETTER_AUTH_SECRET" "reads BETTER_AUTH_SECRET (only src/auth.ts may)"
search R4 '^src/index\.ts$' "env\\.REQUEST_STATE_KEY" "reads REQUEST_STATE_KEY (only src/index.ts may, and passes it to confirm.ts)"

# R8. Only the purchasing module and the approval Workflow change a purchase
#     order's status, so every status change goes through a guarded UPDATE.
search R8 '^src/(purchasing|po-flow)\.ts$' "UPDATE[[:space:]]+purchase_orders" \
  "updates purchase_orders (only src/purchasing.ts and src/po-flow.ts may)"

# R9. Stock on hand is a LEDGER: only the inventory and purchasing modules
#     add stock movements, and nothing in src/ updates or deletes one.
search R9 '^src/(inventory|purchasing)\.ts$' "INSERT[[:space:]]+INTO[[:space:]]+stock_movements" \
  "adds a stock movement (only src/inventory.ts and src/purchasing.ts may)"
search R9 '' "(UPDATE|DELETE[[:space:]]+FROM)[[:space:]]+stock_movements" \
  "changes or deletes a stock movement (the ledger is append-only; record a correction instead)"

# R5. Which database a company uses is decided only by the tenant router.
search R5 '^src/tenant-router\.ts$' "env\\.HYPERDRIVE(_ENTERPRISE)?\\b|\\.connectionString\\b.*HYPERDRIVE" \
  "picks a Hyperdrive binding itself (only src/tenant-router.ts may)"

# R7. Folders: widgets/ (browser code) never imports src/ (server code), and
#     src/ never imports test/ or scripts/.
search R7 '^src/' "from[[:space:]]+['\"](\\.\\./)+src/" "a widget imports server code from src/"
search R7 '^widgets/' "from[[:space:]]+['\"](\\.\\./)+(test|scripts)/" "server code imports test/ or scripts/"

if [ "$failures" -gt 0 ]; then
  echo
  echo "Architecture check FAILED: $failures crossing(s). See ARCHITECTURE.md. Change the code, or propose a rule change in its own commit."
  exit 1
fi
echo "Architecture check passed: R1 driver and transactions, R2 tenant names, R3 KV, R4 secrets, R5 tenant router, R7 folders, R8 order status, R9 stock ledger. (R6 is checked by test/tenancy/tenancy.test.ts.)"
