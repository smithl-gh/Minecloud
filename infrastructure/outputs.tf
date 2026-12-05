output "discord_interactions_endpoint" {
  description = "Paste this into Discord's Interactions Endpoint URL setting."
  value       = "${aws_apigatewayv2_stage.default.invoke_url}/interactions"
}

output "minecraft_instance_id" {
  value = aws_instance.minecraft.id
}

output "backup_bucket" {
  value = aws_s3_bucket.backups.id
}

output "minecraft_public_ip_when_running" {
  value = aws_instance.minecraft.public_ip
}
