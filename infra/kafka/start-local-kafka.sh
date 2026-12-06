#!/usr/bin/env bash
# Starts a single-node Apache Kafka (KRaft) with SASL/SCRAM-SHA-512 + ACL enforcement, creates the svc-* users,
# then applies topics+ACLs with `pnpm kafka:setup`. Used by CI and for local runs without Docker.
# Requires: Java 17+, KAFKA_HOME pointing at an unpacked kafka_2.13-3.7.x.
set -euo pipefail
: "${KAFKA_HOME:?set KAFKA_HOME}"; D="${KAFKA_DATA_DIR:-/tmp/kraft}"; mkdir -p "$D"
export KAFKA_DATA_DIR="$D"; envsubst < "$(dirname "$0")/server.properties" > "$D/server.properties"
ID=$("$KAFKA_HOME/bin/kafka-storage.sh" random-uuid)
"$KAFKA_HOME/bin/kafka-storage.sh" format -t "$ID" -c "$D/server.properties" --add-scram 'SCRAM-SHA-512=[name=admin,password=admin-secret]' --ignore-formatted
KAFKA_HEAP_OPTS=-Xmx512m nohup "$KAFKA_HOME/bin/kafka-server-start.sh" "$D/server.properties" > "$D/server.log" 2>&1 &
for i in $(seq 1 60); do (echo > /dev/tcp/127.0.0.1/9092) 2>/dev/null && break; sleep 1; done
for p in order payment catalog email analytics rogue; do
  "$KAFKA_HOME/bin/kafka-configs.sh" --bootstrap-server 127.0.0.1:9092 --command-config "$(dirname "$0")/admin.properties" --alter --add-config "SCRAM-SHA-512=[password=pw-$p]" --entity-type users --entity-name "svc-$p"
done
