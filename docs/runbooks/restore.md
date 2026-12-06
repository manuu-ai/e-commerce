# Backup and restore (timed drill required)
Nightly: `infra/scripts/backup.sh` (pg_dump -Fc per schema, encrypted with age, uploaded to object storage; WAL archiving via managed Postgres PITR in prod).
Restore drill: `infra/scripts/restore-drill.sh <dump>` restores into a scratch DB, runs row-count and invariant checks (no PAID order without a succeeded payment) and prints elapsed time. Target RTO 30 min, RPO 5 min (PITR). NOT YET EXECUTED against production-size data; see REPORT.md.
