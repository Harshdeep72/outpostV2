import cron from "node-cron";
import {
  Client,
  GatewayIntentBits,
  Partials,
  ActivityType,
} from "discord.js";
import { initInviteTracker, handleInviteCreate, handleInviteDelete } from "./inviteTracker.js";
import { startDbWarmer } from "@workspace/db";
import { registerCommands } from "./registerCommands.js";
import { registerInteractionHandler } from "./interactions.js";
import { startPendingProcessor } from "./pendingProcessor.js";
import { startClaimExpirer } from "./claimExpirer.js";
import { startDailyDigest } from "./dailyDigestSender.js";
import { startAutoBumper } from "./autoBumper.js";
import { startUnclaimedNotifier } from "./unclaimedNotifier.js";
import { startExpiryReminder } from "./expiryReminder.js";
import { ensureEarnerRoles } from "./earnerRoles.js";
import { startRedditLivenessChecker } from "./redditLivenessChecker.js";
import { startPendingReviewSweeper } from "./pendingReviewSweeper.js";
import { startSubmissionRetention } from "./submissionRetention.js";
import { startCampaignQueueProcessor } from "./campaignQueueProcessor.js";
import { startPostPayoutChecker } from "./postPayoutChecker.js";
import { runUpdateNotifierOnBoot } from "./updateNotifier.js";
import { refreshLeaderboard, checkAndRolloverWeek } from "./handlers/leaderboard.js";
import { runWeeklyPayouts } from "./handlers/weeklyPayouts.js";
import { startProxyAutoReload, getProxyCount, setPoolDepletedCallback } from "./proxy.js";
import { startServerStatsUpdater } from "./serverStats.js";
import { startUnverifiedPruner } from "./unverifiedPruner.js";
import { startSheetDropWatcher } from "./sheetWatcher.js";
import { startCacheSweeper } from "./cache.js";
import { setDiscordClient } from "./discord-client.js";
import { handleGuildMemberAdd } from "./handlers/joinerGuide.js";
import { handleGuildMemberRemove } from "./handlers/memberLeave.js";
import { handleAutoModMessage } from "./handlers/autoMod.js";
import { logger } from "../lib/logger.js";

let schedulersStarted = false;

export async function startBot() {
  const token = process.env.DISCORD_BOT_TOKEN!;

  startProxyAutoReload();
  startDbWarmer();
  startCacheSweeper();

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildInvites,
    ],
    partials: [Partials.Channel],
  });

  setDiscordClient(client);

  setPoolDepletedCallback(async (blockedCount, totalCount) => {
    logger.warn({ blockedCount, totalCount }, "Proxy pool low callback triggered");
    for (const guild of client.guilds.cache.values()) {
      try {
        const { setupGuild } = await import("./setup.js");
        const { taskLogsChannel } = await setupGuild(guild);
        const { EmbedBuilder } = await import("discord.js");
        const embed = new EmbedBuilder()
          .setTitle("⚠️ Proxy Pool Running Low")
          .setColor(0xEB6D2E)
          .setDescription(
            `**Warning:** More than 50% of the proxy pool is currently on cooldown.\n\n` +
            `• **On Cooldown:** ${blockedCount} / ${totalCount} proxies\n` +
            `• **Available:** ${totalCount - blockedCount} proxies\n\n` +
            `Consider adding more Webshare proxies to prevent slower validations.`
          )
          .setTimestamp();
        await taskLogsChannel.send({ embeds: [embed] }).catch((err) => {
          logger.warn({ err, guildId: guild.id }, "Failed to send proxy pool alert");
        });
      } catch (err) {
        logger.warn({ err, guildId: guild.id }, "Failed to set up guild for proxy alert");
      }
    }
  });

  const { setBootStage, pushBotDebug } = await import("../routes/health.js");
  client.on("debug", (msg) => {
    pushBotDebug(msg);
    if (!client.isReady()) {
      logger.info({ msg }, "Discord debug (pre-ready)");
    }
  });
  client.on("error", (err) => {
    pushBotDebug(`ERROR: ${err?.message ?? err}`);
    logger.error({ err }, "Discord client error");
  });
  client.on("warn", (msg) => {
    pushBotDebug(`WARN: ${msg}`);
    logger.warn({ msg }, "Discord client warn");
  });
  client.on("shardError", (err, shardId) => {
    pushBotDebug(`SHARD_ERR(${shardId}): ${err?.message ?? err}`);
    logger.error({ err, shardId }, "Shard error");
  });
  client.on("shardDisconnect", (ev, id) => {
    pushBotDebug(`SHARD_DISC(${id}): code=${ev?.code}`);
    logger.warn({ ev, id }, "Shard disconnected");
  });
  client.on("shardReconnecting", (id) => logger.info({ id }, "Shard reconnecting"));
  client.on("shardResume", (id, replayed) => logger.info({ id, replayed }, "Shard resumed"));
  client.on("guildMemberAdd", (member) => handleGuildMemberAdd(member));
  client.on("guildMemberRemove", (member) => handleGuildMemberRemove(member));
  client.on("inviteCreate", (invite) => handleInviteCreate(invite));
  client.on("inviteDelete", (invite) => handleInviteDelete(invite));
  client.on("roleCreate", async (role) => {
    if (role.name.toLowerCase() === "tasker") {
      logger.warn({ roleId: role.id, guildId: role.guild.id }, "Intercepted and deleting forbidden Tasker role");
      await role.delete("Tasker role is forbidden per admin request").catch(() => {});
    }
  });
  client.on("guildMemberUpdate", async (_oldMember, newMember) => {
    const tasker = newMember.roles.cache.find((r) => r.name.toLowerCase() === "tasker");
    if (tasker) {
      logger.warn({ userId: newMember.id, roleId: tasker.id }, "Stripping forbidden Tasker role from member");
      await newMember.roles.remove(tasker, "Tasker role forbidden").catch(() => {});
    }
  });
  client.on("messageCreate", (message) => handleAutoModMessage(message));

  client.once("ready", async () => {
    // Only /gateway/bot is typically 429'd on Render's shared IP; switch REST
    // back to direct immediately on ready so interactions/updates stay fast.
    client.rest.setAgent(null as any);
    client.rest.on("rateLimited", async (info) => {
      if (info.timeToReset > 15_000 || info.global) {
        try {
          const { getProxiesRaw } = await import("./proxy.js");
          const { ProxyAgent } = await import("undici");
          const rawList = getProxiesRaw();
          if (rawList.length > 0) {
            client.rest.setAgent(new ProxyAgent(rawList[0]!) as any);
            logger.warn({ timeToReset: info.timeToReset, route: info.route }, "Discord REST rate-limited >15s — temporarily using proxy");
            setTimeout(() => {
              client.rest.setAgent(null as any);
              logger.info("Restored direct Discord REST agent after temporary rate-limit");
            }, 5 * 60 * 1000).unref();
          }
        } catch {}
      }
    });
    const { setBootStage: markReady } = await import("../routes/health.js");
    markReady("ready", null);
    logger.info({ tag: client.user?.tag, proxies: getProxyCount() }, "Discord bot ready (v2 Flash Edition)");

    const presences = [
      { name: "⚡ v2 Flash | by SKYY", type: ActivityType.Playing },
      { name: "/ping for live stats", type: ActivityType.Watching },
      { name: "tasks fly by ⚡", type: ActivityType.Watching },
      { name: "your earnings grow 💰", type: ActivityType.Watching },
    ];
    let presenceIdx = 0;
    const rotatePresence = () => {
      try {
        const p = presences[presenceIdx % presences.length]!;
        client.user?.setPresence({
          activities: [{ name: p.name, type: p.type }],
          status: "online",
        });
        presenceIdx++;
      } catch (err) {
        logger.warn({ err }, "Failed to set presence");
      }
    };
    rotatePresence();
    setInterval(rotatePresence, 60_000).unref();

    try {
      await registerCommands();
    } catch (err) {
      logger.error({ err }, "Failed to register commands");
    }

    if (!schedulersStarted) {
      schedulersStarted = true;
      startPendingProcessor(client);
      startClaimExpirer(client);
      startExpiryReminder(client);
      startDailyDigest(client);
      startAutoBumper(client);
      startUnclaimedNotifier(client);

      // Auto-create earner-tier roles and verify guild channels in every guild on boot (idempotent).
      for (const guild of client.guilds.cache.values()) {
        try {
          const { setupGuild } = await import("./setup.js");
          await setupGuild(guild);
        } catch (err) {
          logger.warn({ err, guildId: guild.id }, "setupGuild failed on boot");
        }
        ensureEarnerRoles(guild).catch((err) =>
          logger.warn({ err, guildId: guild.id }, "ensureEarnerRoles failed on boot")
        );
        const forbiddenTaskerRole = guild.roles.cache.find((r) => r.name.toLowerCase() === "tasker");
        if (forbiddenTaskerRole) {
          forbiddenTaskerRole.delete("Tasker role is forbidden per admin request").catch(() => {});
        }
      }
      startRedditLivenessChecker(client);
      // Re-checks pending manual-review submissions after 24h: if the Reddit
      // post is live by then → auto-accept; if still removed/deleted → auto-reject
      // (no trust penalty). Skips non-Reddit URLs (Twitter/Quora always manual).
      startPendingReviewSweeper(client);
      startCampaignQueueProcessor(client);
      // Post-payout clawbacks disabled per admin request (once paid, it's permanent).
      // startPostPayoutChecker(client);
      // Daily cleanup: deletes submissions > 22 days old after mirroring each
      // to its Google Sheet (cost control for Neon). Sheet is the long-term
      // archive. See submissionRetention.ts for the safety design.
      startSubmissionRetention();
      startServerStatsUpdater(client);
      startUnverifiedPruner(client);
      startSheetDropWatcher(client);

      // Keep Hugging Face Reddit API Space awake so it never goes to sleep / suffers cold-start timeouts
      const osintUrl = process.env.REDDIT_OSINT_URL;
      if (osintUrl) {
        const pingHfSpace = async () => {
          try {
            const { fetch: undiciFetch } = await import("undici");
            await undiciFetch(`${osintUrl}/docs`, { method: "GET" }).catch(() => {});
          } catch {}
        };
        pingHfSpace();
        setInterval(pingHfSpace, 8 * 60 * 1000).unref(); // Ping every 8 mins (HF sleep threshold is ~15-20 min)
      }
      initInviteTracker(client).catch((err) =>
        logger.warn({ err }, "Failed initializing invite tracker")
      );

      setInterval(async () => {
        for (const guild of client.guilds.cache.values()) {
          try {
            await checkAndRolloverWeek(guild);
            await refreshLeaderboard(guild);
          } catch (err) {
            logger.error({ err, guildId: guild.id }, "Leaderboard scheduler error");
          }
        }
      }, 5 * 60 * 1000);

      cron.schedule("0 0 * * 6", async () => {
        logger.info("Weekly payout cron triggered (00:00 UTC Saturday)");
        for (const guild of client.guilds.cache.values()) {
          try {
            await runWeeklyPayouts(guild);
          } catch (err) {
            logger.error({ err, guildId: guild.id }, "Weekly payout scheduler error");
          }
        }
      });

      // Initial warm-up: refresh leaderboard once for each guild so the snapshot cache
      // is hot before the first user runs /leaderboard.
      for (const guild of client.guilds.cache.values()) {
        try {
          await checkAndRolloverWeek(guild);
          await refreshLeaderboard(guild);
        } catch (err) {
          logger.error({ err, guildId: guild.id }, "Initial leaderboard refresh error");
        }
      }

      // Post any new patch notes to each guild's #updates channel. Safe to call repeatedly —
      // already-announced versions are skipped via server_config.last_changelog_version.
      runUpdateNotifierOnBoot(client).catch((err) =>
        logger.error({ err }, "Update notifier failed on boot")
      );
    }
  });

  registerInteractionHandler(client);

  const { loadProxies, getProxiesRaw } = await import("./proxy.js");
  await loadProxies(true).catch(() => {});

  let delay = 5000;
  let consecutiveFailures = 0;
  while (true) {
    try {
      setBootStage("logging_in");
      // Pre-flight probe to detect Cloudflare 429 / Render shared-IP blocks immediately
      try {
        const probe = await fetch("https://discord.com/api/v10/gateway/bot", {
          headers: { Authorization: `Bot ${token}` },
          signal: AbortSignal.timeout(8_000),
        });
        const retryAfter = probe.headers.get("retry-after");
        pushBotDebug(`GATEWAY_PROBE: HTTP ${probe.status}${retryAfter ? ` retry-after=${retryAfter}` : ""}`);
        if (probe.status === 429) {
          logger.warn({ status: probe.status, retryAfter }, "Discord gateway/bot rate-limited on this IP — trying proxy agent");
          const { ProxyAgent, fetch: undiciFetch } = await import("undici");
          const rawList = getProxiesRaw();
          if (rawList.length > 0) {
            const agent = new ProxyAgent(rawList[0]!);
            try {
              const pRes = await undiciFetch("https://discord.com/api/v10/gateway/bot", {
                dispatcher: agent,
                headers: { Authorization: `Bot ${token}` },
                signal: AbortSignal.timeout(8_000),
              });
              pushBotDebug(`PROXY_GATEWAY_PROBE: HTTP ${pRes.status}`);
              if (pRes.ok) {
                client.rest.setAgent(agent as any);
                pushBotDebug("REST agent switched to proxy due to 429");
              }
            } catch (pErr: any) {
              pushBotDebug(`PROXY_GATEWAY_ERR: ${pErr?.message ?? pErr}`);
            }
          } else {
            pushBotDebug("No proxies loaded for 429 fallback");
          }
        }
      } catch (probeErr: any) {
        pushBotDebug(`GATEWAY_PROBE_ERR: ${probeErr?.message ?? probeErr}`);
      }

      logger.info({ tokenLength: token?.length ?? 0 }, "Attempting Discord client.login()");
      await Promise.race([
        client.login(token),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Discord client.login() timed out after 30s")), 30_000)
        ),
      ]);
      setBootStage("logged_in", null);
      break;
    } catch (err: any) {
      consecutiveFailures++;
      const msg = err?.message ?? String(err);
      setBootStage("login_failed_retrying", msg);
      logger.error({ err, delay, consecutiveFailures }, "Discord login failed — retrying");
      await client.destroy().catch(() => {});
      if (consecutiveFailures >= 6) {
        logger.error("Discord login failed 6 times — exiting so Render assigns a fresh container/IP");
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 60 * 1000);
    }
  }

  // Watchdog: if the Discord Gateway disconnects and stays unready for >2m,
  // exit so Render restarts the process cleanly instead of serving HTTP as a zombie.
  let unreadyTicks = 0;
  setInterval(() => {
    if (client.isReady() && client.ws.status !== 5) {
      unreadyTicks = 0;
      return;
    }
    unreadyTicks++;
    logger.warn({ unreadyTicks, ready: client.isReady(), wsStatus: client.ws.status }, "Discord gateway watchdog: client unready");
    if (unreadyTicks >= 3) {
      logger.error("Discord gateway watchdog: unready for 3 minutes — exiting for clean restart");
      process.exit(1);
    }
  }, 60_000).unref();
}
