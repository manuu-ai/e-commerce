#!/usr/bin/env bash
# Fails CI if server code dereferences an unreviewed URL (fetch() outside the allowlisted provider adapters).
bad=$(grep -rn "fetch(" services/*/src packages/*/src --include=*.ts | grep -v -E "providers.ts|email/src/service.ts|dev-all.ts|\.fetchImpl|test" || true)
[ -z "$bad" ] || { echo "unreviewed outbound fetch:"; echo "$bad"; exit 1; }
