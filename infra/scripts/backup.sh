#!/usr/bin/env bash
set -euo pipefail
: "${DATABASE_URL:?}" "${BACKUP_AGE_RECIPIENT:?}" "${BACKUP_BUCKET:?}"
f="clothing-$(date -u +%Y%m%dT%H%M%SZ).dump.age"
pg_dump -Fc "$DATABASE_URL" | age -r "$BACKUP_AGE_RECIPIENT" > "/tmp/$f"
aws s3 cp "/tmp/$f" "s3://$BACKUP_BUCKET/$f" --sse aws:kms && rm "/tmp/$f"
echo "backup ok: $f"
