import kafkajs from "kafkajs";
const { AclOperationTypes, AclPermissionTypes, AclResourceTypes, Kafka, ResourcePatternTypes, logLevel } = kafkajs;
import { aclPlan, allKafkaTopics } from "@platform/contracts";
import type { SaslCreds } from "./broker";
/** Idempotently creates every topic (+DLQ) and applies the least-privilege ACL plan. Needs superuser credentials. Works on Kafka and Redpanda. */
export async function setupKafka(o: { brokers: string[]; admin: SaslCreds; ssl?: boolean; partitions?: number; replication?: number }) {
  const kafka = new Kafka({ brokers: o.brokers, clientId: "kafka-setup", ssl: o.ssl, sasl: o.admin, logLevel: logLevel.NOTHING });
  const a = kafka.admin(); await a.connect();
  try {
    await a.createTopics({ topics: allKafkaTopics().map((t) => ({ topic: t, numPartitions: o.partitions ?? 3, replicationFactor: o.replication ?? 1 })), waitForLeaders: true });
    const plan = aclPlan();
    await a.createAcls({ acl: plan.map((e) => ({
      principal: `User:${e.principal}`, host: "*", operation: e.op === "read" ? AclOperationTypes.READ : AclOperationTypes.WRITE, permissionType: AclPermissionTypes.ALLOW,
      resourceType: e.resource === "topic" ? AclResourceTypes.TOPIC : AclResourceTypes.GROUP, resourceName: e.name, resourcePatternType: ResourcePatternTypes.LITERAL,
    })) });
    return { topics: allKafkaTopics().length, acls: plan.length };
  } finally { await a.disconnect(); }
}
