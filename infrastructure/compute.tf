data "aws_ssm_parameter" "amazon_linux_2023" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-${var.ami_architecture}"
}

resource "aws_iam_role" "minecraft_host" {
  name = "${var.project_name}-minecraft-host"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ec2.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "minecraft_host_ssm" {
  role       = aws_iam_role.minecraft_host.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "minecraft_host_storage" {
  name = "world-backups-and-rcon"
  role = aws_iam_role.minecraft_host.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadRconSecret"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = aws_ssm_parameter.rcon.arn
      },
      {
        Sid      = "ConsumePendingRestore"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:DeleteParameter"]
        Resource = aws_ssm_parameter.pending_restore.arn
      },
      {
        Sid      = "ReadWhitelist"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = aws_ssm_parameter.whitelist.arn
      },
      {
        Sid      = "ListOwnBackupBucket"
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = aws_s3_bucket.backups.arn
      },
      {
        Sid      = "ReadAndWriteOwnBackups"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject"]
        Resource = "${aws_s3_bucket.backups.arn}/backups/*"
      },
      {
        Sid      = "ReadPackArtifacts"
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.backups.arn}/packs/*"
      }
    ]
  })
}

resource "aws_iam_instance_profile" "minecraft" {
  name = "${var.project_name}-minecraft"
  role = aws_iam_role.minecraft_host.name
}

resource "aws_instance" "minecraft" {
  ami                                  = data.aws_ssm_parameter.amazon_linux_2023.value
  instance_type                        = var.instance_type
  subnet_id                            = aws_subnet.public.id
  vpc_security_group_ids               = [aws_security_group.minecraft.id]
  iam_instance_profile                 = aws_iam_instance_profile.minecraft.name
  associate_public_ip_address          = true
  monitoring                           = false
  instance_initiated_shutdown_behavior = "stop"
  # Host provisioning lives in user_data; changing it must replace the host
  # so the new scripts actually run. World data is protected by S3 backups.
  user_data_replace_on_change = true

  lifecycle {
    # A stopped instance releases its public IP, which the provider reads as
    # drift (false). This attribute is only settable at creation anyway.
    ignore_changes = [associate_public_ip_address]
  }

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_size
    encrypted             = true
    delete_on_termination = true
  }

  user_data = templatefile("${path.module}/templates/user_data.sh.tftpl", {
    aws_region                = var.aws_region
    rcon_parameter_name       = aws_ssm_parameter.rcon.name
    pending_restore_parameter = aws_ssm_parameter.pending_restore.name
    minecraft_image           = var.minecraft_image
    minecraft_version         = var.minecraft_version
    minecraft_memory          = var.minecraft_memory
    max_players               = var.max_players
    minecraft_whitelist       = join(",", var.minecraft_whitelist)
    enable_whitelist          = length(var.minecraft_whitelist) > 0
    pack_mode                 = var.pack_mode
    pack_server_zip_uri       = var.pack_server_zip_uri
    whitelist_parameter       = aws_ssm_parameter.whitelist.name
    mc_backup_script = templatefile("${path.module}/templates/mc-backup.sh.tftpl", {
      backup_bucket = aws_s3_bucket.backups.id
    })
    mc_restore_script = templatefile("${path.module}/templates/mc-restore.sh.tftpl", {
      aws_region                = var.aws_region
      backup_bucket             = aws_s3_bucket.backups.id
      pending_restore_parameter = aws_ssm_parameter.pending_restore.name
    })
    mc_idle_script = templatefile("${path.module}/templates/mc-idle-check.sh.tftpl", {
      idle_minutes            = var.idle_shutdown_minutes
      maximum_session_minutes = var.maximum_session_minutes
    })
  })

  tags = { Name = var.project_name }

  depends_on = [aws_route.internet]
}
