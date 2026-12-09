import {
  type Client,
  type Interaction,
  InteractionType,
} from "discord.js";
import { upsertUserSmart } from "./db.js";
import { logger } from "../lib/logger.js";

import { handleVerifyCommand, handleVerifyStart, handleVerifyModal, handleVerifyAccept, handleVerifyReject, handleVerifyRejectReason, handleVerifyRevoke, handleVerifyDismiss, handleVerifyUnlinkAccount, handleAdminVerifyCommand, handleUnlinkRedditCommand, handleUnlinkRedditAutocomplete } from "./handlers/verification.js";
import { handleCreateTaskCommand, handleTaskCreateModal, handleTaskClaim, handleTaskDetails, handleAssignTaskCommand, handleClaimSubmit, handleClaimCopy, handleClaimReject, handleClaimRejectModal, handleClaimCommentRemoved, handleClaimSubmitModal, handleSubAccept, handleSubReject, handleSubFlag, handleSubReviewReason, handleCampaignClaimNext, handleSubEdit, handleSubEditModal } from "./handlers/tasks.js";
import { handleWalletCommand, handleSetupI, handleSetGcash, handleSetWallet, handleSetPaypal, handleAdminSetUpi, handleAdminSetGcash, handleAdminSetWallet, handleAdminSetPaypal, handleMyPaymentCommand } from "./handlers/wallet.js";
import { handleSetupCommand, handleAddMod, handleRemoveMod, handleAddAdmin, handleFlagUser, handleUnflagUser, handleDisableClaim, handleEnableClaim, handleAddBalance, handleRemoveBalance, handleNotifyWalletMigration, handleCheckSubmission, handleSubmissionCommand, handleSubmissionSelect, handleApproveSubmission, handleRejectSubmission, handleReopenSlot, handleProcessHolds, handleEarlyPayout, handleForcePayout, handleRequeueCommand, handleVerifiedListCommand, handleClearTasksCommand } from "./handlers/admin.js";
import { handleMyStatusCommand } from "./handlers/mystatus.js";
import { handleDropsCommand } from "./handlers/drops.js";
import { handleLeaderboardCommand, handleResetLeaderboard, handleLeaderboardPageButton } from "./handlers/leaderboard.js";
import { handleWdApprove, handleWdCreatorPay, handleWdReject, handleWdRejectReason } from "./handlers/withdrawals.js";
import { handleBulkTaskCommand, handleBulkTaskCsvModal, handleListScheduledCommand, handleCancelScheduledCommand } from "./handlers/bulktask.js";
import { handleReferralCommand, handleReferralUseCommand } from "./handlers/referral.js";
import { handleProfileCommand } from "./handlers/profile.js";
import { handleDigestCommand } from "./handlers/digest.js";
import { handleMassDmCommand, handleMassDmModal } from "./handlers/massdm.js";
import { handleSendStatsCommand, handleStatsPageButton } from "./handlers/sendStats.js";
import { handleTaskHistoryCommand, handlePayoutHistoryCommand, handleAdminPayoutHistoryCommand } from "./handlers/history.js";
import { handlePingCommand } from "./handlers/ping.js";
import { handleStatsCommand } from "./handlers/stats.js";
import { handleHealthCommand } from "./handlers/health.js";
import { handleJoinerGuideCommand } from "./handlers/joinerGuide.js";
import { handleCancelTaskCommand, handleCancelCampaignCommand, handleCancelCampaignButton, handleCampaignStatusCommand, handleActiveClaimsCommand, handleUpdateKarmaCommand } from "./handlers/canceltask.js";
import { handleTestUrlCommand } from "./handlers/testurl.js";
import { handleFlairCommand, handleSendFlairPickerCommand, handleFlairSelect } from "./handlers/flair.js";
import { handleCheckRedditCommand } from "./handlers/checkreddit.js";
import { handleSyncSheetCommand, handleSheetSyncButton, handleSheetSyncSelect, handleSheetSyncScheduleModal, handleSetMasterSheetCommand } from "./handlers/sheetSync.js";
import { handleWorkspaceCommand, handleWorkspaceAutocomplete, handleOpenWorkspaceContextMenu, handleWorkspaceButton } from "./handlers/workspaceFinder.js";

const SLOW_HANDLER_MS = 800;

async function timed(label: string, fn: () => Promise<unknown>): Promise<void> {
  const start = Date.now();
  try {
    await fn();
  } finally {
    const dur = Date.now() - start;
    if (dur > SLOW_HANDLER_MS) {
      logger.warn({ handler: label, durationMs: dur }, "Slow handler");
    }
  }
}

export function registerInteractionHandler(client: Client) {
  client.on("interactionCreate", async (interaction: Interaction) => {
    try {
      if (interaction.guild && interaction.user) {
        upsertUserSmart(interaction.user.id, interaction.user.username).catch((err) => {
          logger.warn({ err, userId: interaction.user.id }, "Background upsertUser failed");
        });
      }

      if (interaction.isChatInputCommand()) {
        const name = interaction.commandName;
        if (name === "ping") return await timed(name, () => handlePingCommand(interaction));
        if (name === "verify") return await timed(name, () => handleVerifyCommand(interaction));
        if (name === "verifyuser") return await timed(name, () => handleAdminVerifyCommand(interaction));
        if (name === "unlinkreddit") return await timed(name, () => handleUnlinkRedditCommand(interaction));
        if (name === "setup") return await timed(name, () => handleSetupCommand(interaction));
        if (name === "createtask") return await timed(name, () => handleCreateTaskCommand(interaction));
        if (name === "bulktask") return await timed(name, () => handleBulkTaskCommand(interaction));
        if (name === "scheduletask") return await timed(name, () => handleBulkTaskCommand(interaction));
        if (name === "syncsheet" || name === "dropsheet") return await timed(name, () => handleSyncSheetCommand(interaction));
        if (name === "setmastersheet") return await timed(name, () => handleSetMasterSheetCommand(interaction));
        if (name === "scheduledtasks") return await timed(name, () => handleListScheduledCommand(interaction));
        if (name === "cancelscheduled") return await timed(name, () => handleCancelScheduledCommand(interaction));
        if (name === "canceltask") return await timed(name, () => handleCancelTaskCommand(interaction));
        if (name === "cancelcampaign") return await timed(name, () => handleCancelCampaignCommand(interaction));
        if (name === "campaignstatus") return await timed(name, () => handleCampaignStatusCommand(interaction));
        if (name === "activeclaims") return await timed(name, () => handleActiveClaimsCommand(interaction));
        if (name === "updatekarma") return await timed(name, () => handleUpdateKarmaCommand(interaction));
        if (name === "assigntask") return await timed(name, () => handleAssignTaskCommand(interaction));
        if (name === "joinerguide") return await timed(name, () => handleJoinerGuideCommand(interaction));
        if (name === "referral") return await timed(name, () => handleReferralCommand(interaction));
        if (name === "referraluse") return await timed(name, () => handleReferralUseCommand(interaction));
        if (name === "setupi")      return await timed(name, () => handleSetupI(interaction));
        if (name === "adminsetupi") return await timed(name, () => handleAdminSetUpi(interaction));
        if (name === "setgcash")    return await timed(name, () => handleSetGcash(interaction));
        if (name === "adminsetgcash") return await timed(name, () => handleAdminSetGcash(interaction));
        if (name === "setwallet")   return await timed(name, () => handleSetWallet(interaction));
        if (name === "adminsetwallet") return await timed(name, () => handleAdminSetWallet(interaction));
        if (name === "setpaypal")   return await timed(name, () => handleSetPaypal(interaction));
        if (name === "adminsetpaypal") return await timed(name, () => handleAdminSetPaypal(interaction));
        if (name === "wallet") return await timed(name, () => handleWalletCommand(interaction));
        if (name === "leaderboard") return await timed(name, () => handleLeaderboardCommand(interaction));
        if (name === "resetleaderboard") return await timed(name, () => handleResetLeaderboard(interaction));
        if (name === "addmod") return await timed(name, () => handleAddMod(interaction));
        if (name === "removemod") return await timed(name, () => handleRemoveMod(interaction));
        if (name === "addadmin") return await timed(name, () => handleAddAdmin(interaction));
        if (name === "flag") return await timed(name, () => handleFlagUser(interaction));
        if (name === "unflag") return await timed(name, () => handleUnflagUser(interaction));
        if (name === "disableclaim" || name === "blockclaim") return await timed(name, () => handleDisableClaim(interaction));
        if (name === "enableclaim" || name === "unblockclaim") return await timed(name, () => handleEnableClaim(interaction));
        if (name === "profile") return await timed(name, () => handleProfileCommand(interaction));
        if (name === "digest") return await timed(name, () => handleDigestCommand(interaction));
        if (name === "massdm") return await timed(name, () => handleMassDmCommand(interaction));
        if (name === "sendstats") return await timed(name, () => handleSendStatsCommand(interaction));
        if (name === "notifywalletmigration") return await timed(name, () => handleNotifyWalletMigration(interaction));
        if (name === "taskhistory") return await timed(name, () => handleTaskHistoryCommand(interaction));
        if (name === "payouthistory") return await timed(name, () => handlePayoutHistoryCommand(interaction));
        if (name === "adminpayouthistory") return await timed(name, () => handleAdminPayoutHistoryCommand(interaction));
        if (name === "stats") return await timed(name, () => handleStatsCommand(interaction));
        if (name === "health") return await timed(name, () => handleHealthCommand(interaction));
        if (name === "testurl") return await timed(name, () => handleTestUrlCommand(interaction));
        if (name === "addbalance") return await timed(name, () => handleAddBalance(interaction));
        if (name === "removebalance") return await timed(name, () => handleRemoveBalance(interaction));
        if (name === "checksubmission") return await timed(name, () => handleCheckSubmission(interaction));
        if (name === "submission") return await timed(name, () => handleSubmissionCommand(interaction));
        if (name === "approvesubmission") return await timed(name, () => handleApproveSubmission(interaction));
        if (name === "rejectsubmission") return await timed(name, () => handleRejectSubmission(interaction));
        if (name === "reopenslot") return await timed(name, () => handleReopenSlot(interaction));
        if (name === "mystatus" || name === "myhold") return await timed(name, () => handleMyStatusCommand(interaction));
        if (name === "mypayment" || name === "paymentmethod") return await timed(name, () => handleMyPaymentCommand(interaction));
        if (name === "drops") return await timed(name, () => handleDropsCommand(interaction));
        if (name === "processholds") return await timed(name, () => handleProcessHolds(interaction));
        if (name === "earlypayout") return await timed(name, () => handleEarlyPayout(interaction));
        if (name === "forcepayout") return await timed(name, () => handleForcePayout(interaction));
        if (name === "requeue") return await timed(name, () => handleRequeueCommand(interaction));
        if (name === "verifiedlist") return await timed(name, () => handleVerifiedListCommand(interaction));
        if (name === "flair") return await timed(name, () => handleFlairCommand(interaction));
        if (name === "sendflairpicker") return await timed(name, () => handleSendFlairPickerCommand(interaction));
        if (name === "workspace" || name === "ws") return await timed(name, () => handleWorkspaceCommand(interaction));
        if (name === "checkreddit" || name === "checkaccount") return await timed(name, () => handleCheckRedditCommand(interaction));
        if (name === "cleartasks" || name === "purgetasks") return await timed(name, () => handleClearTasksCommand(interaction));
        logger.warn({ name }, "Unknown command");
        return;
      }

      if (interaction.isUserContextMenuCommand()) {
        if (interaction.commandName === "Open Workspace") {
          return await timed("context:Open Workspace", () => handleOpenWorkspaceContextMenu(interaction));
        }
      }

      if (interaction.isAutocomplete()) {
        const name = interaction.commandName;
        if (name === "workspace" || name === "ws") {
          return await handleWorkspaceAutocomplete(interaction);
        }
        if (name === "unlinkreddit") {
          return await handleUnlinkRedditAutocomplete(interaction);
        }
        return;
      }

      if (interaction.isStringSelectMenu()) {
        const [scope, action] = interaction.customId.split(":");
        const tag = `select:${scope}:${action}`;
        if (scope === "sub" && action === "select") {
          return await timed(tag, () => handleSubmissionSelect(interaction));
        }
        if (scope === "flair" && action === "select") {
          return await timed(tag, () => handleFlairSelect(interaction));
        }
        if (scope === "sheetsync" && action === "select") {
          return await timed(tag, () => handleSheetSyncSelect(interaction));
        }
      }

      if (interaction.isButton()) {
        const [scope, action, ...rest] = interaction.customId.split(":");
        const p1 = rest[0] ?? "";
        const p2 = rest[1] ?? "";
        const tag = `btn:${scope}:${action}`;

        if (scope === "sheetsync") {
          return await timed(tag, () => handleSheetSyncButton(interaction, action, p1));
        }

        if (scope === "ws") {
          return await timed(tag, () => handleWorkspaceButton(interaction, action, p1));
        }

        if (scope === "verify") {
          if (action === "start") return await timed(tag, () => handleVerifyStart(interaction));
          // verify:accept:<discordId>[:<redditUsernameLower>]
          // p2 is empty for legacy (pre-deploy) in-flight buttons —
          // handleVerifyAccept falls back to legacy behavior when missing.
          if (action === "accept") return await timed(tag, () => handleVerifyAccept(interaction, p1, p2));
          if (action === "reject") return await timed(tag, () => handleVerifyReject(interaction, p1));
          if (action === "revoke") return await timed(tag, () => handleVerifyRevoke(interaction, p1));
          if (action === "dismiss") return await timed(tag, () => handleVerifyDismiss(interaction));
          // verify:unlinkacc:<discordId>:<redditUsernameLower> — unlink a
          // single additional Reddit account from the verification log.
          if (action === "unlinkacc") return await timed(tag, () => handleVerifyUnlinkAccount(interaction, p1, p2));
        }

        if (scope === "task") {
          if (action === "claim") return await timed(tag, () => handleTaskClaim(interaction, parseInt(p1)));
          if (action === "details") return await timed(tag, () => handleTaskDetails(interaction, parseInt(p1)));
        }

        if (scope === "campaign") {
          if (action === "claimnext") return await timed(tag, () => handleCampaignClaimNext(interaction, parseInt(p1)));
          if (action === "cancelconfirm" || action === "cancelabort") {
            return await timed(tag, () => handleCancelCampaignButton(interaction, action, p1, p2));
          }
        }

        if (scope === "claim") {
          if (action === "submit") return await timed(tag, () => handleClaimSubmit(interaction, parseInt(p1)));
          if (action === "submitforce") return await timed(tag, () => handleClaimSubmit(interaction, parseInt(p1), { force: true }));
          if (action === "dismiss") return await interaction.deferUpdate().catch(() => {});
          if (action === "copy") return await timed(tag, () => handleClaimCopy(interaction, parseInt(p1), "comment"));
          if (action === "copytitle") return await timed(tag, () => handleClaimCopy(interaction, parseInt(p1), "title"));
          if (action === "copybody") return await timed(tag, () => handleClaimCopy(interaction, parseInt(p1), "body"));
          if (action === "reject") return await timed(tag, () => handleClaimReject(interaction, parseInt(p1)));
          if (action === "commentremoved") return await timed(tag, () => handleClaimCommentRemoved(interaction, parseInt(p1)));
        }

        // Disabled placeholder buttons we put on a workspace message after
        // rejection — silently ack so Discord doesn't show a red error.
        if (scope === "noop") {
          await interaction.deferUpdate().catch(() => {});
          return;
        }

        if (scope === "sub") {
          if (action === "accept") return timed(tag, () => handleSubAccept(interaction, parseInt(p1)));
          if (action === "reject") return timed(tag, () => handleSubReject(interaction, parseInt(p1)));
          if (action === "flag") return timed(tag, () => handleSubFlag(interaction, parseInt(p1)));
          if (action === "edit") return timed(tag, () => handleSubEdit(interaction, parseInt(p1)));
        }

        if (scope === "stats") {
          // Paginated /sendstats card — `page` advances, `noop` is the
          // (disabled) middle indicator that should never actually fire.
          if (action === "page") return timed(tag, () => handleStatsPageButton(interaction, p1, p2));
          if (action === "noop") {
            await interaction.deferUpdate().catch(() => {});
            return;
          }
        }

        if (scope === "lb") {
          // Paginated leaderboard channel post — `page:N` switches page,
          // `noop` is the (disabled) middle "Page X / Y" indicator.
          if (action === "page") return await timed(tag, () => handleLeaderboardPageButton(interaction, p1));
          if (action === "noop") {
            await interaction.deferUpdate().catch(() => {});
            return;
          }
        }

        if (scope === "wd") {
          if (action === "approve") return await timed(tag, () => handleWdApprove(interaction, parseInt(p1)));
          if (action === "reject") return await timed(tag, () => handleWdReject(interaction, parseInt(p1)));
          if (action === "cpay") {
            const parts = interaction.customId.split(":");
            return await timed(tag, () => handleWdCreatorPay(interaction, parseInt(parts[2]!), parseInt(parts[3]!)));
          }
        }

        logger.warn({ customId: interaction.customId }, "Unknown button interaction");
        return;
      }

      if (interaction.isModalSubmit()) {
        const parts = interaction.customId.split(":");
        const scope = parts[0];
        const action = parts[1];
        const tag = `modal:${scope}:${action}`;

        if (scope === "verify") {
          if (action === "modal") return await timed(tag, () => handleVerifyModal(interaction));
          if (action === "rejectreason") return await timed(tag, () => handleVerifyRejectReason(interaction, parts[2]!, parts[3]!));
        }

        if (scope === "task" && action === "create") {
          // Phase 2 added a `cooldownEnabled` ("1"|"0") flag. Old in-flight
          // customIds (pre-deploy modals) had 7 segments; new format has 8
          // (type,reward,slots,time,hold,trust,cd,nonce). The length check
          // distinguishes them so we don't break old modals after deploy.
          const rest = parts.slice(2);
          const hasCooldown = rest.length >= 8;
          const [type, reward, slots, time, hold, trust] = rest;
          const cooldownEnabled = hasCooldown ? rest[6] !== "0" : true;
          const nonce = hasCooldown ? rest[7] : rest[6];
          return await timed(tag, () => handleTaskCreateModal(
            interaction,
            type!,
            parseFloat(reward!),
            parseInt(slots!),
            parseInt(time!),
            parseInt(hold!),
            parseInt(trust!),
            cooldownEnabled,
            nonce
          ));
        }

        if (scope === "claim" && action === "submitmodal") {
          return await timed(tag, () => handleClaimSubmitModal(interaction, parseInt(parts[2]!)));
        }

        if (scope === "claim" && action === "rejectmodal") {
          return await timed(tag, () => handleClaimRejectModal(interaction, parseInt(parts[2]!)));
        }

        if (scope === "sub" && action === "reason") {
          const subAction = parts[2] as "reject" | "flag";
          return await timed(tag, () => handleSubReviewReason(interaction, subAction, parseInt(parts[3]!)));
        }

        if (scope === "sub" && action === "editmodal") {
          return await timed(tag, () => handleSubEditModal(interaction, parseInt(parts[2]!)));
        }

        if (scope === "wd" && action === "reason") {
          return await timed(tag, () => handleWdRejectReason(interaction, parseInt(parts[2]!)));
        }

        if (scope === "bulktask" && action === "csvmodal") {
          return await timed(tag, () => handleBulkTaskCsvModal(interaction));
        }

        if (scope === "sheetsync" && action === "schedmodal") {
          return await timed(tag, () => handleSheetSyncScheduleModal(interaction, parts[2]!));
        }

        if (scope === "massdm" && action === "modal") {
          return await timed(tag, () => handleMassDmModal(interaction, parts[2], parts[3]));
        }

        logger.warn({ customId: interaction.customId }, "Unknown modal interaction");
        return;
      }
    } catch (err: any) {
      const raw = String(err?.message ?? err ?? "unknown error");
      // Silently ignore Discord 10062 "Unknown interaction" (interaction expired after 3 seconds)
      if (err?.code === 10062 || raw.includes("10062")) {
        return;
      }
      logger.error({ err, customId: (interaction as any).customId ?? (interaction as any).commandName }, "Interaction handler error");
      const isMissingTable = /relation ".*" does not exist/i.test(raw);
      const userMessage = isMissingTable
        ? "❌ The database isn't set up yet. An admin needs to run the database migration (`pnpm --filter @workspace/db push`) so the bot's tables exist."
        : `❌ Something went wrong: \`${raw.slice(0, 300)}\``;
      try {
        const i = interaction as any;
        if (typeof i.isModalSubmit === "function" && i.isModalSubmit() && !i.deferred && !i.replied) {
          await i.reply({ content: userMessage, flags: 64 }).catch(() => {});
        } else if (i.deferred && !i.replied) {
          await i.editReply({ content: userMessage }).catch(() => {});
        } else if (i.replied) {
          await i.followUp({ content: userMessage, flags: 64 }).catch(() => {});
        } else if (typeof i.reply === "function") {
          await i.reply({ content: userMessage, flags: 64 }).catch(() => {});
        }
      } catch {}
    }
  });
}
