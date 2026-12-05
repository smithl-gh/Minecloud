resource "null_resource" "controller_build" {
  triggers = {
    index        = filesha256("${path.module}/../src/discord-controller/index.mjs")
    auth         = filesha256("${path.module}/../src/discord-controller/auth.mjs")
    package      = filesha256("${path.module}/../src/discord-controller/package.json")
    package_lock = filesha256("${path.module}/../src/discord-controller/package-lock.json")
  }

  provisioner "local-exec" {
    command     = "npm ci --omit=dev"
    working_dir = "${path.module}/../src/discord-controller"
  }
}

data "archive_file" "controller" {
  type        = "zip"
  source_dir  = "${path.module}/../src/discord-controller"
  output_path = "${path.module}/build/discord-controller.zip"
  excludes    = ["index.test.mjs"]
  depends_on  = [null_resource.controller_build]
}

# ---------------------------------------------------------------------------
# Ack function: verifies Discord signatures, validates locally, enqueues the
# command on SQS, and answers Discord's 3-second window with a defer.
# ---------------------------------------------------------------------------
resource "aws_iam_role" "controller" {
  name = "${var.project_name}-controller"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "controller_logs" {
  role       = aws_iam_role.controller.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "controller_sqs" {
  name = "enqueue-commands"
  role = aws_iam_role.controller.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "SendToCommandQueue"
      Effect   = "Allow"
      Action   = "sqs:SendMessage"
      Resource = aws_sqs_queue.commands.arn
    }]
  })
}

# The nightly cost failsafe runs synchronously in the ack function.
resource "aws_iam_role_policy" "controller_ec2" {
  name = "nightly-stop-minecraft-instance"
  role = aws_iam_role.controller.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DescribeInstance"
        Effect   = "Allow"
        Action   = "ec2:DescribeInstances"
        Resource = "*"
      },
      {
        Sid      = "StopInstance"
        Effect   = "Allow"
        Action   = "ec2:StopInstances"
        Resource = "arn:${data.aws_partition.current.partition}:ec2:${var.aws_region}:${data.aws_caller_identity.current.account_id}:instance/${aws_instance.minecraft.id}"
      }
    ]
  })
}

resource "aws_cloudwatch_log_group" "controller" {
  name              = "/aws/lambda/${var.project_name}-controller"
  retention_in_days = 7
}

resource "aws_lambda_function" "controller" {
  function_name    = "${var.project_name}-controller"
  description      = "Discord interaction ack: signature validation and command enqueue"
  role             = aws_iam_role.controller.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = data.archive_file.controller.output_path
  source_code_hash = data.archive_file.controller.output_base64sha256
  architectures    = ["arm64"]
  memory_size      = 512
  timeout          = 10

  environment {
    variables = {
      DISCORD_PUBLIC_KEY       = var.discord_public_key
      DISCORD_GUILD_ID         = var.discord_guild_id
      ALLOWED_DISCORD_USER_IDS = join(",", var.allowed_discord_user_ids)
      MINECRAFT_INSTANCE_ID    = aws_instance.minecraft.id
      COMMANDS_QUEUE_URL       = aws_sqs_queue.commands.url
    }
  }

  depends_on = [aws_cloudwatch_log_group.controller]
}

# ---------------------------------------------------------------------------
# Worker function: performs the AWS operations and edits the Discord reply.
# ---------------------------------------------------------------------------
resource "aws_iam_role" "worker" {
  name = "${var.project_name}-worker"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "worker_logs" {
  role       = aws_iam_role.worker.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "worker_actions" {
  name = "minecraft-control"
  role = aws_iam_role.worker.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DescribeResources"
        Effect   = "Allow"
        Action   = ["ec2:DescribeInstances", "ec2:DescribeSecurityGroups"]
        Resource = "*"
      },
      {
        Sid      = "StartStopInstance"
        Effect   = "Allow"
        Action   = ["ec2:StartInstances", "ec2:StopInstances"]
        Resource = "arn:${data.aws_partition.current.partition}:ec2:${var.aws_region}:${data.aws_caller_identity.current.account_id}:instance/${aws_instance.minecraft.id}"
      },
      {
        Sid      = "AddSelfServicePlayerAddresses"
        Effect   = "Allow"
        Action   = "ec2:AuthorizeSecurityGroupIngress"
        Resource = "arn:${data.aws_partition.current.partition}:ec2:${var.aws_region}:${data.aws_caller_identity.current.account_id}:security-group/${aws_security_group.minecraft.id}"
      },
      {
        Sid      = "WriteCommandCooldowns"
        Effect   = "Allow"
        Action   = "dynamodb:PutItem"
        Resource = aws_dynamodb_table.control.arn
      },
      {
        Sid      = "ScheduleWorldRestore"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = aws_ssm_parameter.pending_restore.arn
      },
      {
        Sid      = "ManageWhitelist"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = aws_ssm_parameter.whitelist.arn
      },
      {
        Sid      = "ReadBackupIndex"
        Effect   = "Allow"
        Action   = ["s3:ListBucket", "s3:GetObject"]
        Resource = [aws_s3_bucket.backups.arn, "${aws_s3_bucket.backups.arn}/backups/*"]
      },
      {
        Sid    = "RunOwnHostCommands"
        Effect = "Allow"
        Action = "ssm:SendCommand"
        Resource = [
          "arn:${data.aws_partition.current.partition}:ec2:${var.aws_region}:${data.aws_caller_identity.current.account_id}:instance/${aws_instance.minecraft.id}",
          "arn:${data.aws_partition.current.partition}:ssm:${var.aws_region}::document/AWS-RunShellScript"
        ]
      },
      {
        Sid      = "PollCommandQueue"
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.commands.arn
      }
    ]
  })
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/aws/lambda/${var.project_name}-worker"
  retention_in_days = 7
}

resource "aws_lambda_function" "worker" {
  function_name    = "${var.project_name}-worker"
  description      = "Executes queued Minecraft control commands and edits the Discord reply"
  role             = aws_iam_role.worker.arn
  runtime          = "nodejs22.x"
  handler          = "index.worker"
  filename         = data.archive_file.controller.output_path
  source_code_hash = data.archive_file.controller.output_base64sha256
  architectures    = ["arm64"]
  memory_size      = 512
  timeout          = 60

  environment {
    variables = {
      DISCORD_GUILD_ID            = var.discord_guild_id
      ALLOWED_DISCORD_USER_IDS    = join(",", var.allowed_discord_user_ids)
      MINECRAFT_INSTANCE_ID       = aws_instance.minecraft.id
      MINECRAFT_SECURITY_GROUP_ID = aws_security_group.minecraft.id
      CONTROL_TABLE_NAME          = aws_dynamodb_table.control.name
      BACKUP_BUCKET               = aws_s3_bucket.backups.id
      PENDING_RESTORE_PARAMETER   = aws_ssm_parameter.pending_restore.name
      WHITELIST_PARAMETER         = aws_ssm_parameter.whitelist.name
      MAX_PLAYER_IPS              = "20"
    }
  }

  depends_on = [aws_cloudwatch_log_group.worker]
}

resource "aws_lambda_event_source_mapping" "commands" {
  event_source_arn = aws_sqs_queue.commands.arn
  function_name    = aws_lambda_function.worker.arn
  batch_size       = 1

  depends_on = [aws_iam_role_policy.worker_actions]
}

# ---------------------------------------------------------------------------
# Discord HTTP entry point
# ---------------------------------------------------------------------------
resource "aws_apigatewayv2_api" "discord" {
  name          = "${var.project_name}-discord"
  description   = "Discord interaction webhook; requests require Discord Ed25519 signatures"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "controller" {
  api_id                 = aws_apigatewayv2_api.discord.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.controller.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "interactions" {
  api_id    = aws_apigatewayv2_api.discord.id
  route_key = "POST /interactions"
  target    = "integrations/${aws_apigatewayv2_integration.controller.id}"
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.discord.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = 3
    throttling_rate_limit  = 1
  }
}

resource "aws_lambda_permission" "discord_api" {
  statement_id  = "AllowDiscordApiGateway"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.controller.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.discord.execution_arn}/*/POST/interactions"
}

# ---------------------------------------------------------------------------
# Queues: commands + shared dead-letter queue
# ---------------------------------------------------------------------------
resource "aws_dynamodb_table" "control" {
  name         = "${var.project_name}-control"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "key"

  attribute {
    name = "key"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }
}

resource "aws_sqs_queue" "commands" {
  name                       = "${var.project_name}-commands"
  sqs_managed_sse_enabled    = true
  message_retention_seconds  = 900
  visibility_timeout_seconds = 90

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.scheduler_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sqs_queue" "scheduler_dlq" {
  name                      = "${var.project_name}-scheduler-dlq"
  sqs_managed_sse_enabled   = true
  message_retention_seconds = 345600
}

resource "aws_iam_role" "scheduler" {
  name = "${var.project_name}-scheduler"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "scheduler.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "scheduler" {
  name = "invoke-controller"
  role = aws_iam_role.scheduler.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_function.controller.arn
    }]
  })
}

resource "aws_sqs_queue_policy" "scheduler_dlq" {
  queue_url = aws_sqs_queue.scheduler_dlq.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "scheduler.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.scheduler_dlq.arn
      Condition = {
        ArnEquals = { "aws:SourceArn" = aws_scheduler_schedule.nightly_stop.arn }
      }
    }]
  })
}

resource "aws_scheduler_schedule" "nightly_stop" {
  name                         = "${var.project_name}-nightly-stop"
  description                  = "Independent cost failsafe; stops only the Minecraft instance configured in Lambda"
  schedule_expression          = var.nightly_stop_schedule
  schedule_expression_timezone = var.nightly_stop_timezone

  flexible_time_window { mode = "OFF" }

  target {
    arn      = aws_lambda_function.controller.arn
    role_arn = aws_iam_role.scheduler.arn
    input    = jsonencode({ source = "aws.scheduler", action = "nightly-stop" })

    retry_policy { maximum_retry_attempts = 2 }
    dead_letter_config { arn = aws_sqs_queue.scheduler_dlq.arn }
  }
}
