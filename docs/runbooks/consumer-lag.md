# Consumer lag

**Alert:** ConsumerLag

## Triage
rpk group describe <service>; check consumer pod health and DB latency.

## Fix
Scale consumer replicas (partitions = max parallelism); fix slow handler; consumers are idempotent so restarts are safe.

## Verify
Lag below 100.
