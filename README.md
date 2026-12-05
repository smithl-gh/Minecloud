# Minecloud

A private Minecraft server on AWS, controlled entirely through Discord slash commands. It exists only while people play—idle shutdown, a configurable session cap, and a nightly stop keep costs proportional to actual play time. Runs vanilla Minecraft or any CurseForge server pack (one config change), for a handful of players on a single small instance.

## Architecture

```text
                      Discord slash commands
                                │  signed interaction
                                ▼
           API Gateway ──────►  Lambda: ack
                                │  1. acks Discord instantly (no timeouts)
                                │  2. enqueues the command
                                ▼
                             ┌───────┐
                             │  SQS  │
                             └───┬───┘
                                 ▼
                            Lambda: worker
                                 │  does the real work, then posts
                                 ▼  the result back to Discord
   ┌──────────────┬─────────────────┬───────────────┬──────────────┐
   ▼              ▼                 ▼               ▼              ▼
 EC2 host      DynamoDB             S3        Security group   (Discord
start/stop/    command          world backup    ip_add /32     follow-up
 status        cooldowns          listing          rules          reply)
   │
   ├─ Docker + Minecraft (controlled via SSM, never SSH or exposed RCON)
   ├─ encrypted EBS root disk — stopped between sessions, never terminated
   └─ uploads world backups to S3 (automatic expiry)

   EventBridge Scheduler ──► Lambda: ack ──► EC2 stop   (nightly, mid-session included)
```

- **EC2** runs the server in Docker on one persistent encrypted disk; stop/start keeps the world, replacement only on pack/config change.
- **Two Lambdas**: one acks Discord instantly, the worker does the actual work and posts the result—command timeouts are impossible.
- **S3** stores world backups with automatic expiry.
- **Guardrails on everything**: idle stop, absolute session lifetime, nightly stop (mid-session included), global backup cooldown, per-user command cooldowns, and a CloudWatch alarm on abnormal egress.
- All resources live in one Region; no NAT Gateway, no SSH, no exposed RCON—administration is via SSM Session Manager.

## Hosting it

### 1. Discord

Create an app at [discord.com/developers](https://discord.com/developers/applications). You need the **public key**, **application ID**, a **bot token** (local only—never committed, never deployed; the Lambda verifies Discord's signature with the public key instead), your **guild ID**, and your **user ID**.

Deploy, then set the output `discord_interactions_endpoint` as the app's Interactions Endpoint URL, and register commands:

```sh
export DISCORD_APPLICATION_ID='...'
export DISCORD_BOT_TOKEN='...'
export DISCORD_GUILD_ID='...'
node scripts/register-discord-commands.mjs
```

### 2. Terraform

```sh
cd infrastructure
cp terraform.tfvars.example terraform.tfvars   # fill in region, Discord values, admin user IDs
terraform init
terraform plan -out=minecloud.plan
terraform apply minecloud.plan
```

Review the plan: instance replacement is expected only when user data or pack settings change. `terraform.tfstate` is sensitive—never commit or share it.

**Access control** (three independent layers): the Discord admin allowlist for control commands; the Minecraft whitelist (players self-serve `/minecraft whitelist_add`, removal is admin-only); and security-group IP rules (players self-serve `/minecraft ip_add` with their public IPv4, one `/32` each, capped via variable).

### 3. Choosing a pack

Vanilla is the default; image/version/memory are pinned in `terraform.tfvars`—never use `LATEST`.

For a CurseForge server pack:

1. Upload the zip: `aws s3 cp <pack>.zip s3://<backup-bucket>/packs/`
2. In `terraform.tfvars`, set `pack_mode = "server-pack"`, `pack_server_zip_uri`, plus the pack's required `minecraft_image` (check its Java version), `minecraft_version`, `minecraft_memory`, `instance_type`, and `root_volume_size`. `terraform.tfvars.example` includes a worked example.
3. Back up first—applying replaces the instance, and the first boot unpacks the pack before Minecraft starts (allow several minutes).

**Only restore backups made under the same pack**—mixing pack eras produces a broken world.

### Commands players use

| Command | Access | Effect |
|---|---|---|
| `status` | anyone in guild | Running state + join address |
| `start` / `stop` | admin | Boot / graceful shutdown with backup |
| `backup` | admin | World snapshot to S3 (1-hour global cooldown) |
| `backups` / `restore id:<id>` | admin | List / roll back at next start (safety-backs-up first) |
| `extend` | admin | Extend the session timer (cannot override nightly stop) |
| `whitelist_add name:<n>` | anyone in guild | Whitelist a Java username, live or at next start |
| `whitelist_remove name:<n>` | admin | Remove |
| `ip_add address:<ip>` | anyone in guild | Open the firewall for that player's IP |

### Rules players need to know

- Auto-stops after the idle timeout (default 20 min)—`/minecraft start` brings it back.
- Hard stop nightly (timezone-configurable) even mid-session; sessions cap at the maximum-session limit.
- The join address changes after stop/start; `status` always has the current one.
- Don't share the address outside the Discord.

### Cost hygiene

- Keep `terraform.tfstate` and `.env` private; the repo is safe for source control with these git-ignored.
- A budget alert is not a spending cap—set a real spend limit in your AWS account settings.
- `terraform destroy` deletes the EC2 root disk; the S3 backup bucket is retained and must be removed deliberately.

## License

[MIT](LICENSE).
