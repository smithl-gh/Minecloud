import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DescribeInstancesCommand,
  DescribeSecurityGroupsCommand,
  AuthorizeSecurityGroupIngressCommand,
  StartInstancesCommand,
  StopInstancesCommand,
} from "@aws-sdk/client-ec2";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import { SendCommandCommand, SSMClient, PutParameterCommand, GetParameterCommand } from "@aws-sdk/client-ssm";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { PutItemCommand } from "@aws-sdk/client-dynamodb";
import { rawApiGatewayBody } from "./auth.mjs";
import {
  createAckHandler,
  createWorkerHandler,
  interactionForQueue,
  isPublicIpv4,
} from "./index.mjs";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
const publicKeyHex = publicKeyDer.subarray(publicKeyDer.length - 32).toString("hex");
const logger = { log: console.log, error: console.error };

function fakeEc2(state = "stopped", publicIp) {
  const calls = [];
  const ranges = [];
  return {
    calls,
    ranges,
    async send(command) {
      calls.push(command);
      if (command instanceof DescribeInstancesCommand) {
        return {
          Reservations: [{
            Instances: [{ State: { Name: state }, ...(publicIp ? { PublicIpAddress: publicIp } : {}) }],
          }],
        };
      }
      if (command instanceof DescribeSecurityGroupsCommand) {
        return {
          SecurityGroups: [{
            IpPermissions: [{ IpProtocol: "tcp", FromPort: 25565, ToPort: 25565, IpRanges: ranges }],
          }],
        };
      }
      if (command instanceof AuthorizeSecurityGroupIngressCommand) {
        ranges.push(...command.input.IpPermissions[0].IpRanges);
      }
      return {};
    },
  };
}

function fakeSsm() {
  const calls = [];
  const parameters = new Map(["/minecloud/minecraft/whitelist", "TestOwner"].entries ? [["/minecloud/minecraft/whitelist", "TestOwner"]] : []);
  return {
    calls,
    parameters,
    async send(command) {
      calls.push(command);
      if (command instanceof PutParameterCommand) {
        parameters.set(command.input.Name, command.input.Value);
        return {};
      }
      if (command instanceof GetParameterCommand) {
        const value = parameters.get(command.input.Name);
        return { Parameter: { Value: value } };
      }
      return { Command: { CommandId: "cmd-1" } };
    },
  };
}

function fakeS3(knownIds = ["20261205T214743Z"]) {
  return {
    async send(command) {
      assert.ok(command instanceof ListObjectsV2Command);
      if (command.input.Delimiter === "/") {
        return { CommonPrefixes: knownIds.map((id) => ({ Prefix: `backups/${id}/` })) };
      }
      const id = command.input.Prefix.replace("backups/", "").replace("/", "");
      if (!knownIds.includes(id)) return { Contents: [] };
      return { Contents: [{ Key: `backups/${id}/world.tar.gz` }] };
    },
  };
}

function fakeDynamodb() {
  const items = new Map();
  return {
    items,
    async send(command) {
      assert.ok(command instanceof PutItemCommand);
      const key = command.input.Item.key.S;
      const blockedUntil = Number(items.get(key)?.blockedUntil.N ?? 0);
      if (items.has(key) && blockedUntil >= Math.floor(Date.now() / 1000)) {
        const error = new Error("Conditional request failed");
        error.name = "ConditionalCheckFailedException";
        throw error;
      }
      items.set(key, command.input.Item);
      return {};
    },
  };
}

function fakeSqs() {
  const messages = [];
  return {
    messages,
    async send(command) {
      assert.ok(command instanceof SendMessageCommand);
      messages.push(JSON.parse(command.input.MessageBody));
      return { MessageId: "m-1" };
    },
  };
}

function fakeDiscord() {
  const followUps = [];
  return {
    followUps,
    async fetch(url, init = {}) {
      followUps.push({ url, init });
      return { ok: true, status: 200, text: async () => "" };
    },
  };
}

function signedEvent(interaction = { type: 1 }) {
  const rawBody = JSON.stringify(interaction);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = crypto.sign(
    null,
    Buffer.from(`${timestamp}${rawBody}`),
    privateKey,
  ).toString("hex");

  return {
    requestContext: { http: { method: "POST" } },
    body: rawBody,
    headers: {
      "x-signature-timestamp": timestamp,
      "x-signature-ed25519": signature,
    },
  };
}

function commandInteraction(command, { userId = "user-1", guildId = "guild-1", address } = {}) {
  const subcommand = { type: 1, name: command };
  if (address !== undefined) subcommand.options = [{ name: "address", type: 3, value: address }];

  return {
    type: 2,
    token: "interaction-token-1",
    application_id: "app-1",
    guild_id: guildId,
    member: { user: { id: userId } },
    data: { name: "minecraft", options: [subcommand] },
  };
}

const ackEnv = {
  DISCORD_PUBLIC_KEY: publicKeyHex,
  DISCORD_GUILD_ID: "guild-1",
  ALLOWED_DISCORD_USER_IDS: "user-1,user-2",
  MINECRAFT_INSTANCE_ID: "i-1234567890",
};

const workerEnv = {
  DISCORD_GUILD_ID: "guild-1",
  ALLOWED_DISCORD_USER_IDS: "user-1,user-2",
  MINECRAFT_INSTANCE_ID: "i-1234567890",
  MINECRAFT_SECURITY_GROUP_ID: "sg-12345",
  CONTROL_TABLE_NAME: "minecloud-test",
  MAX_PLAYER_IPS: "20",
  WHITELIST_PARAMETER: "/minecloud/minecraft/whitelist",
};

function ackWith(sqs = fakeSqs(), ec2 = fakeEc2()) {
  const handler = createAckHandler({ ec2, sqs, logger, env: ackEnv });
  return { handler, sqs, ec2 };
}

function workerWith(ec2, { ssm = fakeSsm(), dynamodb = fakeDynamodb(), discord = fakeDiscord(), s3 = fakeS3() } = {}) {
  const handler = createWorkerHandler({
    ec2,
    ssm,
    dynamodb,
    s3,
    discordFetch: discord.fetch,
    logger,
    env: {
      ...workerEnv,
      BACKUP_BUCKET: "minecloud-backups-test",
      PENDING_RESTORE_PARAMETER: "/minecloud/minecraft/pending-restore",
    },
  });
  return { handler, discord, ssm, dynamodb, s3 };
}

function queuedInteraction(sqs, index = 0) {
  return sqs.messages[index].interaction;
}

function workerEvent(interaction) {
  return { Records: [{ messageId: "m-1", body: JSON.stringify({ interaction }) }] };
}

function lastFollowUp(discord) {
  const call = discord.followUps.at(-1);
  return JSON.parse(call.init.body).content;
}

test("responds to a signed Discord PING", async () => {
  const { handler } = ackWith();
  const response = await handler(signedEvent());
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { type: 1 });
});

test("rejects an invalid signature without enqueuing", async () => {
  const sqs = fakeSqs();
  const event = signedEvent();
  event.headers["x-signature-ed25519"] = "00".repeat(64);
  const { handler } = ackWith(sqs);
  const response = await handler(event);
  assert.equal(response.statusCode, 401);
  assert.equal(sqs.messages.length, 0);
});

test("commands are deferred immediately and enqueued with reply fields", async () => {
  const { handler, sqs } = ackWith();
  const response = await handler(signedEvent(commandInteraction("start")));
  assert.deepEqual(JSON.parse(response.body), { type: 5, data: { flags: 64 } });
  assert.equal(sqs.messages.length, 1);
  const queued = queuedInteraction(sqs);
  assert.equal(queued.application_id, "app-1");
  assert.equal(queued.token, "interaction-token-1");
  assert.equal(queued.member_user_id, "user-1");
  assert.deepEqual(queued.data.options[0].name, "start");
});

test("invalid ip_add usage never reaches the queue", async () => {
  const { handler, sqs } = ackWith();
  await handler(signedEvent(commandInteraction("ip_add", { address: "192.168.1.7" })));
  await handler(signedEvent(commandInteraction("ip_add")));
  assert.equal(sqs.messages.length, 0);
});

test("users outside the allowlist never reach the queue", async () => {
  const { handler, sqs } = ackWith();
  await handler(signedEvent(commandInteraction("start", { userId: "attacker" })));
  await handler(signedEvent(commandInteraction("ip_add", { guildId: "other-guild", address: "8.8.8.8" })));
  assert.equal(sqs.messages.length, 0);
});

test("worker status reply includes the address and stays ephemeral", async () => {
  const ec2 = fakeEc2("running", "203.0.113.10");
  const discord = fakeDiscord();
  const { handler } = workerWith(ec2, { discord });
  const result = await handler(workerEvent(interactionForQueue(commandInteraction("status"))));
  assert.deepEqual(result, { batchItemFailures: [] });
  const body = JSON.parse(discord.followUps[0].init.body);
  assert.match(body.content, /203\.0\.113\.10:25565/);
  assert.equal(body.flags, 64);
});

test("worker starts a stopped instance and reports it", async () => {
  const ec2 = fakeEc2("stopped");
  const discord = fakeDiscord();
  const { handler } = workerWith(ec2, { discord });
  await handler(workerEvent(interactionForQueue(commandInteraction("start"))));
  assert.ok(ec2.calls.some((call) => call instanceof StartInstancesCommand));
  assert.match(lastFollowUp(discord), /Starting the server/);
});

test("worker stops a running instance", async () => {
  const ec2 = fakeEc2("running", "203.0.113.10");
  const discord = fakeDiscord();
  const { handler } = workerWith(ec2, { discord });
  await handler(workerEvent(interactionForQueue(commandInteraction("stop"))));
  assert.ok(ec2.calls.some((call) => call instanceof StopInstancesCommand));
  assert.match(lastFollowUp(discord), /Saving and stopping/);
});

test("worker sends backup through SSM only when running", async () => {
  const ec2 = fakeEc2("running");
  const ssm = fakeSsm();
  const { handler } = workerWith(ec2, { ssm });
  await handler(workerEvent(interactionForQueue(commandInteraction("backup"))));
  assert.ok(ssm.calls[0] instanceof SendCommandCommand);
  assert.deepEqual(ssm.calls[0].input.Parameters.commands, ["/usr/local/bin/mc-backup"]);
});

test("manual backups have a global one-hour cooldown", async () => {
  const ec2 = fakeEc2("running");
  const ssm = fakeSsm();
  const discord = fakeDiscord();
  const { handler } = workerWith(ec2, { ssm, discord });
  const interaction = interactionForQueue(commandInteraction("backup"));
  await handler(workerEvent(interaction));
  const second = interactionForQueue(commandInteraction("backup", { userId: "user-2" }));
  await handler(workerEvent(second));
  assert.equal(ssm.calls.length, 1);
  assert.match(lastFollowUp(discord), /cooling down/);
});

test("guild members can self-authorize one public IPv4 without admin access", async () => {
  const ec2 = fakeEc2("stopped");
  const discord = fakeDiscord();
  const { handler } = workerWith(ec2, { discord });
  const interaction = interactionForQueue(commandInteraction("ip_add", { userId: "ordinary-player", address: "1.1.1.1" }));
  await handler(workerEvent(interaction));
  const authorization = ec2.calls.find((call) => call instanceof AuthorizeSecurityGroupIngressCommand);
  assert.equal(authorization.input.GroupId, "sg-12345");
  assert.deepEqual(authorization.input.IpPermissions[0].IpRanges[0].CidrIp, "1.1.1.1/32");
  assert.match(lastFollowUp(discord), /Added `1\.1\.1\.1\/32`/);
});

test("restore requires a stopped server and schedules via SSM", async () => {
  const ec2 = fakeEc2("stopped");
  const { handler, ssm, discord } = workerWith(ec2);
  const interaction = interactionForQueue(commandInteraction("restore", { address: undefined }));
  interaction.data.options[0].options = [{ name: "id", type: 3, value: "20261205T214743Z" }];
  await handler(workerEvent(interaction));
  assert.equal(ssm.parameters.get("/minecloud/minecraft/pending-restore"), "20261205T214743Z");
  assert.match(lastFollowUp(discord), /Restore scheduled/);
});

test("restore refuses while the server is running", async () => {
  const ec2 = fakeEc2("running");
  const { handler, ssm, discord } = workerWith(ec2);
  const interaction = interactionForQueue(commandInteraction("restore"));
  interaction.data.options[0].options = [{ name: "id", type: 3, value: "20261205T214743Z" }];
  await handler(workerEvent(interaction));
  assert.match(lastFollowUp(discord), /Stop the server first/);
  assert.equal(ssm.parameters.get("/minecloud/minecraft/pending-restore"), undefined);
});

test("restore rejects malformed ids and unknown backups", async () => {
  const ec2 = fakeEc2("stopped");
  const { handler, ssm, discord } = workerWith(ec2);
  const malformed = interactionForQueue(commandInteraction("restore"));
  malformed.data.options[0].options = [{ name: "id", type: 3, value: "../../etc/passwd" }];
  await handler(workerEvent(malformed));
  assert.match(lastFollowUp(discord), /backup id/);

  const missing = interactionForQueue(commandInteraction("restore", { userId: "user-2" }));
  missing.data.options[0].options = [{ name: "id", type: 3, value: "20200101T000000Z" }];
  await handler(workerEvent(missing));
  assert.match(lastFollowUp(discord), /No backup named/);
  assert.equal(ssm.parameters.get("/minecloud/minecraft/pending-restore"), undefined);
});

test("backups lists recent backup ids", async () => {
  const ec2 = fakeEc2("stopped");
  const { handler, discord } = workerWith(ec2);
  await handler(workerEvent(interactionForQueue(commandInteraction("backups"))));
  assert.match(lastFollowUp(discord), /20261205T214743Z/);
});

function namedOptionInteraction(command, value, user) {
  const interaction = interactionForQueue(commandInteraction(command, { userId: user ?? "user-1" }));
  interaction.data.options[0].options = [{ name: command === "restore" ? "id" : "name", type: 3, value }];
  return interaction;
}

test("whitelist_add by a guild member updates the parameter and applies live", async () => {
  const ec2 = fakeEc2("running");
  const ssm = fakeSsm();
  const discord = fakeDiscord();
  const { handler } = workerWith(ec2, { ssm, discord });
  await handler(workerEvent(namedOptionInteraction("whitelist_add", "FriendName", "ordinary-player")));
  assert.match(ssm.parameters.get("/minecloud/minecraft/whitelist"), /TestOwner,FriendName/);
  const hostCommand = ssm.calls.find((call) => call instanceof SendCommandCommand);
  assert.match(hostCommand.input.Parameters.commands[0], /whitelist add FriendName/);
  assert.match(lastFollowUp(discord), /applied to the running server/);
});

test("whitelist_add on a stopped server updates only the parameter", async () => {
  const ec2 = fakeEc2("stopped");
  const ssm = fakeSsm();
  const discord = fakeDiscord();
  const { handler } = workerWith(ec2, { ssm, discord });
  await handler(workerEvent(namedOptionInteraction("whitelist_add", "FriendName")));
  assert.equal(ssm.calls.filter((call) => call instanceof SendCommandCommand).length, 0);
  assert.match(lastFollowUp(discord), /next start/);
});

test("whitelist names are validated and refusals do not burn cooldowns", async () => {
  const ec2 = fakeEc2("stopped");
  const ssm = fakeSsm();
  const discord = fakeDiscord();
  const { handler } = workerWith(ec2, { ssm, discord });
  await handler(workerEvent(namedOptionInteraction("whitelist_add", "bad name!")));
  assert.match(lastFollowUp(discord), /valid Java username/);
  assert.equal(ssm.parameters.get("/minecloud/minecraft/whitelist"), "TestOwner");
  await handler(workerEvent(namedOptionInteraction("whitelist_add", "FriendName")));
  assert.match(ssm.parameters.get("/minecloud/minecraft/whitelist"), /FriendName/);
});

test("whitelist_remove is admin-only and updates the parameter", async () => {
  const ec2 = fakeEc2("stopped");
  const ssm = fakeSsm();
  const discord = fakeDiscord();
  const { handler } = workerWith(ec2, { ssm, discord });
  await handler(workerEvent(namedOptionInteraction("whitelist_remove", "TestOwner", "ordinary-player")));
  assert.match(lastFollowUp(discord), /not allowed/);
  assert.equal(ssm.parameters.get("/minecloud/minecraft/whitelist"), "TestOwner");
  await handler(workerEvent(namedOptionInteraction("whitelist_remove", "TestOwner", "user-2")));
  assert.equal(ssm.parameters.get("/minecloud/minecraft/whitelist"), "");
  assert.match(lastFollowUp(discord), /removed from the whitelist/);
});

test("ack allows guild members to whitelist_add but not whitelist_remove", async () => {
  const sqs = fakeSqs();
  const { handler } = ackWith(sqs);
  await handler(signedEvent(commandInteraction("whitelist_add", { userId: "ordinary-player" })));
  assert.equal(sqs.messages.length, 1);
  await handler(signedEvent(commandInteraction("whitelist_remove", { userId: "ordinary-player" })));
  assert.equal(sqs.messages.length, 1);
});

function queuedInteractionFromCommand(command) {
  return interactionForQueue(commandInteraction(command));
}

test("worker reports malformed messages for SQS retry, not command errors", async () => {
  const discord = fakeDiscord();
  const { handler } = workerWith(fakeEc2("running"), { discord });

  // A malformed queue message is retried via batchItemFailures.
  const malformed = await handler({ Records: [{ messageId: "m-1", body: "{ not json" }] });
  assert.deepEqual(malformed, { batchItemFailures: [{ itemIdentifier: "m-1" }] });

  // A command that fails inside AWS is reported to the user, not retried.
  const ec2 = fakeEc2("stopped");
  const originalSend = ec2.send.bind(ec2);
  ec2.send = async (command) => {
    if (command instanceof DescribeInstancesCommand) throw new Error("simulated AWS failure");
    return originalSend(command);
  };
  const discord2 = fakeDiscord();
  const retry = workerWith(ec2, { discord: discord2 });
  const result = await retry.handler(workerEvent(interactionForQueue(commandInteraction("status"))));
  assert.deepEqual(result, { batchItemFailures: [] });
  assert.match(lastFollowUp(discord2), /operation failed/);
});

test("private and malformed addresses are never authorized", () => {
  for (const address of ["10.0.0.4", "127.0.0.1", "169.254.1.2", "0.0.0.0", "not-an-ip"]) {
    assert.equal(isPublicIpv4(address), false);
  }
  assert.equal(isPublicIpv4("8.8.8.8"), true);
});

test("nightly schedule stops only the configured running instance", async () => {
  const ec2 = fakeEc2("running");
  const { handler } = ackWith(fakeSqs(), ec2);
  const response = await handler({ source: "aws.scheduler", action: "nightly-stop" });
  assert.equal(response.statusCode, 200);
  const stop = ec2.calls.find((call) => call instanceof StopInstancesCommand);
  assert.deepEqual(stop.input.InstanceIds, ["i-1234567890"]);
});

test("nightly stop errors propagate so Scheduler retries and can use its DLQ", async () => {
  const ec2 = fakeEc2("running");
  const originalSend = ec2.send.bind(ec2);
  ec2.send = async (command) => {
    if (command instanceof StopInstancesCommand) throw new Error("simulated AWS failure");
    return originalSend(command);
  };
  const { handler } = ackWith(fakeSqs(), ec2);
  await assert.rejects(
    handler({ source: "aws.scheduler", action: "nightly-stop" }),
    /simulated AWS failure/,
  );
});

test("host lifetime check precedes all Docker and RCON health checks", () => {
  const script = readFileSync(new URL("../../infrastructure/templates/mc-idle-check.sh.tftpl", import.meta.url), "utf8");
  assert.ok(script.indexOf("NOW - BOOT_TIME") < script.indexOf("docker inspect"));
  assert.match(script, /if ! \/usr\/local\/bin\/mc-backup; then/);
});

test("decodes a base64 API Gateway body", () => {
  const value = JSON.stringify({ hello: "world" });
  assert.equal(rawApiGatewayBody({ body: Buffer.from(value).toString("base64"), isBase64Encoded: true }), value);
});
