import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { type Client, type TextChannel, EmbedBuilder } from "discord.js";
import { logger } from "../lib/logger.js";
import { invalidateUser } from "./cache.js";
import { COLORS } from "./constants.js";
import { logSubmissionEvent } from "../lib/sheetsLogger.js";
import { recheckRedditLiveness } from "./reddit-validator.js";
import { safeSyncEarnerRoles } from "./earnerRoles.js";
import { setupGuild } from "./setup.js";
import { getPrimaryGuild } from "./discord-client.js";
import { tryCompleteReferral } from "./db.js";
import { notifyReferralCompletion } from "./handlers/referral.js";

let started = false;
let lastReferralSweepAt = 0;

/**
 * Post an alert to #task-logs pinging the Admin role whenever a hold-end
 * liveness check is inconclusive and the submission is queued for manual
 * review. Ensures the case doesn't sit silently in the queue.
 */
async function notifyManualReview(
  row: { id: string; discord_id: string; reward: string; proof_link: string },
  reason: string
): Promise<void> {
  try {
    const existingSub = await db.execute<{ review_reason: string | null }>(
      sql`SELECT review_reason FROM submissions WHERE id = ${row.id} LIMIT 1`
    );
    const reasonStr = existingSub.rows[0]?.review_reason ?? "";
    if (reasonStr.includes("[alert_sent]")) {
      logger.debug({ submissionId: row.id }, "notifyManualReview: alert already sent for this submission, skipping duplicate ping");
      return;
    }

    await db.execute(
      sql`UPDATE submissions SET review_reason = COALESCE(review_reason, '') || ' [alert_sent]' WHERE id = ${row.id}`
    );

    const guild = getPrimaryGuild();
    if (!guild) return;
    const { taskLogsChannel, adminRole } = await setupGuild(guild);
    const embed = new EmbedBuilder()
      .setColor(COLORS.WARNING)
      .setTitle("⚠️ Hold-End Check Inconclusive — Manual Review Required")
      .setDescription(
        [
          `Submission **#${row.id}** could not be automatically resolved at the end of its hold period.`,
          ``,
          `**Reason:** ${reason}`,
          ``,
          `Use \`/approvesubmission ${row.id}\` to credit the reward, or review the submission in the dashboard.`,
        ].join("\n")
      )
      .addFields(
        { name: "Worker", value: `<@${row.discord_id}>`, inline: true },
        { name: "Reward", value: `$${row.reward}`, inline: true },
        { name: "Proof", value: `[Open link](${row.proof_link})`, inline: false }
      )
      .setTimestamp(new Date());

    await (taskLogsChannel as TextChannel).send({
      content: `${adminRole} — submission needs a manual decision`,
      embeds: [embed],
    });
  } catch (err) {
    logger.warn({ err, submissionId: row.id }, "Pending processor: notifyManualReview failed (non-fatal)");
  }
}

/**
 * Post an informational alert to #task-logs when the confirmation check
 * overrides a false-positive "removed" first reading and pays out automatically.
 * Lets admins audit the system without requiring any action.
 */
async function notifyFalsePositiveOverride(
  row: { id: string; discord_id: string; reward: string; proof_link: string },
  firstDetected: string
): Promise<void> {
  try {
    const guild = getPrimaryGuild();
    if (!guild) return;
    const { taskLogsChannel } = await setupGuild(guild);
    const embed = new EmbedBuilder()
      .setColor(COLORS.SUCCESS)
      .setTitle("🔄 False-Positive Overridden — Auto Paid Out")
      .setDescription(
        [
          `Submission **#${row.id}** initially read as **${firstDetected}** at the end of its hold period,`,
          `but the 45-second confirmation check found it **live**. The first reading was a transient false positive.`,
          ``,
          `**$${row.reward}** has been credited automatically. No action needed.`,
        ].join("\n")
      )
      .addFields(
        { name: "Worker", value: `<@${row.discord_id}>`, inline: true },
        { name: "Reward", value: `$${row.reward}`, inline: true },
        { name: "Proof", value: `[Open link](${row.proof_link})`, inline: false }
      )
      .setTimestamp(new Date());

    await (taskLogsChannel as TextChannel).send({ embeds: [embed] });
  } catch (err) {
    logger.warn({ err, submissionId: row.id }, "Pending processor: notifyFalsePositiveOverride failed (non-fatal)");
  }
}

/**
 * Notify the worker (DM + their workspace channel) that their submission
 * cleared and the reward moved from pending → available. Wrapped in
 * try/catches so a closed DM or stale workspace channel can never break
 * the processor loop.
 */
async function notifySubmissionCleared(
  client: Client,
  row: { id: string; discord_id: string; reward: string }
): Promise<void> {
  const embed = new EmbedBuilder()
    .setColor(COLORS.SUCCESS)
    .setTitle("✅ Payout Cleared")
    .setDescription(
      `Your submission **#${row.id}** has cleared the verify hold.\n\n` +
      `**$${row.reward}** has been added to your *available* balance and is now withdrawable.`
    )
    .setTimestamp(new Date());

  try {
    const user = await client.users.fetch(row.discord_id);
    await user.send({ embeds: [embed] });
  } catch (err) {
    logger.debug({ err, discordId: row.discord_id, submissionId: row.id }, "Pending processor: DM failed (DMs closed?)");
  }

  try {
    const wsRow = await db.execute<{ workspace_channel_id: string | null }>(
      sql`SELECT workspace_channel_id FROM users WHERE discord_id = ${row.discord_id} LIMIT 1`
    );
    const wsId = wsRow.rows[0]?.workspace_channel_id;
    if (wsId) {
      const ch = await client.channels.fetch(wsId).catch(() => null);
      if (ch && ch.isTextBased() && "send" in ch) {
        await (ch as TextChannel).send({ embeds: [embed] }).catch(() => {});
      }
    }
  } catch (err) {
    logger.debug({ err, discordId: row.discord_id, submissionId: row.id }, "Pending processor: workspace channel notify failed");
  }
}

/**
 * Notify the worker that their hold-end liveness re-check failed and their
 * submission has been rejected (comment was removed/deleted during hold).
 */
async function notifyHoldRejected(
  client: Client,
  row: {
    id: string;
    discord_id: string;
    reward: string;
    live_status: string;
    proof_link?: string;
    task_id?: string;
    task_title?: string | null;
  }
): Promise<void> {
  const emoji = row.live_status === "deleted" ? "🗑️" : "🛡️";
  const statusLabel = row.live_status === "deleted" ? "deleted" : "removed";
  const isDeleted = row.live_status === "deleted";

  const embed = new EmbedBuilder()
    .setColor(COLORS.DANGER)
    .setTitle(`${emoji} Submission #${row.id} Rejected — Comment ${statusLabel.charAt(0).toUpperCase() + statusLabel.slice(1)}`)
    .setDescription(
      `Your submission **#${row.id}**${row.task_title ? ` for **${row.task_title}**` : ""} did not pass the end-of-hold liveness check.\n\n` +
      `Our verification engine re-checked your comment after the 24-hour hold period and detected it as **${statusLabel.toUpperCase()}**.\n` +
      `The reward of **$${row.reward}** has not been credited.`
    )
    .addFields(
      ...(row.proof_link
        ? [{ name: "🔗 Submitted Link", value: row.proof_link, inline: false }]
        : []),
      {
        name: isDeleted ? "❓ Why was this rejected?" : "🕵️ Why does Reddit do this? (Shadow-Removals)",
        value: isDeleted
          ? "The comment was deleted directly on Reddit. Submissions must remain live on Reddit for the entire 24h verification period to receive payout."
          : "Reddit frequently **shadow-removes** comments via subreddit AutoMod rules, spam filters, or account karma/age thresholds.\n\n" +
            "⚠️ **Important:** When a comment is shadow-removed, **Reddit still shows it to YOU when logged in**, making it look like it's still there! However, it is completely hidden from everyone else on Reddit and our verification checker.\n\n" +
            "💡 **How to verify:** Open your comment link in a private/incognito browser window (logged out). If it displays as `[removed]` or says *\"Comment removed by moderator\"*, it was filtered by Reddit.",
        inline: false,
      },
      {
        name: "💡 Tips to avoid removals on future tasks",
        value:
          "• **Never copy-paste verbatim:** Always rewrite the template in your own natural tone and words.\n" +
          "• **Check subreddit rules:** Some subreddits require minimum post/comment karma or account age.\n" +
          "• **Fit the context:** Make sure your comment genuinely addresses the Reddit post without looking promotional.",
        inline: false,
      }
    )
    .setFooter({ text: "Comments must remain publicly live for the full 24h hold period to qualify for payout." })
    .setTimestamp(new Date());

  try {
    const user = await client.users.fetch(row.discord_id);
    await user.send({ embeds: [embed] });
  } catch (err) {
    logger.debug({ err, discordId: row.discord_id, submissionId: row.id }, "Pending processor: hold-reject DM failed");
  }

  try {
    const wsRow = await db.execute<{ workspace_channel_id: string | null }>(
      sql`SELECT workspace_channel_id FROM users WHERE discord_id = ${row.discord_id} LIMIT 1`
    );
    const wsId = wsRow.rows[0]?.workspace_channel_id;
    if (wsId) {
      const ch = await client.channels.fetch(wsId).catch(() => null);
      if (ch && ch.isTextBased() && "send" in ch) {
        await (ch as TextChannel).send({ embeds: [embed] }).catch(() => {});
      }
    }
  } catch (err) {
    logger.debug({ err, discordId: row.discord_id, submissionId: row.id }, "Pending processor: hold-reject workspace notify failed");
  }
}

export async function notifyRestoredSubmissionsOnBoot(client: Client): Promise<void> {
  try {
    const res = await db.execute<{ id: string; discord_id: string; reward: string }>(
      sql`SELECT s.id, s.discord_id, s.reward::text as reward
          FROM submissions s
          WHERE s.review_status = 'pending_hold'
            AND s.review_reason = 'Auto-restored (premature liveness check overridden)'`
    );

    if (res.rows.length === 0) return;

    logger.info({ count: res.rows.length }, "Sending restoration notices to affected users");

    for (const row of res.rows) {
      const embed = new EmbedBuilder()
        .setColor(COLORS.SUCCESS)
        .setTitle("✅ Submission Restored — System Verification Glitch Resolved")
        .setDescription(
          `Your submission **#${row.id}** has been automatically restored to **Pending Hold**.\n\n` +
          `A temporary API timeout during an automated check mistakenly marked your comment as deleted. We have re-verified that your comment is intact and live!\n\n` +
          `• **Reward:** $${row.reward} has been credited back to your pending balance\n` +
          `• **Trust Score:** Any deducted trust points have been refunded\n` +
          `• **Status:** Resumed 24-hour verification hold\n\n` +
          `You do not need to take any action. Thank you for your patience!`
        )
        .setTimestamp(new Date());

      try {
        const user = await client.users.fetch(row.discord_id);
        await user.send({ embeds: [embed] });
      } catch (err) {
        logger.debug({ err, discordId: row.discord_id, submissionId: row.id }, "Restored notify: DM failed");
      }

      try {
        const wsRow = await db.execute<{ workspace_channel_id: string | null }>(
          sql`SELECT workspace_channel_id FROM users WHERE discord_id = ${row.discord_id} LIMIT 1`
        );
        const wsId = wsRow.rows[0]?.workspace_channel_id;
        if (wsId) {
          const ch = await client.channels.fetch(wsId).catch(() => null);
          if (ch && ch.isTextBased() && "send" in ch) {
            await (ch as TextChannel).send({ embeds: [embed] }).catch(() => {});
          }
        }
      } catch (err) {
        logger.debug({ err, discordId: row.discord_id, submissionId: row.id }, "Restored notify: workspace notify failed");
      }

      await db.execute(
        sql`UPDATE submissions
            SET review_reason = 'Auto-restored and notified (premature liveness check overridden)'
            WHERE id = ${row.id}`
      );
    }
  } catch (err) {
    logger.error({ err }, "Error notifying restored submissions on boot");
  }
}

export function startPendingProcessor(client: Client) {
  if (started) return;
  started = true;

  setInterval(async () => {
    try {
      await runPendingProcessorNow(client, false);
    } catch (err) {
      logger.error({ err }, "Error in pending processor interval loop");
    }
  }, 60 * 1000).unref();
}

/**
 * Run a single pass of the pending processor (both accepted and pending_hold branches).
 * Returns an object with the number of processed submissions for diagnostics.
 */
export async function runPendingProcessorNow(client: Client, forceAggressive = false): Promise<{
  ok: boolean;
  acceptedProcessed: number;
  holdProcessed: number;
  reason?: string;
}> {
  let acceptedProcessed = 0;
  let holdProcessed = 0;
    // -----------------------------------------------------------------------
    // Branch 1: accepted submissions — move balance_pending → balance_available
    // These were manually accepted by an admin (or accepted via the old flow).
    // -----------------------------------------------------------------------
    try {
      const now = new Date();
      const rows = await db.execute<{ id: string; user_id: string; reward: string; discord_id: string }>(
        sql`SELECT s.id, s.user_id, s.reward, s.discord_id
            FROM submissions s
            WHERE s.review_status = 'accepted' AND s.moved_to_available = 0 AND s.available_at <= ${now}
            LIMIT 50`
      );

      for (const row of rows.rows) {
        const userId = parseInt(row.user_id);
        const subId = parseInt(row.id);

        const claimed = await db.execute<{ id: string }>(
          sql`UPDATE submissions
                 SET moved_to_available = 1, paid_at = NOW()
               WHERE id = ${subId} AND moved_to_available = 0
               RETURNING id`
        );
        if (claimed.rows.length === 0) {
          logger.warn({ subId }, "Pending processor: submission already processed by another tick, skipping");
          continue;
        }

        await db.execute(
          sql`UPDATE users
              SET balance_pending   = GREATEST(0, balance_pending - ${row.reward}::numeric),
                  balance_available = balance_available + ${row.reward}::numeric,
                  total_earned      = total_earned + ${row.reward}::numeric
              WHERE id = ${userId}`
        );
        invalidateUser(row.discord_id, userId);
        logSubmissionEvent(subId, "paid");
        await notifySubmissionCleared(client, row);

        try {
          const ref = await tryCompleteReferral(row.discord_id, userId);
          if (ref.completed) {
            await notifyReferralCompletion(client, ref);
          }
        } catch (err) {
          logger.warn({ err, subId }, "Pending processor: referral completion failed (non-fatal)");
        }
      }

      if (rows.rows.length > 0) {
        logger.info({ count: rows.rows.length }, "Pending → available processed");
        acceptedProcessed = rows.rows.length;
      }
    } catch (err) {
      logger.error({ err }, "Pending processor error (accepted branch)");
    }

    // -----------------------------------------------------------------------
    // Branch 2: pending_hold submissions — re-check Reddit at end of hold
    // These were auto-validated but not yet credited. The hold period ensures
    // the comment must remain live for the full duration before paying out.
    // -----------------------------------------------------------------------
    try {
      const now = new Date();
      const holdRows = await db.execute<{
        id: string;
        user_id: string;
        reward: string;
        discord_id: string;
        proof_link: string;
        available_at: Date | string;
        task_id: string;
        task_title: string | null;
      }>(
        sql`SELECT s.id, s.user_id, s.reward, s.discord_id, s.proof_link, s.available_at, s.task_id, t.title AS task_title
            FROM submissions s
            LEFT JOIN tasks t ON t.id = s.task_id
            WHERE s.review_status = 'pending_hold'
              AND s.available_at <= ${now}
              AND (s.last_checked_at IS NULL OR s.last_checked_at < NOW() - INTERVAL '15 minutes')
            ORDER BY s.last_checked_at ASC NULLS FIRST
            LIMIT 20`
      );

      await Promise.all(holdRows.rows.map(async (row) => {
        const subId = parseInt(row.id);
        const userId = parseInt(row.user_id);

        // Atomic claim — prevents two ticks from processing the same row.
        // We temporarily set review_status to 'checking' to lock it.
        const locked = await db.execute<{ id: string }>(
          sql`UPDATE submissions
                 SET review_status = 'checking'
               WHERE id = ${subId} AND review_status = 'pending_hold'
               RETURNING id`
        );
        if (locked.rows.length === 0) {
          logger.debug({ subId }, "Hold processor: already processing, skipping");
          return;
        }

        logger.info({ subId, proofLink: row.proof_link }, "Hold processor: re-checking Reddit liveness after hold period");

        let liveness: Awaited<ReturnType<typeof recheckRedditLiveness>>;
        try {
          liveness = await recheckRedditLiveness(row.proof_link);
        } catch (err) {
          // Liveness check failed — fall back to manual review so no funds
          // are lost and no fraud slips through.
          logger.warn({ err, subId }, "Hold processor: liveness recheck threw, sending to manual review");
          await db.execute(
            sql`UPDATE submissions
                   SET review_status = 'pending',
                       review_reason  = 'Hold-end liveness check errored — needs manual review',
                       last_checked_at = NOW()
                 WHERE id = ${subId}`
          );
          void notifyManualReview(row, "Reddit API error during hold-end liveness check — could not determine comment status.");
          return;
        }

        if (liveness.liveStatus === "live") {
          const availableDate = new Date(row.available_at);
          if (availableDate > now) {
            // Still in hold period. Aggressive check proved it's live, but not ready for payout.
            logger.info({ subId }, "Hold processor (aggressive): comment live but hold not yet expired — putting back to sleep");
            await db.execute(sql`UPDATE submissions SET review_status = 'pending_hold', last_checked_at = NOW() WHERE id = ${subId}`);
            return;
          }

          // Comment is still live — pay out now.
          // Funds were never in balance_pending for pending_hold rows, so we
          // credit balance_available and total_earned directly in one step.
          const accepted = await db.execute<{ id: string }>(
            sql`UPDATE submissions
                   SET review_status     = 'accepted',
                       moved_to_available = 1,
                       paid_at           = NOW(),
                       live_status       = 'live',
                       last_checked_at   = NOW(),
                       review_reason     = COALESCE(review_reason, '') || ' — hold cleared live'
                 WHERE id = ${subId} AND review_status = 'checking'
                 RETURNING id`
          );
          if (accepted.rows.length === 0) return;

          await db.execute(
            sql`UPDATE users
                SET balance_pending   = GREATEST(0, balance_pending - ${row.reward}::numeric),
                    balance_available = balance_available + ${row.reward}::numeric,
                    total_earned      = total_earned + ${row.reward}::numeric,
                    trust_score       = LEAST(1000, trust_score + 2)
                WHERE id = ${userId}`
          );
          invalidateUser(row.discord_id, userId);
          safeSyncEarnerRoles(row.discord_id);
          logSubmissionEvent(subId, "paid");
          await notifySubmissionCleared(client, row);

          try {
            const ref = await tryCompleteReferral(row.discord_id, userId);
            if (ref.completed) {
              await notifyReferralCompletion(client, ref);
            }
          } catch (err) {
            logger.warn({ err, subId }, "Hold processor: referral completion failed (non-fatal)");
          }

          logger.info({ subId, discordId: row.discord_id, reward: row.reward }, "Hold processor: comment still live — payout issued");
          holdProcessed++;

        } else if (liveness.liveStatus === "unknown") {
          // Transient / inconclusive first reading — Reddit API blip, proxy
          // block, or short-link resolution delay.
          // Keep in pending_hold and retry automatically on subsequent passes for up to 24 hours.
          const availableDate = new Date(row.available_at);
          const hoursOverdue = (now.getTime() - availableDate.getTime()) / (1000 * 60 * 60);

          if (hoursOverdue < 24) {
            logger.info(
              { subId, proofLink: row.proof_link, hoursOverdue: hoursOverdue.toFixed(1) },
              "Hold processor: liveness check unknown — within 24h grace period, retrying later"
            );
            await db.execute(
              sql`UPDATE submissions
                     SET review_status   = 'pending_hold',
                         last_checked_at = NOW(),
                         review_reason   = 'Hold-end check inconclusive (unknown) — retrying'
                   WHERE id = ${subId} AND review_status = 'checking'`
            );
          } else {
            logger.warn(
              { subId, proofLink: row.proof_link, hoursOverdue: hoursOverdue.toFixed(1) },
              "Hold processor: liveness check unknown for >24h — sending to manual review"
            );
            await db.execute(
              sql`UPDATE submissions
                     SET review_status   = 'pending',
                         last_checked_at = NOW(),
                         review_reason   = 'Hold-end liveness check inconclusive for >24h — needs manual review'
                   WHERE id = ${subId} AND review_status = 'checking'`
            );
            void notifyManualReview(
              row,
              "Hold-end liveness check returned an inconclusive result for over 24 hours. Comment status could not be determined."
            );
          }

        } else {
          // First check says removed or deleted. Run a 45-second confirmation
          // pass before making any permanent decision — a single bad reading
          // (transient AutoMod window, Reddit API inconsistency, proxy blip)
          // must never permanently reject a valid submission.
          const firstDetected = liveness.liveStatus === "deleted" ? "deleted" : "removed";
          const firstReason = liveness.reason;

          logger.warn(
            { subId, firstDetected, proofLink: row.proof_link },
            "Hold processor: first check says removed/deleted — waiting 45s for confirmation"
          );

          await new Promise((r) => setTimeout(r, 45_000));

          let confirmation: Awaited<ReturnType<typeof recheckRedditLiveness>>;
          try {
            confirmation = await recheckRedditLiveness(row.proof_link);
          } catch (err) {
            // Confirmation check threw — can't be certain. Manual review.
            logger.warn({ err, subId }, "Hold processor: confirmation check threw — sending to manual review");
            await db.execute(
              sql`UPDATE submissions
                     SET review_status  = 'pending',
                         last_checked_at = NOW(),
                         review_reason  = 'Hold-end liveness confirmation check errored — needs manual review'
                   WHERE id = ${subId} AND review_status = 'checking'`
            );
            void notifyManualReview(row, `First check found comment **${firstDetected}**; confirmation check errored — cannot determine final status.`);
            return;
          }

          if (confirmation.liveStatus === "live") {
            const availableDate = new Date(row.available_at);
            if (availableDate > now) {
              logger.info({ subId, firstDetected }, "Hold processor (aggressive): confirmation check says LIVE — false positive overridden, hold not yet expired — putting back to sleep");
              await db.execute(sql`UPDATE submissions SET review_status = 'pending_hold', last_checked_at = NOW() WHERE id = ${subId}`);
              return;
            }

            // Confirmation says live — the first reading was a false positive
            // (transient remove / AutoMod temporary filter). Pay out.
            logger.info(
              { subId, discordId: row.discord_id, firstDetected },
              "Hold processor: confirmation check says LIVE — false positive detected, paying out"
            );

            const accepted = await db.execute<{ id: string }>(
              sql`UPDATE submissions
                     SET review_status     = 'accepted',
                         moved_to_available = 1,
                         paid_at           = NOW(),
                         live_status       = 'live',
                         last_checked_at   = NOW(),
                         review_reason     = ${'Hold cleared live (confirmation overrode transient ' + firstDetected + ' reading)'}
                   WHERE id = ${subId} AND review_status = 'checking'
                   RETURNING id`
            );
            if (accepted.rows.length === 0) return;

            await db.execute(
              sql`UPDATE users
                  SET balance_pending   = GREATEST(0, balance_pending - ${row.reward}::numeric),
                      balance_available = balance_available + ${row.reward}::numeric,
                      total_earned      = total_earned + ${row.reward}::numeric,
                      trust_score       = LEAST(1000, trust_score + 2)
                  WHERE id = ${userId}`
            );
            invalidateUser(row.discord_id, userId);
            safeSyncEarnerRoles(row.discord_id);
            logSubmissionEvent(subId, "paid");
            await notifySubmissionCleared(client, row);
            void notifyFalsePositiveOverride(row, firstDetected);

            try {
              const ref = await tryCompleteReferral(row.discord_id, userId);
              if (ref.completed) {
                await notifyReferralCompletion(client, ref);
              }
            } catch (err) {
              logger.warn({ err, subId }, "Hold processor false-positive: referral completion failed (non-fatal)");
            }
            holdProcessed++;

          } else if (confirmation.liveStatus === "unknown") {
            // Both reads inconclusive enough that we can't be certain.
            // Manual review is the only safe outcome.
            logger.warn(
              { subId, firstDetected },
              "Hold processor: confirmation inconclusive — sending to manual review"
            );
            await db.execute(
              sql`UPDATE submissions
                     SET review_status  = 'pending',
                         live_status    = ${firstDetected},
                         last_checked_at = NOW(),
                         removal_reason = ${firstReason ?? null},
                         review_reason  = ${'Hold-end check inconclusive after confirmation (first: ' + firstDetected + ') — needs manual review'}
                   WHERE id = ${subId} AND review_status = 'checking'`
            );
            void notifyManualReview(row, `First check found comment **${firstDetected}**; confirmation check also inconclusive — cannot determine final status.`);

          } else {
            // Safety: never reject if the hold period has not yet elapsed
            const availableDate = new Date(row.available_at);
            if (availableDate > now) {
              logger.warn({ subId, availableAt: row.available_at }, "Hold processor: hold period has not expired yet — refusing to reject, putting back to sleep");
              await db.execute(sql`UPDATE submissions SET review_status = 'pending_hold', last_checked_at = NOW() WHERE id = ${subId}`);
              return;
            }

            // Both reads agree: removed or deleted. Now it is safe to reject.
            const confirmedStatus = confirmation.liveStatus === "deleted" ? "deleted" : "removed";

            logger.warn(
              { subId, discordId: row.discord_id, confirmedStatus },
              "Hold processor: confirmed removed/deleted — rejecting submission"
            );

            await db.execute(
              sql`UPDATE submissions
                     SET review_status  = 'rejected',
                         live_status    = ${confirmedStatus},
                         last_checked_at = NOW(),
                         removal_reason = ${confirmation.reason ?? firstReason ?? null},
                         review_reason  = ${"Hold-end check (confirmed): comment " + confirmedStatus + " before hold cleared"}
                   WHERE id = ${subId} AND review_status = 'checking'`
            );

            // Trust deduction only on confirmed removal — not on transient
            // or inconclusive first reads.
            await db.execute(
              sql`UPDATE users
                  SET balance_pending = GREATEST(0, balance_pending - ${row.reward}::numeric),
                      trust_score = GREATEST(0, trust_score - 3)
                  WHERE id = ${userId}`
            );
            invalidateUser(row.discord_id, userId);
            logSubmissionEvent(subId, "removed");
            await notifyHoldRejected(client, { ...row, live_status: confirmedStatus });
            holdProcessed++;
          }
        }
      }));

      if (holdRows.rows.length > 0) {
        logger.info({ count: holdRows.rows.length }, "Hold processor: batch complete");
      }
    } catch (err) {
      logger.error({ err }, "Pending processor error (pending_hold branch)");
    }

    // -----------------------------------------------------------------------
    // Branch 3: pending submissions older than 24h — auto-resolve if still live
    // Fulfills the promise in the submission review embed:
    // "Bot auto-decides after 24h if no action (re-checks Reddit; accepts if live, rejects if still removed)"
    // -----------------------------------------------------------------------
    try {
      const pendingRows = await db.execute<{ id: string; user_id: string; reward: string; discord_id: string; proof_link: string; claim_id: string | null; log_message_id: string | null }>(
        sql`SELECT s.id, s.user_id, s.reward, s.discord_id, s.proof_link, s.claim_id, s.log_message_id
            FROM submissions s
            WHERE s.review_status = 'pending'
              AND s.submitted_at <= NOW() - INTERVAL '24 hours'
            ORDER BY s.submitted_at ASC
            LIMIT 10`
      );

      for (const row of pendingRows.rows) {
        const subId = parseInt(row.id);
        const userId = parseInt(row.user_id);
        const reward = parseFloat(row.reward);

        const liveness = await recheckRedditLiveness(row.proof_link);
        if (liveness.liveStatus === "live") {
          const cas = await db.execute<{ id: string }>(
            sql`UPDATE submissions
                SET review_status = 'accepted',
                    live_status = 'live',
                    moved_to_available = 1,
                    paid_at = NOW(),
                    reviewed_at = NOW(),
                    review_reason = 'Auto-accepted after 24h: verified live on Reddit',
                    last_checked_at = NOW(),
                    live_status_changed_at = NOW()
                WHERE id = ${subId} AND review_status = 'pending'
                RETURNING id`
          );
          if (cas.rows.length > 0) {
            await db.execute(
              sql`UPDATE users
                  SET balance_available = balance_available + ${reward}::numeric,
                      total_earned = total_earned + ${reward}::numeric,
                      trust_score = LEAST(1000, trust_score + 2)
                  WHERE id = ${userId}`
            );
            if (row.claim_id) {
              await db.execute(sql`UPDATE claims SET status = 'accepted' WHERE id = ${parseInt(row.claim_id)}`).catch(() => {});
            }
            invalidateUser(row.discord_id, userId);
            logSubmissionEvent(subId, "paid");
            logger.info({ subId, discordId: row.discord_id }, "Pending submission auto-accepted after 24h (verified live)");

            if (row.log_message_id && client) {
              try {
                const guild = getPrimaryGuild();
                if (guild) {
                  const { taskLogsChannel } = await setupGuild(guild);
                  const logMsg = await (taskLogsChannel as TextChannel).messages.fetch(row.log_message_id).catch(() => null);
                  if (logMsg && logMsg.embeds.length > 0) {
                    const orig = logMsg.embeds[0];
                    const newEmbed = EmbedBuilder.from(orig)
                      .setColor(COLORS.SUCCESS)
                      .setTitle(`✅ Submission #${subId} Accepted — Auto-Approved (24h)`)
                      .setFooter({ text: `Submission #${subId} • Auto-accepted after 24h — $${reward.toFixed(2)} transferred to available` });
                    await logMsg.edit({ embeds: [newEmbed], components: [] });
                  }
                }
              } catch (err) {
                logger.warn({ err, subId }, "Failed to update Discord log message on 24h auto-accept");
              }
            }
          }
        } else if (liveness.liveStatus === "deleted" || liveness.liveStatus === "removed") {
          await db.execute(
            sql`UPDATE submissions
                SET live_status = ${liveness.liveStatus},
                    last_checked_at = NOW(),
                    live_status_changed_at = NOW()
                WHERE id = ${subId} AND review_status = 'pending'`
          );
        }
      }
    } catch (err) {
      logger.error({ err }, "Pending processor error (24h pending auto-decide branch)");
    }

    // -----------------------------------------------------------------------
    // Branch 4: Automated Referral Reconciliation Sweep (throttled to every 30m)
    // Catches any referrals where the referred user completed an accepted &
    // live task that moved to available, but referral completion wasn't
    // triggered or succeeded at event-time.
    // -----------------------------------------------------------------------
    const nowMs = Date.now();
    if (nowMs - lastReferralSweepAt >= 30 * 60 * 1000) {
      lastReferralSweepAt = nowMs;
      try {
        const pendingReferralRows = await db.execute<{
          referred_discord_id: string;
          referred_user_id: number;
        }>(sql`
          SELECT r.referred_discord_id, u.id AS referred_user_id
            FROM referrals r
            JOIN users u ON u.discord_id = r.referred_discord_id
           WHERE r.status != 'completed'
             AND r.reward_paid = false
             AND EXISTS (
               SELECT 1 FROM submissions s
                WHERE s.discord_id = r.referred_discord_id
                  AND s.review_status = 'accepted'
                  AND s.moved_to_available = 1
                  AND s.live_status = 'live'
             )
           LIMIT 25
        `);

        for (const row of pendingReferralRows.rows) {
          try {
            const ref = await tryCompleteReferral(row.referred_discord_id, Number(row.referred_user_id));
            if (ref.completed) {
              logger.info(
                {
                  referrerDiscordId: ref.referrerDiscordId,
                  referredDiscordId: ref.referredDiscordId,
                  reward: ref.referrerReward,
                },
                "Reconciliation sweeper: automatically completed referral"
              );
              await notifyReferralCompletion(client, ref);
            }
          } catch (subErr) {
            logger.warn({ subErr, referredDiscordId: row.referred_discord_id }, "Reconciliation sweeper: tryCompleteReferral failed");
          }
        }
      } catch (err) {
        logger.error({ err }, "Pending processor error (referral reconciliation branch)");
      }
    }

  return { ok: true, acceptedProcessed, holdProcessed };
}
