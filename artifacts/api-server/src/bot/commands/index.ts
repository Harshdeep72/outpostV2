import {
  SlashCommandBuilder,
  ContextMenuCommandBuilder,
  ApplicationCommandType,
  ChannelType,
} from "discord.js";
import { TASK_TYPES, COIN_CHOICES } from "../constants.js";

const TASK_TYPE_LABELS: Record<string, string> = {
  comment: "Reddit: Comment",
  post: "Reddit: Post",
  upvote: "Reddit: Upvote",
  share: "Reddit: Share",
  join: "Reddit: Join",
  twitter_follow: "Twitter: Follow",
  twitter_like: "Twitter: Like",
  twitter_retweet: "Twitter: Retweet",
  twitter_reply: "Twitter: Reply",
  twitter_tweet: "Twitter: Tweet",
  quora_answer: "Quora: Answer",
  quora_follow: "Quora: Follow",
  quora_upvote: "Quora: Upvote",
};

function buildDigest(): SlashCommandBuilder {
  const b = new SlashCommandBuilder()
    .setName("digest")
    .setDescription("Opt in/out of the once-a-day DM digest of your earnings & new tasks")
    .setDMPermission(true);
  b.addSubcommand((s) => s.setName("on").setDescription("Turn the daily digest DM on"));
  b.addSubcommand((s) => s.setName("off").setDescription("Turn the daily digest DM off"));
  b.addSubcommand((s) => s.setName("status").setDescription("Check whether the digest is on"));
  return b;
}

export function getCommandBuilders(): (SlashCommandBuilder | ContextMenuCommandBuilder)[] {
  const verify = new SlashCommandBuilder()
    .setName("verify")
    .setDescription("Post the public verification panel (admin/mod only)");

  const setup = new SlashCommandBuilder()
    .setName("setup")
    .setDescription("Bootstrap categories/channels/roles");

  const createtask = new SlashCommandBuilder()
    .setName("createtask")
    .setDescription("Open the task creation modal")
    .addStringOption((o) =>
      o.setName("type").setDescription("Task type").setRequired(true)
        .addChoices(...TASK_TYPES.map((t) => ({ name: TASK_TYPE_LABELS[t] ?? t, value: t })))
    )
    .addNumberOption((o) =>
      o.setName("reward").setDescription("Reward amount ($0.01–$1000)").setRequired(true)
        .setMinValue(0.01).setMaxValue(1000)
    )
    .addIntegerOption((o) =>
      o.setName("time_limit").setDescription("Minutes to complete after claiming (5–1440, default 60)")
        .setMinValue(5).setMaxValue(1440)
    )
    .addIntegerOption((o) =>
      o.setName("hold_hours").setDescription("Hours to hold payout after acceptance (0–720, default 24 = 24 hours)")
        .setMinValue(0).setMaxValue(720)
    )
    .addIntegerOption((o) =>
      o.setName("min_trust").setDescription("Minimum trust score required to claim (0–500, default 0)")
        .setMinValue(0).setMaxValue(500)
    )
    .addBooleanOption((o) =>
      o.setName("cooldown_enabled")
        .setDescription("Apply task cooldown to this task (default true; off = no cooldown)")
        .setRequired(false)
    )
    .addAttachmentOption((o) =>
      o.setName("image").setDescription("Optional reference image — shown on the task card").setRequired(false)
    );

  const bulktask = new SlashCommandBuilder()
    .setName("bulktask")
    .setDescription("Create multiple tasks from a Google Sheets URL or pasted CSV")
    .addStringOption((o) =>
      o.setName("sheets_url")
        .setDescription("Public Google Sheets URL (omit to paste CSV manually)")
        .setRequired(false)
    )
    .addStringOption((o) =>
      o.setName("date")
        .setDescription("Daily ledger date (e.g. 17.11.2026). Omit to auto-pick latest date in sheet")
        .setRequired(false)
    )
    .addStringOption((o) =>
      o.setName("schedule_time_ist")
        .setDescription("Schedule drop time in IST (e.g. 19:30, 7:30 PM, tomorrow 14:00, in 2h)")
        .setRequired(false)
    )
    .addIntegerOption((o) =>
      o.setName("interval_minutes")
        .setDescription("Drip-feed: minutes between each task drop (0 = post all at once, default 0, max 1440)")
        .setMinValue(0).setMaxValue(1440).setRequired(false)
    )
    .addIntegerOption((o) =>
      o.setName("max_claims_per_user")
        .setDescription("Max tasks a user can claim in this campaign (0 = unlimited, default 3 scaled by linked accounts)")
        .setMinValue(0).setMaxValue(100).setRequired(false)
    );

  const scheduletask = new SlashCommandBuilder()
    .setName("scheduletask")
    .setDescription("Schedule a task campaign to drop at a specific time in IST (UTC+05:30)")
    .addStringOption((o) =>
      o.setName("time_ist")
        .setDescription("Schedule drop time in IST (e.g. 19:30, 7:30 PM, tomorrow 14:00, in 2h)")
        .setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("sheets_url")
        .setDescription("Public Google Sheets URL (omit to paste CSV manually)")
        .setRequired(false)
    )
    .addStringOption((o) =>
      o.setName("date")
        .setDescription("Daily ledger date (e.g. 17.11.2026). Omit to auto-pick latest date in sheet")
        .setRequired(false)
    )
    .addIntegerOption((o) =>
      o.setName("interval_minutes")
        .setDescription("Drip-feed: minutes between each task drop (0 = post all at scheduled time, max 1440)")
        .setMinValue(0).setMaxValue(1440).setRequired(false)
    )
    .addIntegerOption((o) =>
      o.setName("max_claims_per_user")
        .setDescription("Max tasks a user can claim in this campaign (0 = unlimited, default 3 scaled by linked accounts)")
        .setMinValue(0).setMaxValue(100).setRequired(false)
    );

  const scheduledtasks = new SlashCommandBuilder()
    .setName("scheduledtasks")
    .setDescription("View all pending scheduled campaign drops in the queue (mod/admin only)");

  const cancelscheduled = new SlashCommandBuilder()
    .setName("cancelscheduled")
    .setDescription("Cancel a pending scheduled campaign drop before it posts (mod/admin only)")
    .addIntegerOption((o) =>
      o.setName("campaign_id")
        .setDescription("Campaign ID to cancel (found via /scheduledtasks)")
        .setRequired(true)
        .setMinValue(1)
    )
    .addStringOption((o) =>
      o.setName("reason")
        .setDescription("Reason for cancellation (optional)")
        .setRequired(false)
        .setMaxLength(300)
    );

  const referral = new SlashCommandBuilder()
    .setName("referral")
    .setDescription("View your referral code and earnings stats")
    .setDMPermission(true);

  const referralUse = new SlashCommandBuilder()
    .setName("referraluse")
    .setDescription("Apply a referral code before verifying")
    .setDMPermission(true)
    .addStringOption((o) =>
      o.setName("code").setDescription("Referral code (8 characters)").setRequired(true).setMaxLength(8)
    );

  const setupi = new SlashCommandBuilder()
    .setName("setupi")
    .setDescription("Save UPI ID for auto-payouts (India)")
    .setDMPermission(true)
    .addStringOption((o) =>
      o.setName("upi_id").setDescription("Your UPI ID (e.g. username@bank)").setRequired(true)
    );

  const setgcash = new SlashCommandBuilder()
    .setName("setgcash")
    .setDescription("Save GCash number for auto-payouts (Philippines)")
    .setDMPermission(true)
    .addStringOption((o) =>
      o.setName("number").setDescription("Your 11-digit GCash number (e.g. 09171234567)").setRequired(true)
    );

  const setwallet = new SlashCommandBuilder()
    .setName("setwallet")
    .setDescription("Save your USDT (BEP-20) wallet address for payouts")
    .setDMPermission(true)
    .addStringOption((o) =>
      o.setName("coin").setDescription("Coin").setRequired(true)
        .addChoices(
          { name: "USDT", value: "USDT" },
        )
    )
    .addStringOption((o) =>
      o.setName("address").setDescription("USDT address on BEP-20 / BNB Smart Chain (0x...)").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("network").setDescription("Chain / network (BEP-20 only)")
        .setRequired(false)
        .addChoices(
          { name: "BEP20 (BNB Smart Chain) — USDT", value: "BEP20" },
        )
    );

  const setpaypal = new SlashCommandBuilder()
    .setName("setpaypal")
    .setDescription("Save your PayPal email address for payouts")
    .setDMPermission(true)
    .addStringOption((o) =>
      o.setName("email").setDescription("Your PayPal account email address").setRequired(true)
    );

  const wallet = new SlashCommandBuilder()
    .setName("wallet")
    .setDescription("Show a public wallet card")
    .setDMPermission(true)
    .addUserOption((o) => o.setName("user").setDescription("User to look up (defaults to you)"));

  const leaderboard = new SlashCommandBuilder()
    .setName("leaderboard")
    .setDescription("Manually refresh the leaderboard");

  const resetleaderboard = new SlashCommandBuilder()
    .setName("resetleaderboard")
    .setDescription("Repost a fresh leaderboard message");

  const addmod = new SlashCommandBuilder()
    .setName("addmod")
    .setDescription("Add Mod role to a user")
    .addUserOption((o) => o.setName("user").setDescription("User to promote").setRequired(true));

  const removemod = new SlashCommandBuilder()
    .setName("removemod")
    .setDescription("Remove Mod role from a user")
    .addUserOption((o) => o.setName("user").setDescription("User to demote").setRequired(true));

  const addadmin = new SlashCommandBuilder()
    .setName("addadmin")
    .setDescription("Add Admin role to a user")
    .addUserOption((o) => o.setName("user").setDescription("User to promote").setRequired(true));

  const flag = new SlashCommandBuilder()
    .setName("flag")
    .setDescription("Flag a user (blocks task claiming and payouts)")
    .addUserOption((o) => o.setName("user").setDescription("User to flag").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason (optional)"));

  const unflag = new SlashCommandBuilder()
    .setName("unflag")
    .setDescription("Clear a user's flag")
    .addUserOption((o) => o.setName("user").setDescription("User to unflag").setRequired(true));

  const disableclaim = new SlashCommandBuilder()
    .setName("disableclaim")
    .setDescription("Disable task claiming for a specific user (admin/mod only)")
    .addUserOption((o) => o.setName("user").setDescription("User to disable task claiming for").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason for disabling claims (optional)"));

  const enableclaim = new SlashCommandBuilder()
    .setName("enableclaim")
    .setDescription("Re-enable task claiming for a user (admin/mod only)")
    .addUserOption((o) => o.setName("user").setDescription("User to re-enable task claiming for").setRequired(true));

  const blockclaim = new SlashCommandBuilder()
    .setName("blockclaim")
    .setDescription("Disable task claiming for a specific user (alias for /disableclaim)")
    .addUserOption((o) => o.setName("user").setDescription("User to disable task claiming for").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason for disabling claims (optional)"));

  const unblockclaim = new SlashCommandBuilder()
    .setName("unblockclaim")
    .setDescription("Re-enable task claiming for a user (alias for /enableclaim)")
    .addUserOption((o) => o.setName("user").setDescription("User to re-enable task claiming for").setRequired(true));

  const profile = new SlashCommandBuilder()
    .setName("profile")
    .setDescription("View a user's Reddit profile, karma, and earnings")
    .setDMPermission(true)
    .addUserOption((o) => o.setName("user").setDescription("User to look up (defaults to you)"));

  const massdm = new SlashCommandBuilder()
    .setName("massdm")
    .setDescription("Send a DM to server members or one specific user (admin/mod only)")
    .addUserOption((o) =>
      o.setName("user")
        .setDescription("DM only this user (skips the target group)")
        .setRequired(false)
    )
    .addStringOption((o) =>
      o.setName("target")
        .setDescription("Who should receive the DM? (ignored if `user` is set)")
        .setRequired(false)
        .addChoices(
          { name: "Verified members only", value: "verified" },
          { name: "Non-verified members only", value: "unverified" },
          { name: "Everyone (verified + non-verified)", value: "all" },
        )
    );

  const sendstats = new SlashCommandBuilder()
    .setName("sendstats")
    .setDescription("Post each verified user a personalized task-stats card in their workspace channel");

  const notifywalletmigration = new SlashCommandBuilder()
    .setName("notifywalletmigration")
    .setDescription("DM users with legacy crypto wallets to re-save with a network (admin only)");

  const taskhistory = new SlashCommandBuilder()
    .setName("taskhistory")
    .setDescription("Show tasks created by an admin or yourself")
    .addUserOption((o) => o.setName("user").setDescription("Admin to look up (defaults to you)"));

  const payouthistory = new SlashCommandBuilder()
    .setName("payouthistory")
    .setDescription("Show a user's own earning history (submissions they made)")
    .addUserOption((o) => o.setName("user").setDescription("User to look up (defaults to you)"));

  const adminpayouthistory = new SlashCommandBuilder()
    .setName("adminpayouthistory")
    .setDescription("Show payout reviews handled by an admin (reviewer view)")
    .addUserOption((o) => o.setName("user").setDescription("Admin to look up (defaults to you)"));

  const canceltask = new SlashCommandBuilder()
    .setName("canceltask")
    .setDescription("Cancel an open task by ID (admin/mod only)")
    .addIntegerOption((o) =>
      o.setName("task_id").setDescription("ID of the task to cancel").setRequired(true).setMinValue(1)
    )
    .addStringOption((o) =>
      o.setName("reason").setDescription("Reason for cancellation (shown to claimers)").setRequired(false)
    );

  const cancelcampaign = new SlashCommandBuilder()
    .setName("cancelcampaign")
    .setDescription("Cancel all open tasks in a campaign (admin/mod only)")
    .addIntegerOption((o) =>
      o.setName("campaign_id").setDescription("ID of the campaign to cancel").setRequired(true).setMinValue(1)
    )
    .addStringOption((o) =>
      o.setName("reason").setDescription("Reason for cancellation (shown to claimers)").setRequired(false)
    );

  const campaignstatus = new SlashCommandBuilder()
    .setName("campaignstatus")
    .setDescription("Check remaining unclaimed tasks and progress in a campaign (admin/mod only)")
    .addIntegerOption((o) =>
      o.setName("campaign_id").setDescription("Campaign ID (leave blank for latest active campaign)").setRequired(false).setMinValue(1)
    );

  const activeclaims = new SlashCommandBuilder()
    .setName("activeclaims")
    .setDescription("List all users who claimed a task and haven't submitted yet (admin/mod only)")
    .addIntegerOption((o) =>
      o.setName("campaign_id").setDescription("Filter by Campaign ID (leave blank for all active claims)").setRequired(false).setMinValue(1)
    );

  const updatekarma = new SlashCommandBuilder()
    .setName("updatekarma")
    .setDescription("Sync Reddit karma across all tabs in the worker Google Sheet (admin/mod only)")
    .addStringOption((o) =>
      o.setName("sheet_id").setDescription("Optional Google Sheet ID override").setRequired(false)
    );

  const assigntask = new SlashCommandBuilder()
    .setName("assigntask")
    .setDescription("Directly assign an unclaimed task to a specific user (admin/mod only)")
    .addUserOption((o) =>
      o.setName("user").setDescription("User to assign the task to").setRequired(true)
    )
    .addIntegerOption((o) =>
      o.setName("task_id").setDescription("Task ID to assign").setRequired(true).setMinValue(1)
    );

  const joinerguide = new SlashCommandBuilder()
    .setName("joinerguide")
    .setDescription("Post the interactive joiner quick-start guide with verification button (admin/mod only)")
    .addChannelOption((o) =>
      o.setName("channel").setDescription("Channel to post into (defaults to current channel)").setRequired(false)
    );

  const verifyuser = new SlashCommandBuilder()
    .setName("verifyuser")
    .setDescription("Manually verify or unverify a Discord user (admin/mod only)")
    .addUserOption((o) =>
      o.setName("user").setDescription("The Discord user to verify or unverify").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("action")
        .setDescription("What to do")
        .setRequired(true)
        .addChoices(
          { name: "Verify (grant verified role)", value: "verify" },
          { name: "Unverify (remove verified role)", value: "unverify" },
        )
    )
    .addStringOption((o) =>
      o.setName("reddit_username")
        .setDescription("Reddit username to link (required when verifying without prior link)")
        .setRequired(false)
        .setMaxLength(20)
    );

  const unlinkreddit = new SlashCommandBuilder()
    .setName("unlinkreddit")
    .setDescription("Unlink a Reddit account from a Discord user (Staff only)")
    .setDefaultMemberPermissions(0x20) // MANAGE_GUILD
    .addUserOption((o) =>
      o.setName("user").setDescription("The Discord user to unlink the Reddit account from").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("reddit_username")
        .setDescription("Reddit username to unlink (optional if user only has 1 account)")
        .setRequired(false)
        .setAutocomplete(true)
        .setMaxLength(30)
    );

  const ping = new SlashCommandBuilder()
    .setName("ping")
    .setDescription("Show bot latency, DB speed, proxy status, and cache stats")
    .setDMPermission(true);

  const stats = new SlashCommandBuilder()
    .setName("stats")
    .setDescription("Show community stats — total earnings, tasks completed, top earner this week")
    .setDMPermission(true);

  const testurl = new SlashCommandBuilder()
    .setName("testurl")
    .setDescription("Run a Reddit proof URL through the full validation system and show the result (admin only)")
    .addStringOption((o) =>
      o.setName("url").setDescription("Full Reddit comment or post URL to test").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("reddit_username")
        .setDescription("Reddit username to check authorship against (leave blank to skip author check)")
        .setRequired(false)
        .setMaxLength(20)
    );

  const health = new SlashCommandBuilder()
    .setName("health")
    .setDescription("Deep health check — DB latency, proxy success rate, Reddit API status (admin only)");

  const addbalance = new SlashCommandBuilder()
    .setName("addbalance")
    .setDescription("Add money to a user's available balance (admin only)")
    .addUserOption((o) => o.setName("user").setDescription("User to credit").setRequired(true))
    .addNumberOption((o) =>
      o
        .setName("amount")
        .setDescription("Amount to add (e.g. 5.00)")
        .setRequired(true)
        .setMinValue(0.01)
        .setMaxValue(10000),
    )
    .addStringOption((o) => o.setName("reason").setDescription("Reason (shown to user in DM)"));

  const removebalance = new SlashCommandBuilder()
    .setName("removebalance")
    .setDescription("Remove money from a user's available balance (admin only)")
    .addUserOption((o) => o.setName("user").setDescription("User to debit").setRequired(true))
    .addNumberOption((o) =>
      o
        .setName("amount")
        .setDescription("Amount to remove (e.g. 5.00)")
        .setRequired(true)
        .setMinValue(0.01)
        .setMaxValue(10000),
    )
    .addStringOption((o) => o.setName("reason").setDescription("Reason (shown to user in DM)"));

  const checksubmission = new SlashCommandBuilder()
    .setName("checksubmission")
    .setDescription("Manually re-check a submission's Reddit liveness right now (mod/admin only)")
    .addIntegerOption((o) =>
      o.setName("id")
        .setDescription("Submission ID to check (the number shown in task-logs, e.g. 1255)")
        .setRequired(true)
        .setMinValue(1)
    );

  const submission = new SlashCommandBuilder()
    .setName("submission")
    .setDescription("View details of a submission (review status, reward, proof, etc.) (mod/admin only)")
    .addIntegerOption((o) =>
      o.setName("id")
        .setDescription("Submission ID to view (e.g. 1902)")
        .setRequired(false)
        .setMinValue(1)
    )
    .addUserOption((o) =>
      o.setName("user")
        .setDescription("User whose latest submission to view")
        .setRequired(false)
    );

  const approvesubmission = new SlashCommandBuilder()
    .setName("approvesubmission")
    .setDescription("Manually approve a wrongly-rejected submission and credit the reward (mod/admin only)")
    .addIntegerOption((o) =>
      o.setName("id")
        .setDescription("Submission ID to approve (e.g. 1284)")
        .setRequired(true)
        .setMinValue(1)
    );

  const rejectsubmission = new SlashCommandBuilder()
    .setName("rejectsubmission")
    .setDescription("Reject a submission by Submission ID or Task ID, even if accepted by the bot (mod/admin only)")
    .setDefaultMemberPermissions(0x20)
    .addIntegerOption((o) =>
      o.setName("id")
        .setDescription("Submission ID to reject (e.g. 1284)")
        .setRequired(false)
        .setMinValue(1)
    )
    .addIntegerOption((o) =>
      o.setName("task_id")
        .setDescription("Task ID to reject the submission for (e.g. 790)")
        .setRequired(false)
        .setMinValue(1)
    )
    .addUserOption((o) =>
      o.setName("user")
        .setDescription("Optional worker (needed if the task has multiple submissions)")
        .setRequired(false)
    )
    .addStringOption((o) =>
      o.setName("reason")
        .setDescription("Reason for rejecting the submission")
        .setRequired(false)
        .setMaxLength(500)
    );

  const reopenslot = new SlashCommandBuilder()
    .setName("reopenslot")
    .setDescription("Reopen a task slot held by a rejected submission, making it claimable again (mod/admin only)")
    .addIntegerOption((o) =>
      o.setName("submission_id")
        .setDescription("ID of the rejected submission whose task slot should be freed (e.g. 1284)")
        .setRequired(true)
        .setMinValue(1)
    )
    .addStringOption((o) =>
      o.setName("reason")
        .setDescription("Reason for reopening (recorded in audit log)")
        .setRequired(false)
        .setMaxLength(300)
    );

  const mystatus = new SlashCommandBuilder()
    .setName("mystatus")
    .setDescription("View your pending submissions — reward, live status, and time until payout")
    .setDMPermission(true);

  const myhold = new SlashCommandBuilder()
    .setName("myhold")
    .setDescription("View your pending hold submissions and exact payout unlock countdowns")
    .setDMPermission(true);

  const mypayment = new SlashCommandBuilder()
    .setName("mypayment")
    .setDescription("View your saved payout destinations (UPI, GCash, PayPal, USDT)")
    .setDMPermission(true);

  const paymentmethod = new SlashCommandBuilder()
    .setName("paymentmethod")
    .setDescription("View your saved payout destinations (UPI, GCash, PayPal, USDT)")
    .setDMPermission(true);

  const drops = new SlashCommandBuilder()
    .setName("drops")
    .setDescription("View daily task drop schedule, timezone timings, and tips to catch new drops")
    .setDMPermission(true);

  const processholds = new SlashCommandBuilder()
    .setName("processholds")
    .setDescription("Force-run the pending holds processor immediately (admin only)");

  const earlypayout = new SlashCommandBuilder()
    .setName("earlypayout")
    .setDescription("Audit recent submissions on Reddit, approve live ones early, and prepare payout list (admin only)");

  const forcepayout = new SlashCommandBuilder()
    .setName("forcepayout")
    .setDescription("Manually trigger the weekly bulk payout process (admin only)");

  const requeue = new SlashCommandBuilder()
    .setName("requeue")
    .setDescription("Bulk move inconclusive hold-end submissions back to pending_hold (admin only)");

  const adminsetupi = new SlashCommandBuilder()
    .setName("adminsetupi")
    .setDescription("[Admin] Set or overwrite a user's UPI ID")
    .setDefaultMemberPermissions(0x20) // MANAGE_GUILD
    .setDMPermission(false)
    .addUserOption((o) =>
      o.setName("user").setDescription("The user whose UPI ID to update").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("upi_id").setDescription("New UPI ID (e.g. name@bank)").setRequired(true)
    );

  const adminsetgcash = new SlashCommandBuilder()
    .setName("adminsetgcash")
    .setDescription("[Admin] Set or overwrite a user's GCash number")
    .setDefaultMemberPermissions(0x20)
    .setDMPermission(false)
    .addUserOption((o) =>
      o.setName("user").setDescription("The user whose GCash number to update").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("number").setDescription("New 11-digit GCash number (e.g. 09171234567)").setRequired(true)
    );

  const adminsetwallet = new SlashCommandBuilder()
    .setName("adminsetwallet")
    .setDescription("[Admin] Set or overwrite a user's USDT (BEP-20) address")
    .setDefaultMemberPermissions(0x20)
    .setDMPermission(false)
    .addUserOption((o) =>
      o.setName("user").setDescription("The user whose wallet to update").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("address").setDescription("New BEP-20 address (0x...)").setRequired(true)
    );

  const adminsetpaypal = new SlashCommandBuilder()
    .setName("adminsetpaypal")
    .setDescription("[Admin] Set or overwrite a user's PayPal email")
    .setDefaultMemberPermissions(0x20)
    .setDMPermission(false)
    .addUserOption((o) =>
      o.setName("user").setDescription("The user whose PayPal email to update").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("email").setDescription("New PayPal email address").setRequired(true)
    );

  const verifiedlist = new SlashCommandBuilder()
    .setName("verifiedlist")
    .setDescription("[Admin] List all verified Reddit accounts with clickable profile links")
    .setDefaultMemberPermissions(0x20)
    .setDMPermission(false);

  const flair = new SlashCommandBuilder()
    .setName("flair")
    .setDescription("Choose or remove your Reddit-style community flair")
    .setDMPermission(false);

  const sendflairpicker = new SlashCommandBuilder()
    .setName("sendflairpicker")
    .setDescription("[Admin] Send a permanent community flair picker embed in this channel")
    .setDefaultMemberPermissions(0x20)
    .setDMPermission(false);

  const syncsheet = new SlashCommandBuilder()
    .setName("syncsheet")
    .setDescription("Auto-fetch tasks from Master Google Sheet and post or schedule with 1 click (Admin/Mod)")
    .setDefaultMemberPermissions(0x20)
    .setDMPermission(false)
    .addStringOption((o) =>
      o.setName("date").setDescription("Date section in sheet (e.g. 20.11.2026). Omit to auto-pick latest date")
    )
    .addStringOption((o) =>
      o.setName("action")
        .setDescription("Action to take (default: interactive preview with buttons)")
        .addChoices(
          { name: "Preview with buttons (default)", value: "preview" },
          { name: "Post tasks now (immediate drop)", value: "post_now" },
          { name: "Schedule drop (requires time_ist)", value: "schedule" },
        )
    )
    .addStringOption((o) =>
      o.setName("time_ist").setDescription("Drop time in IST (e.g. 19:30, 7:30 PM, tomorrow 14:00, in 2h)")
    )
    .addIntegerOption((o) =>
      o.setName("interval_minutes").setDescription("Drip interval: minutes between each task drop (0 = all at once, default 0)").setMinValue(0).setMaxValue(1440)
    )
    .addIntegerOption((o) =>
      o.setName("max_claims_per_user").setDescription("Max tasks a worker can claim (default 3, scaled by accounts)").setMinValue(1).setMaxValue(100)
    )
    .addStringOption((o) =>
      o.setName("sheet_url").setDescription("Override Master Google Sheet URL")
    );

  const dropsheet = new SlashCommandBuilder()
    .setName("dropsheet")
    .setDescription("Quick 1-click drop from Master Google Sheet (alias for /syncsheet)")
    .setDefaultMemberPermissions(0x20)
    .setDMPermission(false)
    .addStringOption((o) =>
      o.setName("date").setDescription("Date section in sheet (e.g. 20.11.2026). Omit to auto-pick latest date")
    )
    .addStringOption((o) =>
      o.setName("time_ist").setDescription("Drop time in IST (e.g. 19:30, 7:30 PM, in 2h). Omit to post now")
    )
    .addIntegerOption((o) =>
      o.setName("interval_minutes").setDescription("Drip interval: minutes between each task drop (default 0)").setMinValue(0).setMaxValue(1440)
    );

  const setmastersheet = new SlashCommandBuilder()
    .setName("setmastersheet")
    .setDescription("[Admin] Set the default Master Google Sheet URL for automated drops")
    .setDefaultMemberPermissions(0x20)
    .setDMPermission(false)
    .addStringOption((o) =>
      o.setName("url").setDescription("The public Google Sheets URL").setRequired(true)
    );

  const workspace = new SlashCommandBuilder()
    .setName("workspace")
    .setDescription("Jump to any worker's private workspace channel without scrolling the channel list")
    .addUserOption((o) =>
      o.setName("user").setDescription("Worker's Discord mention or tag")
    )
    .addStringOption((o) =>
      o.setName("worker").setDescription("Search worker by Discord username or Reddit username").setAutocomplete(true)
    )
    .addStringOption((o) =>
      o.setName("reddit").setDescription("Reddit username (e.g. u/username)")
    );

  const ws = new SlashCommandBuilder()
    .setName("ws")
    .setDescription("Quick jump to a worker's workspace channel (alias for /workspace)")
    .addUserOption((o) =>
      o.setName("user").setDescription("Worker's Discord mention or tag")
    )
    .addStringOption((o) =>
      o.setName("worker").setDescription("Search worker by Discord or Reddit username").setAutocomplete(true)
    );

  const checkreddit = new SlashCommandBuilder()
    .setName("checkreddit")
    .setDescription("Check if your linked Reddit accounts (or any username) are active or shadowbanned")
    .addStringOption((o) =>
      o.setName("username").setDescription("Optional Reddit username to check (leave blank to check your linked accounts)").setRequired(false)
    );

  const cleartasks = new SlashCommandBuilder()
    .setName("cleartasks")
    .setDescription("Clear all messages in #tasks to declutter the channel (Staff only)")
    .addIntegerOption((o) =>
      o.setName("amount")
        .setDescription("Number of messages to delete (leave blank to clear all)")
        .setMinValue(1)
        .setMaxValue(500)
        .setRequired(false)
    )
    .addChannelOption((o) =>
      o.setName("channel")
        .setDescription("Target channel to clear (defaults to #tasks)")
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(false)
    )
    .addBooleanOption((o) =>
      o.setName("keep_pins")
        .setDescription("Keep pinned messages (default: true)")
        .setRequired(false)
    );

  const purgetasks = new SlashCommandBuilder()
    .setName("purgetasks")
    .setDescription("Alias for /cleartasks — clear messages in #tasks (Staff only)")
    .addIntegerOption((o) =>
      o.setName("amount")
        .setDescription("Number of messages to delete (leave blank to clear all)")
        .setMinValue(1)
        .setMaxValue(500)
        .setRequired(false)
    )
    .addChannelOption((o) =>
      o.setName("channel")
        .setDescription("Target channel to clear (defaults to #tasks)")
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(false)
    )
    .addBooleanOption((o) =>
      o.setName("keep_pins")
        .setDescription("Keep pinned messages (default: true)")
        .setRequired(false)
    );

  const openWorkspaceContext = new ContextMenuCommandBuilder()
    .setName("Open Workspace")
    .setType(ApplicationCommandType.User);

  return [
    verify, setup, createtask, bulktask, scheduletask, scheduledtasks, cancelscheduled, referral, referralUse,
    setupi, setgcash, setwallet, setpaypal, wallet, leaderboard, resetleaderboard,
    addmod, removemod, addadmin, flag, unflag,
    disableclaim, enableclaim, blockclaim, unblockclaim,
    profile, massdm, sendstats, notifywalletmigration, taskhistory, payouthistory, adminpayouthistory,
    canceltask, cancelcampaign, campaignstatus, activeclaims, updatekarma, assigntask, joinerguide, verifyuser, unlinkreddit,
    ping, stats, health, testurl, addbalance, removebalance,
    checksubmission, submission, approvesubmission, rejectsubmission, reopenslot, mystatus, myhold, drops, processholds, earlypayout, forcepayout, requeue,
    mypayment, paymentmethod,
    adminsetupi, adminsetgcash, adminsetwallet, adminsetpaypal, verifiedlist,
    flair, sendflairpicker,
    syncsheet, dropsheet, setmastersheet,
    workspace, ws, checkreddit, cleartasks, purgetasks, openWorkspaceContext,
    buildDigest(),
  ] as unknown as (SlashCommandBuilder | ContextMenuCommandBuilder)[];
}
