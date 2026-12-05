const applicationId = process.env.DISCORD_APPLICATION_ID;
const botToken = process.env.DISCORD_BOT_TOKEN;
const guildId = process.env.DISCORD_GUILD_ID;

if (!applicationId || !botToken || !guildId) {
  console.error("Set DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN, and DISCORD_GUILD_ID in your shell.");
  process.exit(1);
}

const subcommand = (name, description) => ({
  name,
  description,
  type: 1,
});

const command = {
  name: "minecraft",
  description: "Manage the private Minecloud server",
  options: [
    subcommand("start", "Start the server"),
    subcommand("stop", "Save and stop the server"),
    subcommand("status", "Show server state and join address"),
    subcommand("extend", "Reset the idle timer; host lifetime still applies"),
    subcommand("backup", "Create a manual world backup (hourly cooldown)"),
    subcommand("backups", "List recent world backups"),
    {
      ...subcommand("whitelist_add", "Whitelist a Java username so they can join"),
      options: [{
        name: "name",
        description: "Exact Java username, 3-16 letters/digits/underscores",
        type: 3,
        required: true,
      }],
    },
    {
      ...subcommand("whitelist_remove", "Remove a username from the whitelist (admin)"),
      options: [{
        name: "name",
        description: "Java username to remove",
        type: 3,
        required: true,
      }],
    },
    {
      ...subcommand("restore", "Replace the world with a backup on next start (admin)"),
      options: [{
        name: "id",
        description: "Backup id from /minecraft backups, for example 20261205T214743Z",
        type: 3,
        required: true,
      }],
    },
    {
      ...subcommand("ip_add", "Allow your public IPv4 address to reach Minecraft"),
      options: [{
        name: "address",
        description: "Your public IPv4 address, for example 8.8.8.8",
        type: 3,
        required: true,
      }],
    },
  ],
};

const response = await fetch(
  `https://discord.com/api/v10/applications/${applicationId}/guilds/${guildId}/commands`,
  {
    method: "PUT",
    headers: {
      Authorization: `Bot ${botToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([command]),
  },
);

const result = await response.text();
if (!response.ok) {
  console.error(`Discord command registration failed (${response.status}): ${result}`);
  process.exit(1);
}

console.log("Registered guild-scoped /minecraft commands.");
