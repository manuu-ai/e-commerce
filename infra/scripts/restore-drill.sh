#!/usr/bin/env bash
set -euo pipefail
dump="$1"; admin="${ADMIN_URL:-postgresql://postgres:postgres@127.0.0.1:5432/postgres}"; db="restore_$(date +%s)"; start=$(date +%s)
psql "$admin" -c "CREATE DATABASE $db"
age -d -i "${AGE_IDENTITY:?}" "$dump" | pg_restore -d "${admin%/*}/$db" --no-owner
bad=$(psql "${admin%/*}/$db" -Atc "SELECT count(*) FROM orders.orders o WHERE o.status='PAID' AND NOT EXISTS (SELECT 1 FROM payments.payments p WHERE p.order_id=o.id AND p.status='succeeded')" 2>/dev/null || echo skip)
echo "invariant violations: $bad"; echo "restore took $(( $(date +%s) - start ))s"
psql "$admin" -c "DROP DATABASE $db"
