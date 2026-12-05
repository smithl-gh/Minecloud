import net from "node:net";
import {
  DescribeInstancesCommand,
  EC2Client,
  StartInstancesCommand,
  StopInstancesCommand,
  DescribeSecurityGroupsCommand,
  AuthorizeSecurityGroupIngressCommand,
} from "@aws-sdk/client-ec2";
import { SendCommandCommand, SSMClient, PutParameterCommand, GetParameterCommand } from "@aws-sdk/client-ssm";
import { DynamoDBClient, PutItemCommand } from "@aws-sdk/client-dynamodb";
import { S3Client, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { isValidDiscordSignature, rawApiGatewayBody, requestHeader } from "./auth.mjs";

const COMMAND_COOLDOWNS_SECONDS = {
  start: 10,
  stop: 10,
  extend: 30,
  backup: 3600,
  restore: 300,
  backups: 10,
  ip_add: 60,
  whitelist_add: 30,
  whitelist_remove: 30,
};

const DISCORD_API = "https://discord.com/api/v10";

// All controller replies are ephemeral: only the invoking user sees them.
function deferredResponse() {
  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: 5, data: { flags: 64 } }),
  };
}

function simpleJson(body) {
  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

async function findInstance(ec2, instanceId) {
  const result = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
  const instance = result.Reservations?.flatMap((reservation) => reservation.Instances ?? [])[0];
  if (!instance) throw new Error(`EC2 instance ${instanceId} was not found`);
  return instance;
}

export function isPublicIpv4(address) {
  if (!net.isIPv4(address)) return false;
  const [a, b, c] = address.split(".").map(Number);

  return !(
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function statusText(instance) {
  const state = instance.State?.Name ?? "unknown";
  const lines = [`**Minecraft:** ${state}`];

  if (state === "running" && instance.PublicIpAddress) {
    lines.push(`**Join address:** \`${instance.PublicIpAddress}:25565\``);
  } else if (state === "pending" || state === "running") {
    lines.push("Waiting for the public address. Try `/minecraft status` again shortly.");
  }

  return lines.join("\n");
}

/** Interaction fields the worker needs to reply; kept intentionally small. */
export function interactionForQueue(interaction) {
  return {
    application_id: interaction.application_id,
    token: interaction.token,
    guild_id: interaction.guild_id,
    member_user_id: interaction.member?.user?.id,
    user_id: interaction.user?.id,
    data: interaction.data,
  };
}

export function createAckHandler({ ec2, sqs, env = process.env, logger = console } = {}) {
  const ec2Client = ec2 ?? new EC2Client({});
  const sqsClient = sqs ?? new SQSClient({});

  async function stopScheduledInstance(instanceId) {
    const instance = await findInstance(ec2Client, instanceId);
    if (["running", "pending"].includes(instance.State?.Name)) {
      await ec2Client.send(new StopInstancesCommand({ InstanceIds: [instanceId] }));
      return "stopped";
    }
    return instance.State?.Name ?? "unknown";
  }

  return async function handler(event, context = {}) {
    if (event.source === "aws.scheduler" && event.action === "nightly-stop") {
      try {
        const state = await stopScheduledInstance(env.MINECRAFT_INSTANCE_ID);
        logger.log(`Nightly stop completed; previous state: ${state}`);
        return { statusCode: 200, body: JSON.stringify({ state }) };
      } catch (error) {
        logger.error("Nightly stop failed", { requestId: context.awsRequestId, error });
        throw error;
      }
    }

    try {
      const rawBody = rawApiGatewayBody(event);
      const timestamp = requestHeader(event, "x-signature-timestamp");
      const signature = requestHeader(event, "x-signature-ed25519");

      if (!isValidDiscordSignature({
        rawBody,
        timestamp,
        signature,
        publicKeyHex: env.DISCORD_PUBLIC_KEY,
      })) {
        return { statusCode: 401, body: "invalid request signature" };
      }

      const interaction = JSON.parse(rawBody);
      if (interaction.type === 1) return simpleJson({ type: 1 });

      if (interaction.type !== 2 || interaction.data?.name !== "minecraft") {
        return deferredResponse(); // Unsupported interaction; token expires unused.
      }

      // Local-only validation so obviously bad requests never reach the queue.
      const allowedUsers = (env.ALLOWED_DISCORD_USER_IDS ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      const userId = interaction.member?.user?.id ?? interaction.user?.id;
      const guildMatches = !env.DISCORD_GUILD_ID || interaction.guild_id === env.DISCORD_GUILD_ID;
      const command = interaction.data.options?.find((option) => option.type === 1)?.name ?? "status";

      if (!guildMatches || !userId || (!allowedUsers.includes(userId) && !['ip_add', 'whitelist_add'].includes(command))) {
        return deferredResponse();
      }

      if (command === "ip_add") {
        const address = interaction.data.options
          ?.find((option) => option.type === 1)?.options
          ?.find((option) => option.name === "address")?.value;
        if (!isPublicIpv4(address ?? "")) {
          return deferredResponse();
        }
      }

      await sqsClient.send(new SendMessageCommand({
        QueueUrl: env.COMMANDS_QUEUE_URL,
        MessageBody: JSON.stringify({ interaction: interactionForQueue(interaction) }),
      }));
      return deferredResponse();
    } catch (error) {
      logger.error("Ack request failed", { requestId: context.awsRequestId, error });
      return { statusCode: 500, body: "ack error" };
    }
  };
}

export function createWorkerHandler({ ec2, ssm, dynamodb, s3, discordFetch = fetch, env = process.env, logger = console } = {}) {
  const ec2Client = ec2 ?? new EC2Client({});
  const ssmClient = ssm ?? new SSMClient({});
  const dynamodbClient = dynamodb ?? new DynamoDBClient({});
  const s3Client = s3 ?? new S3Client({});

  async function followUp(interaction, content) {
    const url = `${DISCORD_API}/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;
    const payload = JSON.stringify({ content, flags: 64 });
    const requestInit = { method: "PATCH", headers: { "Content-Type": "application/json" }, body: payload };
    try {
      let response = await discordFetch(url, requestInit);
      if (!response.ok && response.status === 404) {
        // No original message exists (the deferred ack never registered), so
        // execute the interaction webhook to create the reply instead.
        response = await discordFetch(url.replace("/messages/@original", ""), {
          ...requestInit,
          method: "POST",
        });
      }
      if (!response.ok) {
        logger.error("Discord follow-up failed", { status: response.status, body: await response.text() });
      }
    } catch (error) {
      logger.error("Discord follow-up request failed", error);
    }
  }

  async function runHostCommand(instanceId, command) {
    return ssmClient.send(new SendCommandCommand({
      DocumentName: "AWS-RunShellScript",
      InstanceIds: [instanceId],
      Parameters: { commands: [command] },
      TimeoutSeconds: 600,
    }));
  }

  async function acquireCooldown(scope, command) {
    const seconds = COMMAND_COOLDOWNS_SECONDS[command];
    if (!seconds) return true;

    try {
      await dynamodbClient.send(new PutItemCommand({
        TableName: env.CONTROL_TABLE_NAME,
        Item: {
          key: { S: `cooldown#${scope}#${command}` },
          blockedUntil: { N: String(Math.floor(Date.now() / 1000) + seconds) },
          expiresAt: { N: String(Math.floor(Date.now() / 1000) + 2 * 24 * 3600) },
        },
        ConditionExpression: "attribute_not_exists(#key) OR #blockedUntil < :now",
        ExpressionAttributeNames: { "#key": "key", "#blockedUntil": "blockedUntil" },
        ExpressionAttributeValues: { ":now": { N: String(Math.floor(Date.now() / 1000)) } },
      }));
      return true;
    } catch (error) {
      if (error.name === "ConditionalCheckFailedException") return false;
      throw error;
    }
  }

  async function listBackupIds(maxIds = 5) {
    const result = await s3Client.send(new ListObjectsV2Command({
      Bucket: env.BACKUP_BUCKET,
      Prefix: "backups/",
      Delimiter: "/",
      MaxKeys: 50,
    }));
    return (result.CommonPrefixes ?? [])
      .map((prefix) => prefix.Prefix.replace(/^backups\//, "").replace(/\/$/, ""))
      .sort()
      .reverse()
      .slice(0, maxIds);
  }

  async function backupExists(timestamp) {
    const result = await s3Client.send(new ListObjectsV2Command({
      Bucket: env.BACKUP_BUCKET,
      Prefix: `backups/${timestamp}/`,
      MaxKeys: 5,
    }));
    return (result.Contents ?? []).some((object) => object.Key.endsWith("world.tar.gz"));
  }

  async function getWhitelist() {
    const result = await ssmClient.send(new GetParameterCommand({ Name: env.WHITELIST_PARAMETER }));
    return (result.Parameter?.Value ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
  }

  async function setWhitelist(names) {
    await ssmClient.send(new PutParameterCommand({
      Name: env.WHITELIST_PARAMETER,
      Value: [...new Set(names)].join(","),
      Overwrite: true,
    }));
  }

  async function addPlayerAddress(groupId, address, userId) {
    const result = await ec2Client.send(new DescribeSecurityGroupsCommand({ GroupIds: [groupId] }));
    const group = result.SecurityGroups?.[0];
    if (!group) throw new Error("Minecraft security group was not found");

    const minecraftPermission = group.IpPermissions?.find((permission) =>
      permission.IpProtocol === "tcp" && permission.FromPort === 25565 && permission.ToPort === 25565);
    const ranges = minecraftPermission?.IpRanges ?? [];

    if (ranges.some((range) => range.CidrIp === "0.0.0.0/0")) {
      return "Minecraft is already open to every IPv4 address; ask the owner to remove the unrestricted rule.";
    }
    if (ranges.some((range) => range.CidrIp === `${address}/32`)) {
      return "That address is already allowed.";
    }
    if (ranges.length >= Number(env.MAX_PLAYER_IPS ?? "20")) {
      return "The player-IP limit has been reached. Ask the owner to remove an old address.";
    }

    try {
      await ec2Client.send(new AuthorizeSecurityGroupIngressCommand({
        GroupId: groupId,
        IpPermissions: [{
          IpProtocol: "tcp",
          FromPort: 25565,
          ToPort: 25565,
          IpRanges: [{
            CidrIp: `${address}/32`,
            Description: `Discord self-service user ${userId}`,
          }],
        }],
      }));
      return `Added \`${address}/32\`. You can now connect while the server is running.`;
    } catch (error) {
      if (error.name === "InvalidPermission.Duplicate" || error.Code === "InvalidPermission.Duplicate") {
        return "That address is already allowed.";
      }
      throw error;
    }
  }

  async function runCommand(interaction) {
    const allowedUsers = (env.ALLOWED_DISCORD_USER_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    const userId = interaction.member_user_id ?? interaction.user_id;
    const guildMatches = !env.DISCORD_GUILD_ID || interaction.guild_id === env.DISCORD_GUILD_ID;
    const command = interaction.data?.options?.find((option) => option.type === 1)?.name ?? "status";

    if (!guildMatches || !userId || (!allowedUsers.includes(userId) && !['ip_add', 'whitelist_add'].includes(command))) {
      await followUp(interaction, "You are not allowed to control this server.");
      return;
    }

    let addressOption;
    let restoreId;
    if (command === "ip_add") {
      addressOption = interaction.data.options
        ?.find((option) => option.type === 1)?.options
        ?.find((option) => option.name === "address")?.value;
      if (!isPublicIpv4(addressOption ?? "")) {
        await followUp(interaction, "Supply the public IPv4 address used by Minecraft, for example `/minecraft ip_add address:8.8.8.8` (but your own). Find yours by searching \"what is my ip\" in a browser.");
        return;
      }
    }

    if (command === "restore") {
      restoreId = interaction.data.options
        ?.find((option) => option.type === 1)?.options
        ?.find((option) => option.name === "id")?.value;
      if (!/^\d{8}T\d{6}Z$/.test(restoreId ?? "")) {
        await followUp(interaction, "Provide a backup id from `/minecraft backups`, for example `/minecraft restore id:20261205T214743Z`.");
        return;
      }
      const instanceId = env.MINECRAFT_INSTANCE_ID;
      if (!instanceId) throw new Error("MINECRAFT_INSTANCE_ID is not configured");
      const current = await findInstance(ec2Client, instanceId);
      if (["running", "pending"].includes(current.State?.Name)) {
        await followUp(interaction, "Stop the server first (`/minecraft stop`); a restore is applied during the next start.");
        return;
      }
    }

    let playerName;
    if (command === "whitelist_add" || command === "whitelist_remove") {
      playerName = interaction.data.options
        ?.find((option) => option.type === 1)?.options
        ?.find((option) => option.name === "name")?.value;
      if (!/^[A-Za-z0-9_]{3,16}$/.test(playerName ?? "")) {
        await followUp(interaction, "Provide a valid Java username (3-16 letters, digits, or underscores), for example `/minecraft whitelist_add name:Notch`.");
        return;
      }
    }

    const cooldownOk = await acquireCooldown(command === "backup" ? "server" : userId, command).catch((error) => {
      logger.error("Cooldown check failed", error);
      return null;
    });
    if (cooldownOk === null) {
      await followUp(interaction, "The cooldown store is unavailable; refusing the command. Ask the owner to check CloudWatch Logs.");
      return;
    }
    if (!cooldownOk) {
      await followUp(interaction, "That command is cooling down. Try again later.");
      return;
    }

    try {
      switch (command) {
        case "backups": {
          const ids = await listBackupIds();
          if (ids.length === 0) {
            await followUp(interaction, "No backups found yet.");
          } else {
            await followUp(interaction, `**Recent backups:**\n${ids.map((id) => `- \`${id}\``).join("\n")}\n\nRestore with \`/minecraft restore id:<id>\` while the server is stopped.`);
          }
          return;
        }

        case "restore": {
          if (!await backupExists(restoreId)) {
            await followUp(interaction, `No backup named \`${restoreId}\` exists. Check \`/minecraft backups\` for valid ids.`);
            return;
          }
          await ssmClient.send(new PutParameterCommand({
            Name: env.PENDING_RESTORE_PARAMETER,
            Value: restoreId,
            Overwrite: true,
          }));
          await followUp(interaction, `Restore scheduled: on the next start, the world is replaced with backup \`${restoreId}\`. The current world is safety-backed up first, and the restore aborts if that safety backup fails.`);
          return;
        }

        case "whitelist_add": {
          const names = await getWhitelist();
          if (names.some((existing) => existing.toLowerCase() === playerName.toLowerCase())) {
            await followUp(interaction, `\`${playerName}\` is already whitelisted.`);
            return;
          }
          names.push(playerName);
          await setWhitelist(names);
          const instanceId = env.MINECRAFT_INSTANCE_ID;
          const instance = await findInstance(ec2Client, instanceId);
          const state = instance.State?.Name;
          if (state === "running") {
            await runHostCommand(instanceId, `docker exec minecloud rcon-cli whitelist add ${playerName}`);
            await followUp(interaction, `\`${playerName}\` added to the whitelist and applied to the running server.`);
          } else {
            await followUp(interaction, `\`${playerName}\` added to the whitelist; it applies at the next start.`);
          }
          return;
        }

        case "whitelist_remove": {
          const names = await getWhitelist();
          const remaining = names.filter((existing) => existing.toLowerCase() !== playerName.toLowerCase());
          if (remaining.length === names.length) {
            await followUp(interaction, `\`${playerName}\` was not on the whitelist.`);
            return;
          }
          await setWhitelist(remaining);
          const instanceId = env.MINECRAFT_INSTANCE_ID;
          const instance = await findInstance(ec2Client, instanceId);
          if (instance.State?.Name === "running") {
            await runHostCommand(instanceId, `docker exec minecloud rcon-cli whitelist remove ${playerName}`);
          }
          await followUp(interaction, `\`${playerName}\` removed from the whitelist.`);
          return;
        }

        case "ip_add": {
          const message = await addPlayerAddress(env.MINECRAFT_SECURITY_GROUP_ID, addressOption, userId);
          await followUp(interaction, message);
          return;
        }

        default: {
          const instanceId = env.MINECRAFT_INSTANCE_ID;
          if (!instanceId) throw new Error("MINECRAFT_INSTANCE_ID is not configured");
          const instance = await findInstance(ec2Client, instanceId);
          const state = instance.State?.Name;

          switch (command) {
            case "status":
              await followUp(interaction, statusText(instance));
              return;

            case "start":
              if (["running", "pending"].includes(state)) {
                await followUp(interaction, statusText(instance));
              } else if (state !== "stopped") {
                await followUp(interaction, `The server is currently **${state}**. Try again shortly.`);
              } else {
                await ec2Client.send(new StartInstancesCommand({ InstanceIds: [instanceId] }));
                await followUp(interaction, "Starting the server. Use `/minecraft status` in a minute for the join address.");
              }
              return;

            case "stop":
              if (state === "stopped" || state === "stopping") {
                await followUp(interaction, `The server is already **${state}**.`);
              } else if (!["running", "pending"].includes(state)) {
                await followUp(interaction, `The server cannot be stopped while it is **${state}**.`);
              } else {
                await ec2Client.send(new StopInstancesCommand({ InstanceIds: [instanceId] }));
                await followUp(interaction, "Saving and stopping the server. The shutdown service also creates an S3 backup.");
              }
              return;

            case "extend":
              if (state !== "running") {
                await followUp(interaction, "The server is not running.");
              } else {
                await runHostCommand(instanceId, "/usr/local/bin/mc-extend");
                await followUp(interaction, "Reset the idle timer. The absolute host-lifetime limit still applies.");
              }
              return;

            case "backup":
              if (state !== "running") {
                await followUp(interaction, "Start the server before requesting a backup.");
              } else {
                await runHostCommand(instanceId, "/usr/local/bin/mc-backup");
                await followUp(interaction, "Backup started. Manual backups share a one-hour global cooldown.");
              }
              return;

            default:
              await followUp(interaction, "Unknown subcommand.");
          }
        }
      }
    } catch (error) {
      logger.error("Command execution failed", { command, error });
      await followUp(interaction, "The AWS operation failed. Ask the server owner to check CloudWatch Logs.");
    }
  }

  return async function handler(event) {
    const batchItemFailures = [];

    for (const record of event.Records ?? []) {
      try {
        const body = JSON.parse(record.body);
        if (!body.interaction) throw new Error("Queue message is missing an interaction");
        await runCommand(body.interaction);
      } catch (error) {
        logger.error("Worker failed for message", { messageId: record.messageId, error });
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures };
  };
}

export const handler = createAckHandler();
export const worker = createWorkerHandler();
