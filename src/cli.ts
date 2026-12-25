// Small command-line tool that runs inside the container:
//   node dist/cli.js test-alert     -> sends a test message to the Discord webhook
//
// It's a command instead of a button on the dashboard on purpose: the dashboard has no
// login yet (phase 7), so a button would let anyone on the network spam your Discord.
import Fastify from "fastify";
import { config } from "./config.js";
import { DiscordNotifier, isDiscordWebhookUrl } from "./alerts/notifier.js";
import { readHostname } from "./metrics/system.js";

// Reuse Fastify's logger (pino) so the CLI logs exactly like the server. No server is started.
const log = Fastify({ logger: { level: "warn" } }).log;

async function testAlert(): Promise<number> {
  const url = config.discordWebhookUrl;
  if (!url) {
    console.error("DISCORD_WEBHOOK_URL is not set.");
    return 1;
  }
  if (!isDiscordWebhookUrl(url)) {
    console.error("DISCORD_WEBHOOK_URL doesn't look like a Discord webhook URL.");
    return 1;
  }
  const hostname = await readHostname(config.hostnameFile);
  const notifier = new DiscordNotifier(url, () => hostname, log);
  notifier.send({
    key: "test",
    title: "Test alert",
    severity: "info",
    kind: "info",
    detail: "If you can read this, zony-status can reach your Discord channel. 🎉",
    createdAt: new Date().toISOString(),
  });
  await notifier.flush(30_000);
  const status = notifier.status();
  if (status.status === "ok") {
    console.log("✅ Test alert sent. Check your Discord channel.");
    return 0;
  }
  console.error(`❌ ${status.error}`);
  return 1;
}

const commands: Record<string, () => Promise<number>> = { "test-alert": testAlert };
const name = process.argv[2] ?? "";
const command = commands[name];
if (!command) {
  console.error(`Usage: node dist/cli.js <${Object.keys(commands).join("|")}>`);
  process.exit(2);
}
process.exit(await command());
