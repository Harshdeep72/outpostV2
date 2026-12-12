#!/usr/bin/env node
// ===========================================================================
// Payout ops: clear pending submissions, revert a pending payout batch,
// delete the stale Discord cards, then trigger a fresh payout run.
// ---------------------------------------------------------------------------
// WHY local and not a script inside the api-server: this box cannot open a
// TCP connection to Neon (5432 is filtered), so drizzle/pg is unusable here.
// Neon's HTTP SQL endpoint and Discord's REST API both work. Everything in
// this file is one of those two calls; nothing re-implements payout logic —
// the actual run is delegated to POST /admin/payouts/run on the live service.
//
// SAFETY
//   * Dry run by default. Nothing mutates without --apply.
//   * The withdrawal revert is ONE statement (CTE + UPDATE) so a refund and
//     the row deletion cannot land separately. Money is never stranded.
//   * A code is printed per phase; --only=<phase> reruns a single phase.
// ===========================================================================

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const ENV_PATH = process.env.PAYOUT_ENV || "/home/harshdeep/outpostV2/.env";

function loadEnv(path) {
  const out = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const env = loadEnv(ENV_PATH);
const DATABASE_URL = env.DATABASE_URL;
if (!DATABASE_URL) throw new Error(`DATABASE_URL missing from ${ENV_PATH}`);

// postgresql://u:p@host/db?params → https://host/sql   (credentials ride in a header)
const CONN_STRING = DATABASE_URL;
const NEON_HTTP = (() => {
  const u = new URL(DATABASE_URL);
  return `https://${u.host}/sql`;
})();

const BOT_TOKEN = env.DISCORD_BOT_TOKEN;
const GUILD_ID = env.DISCORD_GUILD_ID || "1565314110621753495";
const WITHDRAWAL_LOG_CHANNEL_ID = env.WITHDRAWAL_LOG_CHANNEL_ID || "1565661347914453034";
const API_BASE = process.env.OUTPOST_API_URL || "https://outpost-api-l9bm.onrender.com";
const SERVICE_KEY = env.KARMA_SYNC_KEY || env.KARMA_OSINT_KEY || "";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const only = (args.find((a) => a.startsWith("--only=")) || "").split("=")[1] || "all";
const acceptIds = (args.find((a) => a.startsWith("--accept=")) || "").split("=")[1] || "";
const rejectIds = (args.find((a) => a.startsWith("--reject=")) || "").split("=")[1] || "";
const revertRange = (args.find((a) => a.startsWith("--revert=")) || "").split("=")[1] || "291:307";
const triggerRun = !args.includes("--no-run");

const [rFrom, rTo] = revertRange.split(":").map((n) => parseInt(n, 10));

// --- Neon HTTP SQL ---------------------------------------------------------
async function sql(query, params = []) {
  const res = await fetch(NEON_HTTP, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Neon-Connection-String": CONN_STRING },
    body: JSON.stringify({ query, params }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Neon HTTP ${res.status}: ${JSON.stringify(body).slice(0, 400)}`);
  return body.rows ?? [];
}

// --- Discord REST ----------------------------------------------------------
async function discord(method, path, body) {
  const res = await fetch(`https://discord.com/api/v10${path}`, {
    method,
    headers: {
      Authorization: `Bot ${BOT_TOKEN}`,
      "Content-Type": "application/json",
      "X-Audit-Log-Reason": "payout reprocess: stale pending batch",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, body: text.slice(0, 200) };
  return { ok: true, data: text ? JSON.parse(text) : null };
}

const money = (n) => `$${Number(n).toFixed(2)}`;
const tag = (s) => s.replace(/^\s+|\s+$/g, "");

// --- Phase 1: pending submissions -----------------------------------------
async function phaseSubmissions() {
  const rows = await sql(`
    SELECT s.id, s.user_id, s.discord_id, u.discord_username, s.reward,
           s.review_status, s.live_status
      FROM submissions s LEFT JOIN users u ON u.id = s.user_id
     WHERE s.review_status IN ('pending','pending_hold','under_review')
     ORDER BY s.id`);

  console.log(`\n=== Phase 1 · pending submissions (${rows.length}) ===`);
  const live = [], dead = [], unknown = [];
  for (const r of rows) {
    const bucket = r.live_status === "live" ? live : r.live_status === "deleted" || r.live_status === "removed" ? dead : unknown;
    bucket.push(r);
    console.log(`  #${r.id} ${tag(r.discord_username || r.discord_id)} ${money(r.reward)} ${r.review_status}/${r.live_status}`);
  }

  const accept = acceptIds ? acceptIds.split(",").map(Number) : live.map((r) => r.id);
  const reject = rejectIds ? rejectIds.split(",").map(Number) : dead.map((r) => r.id);
  const acceptTotal = rows.filter((r) => accept.includes(r.id)).reduce((s, r) => s + Number(r.reward), 0);
  const rejectTotal = rows.filter((r) => reject.includes(r.id)).reduce((s, r) => s + Number(r.reward), 0);

  console.log(`  accept ${accept.join(",") || "-"}  → credits ${money(acceptTotal)} pending→available`);
  console.log(`  reject ${reject.join(",") || "-"}  → clears ${money(rejectTotal)} pending`);
  console.log(`  left pending (unverified liveness): ${unknown.map((r) => `#${r.id}`).join(" ") || "-"}`);

  if (!APPLY) return { accept, reject, unknown: unknown.map((r) => r.id) };

  if (accept.length) {
    await sql(`
      UPDATE submissions
         SET review_status = 'accepted', live_status = 'live', moved_to_available = 1,
             paid_at = NOW(), last_checked_at = NOW(),
             review_reason = 'Approved for payout by operator (liveness confirmed)'
       WHERE id = ANY($1::int[])`, [accept]);
    await sql(`
      UPDATE users u
         SET balance_pending   = GREATEST(0, u.balance_pending - agg.total),
             balance_available = u.balance_available + agg.total,
             total_earned      = u.total_earned + agg.total,
             trust_score       = LEAST(1000, u.trust_score + 2)
        FROM (SELECT user_id, SUM(reward) total FROM submissions
               WHERE id = ANY($1::int[]) GROUP BY user_id) agg
       WHERE u.id = agg.user_id`, [accept]);
  }
  if (reject.length) {
    await sql(`
      UPDATE submissions
         SET review_status = 'rejected', last_checked_at = NOW(),
             review_reason = COALESCE('Comment is ' || live_status || ' on Reddit', review_reason)
       WHERE id = ANY($1::int[])`, [reject]);
    await sql(`
      UPDATE users u
         SET balance_pending = GREATEST(0, u.balance_pending - agg.total)
        FROM (SELECT user_id, SUM(reward) total FROM submissions
               WHERE id = ANY($1::int[]) GROUP BY user_id) agg
       WHERE u.id = agg.user_id`, [reject]);
  }
  console.log(`  applied: ${accept.length} accepted, ${reject.length} rejected.`);
  return { accept, reject, unknown: unknown.map((r) => r.id) };
}

// --- Phase 2: revert the pending payout batch ------------------------------
async function phaseRevert() {
  const rows = await sql(`
    SELECT id, user_id, discord_id, amount, method, log_message_id
      FROM withdrawals
     WHERE id BETWEEN $1 AND $2 AND status = 'pending'
     ORDER BY id`, [rFrom, rTo]);

  const total = rows.reduce((s, r) => s + Number(r.amount), 0);
  console.log(`\n=== Phase 2 · revert withdrawals #${rFrom}–#${rTo} ===`);
  console.log(`  ${rows.length} pending rows, ${money(total)} to refund`);
  if (!rows.length) return { rows, total: 0 };

  if (!APPLY) {
    for (const r of rows) console.log(`  #${r.id} user ${r.user_id} ${money(r.amount)} ${r.method} card=${r.log_message_id || "-"}`);
    return { rows, total };
  }

  // One statement: delete the rows and credit the refund in the same tx.
  const reverted = await sql(`
    WITH wd AS (
      DELETE FROM withdrawals
       WHERE id BETWEEN $1 AND $2 AND status = 'pending'
      RETURNING id, user_id, amount
    ), refund AS (
      UPDATE users u
         SET balance_available = u.balance_available + agg.total
        FROM (SELECT user_id, SUM(amount) total FROM wd GROUP BY user_id) agg
       WHERE u.id = agg.user_id
      RETURNING u.id
    )
    SELECT (SELECT count(*) FROM wd)::int AS rows_deleted,
           (SELECT count(*) FROM refund)::int AS users_refunded,
           (SELECT COALESCE(SUM(amount),0) FROM wd)::text AS total`,
    [rFrom, rTo]);

  console.log(`  reverted: ${JSON.stringify(reverted[0])}`);
  return { rows, total };
}

// --- Phase 3: delete the stale cards ---------------------------------------
async function phasePurge(rows) {
  const ids = [...new Set(rows.map((r) => r.log_message_id).filter(Boolean))];
  console.log(`\n=== Phase 3 · delete ${ids.length} stale payout cards ===`);
  if (!ids.length) return { deleted: 0, failed: 0 };
  if (!APPLY) { console.log(`  would delete: ${ids.join(" ")}`); return { deleted: 0, failed: 0 }; }

  let deleted = 0, failed = 0;
  for (const id of ids) {
    // A single delete per card trips the bucket on a 17-card purge; retry the
    // 429 instead of counting it failed and leaving an orphan card behind.
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await discord("DELETE", `/channels/${WITHDRAWAL_LOG_CHANNEL_ID}/messages/${id}`);
      if (r.ok || r.status === 404) { deleted++; break; }   // 404 = already gone
      if (r.status === 429) {
        const wait = (JSON.parse(r.body)?.retry_after ?? 1) * 1000;
        await new Promise((s) => setTimeout(s, wait + 250));
        continue;
      }
      failed++;
      console.log(`  ! ${id} → ${r.status} ${r.body}`);
      break;
    }
  }
  console.log(`  deleted ${deleted}, failed ${failed}`);
  return { deleted, failed };
}

// --- Phase 4: post the fresh payout run ------------------------------------
async function phaseRun() {
  console.log(`\n=== Phase 4 · fresh payout run ===`);
  if (!triggerRun) { console.log("  skipped (--no-run)"); return; }
  if (!APPLY) { console.log(`  would POST ${API_BASE}/api/admin/payouts/run`); return; }

  const res = await fetch(`${API_BASE}/api/admin/payouts/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": SERVICE_KEY },
    body: JSON.stringify({ force: true }),
  });
  const body = await res.text();
  console.log(`  ${res.status} ${body.slice(0, 600)}`);
}

// --- main ------------------------------------------------------------------
async function main() {
  const stamp = createHash("sha256").update(String(Date.now())).digest("hex").slice(0, 8);
  console.log(`payout reprocess · run ${stamp} · mode=${APPLY ? "APPLY" : "DRY RUN"} · only=${only}`);
  console.log(`db=${NEON_HTTP.replace(/\/\/[^@]*@/, "//***@")} channel=${WITHDRAWAL_LOG_CHANNEL_ID} guild=${GUILD_ID}`);

  if (only === "all" || only === "subs") await phaseSubmissions();
  let rows = [];
  if (only === "all" || only === "revert") {
    const out = await phaseRevert();
    rows = out.rows;
  }
  if (only === "all" || only === "purge") {
    if (!rows.length) {
      rows = await sql(`SELECT id, log_message_id FROM withdrawals WHERE id BETWEEN $1 AND $2`, [rFrom, rTo]);
    }
    await phasePurge(rows);
  }
  if (only === "all" || only === "run") await phaseRun();

  const summary = await sql(`
    SELECT
      (SELECT count(*) FROM withdrawals WHERE status='pending')::int AS pending_wd,
      (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status='pending')::text AS pending_amt,
      (SELECT count(*) FROM submissions WHERE review_status IN ('pending','pending_hold'))::int AS pending_subs,
      (SELECT count(*) FROM users WHERE balance_available > 0)::int AS users_with_balance`);
  console.log(`\nstate: ${JSON.stringify(summary[0])}`);
}

main().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});
