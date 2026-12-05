variable "aws_region" {
  description = "Your project's selected AWS Region. All Regional resources stay here."
  type        = string
}

variable "project_name" {
  description = "Lowercase resource name prefix."
  type        = string
  default     = "minecloud"
}

variable "pack_mode" {
  description = "Server flavour. 'vanilla' uses the pinned vanilla version; 'server-pack' unpacks a modpack server zip from S3 (e.g. RLCraft)."
  type        = string
  default     = "vanilla"
  validation {
    condition     = contains(["vanilla", "server-pack"], var.pack_mode)
    error_message = "pack_mode must be vanilla or server-pack."
  }
}

variable "pack_server_zip_uri" {
  description = "S3 URI of the uploaded modpack server-pack zip, e.g. s3://bucket/packs/RLCraft-Server-v2.9.3.zip. Required when pack_mode is server-pack."
  type        = string
  default     = ""
}

variable "instance_type" {
  description = "EC2 instance type. t4g.medium suits the initial small vanilla server."
  type        = string
  default     = "t4g.medium"
  validation {
    # Small burstable families only; blocks fat-fingered large instances.
    condition     = can(regex("^t[234]g?\\.(small|medium|large|xlarge)$", var.instance_type))
    error_message = "instance_type must be a t2/t3/t3a/t4g small, medium, large, or xlarge."
  }
}

variable "ami_architecture" {
  description = "AMI architecture corresponding to instance_type."
  type        = string
  default     = "arm64"
  validation {
    condition     = contains(["arm64", "x86_64"], var.ami_architecture)
    error_message = "ami_architecture must be arm64 or x86_64."
  }
}

variable "root_volume_size" {
  description = "Encrypted EBS root volume size in GiB."
  type        = number
  default     = 30
  validation {
    condition     = var.root_volume_size >= 20 && var.root_volume_size <= 200
    error_message = "root_volume_size must be between 20 and 200 GiB."
  }
}

variable "minecraft_image" {
  description = "Docker image used by the EC2 host. Use java17 for packs that require Java 17."
  type        = string
  default     = "itzg/minecraft-server:java25"
}

variable "minecraft_version" {
  description = "Pinned vanilla Minecraft version. Change only alongside a compatible Java image."
  type        = string
  default     = "26.3"
}

variable "minecraft_memory" {
  description = "Java heap/container memory setting passed to the Minecraft image."
  type        = string
  default     = "3G"
}

variable "max_players" {
  description = "Server max-players setting; overrides the pack's own server.properties."
  type        = number
  default     = 10
}

variable "minecraft_whitelist" {
  description = "Optional Java usernames added to the whitelist on startup."
  type        = list(string)
  default     = []
}

variable "allowed_minecraft_cidrs" {
  description = "Optional static CIDRs for TCP 25565. Empty means players must use /minecraft ip_add."
  type        = list(string)
  default     = []
}

variable "discord_public_key" {
  description = "Hex-encoded application public key from the Discord Developer Portal."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-fA-F]{64}$", var.discord_public_key))
    error_message = "discord_public_key must be a 64-character hexadecimal Discord public key."
  }
}

variable "discord_guild_id" {
  description = "Discord server ID allowed to invoke commands."
  type        = string
}

variable "allowed_discord_user_ids" {
  description = "Discord user IDs allowed to control EC2."
  type        = list(string)
  validation {
    condition     = length(var.allowed_discord_user_ids) > 0
    error_message = "Add at least one trusted Discord user ID."
  }
}

variable "idle_shutdown_minutes" {
  description = "Stop after this many minutes with zero players."
  type        = number
  default     = 20
  validation {
    condition     = var.idle_shutdown_minutes >= 5 && var.idle_shutdown_minutes <= 120
    error_message = "idle_shutdown_minutes must be between 5 and 120."
  }
}

variable "maximum_session_minutes" {
  description = "Absolute EC2 running lifetime before shutdown, even if Minecraft or RCON is unhealthy."
  type        = number
  default     = 360
  validation {
    condition     = var.maximum_session_minutes >= 30 && var.maximum_session_minutes <= 720
    error_message = "maximum_session_minutes must be between 30 and 720."
  }
}

variable "nightly_stop_schedule" {
  description = "EventBridge Scheduler cron expression for the independent nightly stop (interpreted in nightly_stop_timezone)."
  type        = string
  default     = "cron(0 6 * * ? *)"
}

variable "nightly_stop_timezone" {
  description = "IANA timezone the nightly-stop cron runs in; 06:00 local survives DST changes."
  type        = string
  default     = "Europe/Stockholm"
}

variable "backup_retention_days" {
  description = "S3 backup retention in days."
  type        = number
  default     = 30
}

variable "monthly_budget_usd" {
  description = "Gross monthly usage alert threshold. A budget alert does not stop resources."
  type        = number
  default     = 25
}

variable "budget_email" {
  description = "Optional email for AWS Budget alerts."
  type        = string
  default     = null
  nullable    = true
}

variable "egress_alarm_email" {
  description = "Optional email for abnormal-egress CloudWatch alarms. You must confirm the SNS subscription email."
  type        = string
  default     = null
  nullable    = true
}
