import {
  type ChatInputCommandInteraction,
  type TextChannel,
  ChannelType,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
} from "discord.js";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@workspace/db";
import { users, trustLogs } from "@workspace/db";
import { setupGuild, invalidateSetupCache } from "../setup.js";
import { upsertUser, getUserByDiscordId, tryCompleteReferral } from "../db.js";
import { invalidateUser, invalidateClaim, invalidateTask } from "../cache.js";
import { makeEmbed, formatMoney, hasAdminRole, hasModRole } from "../util.js";
import { COLORS, CHANNELS } from "../constants.js";
import { logger } from "../../lib/logger.js";
import { logSubmissionEvent } from "../../lib/sheetsLogger.js";
import { checkSubmissionNow } from "../redditLivenessChecker.js";
import { runWeeklyPayouts } from "./weeklyPayouts.js";
import { notifyReferralCompletion } from "./referral.js";

export async function handleSetupCommand(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });

  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can run `/setup`.")] });
  }

  invalidateSetupCache(guild.id);
  const setup = await setupGuild(guild);

  await interaction.editReply({
    embeds: [
      makeEmbed(COLORS.SUCCESS)
        .setTitle("✅ Server Setup Complete")
        .setDescription("All roles, categories, and channels have been created/verified.")
        .addFields(
          {
            name: "Roles",
            value: [setup.adminRole, setup.modRole, setup.verifiedRole, setup.unverifiedRole].filter(Boolean).map((r) => r.toString()).join("\n"),
          },
          {
            name: "📣 Community Channels",
            value: [
              setup.announcementsChannel,
              setup.startHereChannel,
              setup.guideChannel,
              setup.generalChannel,
              setup.karmaTipsChannel,
              setup.vipChatChannel,
              setup.referralEventsChannel,
            ].filter(Boolean).map((c) => c!.toString()).join("\n"),
          },
          {
            name: "💼 Earn Channels",
            value: [
              setup.tasksChannel,
              setup.leaderboardChannel,
              setup.verificationLogChannel,
              setup.taskLogsChannel,
              setup.withdrawalLogChannel,
            ].map((c) => c.toString()).join("\n"),
          },
        ),
    ],
  });
}

export async function handleAddMod(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can add Mods.")] });
  }
  const target = interaction.options.getUser("user", true);
  const member = await guild.members.fetch(target.id);
  const { modRole } = await setupGuild(guild);

  await member.roles.add(modRole);
  await upsertUser(target.id, target.username);
  await db.update(users).set({ isMod: true }).where(eq(users.discordId, target.id));
  invalidateUser(target.id);

  await interaction.editReply({
    embeds: [makeEmbed(COLORS.SUCCESS).setDescription(`✅ <@${target.id}> is now a Mod.`)]
  });
}

export async function handleRemoveMod(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can remove Mods.")] });
  }
  const target = interaction.options.getUser("user", true);
  const member = await guild.members.fetch(target.id);
  const { modRole } = await setupGuild(guild);

  await member.roles.remove(modRole);
  await db.update(users).set({ isMod: false }).where(eq(users.discordId, target.id));
  invalidateUser(target.id);

  await interaction.editReply({
    embeds: [makeEmbed(COLORS.SUCCESS).setDescription(`✅ Removed Mod role from <@${target.id}>.`)],
  });
}

export async function handleAddAdmin(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can add Admins.")] });
  }
  const target = interaction.options.getUser("user", true);
  const member = await guild.members.fetch(target.id);
  const { adminRole } = await setupGuild(guild);

  await member.roles.add(adminRole);
  await upsertUser(target.id, target.username);
  await db.update(users).set({ isAdmin: true }).where(eq(users.discordId, target.id));
  invalidateUser(target.id);

  await interaction.editReply({
    embeds: [makeEmbed(COLORS.SUCCESS).setDescription(`✅ <@${target.id}> is now an Admin.`)],
  });
}

export async function handleFlagUser(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins and Mods can flag users.")] });
  }
  const target = interaction.options.getUser("user", true);
  const reason = interaction.options.getString("reason") ?? "No reason provided";

  await db.execute(
    sql`UPDATE users SET flagged = true, trust_score = GREATEST(0, trust_score - 10) WHERE discord_id = ${target.id}`
  );
  invalidateUser(target.id);

  const user = await getUserByDiscordId(target.id);
  if (user) {
    await db.insert(trustLogs).values({
      userId: user.id,
      discordId: target.id,
      delta: -10,
      reason: `manually flagged by admin: ${reason}`,
    }).catch(() => {});
  }

  try {
    const guild = interaction.guild!;
    const member = await guild.members.fetch(target.id);
    await member.send({
      embeds: [
        makeEmbed(COLORS.DANGER)
          .setTitle("🚩 Account Flagged")
          .setDescription(`Your account on **${guild.name}** has been flagged.\n\n**Reason:** ${reason}\n\nContact an admin if you believe this is an error.`),
      ],
    });
  } catch {
    logger.warn({ discordId: target.id }, "Could not DM flagged user");
  }

  await interaction.editReply({
    embeds: [makeEmbed(COLORS.WARNING).setDescription(`🚩 <@${target.id}> has been flagged.`)],
  });
}

export async function handleUnflagUser(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins and Mods can unflag users.")] });
  }
  const target = interaction.options.getUser("user", true);

  await db.update(users).set({ flagged: false }).where(eq(users.discordId, target.id));
  invalidateUser(target.id);

  await interaction.editReply({
    embeds: [makeEmbed(COLORS.SUCCESS).setDescription(`✅ <@${target.id}>'s flag has been cleared.`)],
  });
}

export async function handleDisableClaim(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins and Mods can disable task claims.")] });
  }

  const target = interaction.options.getUser("user", true);
  const reason = interaction.options.getString("reason")?.trim() || "No reason provided";

  await upsertUser(target.id, target.username);
  await db.execute(
    sql`UPDATE users SET claims_blocked = true, claim_blocked_reason = ${reason} WHERE discord_id = ${target.id}`
  );
  invalidateUser(target.id);

  // Check active claims count for admin visibility
  const activeClaims = await db.execute<{ count: string }>(
    sql`SELECT COUNT(*)::text as count FROM claims WHERE discord_id = ${target.id} AND status = 'claimed' AND (expires_at IS NULL OR expires_at > NOW())`
  );
  const activeCount = parseInt(activeClaims.rows[0]?.count ?? "0");

  try {
    const member = await guild.members.fetch(target.id);
    await member.send({
      embeds: [
        makeEmbed(COLORS.DANGER)
          .setTitle("🚫 Task Claiming Disabled")
          .setDescription(
            `Your ability to claim tasks on **${guild.name}** has been disabled by staff.\n\n` +
            `**Reason:** ${reason}\n\n` +
            `*If you believe this is a mistake or have questions, please reach out to staff in your ticket.*`
          ),
      ],
    });
  } catch {
    logger.warn({ discordId: target.id }, "Could not DM claim-disabled user");
  }

  await interaction.editReply({
    embeds: [
      makeEmbed(COLORS.WARNING)
        .setTitle("🚫 Task Claiming Disabled")
        .setDescription(
          `Task claiming has been disabled for <@${target.id}> (\`${target.username}\`).\n\n` +
          `• **Reason:** ${reason}\n` +
          `• **Active Claims Remaining:** ${activeCount}\n\n` +
          `*To re-enable task claims later, run \`/enableclaim user:@${target.username}\`.*`
        ),
    ],
  });
}

export async function handleEnableClaim(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins and Mods can re-enable task claims.")] });
  }

  const target = interaction.options.getUser("user", true);

  await upsertUser(target.id, target.username);
  await db.execute(
    sql`UPDATE users SET claims_blocked = false, claim_blocked_reason = NULL WHERE discord_id = ${target.id}`
  );
  invalidateUser(target.id);

  try {
    const member = await guild.members.fetch(target.id);
    await member.send({
      embeds: [
        makeEmbed(COLORS.SUCCESS)
          .setTitle("✅ Task Claiming Re-enabled")
          .setDescription(
            `Your ability to claim tasks on **${guild.name}** has been restored.\n\n` +
            `You can now claim tasks from new drops again!`
          ),
      ],
    });
  } catch {
    logger.warn({ discordId: target.id }, "Could not DM claim-enabled user");
  }

  await interaction.editReply({
    embeds: [
      makeEmbed(COLORS.SUCCESS)
        .setTitle("✅ Task Claiming Re-enabled")
        .setDescription(`Task claiming has been re-enabled for <@${target.id}> (\`${target.username}\`).`),
    ],
  });
}

/**
 * Shared balance-adjustment logic used by both /addbalance, /removebalance,
 * and the dashboard's POST /admin/users/:id/adjust-balance endpoint. Pass a
 * positive `delta` to credit the user, negative to debit. Returns the new
 * balance and the user row.
 */
export async function adjustUserBalance(opts: {
  discordId: string;
  delta: number;
  reason: string;
  actor: string;
}): Promise<{
  newBalance: string;
  previousBalance: string;
  appliedDelta: number;
  requestedDelta: number;
  clamped: boolean;
  user: typeof users.$inferSelect;
} | null> {
  const { discordId, delta, reason, actor } = opts;

  const result = await db.execute<{
    id: number;
    new_balance: string;
    prev_balance: string;
  }>(
    sql`WITH prev AS (
          SELECT id, balance_available AS prev_balance
          FROM users
          WHERE discord_id = ${discordId}
          FOR UPDATE
        ),
        upd AS (
          UPDATE users u
          SET balance_available = GREATEST(0::numeric, u.balance_available + ${delta}::numeric)
          FROM prev
          WHERE u.id = prev.id
          RETURNING u.id, u.balance_available AS new_balance, prev.prev_balance
        )
        SELECT id, new_balance::text, prev_balance::text FROM upd`
  );
  if (result.rows.length === 0) return null;

  const row = result.rows[0]!;
  const prevNum = Number(row.prev_balance);
  const newNum = Number(row.new_balance);
  const appliedDelta = Number((newNum - prevNum).toFixed(2));
  const clamped = Math.abs(appliedDelta - delta) > 0.0001;

  const reasonStr = clamped
    ? `balance ${appliedDelta >= 0 ? "+" : ""}${appliedDelta} (requested ${delta >= 0 ? "+" : ""}${delta}, clamped at 0) by ${actor}: ${reason}`
    : `balance ${appliedDelta >= 0 ? "+" : ""}${appliedDelta} by ${actor}: ${reason}`;

  await db
    .insert(trustLogs)
    .values({
      userId: row.id,
      discordId,
      delta: 0,
      reason: reasonStr,
    })
    .catch(() => {});

  invalidateUser(discordId);

  const [user] = await db.select().from(users).where(eq(users.id, row.id)).limit(1);
  return {
    newBalance: row.new_balance,
    previousBalance: row.prev_balance,
    appliedDelta,
    requestedDelta: delta,
    clamped,
    user: user!,
  };
}

export async function handleAddBalance(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can add balance.")] });
  }
  const target = interaction.options.getUser("user", true);
  const amount = interaction.options.getNumber("amount", true);
  const reason = interaction.options.getString("reason") ?? "No reason provided";

  if (amount <= 0) {
    await interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Amount must be greater than 0.")],
    });
    return;
  }

  await upsertUser(target.id, target.username);
  const result = await adjustUserBalance({
    discordId: target.id,
    delta: amount,
    reason,
    actor: interaction.user.username,
  });

  if (!result) {
    await interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ User not found.")],
    });
    return;
  }

  // Best-effort DM
  try {
    const dmEmbed = makeEmbed(COLORS.SUCCESS)
      .setTitle("💰 Balance Credited")
      .setDescription(
        `An admin added **${formatMoney(amount)}** to your available balance.\n\n**Reason:** ${reason}\n\n**New balance:** ${formatMoney(result.newBalance)}`,
      );
    const member = await interaction.guild!.members.fetch(target.id);
    await member.send({ embeds: [dmEmbed] });
  } catch {
    logger.warn({ discordId: target.id }, "Could not DM credited user");
  }

  await interaction.editReply({
    embeds: [
      makeEmbed(COLORS.SUCCESS)
        .setTitle("✅ Balance Added")
        .setDescription(
          `Added **${formatMoney(amount)}** to <@${target.id}>'s available balance.\n\n**Reason:** ${reason}\n**New balance:** ${formatMoney(result.newBalance)}`,
        ),
    ],
  });
}

export async function handleRemoveBalance(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can remove balance.")] });
  }
  const target = interaction.options.getUser("user", true);
  const amount = interaction.options.getNumber("amount", true);
  const reason = interaction.options.getString("reason") ?? "No reason provided";

  if (amount <= 0) {
    await interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Amount must be greater than 0.")],
    });
    return;
  }

  await upsertUser(target.id, target.username);
  const result = await adjustUserBalance({
    discordId: target.id,
    delta: -amount,
    reason,
    actor: interaction.user.username,
  });

  if (!result) {
    await interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ User not found.")],
    });
    return;
  }

  const actualRemoved = Math.abs(result.appliedDelta);
  const clampNote = result.clamped
    ? `\n\n_Note: requested ${formatMoney(amount)} but user only had ${formatMoney(result.previousBalance)}; balance clamped to 0._`
    : "";

  // Best-effort DM
  try {
    const dmEmbed = makeEmbed(COLORS.WARNING)
      .setTitle("⚠️ Balance Adjusted")
      .setDescription(
        `An admin removed **${formatMoney(actualRemoved)}** from your available balance.\n\n**Reason:** ${reason}\n\n**New balance:** ${formatMoney(result.newBalance)}`,
      );
    const member = await interaction.guild!.members.fetch(target.id);
    await member.send({ embeds: [dmEmbed] });
  } catch {
    logger.warn({ discordId: target.id }, "Could not DM debited user");
  }

  await interaction.editReply({
    embeds: [
      makeEmbed(COLORS.SUCCESS)
        .setTitle("✅ Balance Removed")
        .setDescription(
          `Removed **${formatMoney(actualRemoved)}** from <@${target.id}>'s available balance.\n\n**Reason:** ${reason}\n**New balance:** ${formatMoney(result.newBalance)}${clampNote}`,
        ),
    ],
  });
}

// ════════════════════════════════════════════════════════════════════════
// /notifywalletmigration — one-shot DM blast asking users with legacy
// crypto wallet entries (the pre-network string format) to re-run
// /setwallet. Self-healing: as users re-set, their entry becomes an
// object and they stop matching the migration query, so running this
// command twice on the same population just re-pings the stragglers.
//
// Binance Pay entries are skipped — they have no on-chain network concept.
// Posts to each user's workspace channel (same delivery vehicle as
// /sendstats) so the DM lands somewhere the bot can definitely reach.
// ════════════════════════════════════════════════════════════════════════

interface WalletMigrationTarget {
  id: number;
  discord_id: string;
  workspace_channel_id: string;
  legacy_coins: string[];
}

export async function handleNotifyWalletMigration(interaction: ChatInputCommandInteraction) {
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.reply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can use this command.")], flags: 64 });
  }

  await interaction.deferReply({ flags: 64 });

  // Pull every verified user with a non-empty wallet bag. We filter the
  // legacy-string check in JS because each entry's shape varies.
  let candidates: Array<{ id: number; discord_id: string; workspace_channel_id: string | null; crypto_wallets: unknown }>;
  try {
    const r = await pool.query<{ id: number; discord_id: string; workspace_channel_id: string | null; crypto_wallets: unknown }>(
      `SELECT id, discord_id, workspace_channel_id, crypto_wallets
         FROM users
        WHERE verified = true
          AND crypto_wallets IS NOT NULL
          AND crypto_wallets::text <> '{}'
        ORDER BY id ASC`
    );
    candidates = r.rows;
  } catch (err) {
    logger.error({ err }, "notifywalletmigration: failed to load users");
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Failed to load users from the database.")],
    });
  }

  // A user needs the DM if ANY non-Binance entry is still a bare string
  // (legacy format, no network attached). Binance has no on-chain network
  // so we skip it. Empty / malformed entries are silently ignored.
  const targets: WalletMigrationTarget[] = [];
  for (const u of candidates) {
    if (!u.workspace_channel_id) continue;
    const wallets = (u.crypto_wallets ?? {}) as Record<string, unknown>;
    const legacyCoins: string[] = [];
    for (const [coin, val] of Object.entries(wallets)) {
      if (coin === "BINANCE") continue;
      if (typeof val === "string" && val.trim().length > 0) {
        legacyCoins.push(coin);
      }
    }
    if (legacyCoins.length > 0) {
      targets.push({
        id: u.id,
        discord_id: u.discord_id,
        workspace_channel_id: u.workspace_channel_id,
        legacy_coins: legacyCoins,
      });
    }
  }

  const total = targets.length;
  if (total === 0) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.SUCCESS).setDescription(
        "✅ All verified users with crypto wallets are already on the new format — nothing to do."
      )],
    });
  }

  await interaction.editReply({
    embeds: [makeEmbed(COLORS.PRIMARY).setDescription(
      `📨 Notifying **${total}** user${total === 1 ? "" : "s"} with legacy crypto wallets…`
    )],
  });

  let sent = 0;
  let failed = 0;
  // Sequential with a small delay — this is a one-shot migration ping,
  // not a high-frequency operation, so we keep things simple and well
  // below any Discord rate limits.
  for (const t of targets) {
    try {
      let channel: TextChannel | null = null;
      try {
        const fetched = await guild.channels.fetch(t.workspace_channel_id);
        if (fetched && fetched.type === ChannelType.GuildText) channel = fetched as TextChannel;
      } catch { /* deleted */ }

      if (!channel) {
        failed++;
        continue;
      }

      const coinList = t.legacy_coins.map((c) => `**${c}**`).join(", ");
      const embed = makeEmbed(COLORS.WARNING)
        .setTitle("⚠️ Please re-save your crypto wallet")
        .setDescription(
          `Hey <@${t.discord_id}> — we just upgraded \`/setwallet\` so the bot can record **which chain** your crypto address is on. ` +
          `Sending crypto to the wrong chain = **permanently lost funds**, so we'd rather ask once than risk a wrong-network payout.\n\n` +
          `Your saved wallet${t.legacy_coins.length === 1 ? "" : "s"} for ${coinList} need to be re-saved with the new network option.\n\n` +
          `**What to do (takes 30 seconds):**\n` +
          `Run \`/setwallet\` again for each of: ${coinList}\n` +
          `• **USDT** → pick TRC20 / ERC20 / BEP20 / Solana / Polygon\n` +
          `• **ETH** → pick ERC20 / Arbitrum / Optimism / Base / Polygon (default: ERC20)\n` +
          `• **BTC** → pick Bitcoin or Lightning (default: Bitcoin)\n\n` +
          `Not sure which network? Open your wallet/exchange's **Deposit** screen — the network it shows you there is the one to pick.`
        );

      await channel.send({ content: `<@${t.discord_id}>`, embeds: [embed] });
      sent++;
    } catch (err) {
      failed++;
      logger.warn({ err, userId: t.id }, "notifywalletmigration: per-user post failed");
    }
    await new Promise((res) => setTimeout(res, 400));
  }

  await interaction.editReply({
    embeds: [
      makeEmbed(COLORS.SUCCESS)
        .setTitle("📊 Wallet migration notices sent")
        .addFields(
          { name: "✅ Sent", value: String(sent), inline: true },
          { name: "❌ Failed", value: String(failed), inline: true },
          { name: "Total", value: String(total), inline: true },
        )
        .setFooter({ text: "Re-run anytime — users who've already re-saved are skipped automatically." }),
    ],
  });

  logger.info({ sent, failed, total, sender: interaction.user.id }, "notifywalletmigration completed");
}

export async function handleReopenSlot(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });

  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild) && !hasAdminRole(actingMember, guild)) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Mods and Admins can use `/reopenslot`.")],
    });
  }

  const submissionId = interaction.options.getInteger("submission_id", true);
  const reason = interaction.options.getString("reason")?.trim() || "Admin decision";
  const adminTag = interaction.user.tag;

  const rows = await db.execute<{
    id: string;
    discord_id: string;
    task_id: string;
    task_title: string;
    task_status: string;
    slots_filled: string;
    max_slots: string;
    campaign_id: string | null;
    channel_message_id: string | null;
    review_status: string;
    reward: string;
    user_id: string | null;
  }>(
    sql`SELECT
          s.id::text              AS id,
          s.discord_id            AS discord_id,
          s.task_id::text         AS task_id,
          s.reward::text          AS reward,
          s.review_status         AS review_status,
          s.user_id::text         AS user_id,
          t.title                 AS task_title,
          t.status                AS task_status,
          t.slots_filled::text    AS slots_filled,
          t.max_slots::text       AS max_slots,
          t.campaign_id::text     AS campaign_id,
          t.channel_message_id    AS channel_message_id
        FROM submissions s
        JOIN tasks t ON t.id = s.task_id
        WHERE s.id = ${submissionId}
        LIMIT 1`
  );

  const row = rows.rows[0];
  if (!row) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ Submission #${submissionId} not found.`)],
    });
  }

  if (row.review_status !== "rejected" && row.review_status !== "flagged") {
    return interaction.editReply({
      embeds: [
        makeEmbed(COLORS.WARNING).setDescription(
          `⚠️ Submission #${submissionId} is currently **${row.review_status}** — only rejected or flagged submissions can have their slot reopened.`
        ),
      ],
    });
  }

  const slotsFilled = parseInt(row.slots_filled);
  const maxSlots = parseInt(row.max_slots);
  const taskId = parseInt(row.task_id);

  if (slotsFilled <= 0) {
    return interaction.editReply({
      embeds: [
        makeEmbed(COLORS.WARNING).setDescription(
          `⚠️ Task #${taskId} already has 0 slots filled — nothing to reopen.`
        ),
      ],
    });
  }

  // Atomically decrement slots_filled — safe because we verified > 0 above
  // and GREATEST(0, ...) prevents underflow if another admin races us.
  await db.execute(
    sql`UPDATE tasks
        SET slots_filled = GREATEST(0, slots_filled - 1)
        WHERE id = ${taskId}`
  );

  // Audit trail — delta 0 records the event without affecting the user's
  // trust score. Related to submission for full traceability.
  await db.execute(
    sql`INSERT INTO trust_logs (discord_id, delta, reason, related_submission_id, created_at)
        VALUES (${row.discord_id}, 0,
                ${`Slot manually reopened by ${adminTag} — submission #${submissionId}. Reason: ${reason}`},
                ${submissionId}, now())`
  ).catch(() => {});

  invalidateUser(row.discord_id);

  // Refresh the public #tasks card so the freed slot is immediately visible.
  try {
    const { getPrimaryGuild } = await import("../discord-client.js");
    const { setupGuild: _setupGuild } = await import("../setup.js");
    const { buildPublicTaskEmbed, buildPublicButtons, buildCampaignProgressEmbed, refreshCampaignSummary } = await import("../task-creation.js");
    const { db: _db, tasks: _tasks } = await import("@workspace/db");
    const { eq: _eq } = await import("drizzle-orm");

    const g = getPrimaryGuild();
    if (g) {
      const [refreshed] = await _db.select().from(_tasks).where(_eq(_tasks.id, taskId)).limit(1);
      if (refreshed && refreshed.status === "open" && refreshed.channelMessageId) {
        const { tasksChannel } = await _setupGuild(g);
        const card = buildPublicTaskEmbed(refreshed);
        const prog = refreshed.campaignId
          ? await buildCampaignProgressEmbed(refreshed.campaignId)
          : null;
        const msg = await (tasksChannel as import("discord.js").TextChannel).messages
          .fetch(refreshed.channelMessageId)
          .catch(() => null);
        if (msg) {
          await msg.edit({
            embeds: prog ? [card, prog] : [card],
            components: [buildPublicButtons(refreshed.id, false)],
          }).catch(() => {});
        }
      }
      if (row.campaign_id) {
        const { refreshCampaignSummary: rcs } = await import("../task-creation.js");
        void rcs(parseInt(row.campaign_id));
      }
    }
  } catch (err) {
    logger.warn({ err, taskId }, "handleReopenSlot: task card refresh failed (non-fatal)");
  }

  // Best-effort DM to the worker so they know the slot is available again.
  try {
    const member = await guild.members.fetch(row.discord_id).catch(() => null);
    if (member) {
      const dmEmbed = makeEmbed(COLORS.WARNING)
        .setTitle("🔓 Task Slot Reopened by Admin")
        .setDescription(
          [
            `An admin has manually reopened the task slot held by your submission **#${submissionId}** for **${row.task_title}**.`,
            "",
            `The slot is now available for another earner to claim. Your submission remains rejected.`,
            "",
            `If you have questions, please contact staff.`,
          ].join("\n")
        );
      await member.send({ embeds: [dmEmbed] });
    }
  } catch {
    logger.debug({ discordId: row.discord_id }, "handleReopenSlot: could not DM worker");
  }

  const newSlotsFilled = Math.max(0, slotsFilled - 1);

  return interaction.editReply({
    embeds: [
      makeEmbed(COLORS.SUCCESS)
        .setTitle(`🔓 Slot Reopened — Task #${taskId}`)
        .setDescription(
          [
            `**${row.task_title}**`,
            "",
            `Submission **#${submissionId}** (was **${row.review_status}**) released its slot.`,
            `Slots: **${slotsFilled}/${maxSlots}** → **${newSlotsFilled}/${maxSlots}**`,
            "",
            `**Reason:** ${reason}`,
            `The task card in #tasks has been refreshed and the slot is now claimable.`,
          ].join("\n")
        )
        .addFields(
          { name: "Worker", value: `<@${row.discord_id}>`, inline: true },
          { name: "Submission", value: `#${submissionId}`, inline: true },
          { name: "Reward", value: formatMoney(parseFloat(row.reward)), inline: true },
        )
        .setFooter({ text: `Reopened by ${adminTag} • ${new Date().toUTCString()}` }),
    ],
  });
}

export async function handleApproveSubmission(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });

  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild) && !hasAdminRole(actingMember, guild)) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Mods and Admins can use `/approvesubmission`.")],
    });
  }

  const submissionId = interaction.options.getInteger("id", true);

  const rows = await db.execute<{
    id: string;
    task_id: string;
    task_title: string | null;
    user_id: string;
    discord_id: string;
    reward: string;
    live_status: string;
    review_status: string;
    review_reason: string | null;
    moved_to_available: number;
    claim_id: string | null;
  }>(
    sql`SELECT s.id::text            AS id,
               s.task_id::text       AS task_id,
               t.title               AS task_title,
               s.user_id::text       AS user_id,
               s.discord_id          AS discord_id,
               s.reward::text        AS reward,
               s.live_status         AS live_status,
               s.review_status       AS review_status,
               s.review_reason       AS review_reason,
               s.moved_to_available  AS moved_to_available,
               s.claim_id::text      AS claim_id
        FROM submissions s
        LEFT JOIN tasks t ON t.id = s.task_id
        WHERE s.id = ${submissionId}
        LIMIT 1`
  );

  const row = rows.rows[0];
  if (!row) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ Submission #${submissionId} not found.`)],
    });
  }

  if (row.review_status !== "rejected" && row.review_status !== "pending" && row.review_status !== "pending_hold") {
    return interaction.editReply({
      embeds: [
        makeEmbed(COLORS.WARNING).setDescription(
          `⚠️ Submission #${submissionId} is currently **${row.review_status}** — only pending or rejected submissions can be manually approved.`
        ),
      ],
    });
  }

  const reward = parseFloat(row.reward);

  // If already in pending / pending_hold, move balance_pending -> balance_available.
  // If previously rejected, reward was already deducted from balance_pending, so credit directly to balance_available.
  if (row.review_status === "rejected") {
    await db.execute(
      sql`UPDATE users
          SET balance_available = balance_available + ${reward}::numeric,
              total_earned      = total_earned      + ${reward}::numeric,
              trust_score       = LEAST(1000, trust_score + 0.05)
          WHERE discord_id = ${row.discord_id}`
    );
  } else {
    await db.execute(
      sql`UPDATE users
          SET balance_pending   = GREATEST(0, balance_pending - ${reward}::numeric),
              balance_available = balance_available + ${reward}::numeric,
              total_earned      = total_earned      + ${reward}::numeric,
              trust_score       = LEAST(1000, trust_score + 2)
          WHERE discord_id = ${row.discord_id}`
    );
  }

  const adminTag = interaction.user.tag;
  const reviewReason = `Manually approved by ${adminTag} — hold-end / liveness check override.`;

  await db.execute(
    sql`UPDATE submissions
        SET live_status         = 'live',
            review_status       = 'accepted',
            removal_reason      = NULL,
            review_reason       = ${reviewReason},
            moved_to_available  = 1,
            paid_at             = NOW()
        WHERE id = ${submissionId}`
  );

  if (row.claim_id) {
    await db.execute(
      sql`UPDATE claims SET status = 'accepted' WHERE id = ${parseInt(row.claim_id)}`
    ).catch(() => {});
  }

  // Log the correction to trust_logs for audit trail.
  await db.execute(
    sql`INSERT INTO trust_logs (discord_id, delta, reason, related_submission_id, created_at)
        VALUES (${row.discord_id}, 0,
                ${`Manual approval by ${adminTag}: +${formatMoney(reward)} credited, trust restored +0.05 (submission #${submissionId})`},
                ${submissionId}, now())`
  ).catch(() => {});

  invalidateUser(row.discord_id);

  // Update the workspace card so it turns green and accepted
  if (row.claim_id) {
    const claimIdStr = row.claim_id;
    (async () => {
      try {
        const cRow = await db.execute<{ workspace_message_id: string | null }>(
          sql`SELECT workspace_message_id FROM claims WHERE id = ${parseInt(claimIdStr)} LIMIT 1`
        );
        const wsMsgId = cRow.rows[0]?.workspace_message_id;
        const uRow = await db.execute<{ workspace_channel_id: string | null }>(
          sql`SELECT workspace_channel_id FROM users WHERE discord_id = ${row.discord_id} LIMIT 1`
        );
        const wsChanId = uRow.rows[0]?.workspace_channel_id;
        if (wsMsgId && wsChanId) {
          const ch = await guild.channels.fetch(wsChanId).catch(() => null);
          if (ch && "messages" in ch) {
            const original = await (ch as any).messages.fetch(wsMsgId).catch(() => null);
            if (original) {
              const acceptEmbed = makeEmbed(COLORS.SUCCESS)
                .setTitle(`✅ Task #${row.task_id} — Accepted`)
                .setDescription(
                  `Your submission for **${row.task_title ?? `Task #${row.task_id}`}** was manually approved!\n\n` +
                  `**${formatMoney(reward)}** credited to your available balance.`
                );
              await original.edit({ embeds: [acceptEmbed], components: [] }).catch(() => {});
            }
          }
        }
      } catch (err) {
        logger.warn({ err, subId: submissionId }, "handleApproveSubmission: could not update workspace card");
      }
    })();
  }

  // Best-effort DM to the user.
  try {
    const member = await guild.members.fetch(row.discord_id);
    const dmEmbed = makeEmbed(COLORS.SUCCESS)
      .setTitle("✅ Submission Approved — Reward Credited")
      .setDescription(
        [
          `Your submission **#${submissionId}** has been manually reviewed and approved.`,
          "",
          `**${formatMoney(reward)}** has been added to your available balance.`,
          "",
          "We apologise for the inconvenience — the automated liveness check made an error and it has since been corrected.",
        ].join("\n")
      );
    await member.send({ embeds: [dmEmbed] });
  } catch {
    logger.warn({ discordId: row.discord_id }, "handleApproveSubmission: could not DM user");
  }

  // Check and credit referral bonus if this is their first approved task
  try {
    const ref = await tryCompleteReferral(row.discord_id, parseInt(row.user_id));
    if (ref.completed) {
      await notifyReferralCompletion(guild, ref);
    }
  } catch (err) {
    logger.warn({ err, subId: submissionId }, "handleApproveSubmission: referral completion failed (non-fatal)");
  }

  return interaction.editReply({
    embeds: [
      makeEmbed(COLORS.SUCCESS)
        .setTitle(`✅ Submission #${submissionId} — Manually Approved`)
        .setDescription(
          [
            `**${formatMoney(reward)}** credited to <@${row.discord_id}>'s available balance.`,
            `Trust score restored (+0.05).`,
            `Previous status: **${row.live_status}** / **${row.review_status}**`,
            row.review_reason ? `Previous rejection reason: ${row.review_reason}` : null,
          ].filter(Boolean).join("\n")
        )
        .setFooter({ text: `Approved by ${adminTag} • ${new Date().toUTCString()}` }),
    ],
  });
}

export async function handleRejectSubmission(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });

  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild) && !hasAdminRole(actingMember, guild)) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Mods and Admins can use `/rejectsubmission`.")],
    });
  }

  const submissionIdOpt = interaction.options.getInteger("id");
  const taskIdOpt = interaction.options.getInteger("task_id");
  const targetUserOpt = interaction.options.getUser("user");
  const customReason = interaction.options.getString("reason")?.trim();

  if (!submissionIdOpt && !taskIdOpt) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Provide either `id` (Submission ID) or `task_id` (Task ID).")],
    });
  }

  type SubRow = {
    id: string;
    task_id: string;
    task_title: string | null;
    user_id: string;
    discord_id: string;
    reward: string;
    live_status: string;
    review_status: string;
    review_reason: string | null;
    moved_to_available: number;
    claim_id: string | null;
    log_message_id: string | null;
  };

  let row: SubRow | undefined;

  if (submissionIdOpt) {
    const rows = await db.execute<SubRow>(
      sql`SELECT s.id::text            AS id,
                 s.task_id::text       AS task_id,
                 t.title               AS task_title,
                 s.user_id::text       AS user_id,
                 s.discord_id          AS discord_id,
                 s.reward::text        AS reward,
                 s.live_status         AS live_status,
                 s.review_status       AS review_status,
                 s.review_reason       AS review_reason,
                 s.moved_to_available  AS moved_to_available,
                 s.claim_id::text      AS claim_id,
                 s.log_message_id      AS log_message_id
          FROM submissions s
          LEFT JOIN tasks t ON t.id = s.task_id
          WHERE s.id = ${submissionIdOpt}
          LIMIT 1`
    );
    row = rows.rows[0];
    if (!row) {
      return interaction.editReply({
        embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ Submission #${submissionIdOpt} not found.`)],
      });
    }
  } else if (taskIdOpt) {
    const rows = await db.execute<SubRow>(
      sql`SELECT s.id::text            AS id,
                 s.task_id::text       AS task_id,
                 t.title               AS task_title,
                 s.user_id::text       AS user_id,
                 s.discord_id          AS discord_id,
                 s.reward::text        AS reward,
                 s.live_status         AS live_status,
                 s.review_status       AS review_status,
                 s.review_reason       AS review_reason,
                 s.moved_to_available  AS moved_to_available,
                 s.claim_id::text      AS claim_id,
                 s.log_message_id      AS log_message_id
          FROM submissions s
          LEFT JOIN tasks t ON t.id = s.task_id
          WHERE s.task_id = ${taskIdOpt}
            ${targetUserOpt ? sql`AND s.discord_id = ${targetUserOpt.id}` : sql``}
          ORDER BY s.id DESC`
    );
    if (rows.rows.length === 0) {
      return interaction.editReply({
        embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ No submission found for Task #${taskIdOpt}${targetUserOpt ? ` by <@${targetUserOpt.id}>` : ""}.`)],
      });
    }
    const activeRows = rows.rows.filter((r) => r.review_status !== "rejected" && r.review_status !== "flagged");
    if (activeRows.length === 0) {
      return interaction.editReply({
        embeds: [makeEmbed(COLORS.WARNING).setDescription(`⚠️ All submissions for Task #${taskIdOpt} are already rejected/flagged.`)],
      });
    }
    if (activeRows.length > 1) {
      const list = activeRows.map((r) => `• **Submission #${r.id}** — <@${r.discord_id}> (\`${r.review_status}\`)`).join("\n");
      return interaction.editReply({
        embeds: [
          makeEmbed(COLORS.WARNING).setDescription(
            `⚠️ Task #${taskIdOpt} has **${activeRows.length}** non-rejected submissions. Specify \`id:\` or \`user:\`:\n\n${list}`
          ),
        ],
      });
    }
    row = activeRows[0];
  }

  if (!row) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Submission not found.")],
    });
  }
  const submissionId = parseInt(row.id);

  if (row.review_status === "rejected" || row.review_status === "flagged") {
    return interaction.editReply({
      embeds: [
        makeEmbed(COLORS.WARNING).setDescription(
          `⚠️ Submission #${submissionId} is already **${row.review_status}**.`
        ),
      ],
    });
  }

  const reward = parseFloat(row.reward);
  const wasCredited = row.review_status === "accepted" || Number(row.moved_to_available) === 1;
  const adminTag = interaction.user.tag;
  const reasonText = customReason || `Rejected by ${adminTag} (manual override)`;

  if (wasCredited) {
    await db.execute(
      sql`UPDATE users
          SET balance_available = GREATEST(0, balance_available - ${reward}::numeric),
              total_earned      = GREATEST(0, total_earned      - ${reward}::numeric),
              trust_score       = GREATEST(0, trust_score       - 3)
          WHERE discord_id = ${row.discord_id}`
    );
  } else {
    await db.execute(
      sql`UPDATE users
          SET trust_score = GREATEST(0, trust_score - 3)
          WHERE discord_id = ${row.discord_id}`
    );
  }

  await db.execute(
    sql`UPDATE submissions
        SET review_status       = 'rejected',
            reviewer_discord_id = ${interaction.user.id},
            review_reason       = ${reasonText},
            reviewed_at         = NOW()
        WHERE id = ${submissionId}`
  );

  if (row.claim_id) {
    const cId = parseInt(row.claim_id);
    await db.execute(sql`UPDATE claims SET status = 'rejected' WHERE id = ${cId}`).catch(() => {});
    invalidateClaim(cId);
  }
  invalidateTask(parseInt(row.task_id));
  invalidateUser(row.discord_id);

  await db.execute(
    sql`INSERT INTO trust_logs (discord_id, delta, reason, related_submission_id, created_at)
        VALUES (${row.discord_id}, -3,
                ${`Manual rejection by ${adminTag}: ${wasCredited ? `-${formatMoney(reward)} deducted, ` : ""}trust -3 (submission #${submissionId}) — ${reasonText}`},
                ${submissionId}, now())`
  ).catch(() => {});

  logSubmissionEvent(submissionId, "rejected");

  // Update workspace claim card if present
  if (row.claim_id) {
    const claimIdStr = row.claim_id;
    (async () => {
      try {
        const cRow = await db.execute<{ workspace_message_id: string | null }>(
          sql`SELECT workspace_message_id FROM claims WHERE id = ${parseInt(claimIdStr)} LIMIT 1`
        );
        const wsMsgId = cRow.rows[0]?.workspace_message_id;
        const uRow = await db.execute<{ workspace_channel_id: string | null }>(
          sql`SELECT workspace_channel_id FROM users WHERE discord_id = ${row.discord_id} LIMIT 1`
        );
        const wsChanId = uRow.rows[0]?.workspace_channel_id;
        if (wsMsgId && wsChanId) {
          const ch = await guild.channels.fetch(wsChanId).catch(() => null);
          if (ch && "messages" in ch) {
            const original = await (ch as any).messages.fetch(wsMsgId).catch(() => null);
            if (original) {
              const rejectEmbed = makeEmbed(COLORS.DANGER)
                .setTitle(`❌ Task #${row.task_id} — Rejected`)
                .setDescription(
                  `Your submission **#${submissionId}** for **${row.task_title ?? `Task #${row.task_id}`}** was rejected.\n\n` +
                  `**Reason:** ${reasonText}` +
                  (wasCredited ? `\n**Adjustment:** -${formatMoney(reward)} deducted from available balance.` : "")
                );
              await original.edit({ embeds: [rejectEmbed], components: [] }).catch(() => {});
            }
          }
        }
      } catch (err) {
        logger.warn({ err, subId: submissionId }, "handleRejectSubmission: could not update workspace card");
      }
    })();
  }

  // Log to #task-logs
  try {
    const { taskLogsChannel } = await setupGuild(guild);
    await (taskLogsChannel as TextChannel).send({
      embeds: [
        makeEmbed(COLORS.DANGER)
          .setTitle(`❌ Submission #${submissionId} — Rejected (Staff Override)`)
          .addFields(
            { name: "Worker", value: `<@${row.discord_id}>`, inline: true },
            { name: "Task", value: `#${row.task_id}${row.task_title ? ` — ${row.task_title}` : ""}`, inline: true },
            { name: "Previous Status", value: row.review_status, inline: true },
            { name: "Balance Deducted", value: wasCredited ? formatMoney(reward) : "$0.00 (not yet credited)", inline: true },
            { name: "Reason", value: reasonText, inline: false },
          )
          .setFooter({ text: `Rejected by ${adminTag}` })
          .setTimestamp(),
      ],
    }).catch(() => {});
  } catch { /* non-fatal */ }

  // Best-effort DM to the user
  try {
    const member = await guild.members.fetch(row.discord_id);
    await member.send({
      embeds: [
        makeEmbed(COLORS.DANGER)
          .setTitle(`❌ Submission #${submissionId} Rejected`)
          .setDescription(
            [
              `Your submission **#${submissionId}** for **${row.task_title ?? `Task #${row.task_id}`}** was rejected by staff.`,
              "",
              `**Reason:** ${reasonText}`,
              wasCredited ? `**Balance Adjustment:** -${formatMoney(reward)} deducted from your available balance.` : null,
            ].filter(Boolean).join("\n")
          ),
      ],
    });
  } catch {
    logger.warn({ discordId: row.discord_id }, "handleRejectSubmission: could not DM user");
  }

  return interaction.editReply({
    embeds: [
      makeEmbed(COLORS.SUCCESS)
        .setTitle(`❌ Submission #${submissionId} — Rejected`)
        .setDescription(
          [
            `Rejected <@${row.discord_id}>'s submission **#${submissionId}**.`,
            `Previous status: **${row.review_status}**`,
            wasCredited
              ? `Deducted **${formatMoney(reward)}** from available balance & total earned (clamped at $0.00 if already withdrawn).`
              : `No balance deduction needed (reward had not been credited yet).`,
            `Trust score: **-3**.`,
            `**Reason:** ${reasonText}`,
          ].join("\n")
        )
        .setFooter({ text: `Rejected by ${adminTag} • ${new Date().toUTCString()}` }),
    ],
  });
}

export async function handleCheckSubmission(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });

  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild) && !hasAdminRole(actingMember, guild)) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Mods and Admins can use `/checksubmission`.")],
    });
  }

  const submissionId = interaction.options.getInteger("id", true);

  // Show a "checking…" state immediately while the Reddit fetch runs.
  await interaction.editReply({
    embeds: [
      makeEmbed(COLORS.WARNING)
        .setTitle("🔍 Checking submission…")
        .setDescription(`Fetching Reddit liveness for submission **#${submissionId}**. This takes a few seconds.`),
    ],
  });

  let result;
  try {
    result = await checkSubmissionNow(submissionId);
  } catch (err) {
    logger.error({ err, submissionId }, "handleCheckSubmission: checkSubmissionNow threw");
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ Unexpected error while checking submission #${submissionId}.`)],
    });
  }

  // ── Error cases ────────────────────────────────────────────────────────────
  if (result.errorMessage) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ ${result.errorMessage}`)],
    });
  }

  // ── Build result embed ─────────────────────────────────────────────────────

  // newStatus is null when recheckRedditLiveness returned "unknown" (network
  // error, blocked proxy, comment_missing treated as inconclusive, etc.).
  // In that case we must NOT fall back to previousStatus and show "Live" —
  // we should clearly communicate that the check was inconclusive.
  if (result.newStatus === null) {
    const embed = makeEmbed(COLORS.WARNING)
      .setTitle(`❔ Submission #${submissionId} — Inconclusive`)
      .setDescription(
        [
          `Last known status: **${result.previousStatus ?? "unknown"}**`,
          result.reason ? `Reason: ${result.reason}` : null,
          "",
          "Reddit was unreachable or returned an inconclusive result. " +
          "Try again in a few minutes, or check the proof link manually.",
        ].filter((l) => l !== null).join("\n")
      );

    if (result.proofLink) {
      embed.addFields({ name: "Proof", value: `[Open Reddit post](${result.proofLink})`, inline: false });
    }
    embed.setFooter({ text: `Checked by ${interaction.user.tag} • ${new Date().toUTCString()}` });
    return interaction.editReply({ embeds: [embed] });
  }

  const statusEmoji: Record<string, string> = {
    live: "✅", removed: "🛡️", deleted: "🗑️",
  };
  const statusColor: Record<string, number> = {
    live: COLORS.SUCCESS, removed: COLORS.DANGER, deleted: COLORS.DANGER,
  };

  const currentStatus = result.newStatus;
  const color = statusColor[currentStatus] ?? COLORS.WARNING;
  const emoji = statusEmoji[currentStatus] ?? "❔";

  const lines: string[] = [];

  if (result.statusChanged) {
    lines.push(`Status changed: **${result.previousStatus}** → **${currentStatus}**`);
  } else {
    lines.push(`Status unchanged: **${currentStatus}**`);
  }

  if (result.reason) lines.push(`Reason: ${result.reason}`);

  if (result.reversalTriggered) {
    lines.push(
      "",
      "⏳ **Reversal in progress** — running 45-second confirmation check.",
      "If confirmed removed, the payout will be clawed back, the submission marked **Rejected**, and a notice posted to task-logs."
    );
  } else if (result.clawbackTriggered) {
    lines.push(
      "",
      "💸 **Clawback executed** — the reward has been deducted from the user's available balance.",
      "Submission marked **Rejected**."
    );
  } else if (result.autoRejected) {
    lines.push(
      "",
      "🚫 **Submission auto-rejected** — marked as Rejected. No funds were at stake."
    );
  } else if (
    (currentStatus === "removed" || currentStatus === "deleted") &&
    !result.isReversible
  ) {
    lines.push("", "ℹ️ Submission already reversed or rejected — no further financial action taken.");
  }

  const embed = makeEmbed(color)
    .setTitle(`${emoji} Submission #${submissionId} — ${currentStatus.charAt(0).toUpperCase() + currentStatus.slice(1)}`)
    .setDescription(lines.join("\n"));

  if (result.proofLink) {
    embed.addFields({ name: "Proof", value: `[Open Reddit post](${result.proofLink})`, inline: false });
  }

  embed.setFooter({ text: `Checked by ${interaction.user.tag} • ${new Date().toUTCString()}` });

  return interaction.editReply({ embeds: [embed] });
}

export async function handleProcessHolds(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can use `/processholds`.")],
    });
  }

  try {
    const { runPendingProcessorNow } = await import("../pendingProcessor.js");
    const { runPendingSlowSweepNow } = await import("../pendingReviewSweeper.js");

    const processorResult = await runPendingProcessorNow(interaction.client, true);
    // Use slow sweep (5 items, polite delay) instead of bursting 100 items to protect Reddit rate limit quota (100 req / 10 min)
    const sweeperResult = await runPendingSlowSweepNow(false);

    const lines = [
      `**Hold Releases (Pending Processor):**`,
      `• Processed to Available: ${processorResult.acceptedProcessed}`,
      `• Re-checked Reddit Liveness: ${processorResult.holdProcessed}`,
      ``,
      `**24h Sweeper (Pending Review):**`,
      `• Backlog Decided: ${sweeperResult.decided}`,
      `• Remaining in Backlog: ${sweeperResult.remainingCount}`,
    ];

    await interaction.editReply({
      embeds: [
        makeEmbed(COLORS.SUCCESS)
          .setTitle("🧹 Background Processors Triggered")
          .setDescription(lines.join("\n")),
      ],
    });
  } catch (err) {
    logger.error({ err }, "handleProcessHolds failed");
    await interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ Failed to run processors: ${String(err)}`)],
    });
  }
}

export async function handleEarlyPayout(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can use `/earlypayout`.")],
    });
  }

  try {
    const { auditAndApproveBatchEarly } = await import("../earlyBatchPayout.js");
    const result = await auditAndApproveBatchEarly();

    const { withdrawalLogChannel } = await setupGuild(guild);

    const lines = [
      `**Batch Audit & Approval Complete:**`,
      `• **Total Checked:** ${result.totalChecked}`,
      `• **Newly Approved (Live):** ${result.liveApprovedCount}`,
      `• **Previously Accepted:** ${result.alreadyAcceptedCount}`,
      `• **Not Live / Filtered:** ${result.notLiveCount}`,
      `• **Total Amount Ready for Payout:** $${result.totalPayoutAmount.toFixed(2)}`,
      ``,
      `Full breakdown and payment wallet list posted to <#${withdrawalLogChannel.id}>.`,
    ];

    await interaction.editReply({
      embeds: [
        makeEmbed(COLORS.SUCCESS)
          .setTitle("✅ Early Payout Approved")
          .setDescription(lines.join("\n")),
      ],
    });
  } catch (err) {
    logger.error({ err }, "handleEarlyPayout failed");
    await interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ Failed: ${String(err)}`)],
    });
  }
}

export async function handleForcePayout(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can force a bulk payout.")] });
  }

  const { withdrawalLogChannel } = await setupGuild(guild);
  
  await interaction.editReply({
    embeds: [makeEmbed(COLORS.SUCCESS).setDescription("⏳ Processing forced bulk payout...")],
  });

  const { processed, totalAmount, skipped } = await runWeeklyPayouts(guild, true);

  await withdrawalLogChannel.send({
    embeds: [
      makeEmbed(COLORS.ACCENT)
        .setTitle("⚠️ Manual Bulk Payout Triggered")
        .setDescription(`Admin <@${interaction.user.id}> manually triggered a forced bulk payout.`)
    ]
  });

  await interaction.editReply({
    embeds: [
      makeEmbed(COLORS.SUCCESS)
        .setTitle("✅ Bulk Payout Complete")
        .addFields(
          { name: "Users Processed", value: String(processed), inline: true },
          { name: "Total Owed", value: formatMoney(totalAmount), inline: true },
          { name: "Skipped (No Wallet)", value: String(skipped), inline: true }
        )
    ]
  });
}

export async function handleRequeueCommand(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasAdminRole(actingMember, guild)) {
    return interaction.editReply({ embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Admins can run this command.")] });
  }

  const res = await db.execute(sql`
    UPDATE submissions
    SET review_status = 'pending_hold',
        last_checked_at = NOW(),
        review_reason = NULL,
        available_at = COALESCE(available_at, NOW() + INTERVAL '7 days')
    WHERE review_status = 'pending'
    AND (
      review_reason ILIKE '%hold-end liveness check%'
      OR review_reason ILIKE '%hold-end check inconclusive%'
      OR review_reason ILIKE '%Post is in r/%'
      OR review_reason ILIKE '%Reddit API unreachable%'
    )
    RETURNING id
  `);
  
  // Drizzle with postgres.js returns an array of returned rows directly
  const count = Array.isArray(res) ? res.length : ((res as any).rowCount || 0);

  if (count === 0) {
    await interaction.editReply({
      content: "✅ No inconclusive hold-end submissions found — queue is clean"
    });
  } else {
    await interaction.editReply({
      content: `✅ Requeued ${count} submissions back to pending_hold for automatic retry`
    });

    const { taskLogsChannel } = await setupGuild(guild);
    if (taskLogsChannel) {
      const getStatusLabel = (status: string, movedToAvailable: number) => {
        if (status === "accepted") {
          return movedToAvailable === 1 ? "✅ Accepted" : "⏱️ Accepted (Hold)";
        }
        if (status === "pending_hold") return "⏱️ Pending Hold";
        if (status === "pending") return "⏳ Pending";
        if (status === "rejected") return "❌ Rejected";
        if (status === "flagged") return "🚩 Flagged";
        return status;
      };

      await taskLogsChannel.send({
        content: `🔄 /requeue triggered by <@${interaction.user.id}> — ${count} submissions moved back to pending_hold`
      });
    }
  }
}

export async function handleSubmissionCommand(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });

  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild) && !hasAdminRole(actingMember, guild)) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Mods and Admins can use `/submission`.")],
    });
  }

  const submissionId = interaction.options.getInteger("id");
  const targetUser = interaction.options.getUser("user");

  const formatDiscordTime = (dateStr: string | null, format: "R" | "F" = "F") => {
    if (!dateStr) return "—";
    const unix = Math.floor(new Date(dateStr).getTime() / 1000);
    return `<t:${unix}:${format}>`;
  };

  const getStatusLabel = (status: string, movedToAvailable: number) => {
    if (status === "accepted") {
      return movedToAvailable === 1 ? "✅ Accepted" : "⏱️ Accepted (Hold)";
    }
    if (status === "pending_hold") return "⏱️ Pending Hold";
    if (status === "pending") return "⏳ Pending";
    if (status === "rejected") return "❌ Rejected";
    if (status === "flagged") return "🚩 Flagged";
    return status;
  };

  const liveEmoji: Record<string, string> = {
    live: "✅ Live",
    removed: "🛡️ Removed",
    deleted: "🗑️ Deleted",
    unknown: "❔ Unknown",
  };

  type SubmissionDetail = {
    id: number;
    claim_id: number;
    task_id: number;
    user_id: number;
    discord_id: string;
    proof_link: string;
    screenshot_url: string | null;
    reward: string;
    review_status: string;
    reviewer_discord_id: string | null;
    review_reason: string | null;
    log_message_id: string | null;
    available_at: string | null;
    moved_to_available: number;
    submitted_at: string;
    reviewed_at: string | null;
    live_status: string;
    last_checked_at: string | null;
    removal_reason: string | null;
    live_status_changed_at: string | null;
    paid_at: string | null;
    proof_verified_via: string | null;
    discord_username: string;
    reddit_username: string | null;
    task_title: string;
  };

  if (submissionId) {
    // ── CASE 1: Single Submission View ──
    const rows = await db.execute<SubmissionDetail>(
      sql`SELECT s.*, u.discord_username, u.reddit_username, t.title as task_title
          FROM submissions s
          LEFT JOIN users u ON u.id = s.user_id
          LEFT JOIN tasks t ON t.id = s.task_id
          WHERE s.id = ${submissionId} LIMIT 1`
    );

    if (rows.rows.length === 0) {
      return interaction.editReply({
        embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ Submission **#${submissionId}** not found.`)],
      });
    }

    const sub = rows.rows[0]!;
    const unixSubmitted = Math.floor(new Date(sub.submitted_at).getTime() / 1000);

    const payoutStatus = sub.moved_to_available === 1
      ? `Paid ✅ (on ${formatDiscordTime(sub.paid_at)})`
      : sub.available_at
        ? `Unpaid ⏳ (Releases ${formatDiscordTime(sub.available_at, "R")})`
        : "Unpaid ⏳";

    const embed = makeEmbed(COLORS.PRIMARY)
      .setTitle(`🔍 Submission #${sub.id} Details`)
      .addFields(
        { name: "Worker", value: `<@${sub.discord_id}> (${sub.discord_username})`, inline: true },
        { name: "Reddit User", value: sub.reddit_username ? `[u/${sub.reddit_username}](https://reddit.com/u/${sub.reddit_username})` : "—", inline: true },
        { name: "Task", value: `#${sub.task_id} — ${sub.task_title}`, inline: false },
        { name: "Reward", value: formatMoney(sub.reward), inline: true },
        { name: "Review Status", value: getStatusLabel(sub.review_status, sub.moved_to_available), inline: true },
        { name: "Live Status", value: liveEmoji[sub.live_status] ?? sub.live_status, inline: true },
        { name: "Proof Link", value: `[Open Proof Link](${sub.proof_link})`, inline: false },
        { name: "Submitted At", value: `<t:${unixSubmitted}:F> (<t:${unixSubmitted}:R>)`, inline: false }
      );

    if (sub.reviewer_discord_id) {
      const reviewerValue = sub.reviewer_discord_id === "system"
        ? "🤖 System (Auto-validated)"
        : sub.reviewer_discord_id.startsWith("dashboard:")
          ? `Dashboard User: **${sub.reviewer_discord_id.replace("dashboard:", "")}**`
          : `<@${sub.reviewer_discord_id}>`;
      embed.addFields(
        { name: "Reviewed By", value: reviewerValue, inline: true },
        { name: "Reviewed At", value: formatDiscordTime(sub.reviewed_at), inline: true }
      );
    }

    if (sub.review_reason) {
      embed.addFields({ name: "Review/Verdict Reason", value: sub.review_reason, inline: false });
    }

    if (sub.removal_reason) {
      embed.addFields({ name: "Reddit Removal Reason", value: sub.removal_reason, inline: false });
    }

    embed.addFields({ name: "Payout Status", value: payoutStatus, inline: false });

    if (sub.screenshot_url) {
      embed.setImage(sub.screenshot_url);
    }

    embed.setFooter({ text: `Requested by ${interaction.user.tag} • ${new Date().toUTCString()}` });

    return interaction.editReply({ embeds: [embed] });
  }

  // ── CASE 2: List Submissions View ──
  type SubmissionSummary = {
    id: number;
    task_id: number;
    reward: string;
    review_status: string;
    moved_to_available: number;
    submitted_at: string;
    discord_username?: string;
    discord_id?: string;
    task_title: string;
  };

  let rows;
  if (targetUser) {
    rows = await db.execute<SubmissionSummary>(
      sql`SELECT s.id, s.task_id, s.reward, s.review_status, s.moved_to_available, s.submitted_at, u.discord_username, t.title as task_title
          FROM submissions s
          LEFT JOIN users u ON u.id = s.user_id
          LEFT JOIN tasks t ON t.id = s.task_id
          WHERE s.discord_id = ${targetUser.id}
          ORDER BY s.id DESC LIMIT 10`
    );
  } else {
    rows = await db.execute<SubmissionSummary>(
      sql`SELECT s.id, s.task_id, s.reward, s.review_status, s.moved_to_available, s.submitted_at, u.discord_username, t.title as task_title
          FROM submissions s
          LEFT JOIN users u ON u.id = s.user_id
          LEFT JOIN tasks t ON t.id = s.task_id
          WHERE s.review_status = 'pending'
          ORDER BY s.id DESC LIMIT 10`
    );
  }

  if (rows.rows.length === 0) {
    const errorMsg = targetUser
      ? `❌ No submissions found for <@${targetUser.id}>.`
      : `✅ No pending submissions requiring review.`;
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.PRIMARY).setDescription(errorMsg)],
    });
  }

  // If there's exactly 1 submission, just render it directly instead of a list.
  if (rows.rows.length === 1) {
    const singleId = rows.rows[0].id;
    const subRows = await db.execute<SubmissionDetail>(
      sql`SELECT s.*, u.discord_username, u.reddit_username, t.title as task_title
          FROM submissions s
          LEFT JOIN users u ON u.id = s.user_id
          LEFT JOIN tasks t ON t.id = s.task_id
          WHERE s.id = ${singleId} LIMIT 1`
    );
    const sub = subRows.rows[0]!;
    const unixSubmitted = Math.floor(new Date(sub.submitted_at).getTime() / 1000);

    const payoutStatus = sub.moved_to_available === 1
      ? `Paid ✅ (on ${formatDiscordTime(sub.paid_at)})`
      : sub.available_at
        ? `Unpaid ⏳ (Releases ${formatDiscordTime(sub.available_at, "R")})`
        : "Unpaid ⏳";

    const embed = makeEmbed(COLORS.PRIMARY)
      .setTitle(`🔍 Submission #${sub.id} Details`)
      .addFields(
        { name: "Worker", value: `<@${sub.discord_id}> (${sub.discord_username})`, inline: true },
        { name: "Reddit User", value: sub.reddit_username ? `[u/${sub.reddit_username}](https://reddit.com/u/${sub.reddit_username})` : "—", inline: true },
        { name: "Task", value: `#${sub.task_id} — ${sub.task_title}`, inline: false },
        { name: "Reward", value: formatMoney(sub.reward), inline: true },
        { name: "Review Status", value: getStatusLabel(sub.review_status, sub.moved_to_available), inline: true },
        { name: "Live Status", value: liveEmoji[sub.live_status] ?? sub.live_status, inline: true },
        { name: "Proof Link", value: `[Open Proof Link](${sub.proof_link})`, inline: false },
        { name: "Submitted At", value: `<t:${unixSubmitted}:F> (<t:${unixSubmitted}:R>)`, inline: false }
      );

    if (sub.reviewer_discord_id) {
      const reviewerValue = sub.reviewer_discord_id === "system"
        ? "🤖 System (Auto-validated)"
        : sub.reviewer_discord_id.startsWith("dashboard:")
          ? `Dashboard User: **${sub.reviewer_discord_id.replace("dashboard:", "")}**`
          : `<@${sub.reviewer_discord_id}>`;
      embed.addFields(
        { name: "Reviewed By", value: reviewerValue, inline: true },
        { name: "Reviewed At", value: formatDiscordTime(sub.reviewed_at), inline: true }
      );
    }

    if (sub.review_reason) {
      embed.addFields({ name: "Review/Verdict Reason", value: sub.review_reason, inline: false });
    }

    if (sub.removal_reason) {
      embed.addFields({ name: "Reddit Removal Reason", value: sub.removal_reason, inline: false });
    }

    embed.addFields({ name: "Payout Status", value: payoutStatus, inline: false });

    if (sub.screenshot_url) {
      embed.setImage(sub.screenshot_url);
    }

    embed.setFooter({ text: `Requested by ${interaction.user.tag} • ${new Date().toUTCString()}` });

    return interaction.editReply({ embeds: [embed] });
  }

  // Otherwise, render a list with a select menu.
  const listLines = rows.rows.map((r) => {
    const timeAgo = formatDiscordTime(r.submitted_at, "R");
    const status = getStatusLabel(r.review_status, r.moved_to_available);
    const workerText = r.discord_username ? ` by **@${r.discord_username}**` : "";
    return `**#${r.id}** | **${formatMoney(r.reward)}** | ${status} | *${r.task_title}*${workerText} (${timeAgo})`;
  });

  const embed = makeEmbed(COLORS.PRIMARY)
    .setTitle(targetUser ? `📋 Submissions — ${targetUser.username}` : "📋 Latest Pending Submissions")
    .setDescription(
      (targetUser ? `Showing up to 10 recent submissions for <@${targetUser.id}>.\n\n` : "Showing up to 10 latest pending submissions requiring review.\n\n") +
      listLines.join("\n")
    )
    .setFooter({ text: `Requested by ${interaction.user.tag} • ${new Date().toUTCString()}` });

  const selectOptions = rows.rows.map((r) => {
    const status = getStatusLabel(r.review_status, r.moved_to_available);
    return {
      label: `Inspect #${r.id} (${formatMoney(r.reward)})`,
      value: String(r.id),
      description: `Status: ${status} | Task: ${r.task_title.substring(0, 50)}`,
    };
  });

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId("sub:select")
    .setPlaceholder("Select a submission to inspect...")
    .addOptions(selectOptions);

  const rowComponent = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu);

  return interaction.editReply({ embeds: [embed], components: [rowComponent] });
}

export async function handleSubmissionSelect(interaction: StringSelectMenuInteraction) {
  await interaction.deferReply({ flags: 64 });

  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild) && !hasAdminRole(actingMember, guild)) {
    return interaction.followUp({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Mods and Admins can view submission details.")],
      flags: 64,
    });
  }

  const submissionId = parseInt(interaction.values[0]);

  type SubmissionDetail = {
    id: number;
    claim_id: number;
    task_id: number;
    user_id: number;
    discord_id: string;
    proof_link: string;
    screenshot_url: string | null;
    reward: string;
    review_status: string;
    reviewer_discord_id: string | null;
    review_reason: string | null;
    log_message_id: string | null;
    available_at: string | null;
    moved_to_available: number;
    submitted_at: string;
    reviewed_at: string | null;
    live_status: string;
    last_checked_at: string | null;
    removal_reason: string | null;
    live_status_changed_at: string | null;
    paid_at: string | null;
    proof_verified_via: string | null;
    discord_username: string;
    reddit_username: string | null;
    task_title: string;
  };

  const rows = await db.execute<SubmissionDetail>(
    sql`SELECT s.*, u.discord_username, u.reddit_username, t.title as task_title
        FROM submissions s
        LEFT JOIN users u ON u.id = s.user_id
        LEFT JOIN tasks t ON t.id = s.task_id
        WHERE s.id = ${submissionId} LIMIT 1`
  );

  if (rows.rows.length === 0) {
    return interaction.followUp({
      embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ Submission **#${submissionId}** not found.`)],
      flags: 64,
    });
  }

  const sub = rows.rows[0]!;
  const unixSubmitted = Math.floor(new Date(sub.submitted_at).getTime() / 1000);

  const formatDiscordTime = (dateStr: string | null, format: "R" | "F" = "F") => {
    if (!dateStr) return "—";
    const unix = Math.floor(new Date(dateStr).getTime() / 1000);
    return `<t:${unix}:${format}>`;
  };

  const getStatusLabel = (status: string, movedToAvailable: number) => {
    if (status === "accepted") {
      return movedToAvailable === 1 ? "✅ Accepted" : "⏱️ Accepted (Hold)";
    }
    if (status === "pending_hold") return "⏱️ Pending Hold";
    if (status === "pending") return "⏳ Pending";
    if (status === "rejected") return "❌ Rejected";
    if (status === "flagged") return "🚩 Flagged";
    return status;
  };

  const liveEmoji: Record<string, string> = {
    live: "✅ Live",
    removed: "🛡️ Removed",
    deleted: "🗑️ Deleted",
    unknown: "❔ Unknown",
  };

  const payoutStatus = sub.moved_to_available === 1
    ? `Paid ✅ (on ${formatDiscordTime(sub.paid_at)})`
    : sub.available_at
      ? `Unpaid ⏳ (Releases ${formatDiscordTime(sub.available_at, "R")})`
      : "Unpaid ⏳";

  const embed = makeEmbed(COLORS.PRIMARY)
    .setTitle(`🔍 Submission #${sub.id} Details`)
    .addFields(
      { name: "Worker", value: `<@${sub.discord_id}> (${sub.discord_username})`, inline: true },
      { name: "Reddit User", value: sub.reddit_username ? `[u/${sub.reddit_username}](https://reddit.com/u/${sub.reddit_username})` : "—", inline: true },
      { name: "Task", value: `#${sub.task_id} — ${sub.task_title}`, inline: false },
      { name: "Reward", value: formatMoney(sub.reward), inline: true },
      { name: "Review Status", value: getStatusLabel(sub.review_status, sub.moved_to_available), inline: true },
      { name: "Live Status", value: liveEmoji[sub.live_status] ?? sub.live_status, inline: true },
      { name: "Proof Link", value: `[Open Proof Link](${sub.proof_link})`, inline: false },
      { name: "Submitted At", value: `<t:${unixSubmitted}:F> (<t:${unixSubmitted}:R>)`, inline: false }
    );

  if (sub.reviewer_discord_id) {
    const reviewerValue = sub.reviewer_discord_id === "system"
      ? "🤖 System (Auto-validated)"
      : sub.reviewer_discord_id.startsWith("dashboard:")
        ? `Dashboard User: **${sub.reviewer_discord_id.replace("dashboard:", "")}**`
        : `<@${sub.reviewer_discord_id}>`;
    embed.addFields(
      { name: "Reviewed By", value: reviewerValue, inline: true },
      { name: "Reviewed At", value: formatDiscordTime(sub.reviewed_at), inline: true }
    );
  }

  if (sub.review_reason) {
    embed.addFields({ name: "Review/Verdict Reason", value: sub.review_reason, inline: false });
  }

  if (sub.removal_reason) {
    embed.addFields({ name: "Reddit Removal Reason", value: sub.removal_reason, inline: false });
  }

  embed.addFields({ name: "Payout Status", value: payoutStatus, inline: false });

  if (sub.screenshot_url) {
    embed.setImage(sub.screenshot_url);
  }

  embed.setFooter({ text: `Requested by ${interaction.user.tag} • ${new Date().toUTCString()}` });

  return interaction.followUp({ embeds: [embed], flags: 64 });
}

export async function handleVerifiedListCommand(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });
  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild) && !hasAdminRole(actingMember, guild)) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Mods and Admins can view the verified accounts list.")],
    });
  }

  const verifiedUsers = await db.select({
    discordId: users.discordId,
    discordUsername: users.discordUsername,
    redditUsername: users.redditUsername,
    redditAccountAgeDays: users.redditAccountAgeDays,
    redditPostKarma: users.redditPostKarma,
    redditCommentKarma: users.redditCommentKarma,
    createdAt: users.createdAt,
  })
    .from(users)
    .where(eq(users.verified, true));

  if (!verifiedUsers.length) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.MUTED).setDescription("No verified users found.")],
    });
  }

  verifiedUsers.sort((a, b) => (b.redditAccountAgeDays ?? 0) - (a.redditAccountAgeDays ?? 0));

  const lines = verifiedUsers.map((u, idx) => {
    const ageDays = u.redditAccountAgeDays ?? 0;
    const years = (ageDays / 365.25).toFixed(1);
    const months = (ageDays / 30.4).toFixed(1);
    const ageLabel = ageDays >= 365 ? `${ageDays}d (${years} yrs)` : `${ageDays}d (${months} mos)`;
    const totalKarma = (u.redditPostKarma ?? 0) + (u.redditCommentKarma ?? 0);
    const uname = u.redditUsername ?? "unknown";
    const karmaLabel = totalKarma > 0 ? `${totalKarma.toLocaleString()} karma` : "Checked";
    const rate = totalKarma >= 600 ? "₹200" : (totalKarma >= 500 ? "₹100 - ₹200" : "₹100");

    return (
      `**${idx + 1}.** <@${u.discordId}> (\`${u.discordUsername}\`)\n` +
      `🔗 **[u/${uname}](https://www.reddit.com/user/${encodeURIComponent(uname)})** • **Age:** ${ageLabel}\n` +
      `💰 **Rate:** \`${rate}\` • **Karma:** ${karmaLabel}`
    );
  });

  const embed = makeEmbed(COLORS.PRIMARY)
    .setTitle(`📋 Verified Reddit Accounts Directory (${verifiedUsers.length} Users)`)
    .setDescription(
      `**Tap any username link below to open their Reddit profile directly:**\n\n` +
      lines.join("\n\n") +
      `\n\n───────────────────────────\n` +
      `**Total Verified Accounts:** **${verifiedUsers.length}**`
    )
    .setFooter({ text: `${guild.name} • Verified Directory` });

  return interaction.editReply({ embeds: [embed] });
}

export async function handleClearTasksCommand(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: 64 });

  const guild = interaction.guild!;
  const actingMember = await guild.members.fetch(interaction.user.id);
  if (!hasModRole(actingMember, guild) && !hasAdminRole(actingMember, guild)) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Only Mods and Admins can clear channel messages.")],
    });
  }

  // 1. Resolve target channel (defaults to #tasks)
  let targetChannel = interaction.options.getChannel("channel") as TextChannel | null;
  if (!targetChannel) {
    const setup = await setupGuild(guild);
    targetChannel = setup.tasksChannel;
    if (!targetChannel) {
      targetChannel = guild.channels.cache.find(
        (c) => c.type === ChannelType.GuildText && c.name.toLowerCase() === CHANNELS.TASKS
      ) as TextChannel | null;
    }
  }

  if (!targetChannel || targetChannel.type !== ChannelType.GuildText) {
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription("❌ Could not locate the target channel to clear.")],
    });
  }

  const requestedAmount = interaction.options.getInteger("amount");
  const keepPins = interaction.options.getBoolean("keep_pins") ?? true;

  let totalDeleted = 0;
  // If amount is not specified, default to clearing all messages (up to 500 for safety)
  const maxToDelete = requestedAmount && requestedAmount > 0 ? requestedAmount : 500;

  try {
    while (totalDeleted < maxToDelete) {
      const fetchLimit = Math.min(100, maxToDelete - totalDeleted);
      const fetched = await targetChannel.messages.fetch({ limit: fetchLimit }).catch(() => null);
      if (!fetched || fetched.size === 0) break;

      const toDelete = fetched.filter((m) => {
        if (keepPins && m.pinned) return false;
        return true;
      });

      if (toDelete.size === 0) break;

      // Messages under 14 days can be bulk-deleted; older messages must be deleted individually
      const fourteenDaysAgo = Date.now() - 14 * 24 * 60 * 60 * 1000 + 60_000;
      const recent = toDelete.filter((m) => m.createdTimestamp > fourteenDaysAgo);
      const old = toDelete.filter((m) => m.createdTimestamp <= fourteenDaysAgo);

      let batchDeletedCount = 0;

      if (recent.size > 0) {
        if (recent.size === 1) {
          const m = recent.first()!;
          await m.delete().catch(() => {});
          batchDeletedCount += 1;
        } else {
          const deleted = await targetChannel.bulkDelete(recent, true).catch((err) => {
            logger.warn({ err }, "bulkDelete failed in cleartasks");
            return null;
          });
          batchDeletedCount += deleted?.size ?? 0;
        }
      }

      if (old.size > 0) {
        for (const msg of old.values()) {
          if (totalDeleted + batchDeletedCount >= maxToDelete) break;
          await msg.delete().catch(() => {});
          batchDeletedCount += 1;
          await new Promise((r) => setTimeout(r, 250));
        }
      }

      totalDeleted += batchDeletedCount;

      if (batchDeletedCount === 0 || fetched.size < fetchLimit) {
        break;
      }
    }

    logger.info(
      { staff: interaction.user.tag, channel: targetChannel.name, deleted: totalDeleted },
      "Staff cleared channel messages"
    );

    const embed = makeEmbed(COLORS.SUCCESS)
      .setTitle("🧹 Channel Cleared")
      .setDescription(
        totalDeleted > 0
          ? `Successfully deleted **${totalDeleted}** message${totalDeleted === 1 ? "" : "s"} from <#${targetChannel.id}>.\n\nThe tasks channel is now clean and uncluttered for workers!`
          : `No messages found to delete in <#${targetChannel.id}>.`
      );

    return interaction.editReply({ embeds: [embed] });
  } catch (err: any) {
    logger.error({ err, channel: targetChannel.name }, "handleClearTasksCommand failed");
    return interaction.editReply({
      embeds: [makeEmbed(COLORS.DANGER).setDescription(`❌ Failed to clear messages: ${err?.message || "Unknown error"}`)],
    });
  }
}
