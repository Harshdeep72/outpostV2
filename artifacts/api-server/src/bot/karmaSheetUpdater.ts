import { google } from "googleapis";
import { getGoogleOAuthClient } from "../lib/googleOAuth.js";
import { logger } from "../lib/logger.js";

const DEFAULT_KARMA_SHEET_ID = "1zIC1yK_xc8jXqZt5r0Ys8VDjT1Y4Sp_hduQ0Fo8ILYs";
const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000; // Every 6 hours
const BATCH_SIZE = 5; // Small batches so Vercel serverless finishes in ~1-3s without timing out

let started = false;
let running = false;

export interface TabUpdateResult {
  tab: string;
  updated: number;
  failed: number;
  skippedReason?: string;
  headers?: string[];
}

export interface KarmaSheetRunSummary {
  ok: boolean;
  error?: string;
  spreadsheetTitle?: string;
  tabsProcessed: number;
  totalUpdated: number;
  totalFailed: number;
  tabs: TabUpdateResult[];
}

function colIndexToA1(idx: number): string {
  let n = idx + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function findHeaderCol(headers: string[], matchers: string[], exclude: string[] = []): number {
  const lower = headers.map((h) => h.trim().toLowerCase());
  // Exact match first
  for (const m of matchers) {
    const idx = lower.findIndex((h) => h === m && !exclude.some((ex) => h.includes(ex)));
    if (idx !== -1) return idx;
  }
  // Substring match
  for (const m of matchers) {
    const idx = lower.findIndex((h) => h.includes(m) && !exclude.some((ex) => h.includes(ex)));
    if (idx !== -1) return idx;
  }
  return -1;
}

export async function runKarmaSheetUpdate(spreadsheetId?: string): Promise<KarmaSheetRunSummary> {
  if (running) {
    return {
      ok: false,
      error: "Karma sheet update is already running.",
      tabsProcessed: 0,
      totalUpdated: 0,
      totalFailed: 0,
      tabs: [],
    };
  }
  running = true;

  try {
    const auth = await getGoogleOAuthClient();
    if (!auth) {
      return {
        ok: false,
        error: "Google OAuth is not connected in the dashboard.",
        tabsProcessed: 0,
        totalUpdated: 0,
        totalFailed: 0,
        tabs: [],
      };
    }

    const sheetId = (spreadsheetId || process.env.KARMA_SPREADSHEET_ID || DEFAULT_KARMA_SHEET_ID).trim();
    const sheetsApi = google.sheets({ version: "v4", auth });

    const meta = await sheetsApi.spreadsheets.get({
      spreadsheetId: sheetId,
      fields: "properties.title,sheets.properties.title",
    });

    const spreadsheetTitle = meta.data.properties?.title || sheetId;
    const tabTitles = (meta.data.sheets || [])
      .map((s) => s.properties?.title)
      .filter((t): t is string => Boolean(t));

    const osintBase = (process.env.REDDIT_OSINT_URL || "https://redditapi-two.vercel.app").replace(/\/+$/, "");
    const tabs: TabUpdateResult[] = [];
    let totalUpdated = 0;
    let totalFailed = 0;

    for (const tab of tabTitles) {
      try {
        const rangeRes = await sheetsApi.spreadsheets.values.get({
          spreadsheetId: sheetId,
          range: `'${tab.replace(/'/g, "''")}'!A1:Z500`,
        });

        const rows = (rangeRes.data.values || []) as string[][];
        if (rows.length < 2) {
          tabs.push({ tab, updated: 0, failed: 0, skippedReason: "No data rows" });
          continue;
        }

        const headers = rows[0].map((c) => String(c ?? "").trim());
        const userCol = findHeaderCol(headers, ["reddit", "username", "account", "user", "profile", "link"]);
        const totalCol = findHeaderCol(headers, ["total karma", "karma"], ["post", "link", "comment"]);
        const postCol = findHeaderCol(headers, ["post karma", "link karma"]);
        const commentCol = findHeaderCol(headers, ["comment karma"]);
        const ageCol = findHeaderCol(headers, ["age", "days"]);
        const statusCol = findHeaderCol(headers, ["status", "state"]);
        const updatedCol = findHeaderCol(headers, ["updated", "last checked", "synced"]);

        if (userCol === -1) {
          tabs.push({ tab, updated: 0, failed: 0, skippedReason: "No username column found", headers });
          continue;
        }
        if (totalCol === -1 && postCol === -1 && commentCol === -1) {
          tabs.push({ tab, updated: 0, failed: 0, skippedReason: "No karma column found", headers });
          continue;
        }

        const targets: { rowNum: number; rawUser: string }[] = [];
        for (let r = 1; r < rows.length; r++) {
          const rawUser = String(rows[r]?.[userCol] ?? "").trim();
          if (!rawUser) continue;
          targets.push({ rowNum: r + 1, rawUser });
        }

        if (targets.length === 0) {
          tabs.push({ tab, updated: 0, failed: 0, skippedReason: "No accounts listed" });
          continue;
        }

        const updates: { range: string; values: (string | number)[][] }[] = [];
        let tabUpdated = 0;
        let tabFailed = 0;
        const nowStr = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
        const quotedTab = `'${tab.replace(/'/g, "''")}'`;

        for (let i = 0; i < targets.length; i += BATCH_SIZE) {
          const chunk = targets.slice(i, i + BATCH_SIZE);
          try {
            const resp = await fetch(`${osintBase}/api/external/batch/karma`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ usernames: chunk.map((c) => c.rawUser) }),
              signal: AbortSignal.timeout(25_000),
            });
            if (!resp.ok) {
              tabFailed += chunk.length;
              continue;
            }
            const json = (await resp.json()) as {
              results?: Record<string, { success?: boolean; data?: Record<string, any> | null }>;
            };
            const results = json.results || {};

            for (const item of chunk) {
              const entry = results[item.rawUser];
              const d = entry?.data;
              if (!d) {
                tabFailed++;
                continue;
              }
              if (totalCol !== -1 && d.total_karma !== undefined) {
                updates.push({ range: `${quotedTab}!${colIndexToA1(totalCol)}${item.rowNum}`, values: [[d.total_karma]] });
              }
              if (postCol !== -1 && d.link_karma !== undefined) {
                updates.push({ range: `${quotedTab}!${colIndexToA1(postCol)}${item.rowNum}`, values: [[d.link_karma]] });
              }
              if (commentCol !== -1 && d.comment_karma !== undefined) {
                updates.push({ range: `${quotedTab}!${colIndexToA1(commentCol)}${item.rowNum}`, values: [[d.comment_karma]] });
              }
              if (ageCol !== -1 && d.account_age_days !== undefined) {
                updates.push({ range: `${quotedTab}!${colIndexToA1(ageCol)}${item.rowNum}`, values: [[d.account_age_days]] });
              }
              if (statusCol !== -1 && d.status) {
                updates.push({ range: `${quotedTab}!${colIndexToA1(statusCol)}${item.rowNum}`, values: [[d.status]] });
              }
              if (updatedCol !== -1) {
                updates.push({ range: `${quotedTab}!${colIndexToA1(updatedCol)}${item.rowNum}`, values: [[nowStr]] });
              }
              tabUpdated++;
            }
          } catch (batchErr) {
            logger.warn({ err: (batchErr as Error).message, tab }, "Karma batch fetch failed");
            tabFailed += chunk.length;
          }
        }

        if (updates.length > 0) {
          await sheetsApi.spreadsheets.values.batchUpdate({
            spreadsheetId: sheetId,
            requestBody: {
              valueInputOption: "USER_ENTERED",
              data: updates,
            },
          });
        }

        totalUpdated += tabUpdated;
        totalFailed += tabFailed;
        tabs.push({ tab, updated: tabUpdated, failed: tabFailed });
      } catch (tabErr) {
        logger.warn({ err: (tabErr as Error).message, tab }, "Failed updating karma for sheet tab");
        tabs.push({ tab, updated: 0, failed: 0, skippedReason: (tabErr as Error).message });
      }
    }

    logger.info({ spreadsheetTitle, tabsProcessed: tabs.length, totalUpdated, totalFailed }, "Karma sheet auto-update complete");
    return {
      ok: true,
      spreadsheetTitle,
      tabsProcessed: tabs.length,
      totalUpdated,
      totalFailed,
      tabs,
    };
  } catch (err) {
    logger.error({ err }, "runKarmaSheetUpdate failed");
    return {
      ok: false,
      error: (err as Error).message,
      tabsProcessed: 0,
      totalUpdated: 0,
      totalFailed: 0,
      tabs: [],
    };
  } finally {
    running = false;
  }
}

export function startKarmaSheetUpdater(): void {
  if (started) return;
  started = true;

  // Initial sync 90s after boot, then every 6 hours
  setTimeout(() => {
    void runKarmaSheetUpdate();
  }, 90_000).unref();

  setInterval(() => {
    void runKarmaSheetUpdate();
  }, UPDATE_INTERVAL_MS).unref();

  logger.info({ intervalHours: UPDATE_INTERVAL_MS / 3600000 }, "Karma sheet auto-updater started");
}
