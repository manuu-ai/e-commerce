# Running the real-broker Kafka tests (KR-1..7)

No Docker is needed. Requires Java 17+ and an unpacked Apache Kafka 3.7.x.

```bash
export KAFKA_HOME=/path/to/kafka_2.13-3.7.1
infra/kafka/start-local-kafka.sh                      # KRaft, SASL/SCRAM-SHA-512, StandardAuthorizer, deny-by-default
KAFKA_BROKERS=127.0.0.1:9092 KAFKA_ADMIN_USER=admin KAFKA_ADMIN_PASSWORD=admin-secret pnpm kafka:setup
sleep 10                                              # ACL propagation: the first run right after setup can see authorization errors
KAFKA_TEST_BROKERS=127.0.0.1:9092 pnpm --filter @platform/api exec vitest run test/kafka-real.test.ts
```

Without `KAFKA_TEST_BROKERS` the suite is skipped (it appears as 7 skipped tests, not as passes).

What is proven: ACLs are derived from `topicRouting` (`aclPlan()` in `@platform/contracts`) so producers can only write their own topics and consumers only read their own topics and consumer group; each module connects with its own identity (`svc-order`, ...; env `KAFKA_SASL_PASSWORD_<PRINCIPAL>`); tampered or unsigned events go to `<topic>.dlq`; per-key ordering; retry-then-commit.

What is NOT proven: Redpanda (tested on Apache Kafka), TLS (the test broker uses SASL_PLAINTEXT; production must use TLS), multi-broker replication, and `infra/docker-compose.prod.yml`, whose Redpanda service has SASL disabled and is a placeholder.
`infra/kafka/admin.properties` holds a throwaway local admin credential; never reuse it.
