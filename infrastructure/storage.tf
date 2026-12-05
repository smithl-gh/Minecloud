resource "aws_s3_bucket" "backups" {
  bucket_prefix = "${var.project_name}-backups-"
}

resource "aws_s3_bucket_public_access_block" "backups" {
  bucket = aws_s3_bucket.backups.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "backups" {
  bucket = aws_s3_bucket.backups.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "backups" {
  bucket = aws_s3_bucket.backups.id

  rule {
    id     = "expire-world-backups"
    status = "Enabled"

    filter {
      prefix = "backups/"
    }

    expiration {
      days = var.backup_retention_days
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

resource "random_password" "rcon" {
  length  = 32
  special = false
}

resource "aws_ssm_parameter" "rcon" {
  name   = "/${var.project_name}/minecraft/rcon-password"
  type   = "SecureString"
  value  = random_password.rcon.result
  key_id = "alias/aws/ssm"
}

# Source of truth for the Minecraft whitelist (comma-separated Java names).
# Seeded from tfvars once, then managed live via Discord whitelist commands.
resource "aws_ssm_parameter" "whitelist" {
  name  = "/${var.project_name}/minecraft/whitelist"
  type  = "String"
  value = join(",", var.minecraft_whitelist)

  lifecycle {
    ignore_changes = [value]
  }
}

# "none" by default (SSM rejects empty values); the worker sets it to a backup
# id to schedule a restore, and the host consumes and deletes it at next boot.
resource "aws_ssm_parameter" "pending_restore" {
  name  = "/${var.project_name}/minecraft/pending-restore"
  type  = "String"
  value = "none"
}

resource "aws_budgets_budget" "monthly" {
  count = var.budget_email == null ? 0 : 1

  name         = "${var.project_name}-monthly-gross-usage"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Alert on gross service usage rather than treating credits as an unlimited budget.
  cost_types {
    include_credit = false
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.budget_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.budget_email]
  }
}
