# IaC skeleton (AWS). NOT applied or validated in the authoring sandbox. Fill variables, then `terraform init && terraform plan`.
terraform { required_providers { aws = { source = "hashicorp/aws", version = "~> 5.0" } } }
variable "region" { default = "ap-south-1" }
provider "aws" { region = var.region }
resource "aws_vpc" "main" { cidr_block = "10.0.0.0/16" }
resource "aws_db_instance" "pg" { engine = "postgres" engine_version = "16" instance_class = "db.t4g.medium" allocated_storage = 50 storage_encrypted = true backup_retention_period = 14 multi_az = true publicly_accessible = false skip_final_snapshot = false final_snapshot_identifier = "clothing-final" username = "platform_owner" manage_master_user_password = true }
resource "aws_elasticache_replication_group" "redis" { replication_group_id = "clothing" description = "redis" node_type = "cache.t4g.small" num_cache_clusters = 2 at_rest_encryption_enabled = true transit_encryption_enabled = true engine = "redis" }
resource "aws_s3_bucket" "backups" { bucket = "clothing-backups-${var.region}" }
resource "aws_s3_bucket_public_access_block" "backups" { bucket = aws_s3_bucket.backups.id block_public_acls = true block_public_policy = true ignore_public_acls = true restrict_public_buckets = true }
# Kafka: use MSK or Redpanda Cloud with SASL/SCRAM + TLS; apply ACLs with `pnpm kafka:setup` (derived from contracts aclPlan()). Services: ECS Fargate (one task def per service, gateway behind ALB, others private subnets).
