// ===========================================================================
// Karma sheet sync — keeps every worker tab's Reddit karma current.
// ---------------------------------------------------------------------------
// The sheet is operator-owned and NON-uniform: one tab per worker, columns in
// whatever order that worker built them, header rows sometimes merged to two
// rows, usernames sometimes pasted as `u/name` or as a full profile URL.
// So this module never assumes a fixed layout. Per tab it:
//
//   1. Scans the first rows to find the real header row (most label hits).
//   2. Scores every column by "how many of its values parse as a Reddit
//      username" and picks the winner — not by header text alone.
//   3. Maps karma/age/status/updated columns from header text, merging a
//      two-row header ("Karma" + "Post") when present.
//   4. Reads the ENTIRE tab (no fixed 500-row window).
//   5. Dedupes usernames ACROSS every tab, resolves each name once, then
//      fans the result back out to every row that references it.
//
// Rows are re-read on every run, so accounts added to the sheet are picked up
// automatically and removed rows are simply absent — no bookkeeping, no stale
// row indices. Banned/deleted accounts get a status update and keep their last
// known karma instead of being silently zeroed.
//
// Writes are column-block updates (one range per column per tab), not one
// range per cell, so a 3 000-row sheet stays far inside the Sheets write
// quota.
//
// Auth: the Google account connected in the dashboard
// (`system_settings.google_oauth_user`), same account that creates campaign
// sheets. No service-account key, no separate login.
// ===========================================================================

import { google, type sheets_v4 } from "googleapis";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { getGoogleOAuthClient } from "../lib/googleOAuth.js";
import { logger } from "../lib/logger.js";
import { lastProviderError, lastSessionWarning, resolveKarma, syncProxiesToKarmaApi, warmUpKarmaApi } from "./redditKarmaResolver.js";
import { getProxies } from "../lib/settings.js";
import {
  detectHeader,
  extractUsername,
  mapColumns,
  type ColumnMap,
  type DetectedHeader,
  type TabColumnMap,
} from "./sheetLayout.js";

export type { TabColumnMap } from "./sheetLayout.js";

/** The karma workbook: one tab per worker. */
const DEFAULT_KARMA_SHEET_ID = "1zIC1yK_xc8jXqZt5r0Ys8VDjT1Y4Sp_hduQ0Fo8ILYs";
// A slice-based run is minutes long, so the schedule is minutes too. The hours
// variable is kept so an existing deployment keeps working unchanged.
const UPDATE_INTERVAL_MS = process.env.KARMA_SYNC_INTERVAL_MINUTES
  ? Math.max(5, Number(process.env.KARMA_SYNC_INTERVAL_MINUTES)) * 60 * 1000
  : Math.max(15, Number(process.env.KARMA_SYNC_INTERVAL_HOURS ?? 6)) * 60 * 60 * 1000;
const HEADER_SCAN_ROWS = 6;
const MAX_WRITE_RANGES_PER_CALL = 40;
const LAST_RUN_KEY = "karma_sheet_last_run";

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------


export interface TabUpdateResult {
  tab: string;
  gid: number | null;
  rows: number;
  accounts: number;
  updated: number;
  failed: number;
  unreachable: number;
  banned: number;
  deleted: number;
  written: number;
  /** Cells left alone because they hold the operator's own formula. */
  formulasKept: number;
  /** Cells left alone because this tab's dropdown has no such chip. */
  statusSkipped: number;
  skippedReason?: string;
  headers?: string[];
  mapping?: TabColumnMap;
}

export interface KarmaSheetRunSummary {
  ok: boolean;
  error?: string;
  spreadsheetId: string;
  spreadsheetTitle?: string;
  tabsProcessed: number;
  totalUpdated: number;
  totalFailed: number;
  totalUnreachable: number;
  totalBanned: number;
  totalDeleted: number;
  /** Formula cells left alone — the Age column, mostly. */
  totalFormulasKept: number;
  /** Status cells left alone — the tab's dropdown has no such chip. */
  totalStatusSkipped: number;
  uniqueAccounts: number;
  /** Where this run's slice started in the account list, and how many it took. */
  sliceFrom?: number;
  sliceSize?: number;
  resolvedFromRemote: number;
  resolvedFromChain: number;
  /** Which service answered: dedicated karma API or the shared OSINT one. */
  karmaApiUrl: string;
  /** Why the karma service's proxy pool is broken, when it is (e.g. the plan
   *  is out of bandwidth). Explains a run where every account is unreachable. */
  providerError?: string | null;
  /** Set when the Reddit session cookie is anonymous: karma still resolves,
   *  just slowly. Renewing the cookie is the fix. */
  sessionWarning?: string | null;
  /** Cold-start / wake-up time for the karma service, ms. */
  apiWarmupMs: number;
  apiWarmupOk: boolean;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  tabs: TabUpdateResult[];
}

export type SyncPhase = "idle" | "auth" | "discovering" | "reading" | "resolving" | "writing" | "done";

export interface KarmaSheetSyncState {
  running: boolean;
  phase: SyncPhase;
  startedAt: string | null;
  spreadsheetId: string | null;
  tabsTotal: number;
  tabsDone: number;
  accountsTotal: number;
  accountsDone: number;
  lastRun: KarmaSheetRunSummary | null;
}

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------

let running = false;
let started = false;
let current: KarmaSheetSyncState = {
  running: false,
  phase: "idle",
  startedAt: null,
  spreadsheetId: null,
  tabsTotal: 0,
  tabsDone: 0,
  accountsTotal: 0,
  accountsDone: 0,
  lastRun: null,
};

let lastRunCache: KarmaSheetRunSummary | null = null;

export function getKarmaSheetSyncState(): KarmaSheetSyncState {
  return { ...current, lastRun: current.lastRun ?? lastRunCache };
}

// ---------------------------------------------------------------------------
// Sheet IO
// ---------------------------------------------------------------------------

interface SheetTab {
  title: string;
  gid: number | null;
  rowCount: number | null;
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

async function withSheets<T>(fn: (api: sheets_v4.Sheets) => Promise<T>): Promise<T> {
  const auth = await getGoogleOAuthClient();
  if (!auth) {
    throw new Error(
      "Google account is not connected. Connect it in Dashboard → Settings → Google, then re-run the sync.",
    );
  }
  try {
    return await fn(google.sheets({ version: "v4", auth }));
  } catch (err) {
    // Google returns invalid_grant when the stored refresh token was revoked,
    // expired (testing-mode consent screens expire them) or was issued to a
    // different OAuth client. The fix is a reconnect, not a retry.
    const message = (err as Error).message || "";
    if (/invalid_grant/i.test(message)) {
      throw new Error(
        "Google connection has expired (invalid_grant). Reconnect the Google account in Dashboard → Settings → Google, then re-run the sync.",
      );
    }
    throw err;
  }
}


/**
 * The workbook speaks its own vocabulary for the Status column.
 *
 * "Banned accounts" carries a dropdown whose options are the operator's status
 * chips — Scrolling, Normal comments, Normal Posts, Paid Comments, Paid Posts,
 * Banned. Writing `banned` in lower case is a different value to Google: it
 * does not match the chip, so it does not filter, does not colour, and looks
 * like a typo next to a hand-marked row. So the labels are read out of the
 * workbook itself, once per run, and every status we write is taken from there
 * by case-insensitive match — if the operator renames a chip, we follow.
 */
async function readStatusVocabulary(
  api: sheets_v4.Sheets,
  sheetId: string,
  probes: Array<{ tab: string; a1: string }>,
): Promise<Map<string, string>> {
  // Seed with the two verdicts this sync itself can write, so an old
  // \`deleted\` gets normalised even though no chip for it exists yet.
  const vocabulary = new Map<string, string>([
    ["banned", "Banned"],
    ["deleted", "Deleted"],
  ]);
  if (probes.length === 0) return vocabulary;
  try {
    const resp = await api.spreadsheets.get({
      spreadsheetId: sheetId,
      ranges: probes.map((p) => `${p.tab}!${p.a1}`),
      includeGridData: true,
      // dataValidation lives on the cell, next to its value.
      fields: "sheets(data(rowData(values(dataValidation))))",
    });
    for (const sheet of resp.data.sheets ?? []) {
      for (const grid of sheet.data ?? []) {
        for (const row of grid.rowData ?? []) {
          for (const cell of row.values ?? []) {
            const options = cell.dataValidation?.condition?.values ?? [];
            for (const option of options) {
              const label = (option.userEnteredValue ?? "").trim();
              if (label) vocabulary.set(label.toLowerCase(), label);
            }
          }
        }
      }
    }
  } catch (err) {
    // A workbook without dropdowns is fine — the defaults below still apply.
    logger.debug({ err }, "Karma sync: could not read the status vocabulary");
  }
  return vocabulary;
}

/**
 * Per-tab status options, straight out of the Table.
 *
 * The worker tabs are Google *Tables*, and a Table keeps its dropdown in
 * `tables[].columnProperties[].dataValidationRule` — not in the cell's
 * `dataValidation`, which is empty there. Reading only the classic rule is how
 * `Banned` ends up as plain bold text with a dropdown arrow next to it: the
 * value is right, the column never heard of it, so it does not chip and does
 * not filter. Read the options per tab and a tab that has not been taught a
 * label simply does not get it written.
 */
async function readTabStatusOptions(
  api: sheets_v4.Sheets,
  sheetId: string,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const resp = await api.spreadsheets.get({
    spreadsheetId: sheetId,
    fields: "sheets(properties(title),tables)",
  });
  for (const sheet of resp.data.sheets ?? []) {
    const title = sheet.properties?.title ?? "";
    const labels: string[] = [];
    const tables = (sheet as { tables?: sheets_v4.Schema$Table[] }).tables ?? [];
    for (const table of tables) {
      for (const col of table.columnProperties ?? []) {
        if ((col.columnName ?? "").trim().toLowerCase() !== "status") continue;
        for (const option of col.dataValidationRule?.condition?.values ?? []) {
          const label = (option.userEnteredValue ?? "").trim();
          if (label) labels.push(label);
        }
      }
    }
    if (labels.length > 0) out.set(title, labels);
  }
  return out;
}

/** 0-based column index → spreadsheet letters (0 → A, 26 → AA). */
function columnLetter(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * A status cell spelled differently to the operator's own chip.
 *
 * Older runs wrote `banned`; a hand-typed `BANNED` is the same mistake. Both
 * mean the same row, but only the exact label matches the dropdown, so they are
 * rewritten to it. Anything not in the vocabulary — "Scrolling", "Paid Posts",
 * a note someone left — is left exactly as it was.
 */
function canonicalStatus(vocabulary: Map<string, string>, current: unknown): string | null {
  if (typeof current !== "string") return null;
  const trimmed = current.trim();
  if (!trimmed) return null;
  const label = vocabulary.get(trimmed.toLowerCase());
  return label && label !== trimmed ? label : null;
}

/** The operator's exact label for a status, or a sane default when there is none. */
function statusLabel(vocabulary: Map<string, string>, kind: "banned" | "deleted"): string {
  return vocabulary.get(kind) ?? (kind === "banned" ? "Banned" : "Deleted");
}

/**
 * Which of the cells we are about to write are formulas the operator owns?
 *
 * The Age column is the usual case: `=DATEDIF(D2,TODAY(),"D")` keeps itself
 * current, and writing Reddit's number over it destroys the formula forever —
 * which is exactly the sort of "not done correctly" that shows up as a column
 * of static numbers next to rows that still calculate. So every mapped column
 * is read once in FORMULA mode and any cell whose source starts with "=" is
 * skipped: a formula cell is the operator's, not ours.
 *
 * One batchGet for the whole workbook, only the columns that could be written.
 */
async function collectFormulaCells(
  api: sheets_v4.Sheets,
  sheetId: string,
  work: Array<{ tab: { title: string }; mapping: ColumnMap | null }>,
): Promise<Set<string>> {
  const cells = new Set<string>();
  const ranges: Array<{ tab: string; col: number; key: string }> = [];
  for (const w of work) {
    if (!w.mapping) continue;
    const map = w.mapping;
    const cols = new Set(
      ([map.totalKarma, map.postKarma, map.commentKarma, map.accountAge, map.status, map.updated] as number[])
        .filter((c) => typeof c === "number" && c >= 0),
    );
    for (const col of cols) {
      ranges.push({ tab: w.tab.title, col, key: `'${w.tab.title.replace(/'/g, "''")}'!${colIndexToA1(col)}1:${colIndexToA1(col)}2000` });
    }
  }
  if (ranges.length === 0) return cells;

  const resp = await api.spreadsheets.values.batchGet({
    spreadsheetId: sheetId,
    ranges: ranges.map((r) => r.key),
    valueRenderOption: "FORMULA",
    majorDimension: "ROWS",
  });
  const byRange = resp.data.valueRanges ?? [];
  ranges.forEach((r, i) => {
    const values = byRange[i]?.values ?? [];
    values.forEach((row, rowIdx) => {
      const raw = row?.[0];
      if (typeof raw === "string" && raw.trimStart().startsWith("=")) {
        cells.add(`${r.tab}\u0000${rowIdx + 1}\u0000${r.col}`);
      }
    });
  });
  return cells;
}

async function readTab(api: sheets_v4.Sheets, sheetId: string, title: string): Promise<unknown[][]> {
  const range = `'${title.replace(/'/g, "''")}'!A1:ZZ`;
  const res = await api.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range,
    majorDimension: "ROWS",
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  return (res.data.values ?? []) as unknown[][];
}

interface PendingWrite {
  tab: string;
  col: number;
  firstRow: number;
  lastRow: number;
  values: unknown[];
}

async function flushWrites(api: sheets_v4.Sheets, sheetId: string, writes: PendingWrite[]): Promise<number> {
  if (writes.length === 0) return 0;
  let written = 0;
  for (let i = 0; i < writes.length; i += MAX_WRITE_RANGES_PER_CALL) {
    const chunk = writes.slice(i, i + MAX_WRITE_RANGES_PER_CALL);
    await api.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: {
        valueInputOption: "RAW",
        data: chunk.map((w) => ({
          range: `'${w.tab.replace(/'/g, "''")}'!${colIndexToA1(w.col)}${w.firstRow}:${colIndexToA1(w.col)}${w.lastRow}`,
          values: w.values.map((v) => [v]),
        })),
      },
    });
    written += chunk.length;
  }
  return written;
}

/**
 * Confirm the connected Google account may edit this workbook.
 *
 * Writes the workbook's own title back to itself: a write the Sheets API
 * requires permission for and that changes nothing. Throws with the operator
 * instruction instead of letting a 1 300-account resolve discover it later.
 */
async function checkWriteAccess(api: sheets_v4.Sheets, sheetId: string, title: string): Promise<string | null> {
  try {
    await api.spreadsheets.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: {
        requests: [{ updateSpreadsheetProperties: { properties: { title }, fields: "title" } }],
      },
    });
    return null;
  } catch (err) {
    return explainSheetsError(err, title);
  }
}

// ---------------------------------------------------------------------------
// Inspect (read-only structure dump)
// ---------------------------------------------------------------------------

export interface TabInspection {
  tab: string;
  gid: number | null;
  totalRows: number;
  detectedHeaderRow: number | null;
  headers: string[];
  mapping: TabColumnMap | null;
  sampleUsernames: string[];
  accountCount: number;
  note?: string;
}

export interface SheetInspection {
  ok: boolean;
  error?: string;
  spreadsheetId: string;
  spreadsheetTitle?: string;
  tabs: TabInspection[];
}

/**
 * Turn a Google API failure into something an operator can act on. A raw
 * "The caller does not have permission" reads like a bug; it is a sharing
 * setting, and the sheet is the one place it is fixed.
 */
export function explainSheetsError(err: unknown, title?: string): string {
  const raw = (err as Error)?.message || String(err ?? "Unknown error");
  // Already explained once (assertWriteAccess throws the friendly text and the
  // outer catch sees it too) — do not wrap it in itself.
  if (raw.includes("Share the workbook with that account as")) return raw;
  const name = title ? `"${title}"` : "the karma workbook";
  if (/does not have permission|PERMISSION_DENIED|insufficient permission/i.test(raw)) {
    return (
      `The Google account connected in Dashboard → Settings can read ${name} but not write it. ` +
      `Share the workbook with that account as **Editor**, then run the sync again. ` +
      `Underlying error: ${raw}`
    );
  }
  if (/invalid_grant/i.test(raw)) {
    return `The Google connection has expired. Reconnect the account in Dashboard → Settings → Google. Underlying error: ${raw}`;
  }
  if (/quota exceeded|rateLimitExceeded|RESOURCE_EXHAUSTED/i.test(raw)) {
    return `Google Sheets write quota hit. The next run will retry; no data was changed twice. Underlying error: ${raw}`;
  }
  return raw;
}

export async function inspectKarmaSheet(spreadsheetId?: string): Promise<SheetInspection> {
  const sheetId = (spreadsheetId || process.env.KARMA_SPREADSHEET_ID || DEFAULT_KARMA_SHEET_ID).trim();
  try {
    return await withSheets(async (api) => {
      const meta = await api.spreadsheets.get({
        spreadsheetId: sheetId,
        fields: "properties.title,sheets.properties(title,sheetId,gridProperties.rowCount)",
      });
      const tabsMeta: SheetTab[] = (meta.data.sheets ?? []).map((s) => ({
        title: s.properties?.title ?? "",
        gid: s.properties?.sheetId ?? null,
        rowCount: s.properties?.gridProperties?.rowCount ?? null,
      })).filter((t) => t.title);

      const tabs: TabInspection[] = [];
      for (const tab of tabsMeta) {
        const rows = await readTab(api, sheetId, tab.title);
        const header = detectHeader(rows);
        if (!header) {
          tabs.push({
            tab: tab.title, gid: tab.gid, totalRows: rows.length,
            detectedHeaderRow: null, headers: [], mapping: null,
            sampleUsernames: [], accountCount: 0, note: "No header row detected",
          });
          continue;
        }
        const mapping = mapColumns(header, rows);
        const names = new Set<string>();
        if (mapping) {
          for (let r = mapping.dataStart; r < rows.length; r++) {
            const u = extractUsername(rows[r]?.[mapping.username]);
            if (u) names.add(u.toLowerCase());
          }
        }
        tabs.push({
          tab: tab.title,
          gid: tab.gid,
          totalRows: rows.length,
          detectedHeaderRow: header.row + 1,
          headers: header.merged.filter((h) => h !== ""),
          mapping: mapping ? { ...mapping } : null,
          sampleUsernames: Array.from(names).slice(0, 8),
          accountCount: names.size,
          note: mapping ? undefined : "No username column or karma column recognised",
        });
      }

      return {
        ok: true,
        spreadsheetId: sheetId,
        spreadsheetTitle: meta.data.properties?.title ?? undefined,
        tabs,
      };
    });
  } catch (err) {
    return { ok: false, error: (err as Error).message, spreadsheetId: sheetId, tabs: [] };
  }
}

// ---------------------------------------------------------------------------
// Single-account lookup + row refresh
// ---------------------------------------------------------------------------
// The sync is a whole-workbook pass once a day, so "is this account actually
// banned, and what is its karma right now?" had no answer between runs. These
// two entry points are that answer:
//
//   lookupKarmaSheetAccount  → every row in the workbook that carries the name
//                              (the sheet side of the answer)
//   refreshKarmaSheetRow     → live re-resolve of one row + the same guarded
//                              writes the daily sync would make
//
// Both share one cached read of the workbook (60 s), because a search box gets
// typed into repeatedly and a full workbook read is 15 API calls.

export interface SheetAccountMatch {
  tab: string;
  row: number;
  rawUsername: string;
  username: string;
  totalKarma: unknown;
  postKarma: unknown;
  commentKarma: unknown;
  accountAge: unknown;
  status: unknown;
  updated: unknown;
}

interface WorkbookTabSnapshot {
  title: string;
  rows: unknown[][];
  map: ColumnMap | null;
}

interface WorkbookSnapshot {
  at: number;
  tabs: WorkbookTabSnapshot[];
}

let snapshotCache: WorkbookSnapshot | null = null;
const SNAPSHOT_TTL_MS = 60_000;

/** Drop the cached workbook read — call after any write, or when an operator
 *  tells us they edited the sheet by hand. */
export function invalidateKarmaSheetLookup(): void {
  snapshotCache = null;
}

async function workbookSnapshot(api: sheets_v4.Sheets, sheetId: string): Promise<WorkbookSnapshot> {
  if (snapshotCache && Date.now() - snapshotCache.at < SNAPSHOT_TTL_MS) return snapshotCache;
  const meta = await api.spreadsheets.get({
    spreadsheetId: sheetId,
    fields: "sheets.properties(title)",
  });
  const tabs: WorkbookTabSnapshot[] = [];
  for (const sheet of meta.data.sheets ?? []) {
    const title = sheet.properties?.title ?? "";
    if (!title) continue;
    const rows = await readTab(api, sheetId, title);
    const header = detectHeader(rows);
    tabs.push({ title, rows, map: header ? mapColumns(header, rows) : null });
  }
  snapshotCache = { at: Date.now(), tabs };
  return snapshotCache;
}

function karmaSheetId(explicit?: string): string {
  return (explicit || process.env.KARMA_SPREADSHEET_ID || DEFAULT_KARMA_SHEET_ID).trim();
}

/** Normalise what an operator typed: `u/name`, a profile URL, or `name`. */
function searchKey(raw: string): string {
  const extracted = extractUsername(raw);
  if (extracted) return extracted.toLowerCase();
  return raw.trim().replace(/^\/?u\//i, "").replace(/\/+$/, "").toLowerCase();
}

export async function lookupKarmaSheetAccount(
  query: string,
  spreadsheetId?: string,
): Promise<{ ok: boolean; error?: string; key: string; matches: SheetAccountMatch[]; sheetAgeSecs?: number }> {
  const key = searchKey(String(query ?? ""));
  if (key.length < 2) {
    return { ok: false, error: "Type at least two characters of the Reddit username.", key, matches: [] };
  }
  const sheetId = karmaSheetId(spreadsheetId);
  try {
    const snapshot = await withSheets((api) => workbookSnapshot(api, sheetId));
    const matches: SheetAccountMatch[] = [];
    const loose = String(query ?? "").trim().toLowerCase();
    for (const tab of snapshot.tabs) {
      const m = tab.map;
      if (!m) continue; // Gmails / Summary / Proxies have no username+karma pair
      for (let r = m.dataStart; r < tab.rows.length; r++) {
        const row = tab.rows[r] ?? [];
        const rawCell = row[m.username];
        const name = extractUsername(rawCell);
        if (!name) continue;
        const nameKey = name.toLowerCase();
        const looseHit = loose.length >= 3 && String(rawCell ?? "").toLowerCase().includes(loose);
        if (nameKey !== key && !looseHit) continue;
        matches.push({
          tab: tab.title,
          row: r + 1,
          rawUsername: String(rawCell ?? ""),
          username: name,
          totalKarma: m.totalKarma >= 0 ? (row[m.totalKarma] ?? null) : null,
          postKarma: m.postKarma >= 0 ? (row[m.postKarma] ?? null) : null,
          commentKarma: m.commentKarma >= 0 ? (row[m.commentKarma] ?? null) : null,
          accountAge: m.accountAge >= 0 ? (row[m.accountAge] ?? null) : null,
          status: m.status >= 0 ? (row[m.status] ?? null) : null,
          updated: m.updated >= 0 ? (row[m.updated] ?? null) : null,
        });
        if (matches.length >= 40) break;
      }
      if (matches.length >= 40) break;
    }
    // Exact rows first: an operator searching `name` wants `name`, not the row
    // that merely contains it.
    matches.sort((a, b) => {
      const ax = a.username.toLowerCase() === key ? 0 : 1;
      const bx = b.username.toLowerCase() === key ? 0 : 1;
      return ax - bx || a.tab.localeCompare(b.tab) || a.row - b.row;
    });
    return { ok: true, key, matches, sheetAgeSecs: Math.max(0, Math.round((Date.now() - snapshot.at) / 1000)) };
  } catch (err) {
    return { ok: false, error: explainSheetsError(err), key, matches: [] };
  }
}

export interface RowRefreshResult {
  ok: boolean;
  error?: string;
  tab: string;
  row: number;
  username: string | null;
  live?: {
    kind: "ok" | "banned" | "deleted" | "unreachable";
    totalKarma?: number;
    postKarma?: number;
    commentKarma?: number;
    ageDays?: number;
    karmaVerified?: boolean;
    detail?: string;
  };
  changed: Array<{ column: string; from: unknown; to: unknown }>;
  skipped: Array<{ column: string; reason: string }>;
}

/**
 * Re-resolve ONE row and write it exactly the way the daily sync would.
 *
 * Same guards as the sweep: a formula cell is the operator's and is never
 * overwritten, karma is only written when the resolver actually read Reddit
 * (`karmaVerified`), and a status is only written when the tab's own dropdown
 * carries that chip. `unreachable` writes nothing at all — a dead session is
 * not an account fact.
 */
export interface RowRefreshOptions {
  /**
   * Clear a stored `Banned`/`Deleted` when Reddit says the account is active.
   *
   * Off by default, deliberately. A `Banned` chip in the sheet is not always a
   * Reddit suspension — an operator also marks an account banned from the subs
   * it was warming in, and clearing that would delete real operator knowledge.
   * So a plain refresh never touches a status; the dashboard offers the clear
   * as its own button, with the live read in front of the person clicking it.
   */
  clearStaleStatus?: boolean;
  spreadsheetId?: string;
}

export async function refreshKarmaSheetRow(
  tabTitle: string,
  rowNumber: number,
  opts: RowRefreshOptions = {},
): Promise<RowRefreshResult> {
  const spreadsheetId = opts.spreadsheetId;
  const clearStaleStatus = opts.clearStaleStatus === true;
  const sheetId = karmaSheetId(spreadsheetId);
  const row = Math.trunc(Number(rowNumber));
  const base: RowRefreshResult = { ok: false, tab: tabTitle, row, username: null, changed: [], skipped: [] };
  if (!tabTitle || !Number.isFinite(row) || row < 2) {
    return { ...base, error: "A tab and a data row number (2 or higher) are required." };
  }
  try {
    return await withSheets(async (api) => {
      const rows = await readTab(api, sheetId, tabTitle);
      const header = detectHeader(rows);
      if (!header) return { ...base, error: `No header row detected on "${tabTitle}".` };
      const m = mapColumns(header, rows);
      if (!m) return { ...base, error: `No username/karma columns recognised on "${tabTitle}".` };
      const rowArr = rows[row - 1] ?? [];
      const username = extractUsername(rowArr[m.username]);
      if (!username) return { ...base, error: `Row ${row} of "${tabTitle}" does not hold a Reddit username.` };

      const { results } = await resolveKarma([username], { remote: "auto" });
      const outcome = results.get(username.toLowerCase()) ?? { kind: "unreachable" as const, detail: "no outcome" };

      const live: RowRefreshResult["live"] = { kind: outcome.kind };
      if (outcome.kind === "ok") {
        live.totalKarma = outcome.snapshot.totalKarma;
        live.postKarma = outcome.snapshot.postKarma;
        live.commentKarma = outcome.snapshot.commentKarma;
        live.ageDays = outcome.snapshot.ageDays;
        live.karmaVerified = outcome.snapshot.karmaVerified;
      } else {
        live.detail = outcome.detail;
      }

      // What would we write?
      const nowStr = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
      const planned: Array<{ col: number; column: string; value: unknown }> = [];
      const plan = (col: number, column: string, value: unknown) => {
        if (col < 0) return;
        planned.push({ col, column, value });
      };

      const storedStatus = m.status >= 0 ? String(rowArr[m.status] ?? "").trim() : "";

      if (outcome.kind === "ok") {
        const snap = outcome.snapshot;
        if (snap.karmaVerified) {
          plan(m.totalKarma, "totalKarma", snap.totalKarma);
          plan(m.postKarma, "postKarma", snap.postKarma);
          plan(m.commentKarma, "commentKarma", snap.commentKarma);
        }
        if (snap.ageDays > 0) plan(m.accountAge, "accountAge", snap.ageDays);
        // A stored ban on a live account is the single most common "wrong row"
        // report. Only cleared on an explicit request.
        if (m.status >= 0 && /^(banned|deleted)$/i.test(storedStatus)) {
          if (clearStaleStatus) {
            plan(m.status, "status", "");
          } else {
            base.skipped.push({
              column: "status",
              reason: `sheet says "${storedStatus}", Reddit says active — left alone; use "Clear status" if it is wrong`,
            });
          }
        }
        plan(m.updated, "updated", nowStr);
      } else if (outcome.kind === "banned" || outcome.kind === "deleted") {
        const kind = outcome.kind;
        const tabOptions = (await readTabStatusOptions(api, sheetId)).get(tabTitle) ?? null;
        const vocabulary = await readStatusVocabulary(api, sheetId, []);
        const label = statusLabel(vocabulary, kind);
        if (tabOptions && !tabOptions.some((o) => o.toLowerCase() === label.toLowerCase())) {
          base.skipped.push({ column: "status", reason: `"${tabTitle}" has no "${label}" chip` });
        } else {
          plan(m.status, "status", label);
        }
        plan(m.updated, "updated", nowStr);
      }

      if (planned.length === 0) {
        return { ...base, ok: true, username, live };
      }

      // Formula guard for exactly the cells in play.
      const ranges = planned.map((p) => `'${tabTitle.replace(/'/g, "''")}'!${colIndexToA1(p.col)}${row}`);
      const formulaResp = await api.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges,
        valueRenderOption: "FORMULA",
      });
      const formulaValues = formulaResp.data.valueRanges ?? [];

      const writes: Array<{ p: (typeof planned)[number]; value: unknown }> = [];
      planned.forEach((p, i) => {
        const raw = formulaValues[i]?.values?.[0]?.[0];
        if (String(raw ?? "").trimStart().startsWith("=")) {
          base.skipped.push({ column: p.column, reason: "formula cell — left to the operator" });
          return;
        }
        // No-op guard: "wrote 3 where 3 already was" is not a fix, and seeing it
        // in the changed list is how an operator concludes the button is broken.
        if (p.column !== "updated" && String(raw ?? "").trim() === String(p.value ?? "").trim()) {
          base.skipped.push({ column: p.column, reason: "already up to date" });
          return;
        }
        writes.push({ p, value: p.value });
      });
      if (writes.length === 0) {
        return { ...base, ok: true, username, live };
      }

      await api.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetId,
        requestBody: {
          valueInputOption: "RAW",
          data: writes.map((w) => ({
            range: `'${tabTitle.replace(/'/g, "''")}'!${colIndexToA1(w.p.col)}${row}`,
            values: [[w.value]],
          })),
        },
      });
      invalidateKarmaSheetLookup();

      for (const w of writes) {
        base.changed.push({
          column: w.p.column,
          from: rowArr[w.p.col] ?? null,
          to: w.value,
        });
      }
      return { ...base, ok: true, username, live };
    });
  } catch (err) {
    return { ...base, error: explainSheetsError(err, tabTitle) };
  }
}

// ---------------------------------------------------------------------------
// Main sync
// ---------------------------------------------------------------------------

interface RowTarget {
  tab: string;
  rowNum: number; // 1-based sheet row
}

interface AccountRef {
  display: string;
  targets: RowTarget[];
}

export async function runKarmaSheetUpdate(spreadsheetId?: string): Promise<KarmaSheetRunSummary> {
  const startedAt = new Date().toISOString();
  if (running) {
    return {
      ok: false,
      error: "Karma sheet sync is already running.",
      spreadsheetId: spreadsheetId || DEFAULT_KARMA_SHEET_ID,
      tabsProcessed: 0, totalUpdated: 0, totalFailed: 0, totalUnreachable: 0,
      totalBanned: 0, totalDeleted: 0, totalFormulasKept: 0, totalStatusSkipped: 0,
      uniqueAccounts: 0,
      resolvedFromRemote: 0, resolvedFromChain: 0,
      karmaApiUrl: process.env.KARMA_OSINT_URL || "unset", apiWarmupMs: 0, apiWarmupOk: false,
      durationMs: 0, startedAt, finishedAt: new Date().toISOString(),
      tabs: [],
    };
  }

  running = true;
  current = {
    running: true,
    phase: "auth",
    startedAt,
    spreadsheetId: spreadsheetId || null,
    tabsTotal: 0,
    tabsDone: 0,
    accountsTotal: 0,
    accountsDone: 0,
    lastRun: lastRunCache,
  };

  const sheetId = (spreadsheetId || process.env.KARMA_SPREADSHEET_ID || DEFAULT_KARMA_SHEET_ID).trim();

  try {
    // Reddit-side prep runs BEFORE the Google auth path: the karma service and
    // the proxy pool have nothing to do with whether the sheet is reachable,
    // and a broken Google token must not stop the service from being fed.
    const warm = await warmUpKarmaApi();
    if (!warm.ok) {
      logger.warn(
        { ms: warm.ms, status: warm.status },
        "Karma sync: dedicated karma API did not answer /health — the run will use whatever fallback is configured",
      );
    } else if (warm.ms > 5_000) {
      logger.info({ ms: warm.ms }, "Karma sync: karma API was cold, woke it before resolving");
    }
    const proxyPool = await getProxies().catch(() => [] as string[]);
    const pushed = await syncProxiesToKarmaApi(proxyPool);
    if (pushed) logger.info(pushed, "Karma sync: proxy pool pushed to karma API");

    const summary = await withSheets(async (api) => {
      current.phase = "discovering";
      const meta = await api.spreadsheets.get({
        spreadsheetId: sheetId,
        fields: "properties.title,sheets.properties(title,sheetId,gridProperties.rowCount)",
      });
      const spreadsheetTitle = meta.data.properties?.title ?? sheetId;
      const tabsMeta: SheetTab[] = (meta.data.sheets ?? [])
        .map((s) => ({
          title: s.properties?.title ?? "",
          gid: s.properties?.sheetId ?? null,
          rowCount: s.properties?.gridProperties?.rowCount ?? null,
        }))
        .filter((t) => Boolean(t.title));
      current.tabsTotal = tabsMeta.length;
      current.spreadsheetId = sheetId;

      current.phase = "reading";
      interface TabWork {
        tab: SheetTab;
        rows: unknown[][];
        header: DetectedHeader | null;
        mapping: ColumnMap | null;
      }
      const work: TabWork[] = [];
      for (const tab of tabsMeta) {
        try {
          const rows = await readTab(api, sheetId, tab.title);
          const header = detectHeader(rows);
          const mapping = header ? mapColumns(header, rows) : null;
          work.push({ tab, rows, header, mapping });
        } catch (err) {
          logger.warn({ tab: tab.title, err: (err as Error).message }, "Karma sync: tab read failed");
          work.push({ tab, rows: [], header: null, mapping: null });
        }
        current.tabsDone++;
      }

      // Formula cells are the operator's own: they keep themselves current and
      // must never be overwritten with a static value.
      const formulaCells = await collectFormulaCells(api, sheetId, work).catch((err) => {
        logger.warn({ err }, "Karma sync: could not read formulas — refusing to guess, writing nothing over them");
        return null;
      });

      // ── Build the cross-tab account index ────────────────────────────────
      const accounts = new Map<string, AccountRef>();
      for (const w of work) {
        if (!w.mapping) continue;
        for (let r = w.mapping.dataStart; r < w.rows.length; r++) {
          const display = extractUsername(w.rows[r]?.[w.mapping.username]);
          if (!display) continue;
          const key = display.toLowerCase();
          const ref = accounts.get(key) ?? { display, targets: [] };
          ref.targets.push({ tab: w.tab.title, rowNum: r + 1 });
          accounts.set(key, ref);
        }
      }
      // ── Find out whether we may write at all ─────────────────────────────
      // A viewer account reads everything and fails at the first write. One
      // no-op title update settles that in a second. It does not abort the run:
      // the resolution still tells the operator how many accounts are alive,
      // banned or deleted, which is worth having while the share is sorted out.
      const writeBlocked = await checkWriteAccess(api, sheetId, spreadsheetTitle);
      if (writeBlocked) {
        logger.warn({ sheet: spreadsheetTitle }, `Karma sync: writing is blocked — ${writeBlocked}`);
      }

      // ── Pick this run's slice ─────────────────────────────────────────────
      const all = Array.from(accounts.values());
      const sliceSize = Math.max(25, Math.min(Number(process.env.KARMA_SYNC_SLICE ?? 250), all.length || 250));
      const cursor = await getKarmaCursor(sheetId, all.length);
      const slice: AccountRef[] = [];
      for (let i = 0; i < Math.min(sliceSize, all.length); i++) {
        slice.push(all[(cursor + i) % all.length]!);
      }
      if (all.length > slice.length) {
        logger.info(
          { sliceFrom: cursor, sliceSize: slice.length, total: all.length },
          "Karma sync: resolving a slice of the workbook this run",
        );
      }

      current.accountsTotal = slice.length;

      // ── Wake the dedicated karma service, then resolve each account once ──
      current.phase = "resolving";

      const { results, stats } = await resolveKarma(slice.map((a) => a.display), {
        concurrency: Number(process.env.KARMA_SYNC_CONCURRENCY ?? 3),
        perNameTimeoutMs: 35_000,
        budgetMs: Number(process.env.KARMA_SYNC_BUDGET_MS ?? 20 * 60_000),
      });
      current.accountsDone = stats.unique;

      // ── Fan results back out to every row ────────────────────────────────
      current.phase = "writing";

      // The Status column is the operator's dropdown vocabulary. Read it once,
      // from whichever tabs carry the rule, so every label written this run is
      // spelled exactly the way their chips are.
      const statusVocabulary = await readStatusVocabulary(
        api,
        sheetId,
        work
          .filter((w) => w.mapping && w.mapping.status >= 0)
          .map((w) => ({
            tab: w.tab.title,
            a1: `${columnLetter(w.mapping!.status)}1:${columnLetter(w.mapping!.status)}${Math.max(2, w.rows.length)}`,
          })),
      );
      // The dropdown lives on a ledger tab ("Banned accounts") rather than the
      // worker tabs, so widen the probe when the per-tab rules came back empty.
      if (statusVocabulary.size === 0) {
        const ledger = await readStatusVocabulary(api, sheetId, [
          { tab: "Banned accounts", a1: "A1:J400" },
        ]);
        for (const [k, v] of ledger) statusVocabulary.set(k, v);
      }
      // Table dropdowns are per tab; classic cell rules are the fallback.
      const tabStatusOptions = await readTabStatusOptions(api, sheetId).catch((err) => {
        logger.debug({ err }, "Karma sync: could not read Table dropdowns");
        return new Map<string, string[]>();
      });
      const nowStr = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
      const pending: PendingWrite[] = [];
      const tabResults: TabUpdateResult[] = [];

      for (const w of work) {
        const base: TabUpdateResult = {
          tab: w.tab.title,
          gid: w.tab.gid,
          rows: Math.max(0, w.rows.length - (w.header ? w.header.dataStart : 1)),
          accounts: 0,
          updated: 0,
          failed: 0,
          unreachable: 0,
          banned: 0,
          deleted: 0,
          written: 0,
          formulasKept: 0,
          statusSkipped: 0,
          headers: w.header?.merged.filter((h) => h !== ""),
          mapping: w.mapping ? { ...w.mapping } : undefined,
        };

        if (!w.header) {
          tabResults.push({ ...base, skippedReason: "No header row detected" });
          continue;
        }
        if (!w.mapping) {
          tabResults.push({
            ...base,
            skippedReason: "No Reddit username column (or no karma column) recognised",
          });
          continue;
        }

        const m = w.mapping;
        // This tab's own chip list, when it has one. A label outside it is not
        // written: an invalid value is exactly the plain-text row we are here
        // to stop creating.
        const tabOptions = tabStatusOptions.get(w.tab.title);
        const tabVocabulary = tabOptions
          ? new Map(tabOptions.map((l) => [l.toLowerCase(), l]))
          : statusVocabulary;
        const statusFor = (kind: "banned" | "deleted"): string | null => {
          const label = statusLabel(tabVocabulary, kind);
          if (tabOptions && !tabOptions.some((o) => o.toLowerCase() === label.toLowerCase())) {
            base.statusSkipped++;
            logger.warn(
              { tab: w.tab.title, label },
              "Karma sync: tab's Status dropdown has no such chip — leaving the cell alone",
            );
            return null;
          }
          return label;
        };
        // col → row → value overrides
        const colChanges = new Map<number, Map<number, unknown>>();
        const put = (col: number, rowNum: number, value: unknown) => {
          if (col < 0) return;
          // A formula lives here: `=DATEDIF(D2,TODAY(),"D")` and friends. Leave it.
          if (formulaCells?.has(`${w.tab.title}\u0000${rowNum}\u0000${col}`)) {
            base.formulasKept++;
            return;
          }
          const bucket = colChanges.get(col) ?? new Map<number, unknown>();
          bucket.set(rowNum, value);
          colChanges.set(col, bucket);
        };

        for (let r = m.dataStart; r < w.rows.length; r++) {
          const display = extractUsername(w.rows[r]?.[m.username]);
          if (!display) continue;
          base.accounts++;
          // Spell an existing status the way the operator's chip is spelled.
          const canonical = canonicalStatus(tabVocabulary, w.rows[r]?.[m.status]);
          if (canonical) put(m.status, r + 1, canonical);
          const outcome = results.get(display.toLowerCase());
          if (!outcome) continue;
          const rowNum = r + 1;

          if (outcome.kind === "ok") {
            const snap = outcome.snapshot;
            if (snap.karmaVerified) {
              put(m.totalKarma, rowNum, snap.totalKarma);
              put(m.postKarma, rowNum, snap.postKarma);
              put(m.commentKarma, rowNum, snap.commentKarma);
              if (snap.ageDays > 0) put(m.accountAge, rowNum, snap.ageDays);
              // Status is the operator's own field in this workbook: "Scrolling",
              // "Paid Comments", "Warmup"… A sync that writes "active" over it
              // destroys their tracker, so a healthy account changes nothing
              // here — only banned/deleted below are worth overwriting.
              base.updated++;
            } else {
              // Archive/RSS path: age is solid, karma is not. Never write a
              // guessed karma value over a real one, and leave status alone.
              if (snap.ageDays > 0) put(m.accountAge, rowNum, snap.ageDays);
              base.failed++;
            }
            put(m.updated, rowNum, nowStr);
          } else if (outcome.kind === "banned") {
            const bannedLabel = statusFor("banned");
            if (bannedLabel) put(m.status, rowNum, bannedLabel);
            put(m.updated, rowNum, nowStr);
            base.banned++;
          } else if (outcome.kind === "deleted") {
            const deletedLabel = statusFor("deleted");
            if (deletedLabel) put(m.status, rowNum, deletedLabel);
            put(m.updated, rowNum, nowStr);
            base.deleted++;
          } else {
            // Unreachable is a network fact, not an account fact. Leave karma
            // and status alone so a dead proxy can't corrupt the sheet.
            base.unreachable++;
          }
        }

        // ── Materialise contiguous column spans ────────────────────────────
        for (const [col, changes] of colChanges) {
          const rowNums = Array.from(changes.keys()).sort((a, b) => a - b);
          const first = rowNums[0]!;
          const last = rowNums[rowNums.length - 1]!;
          const values: unknown[] = [];
          for (let rowNum = first; rowNum <= last; rowNum++) {
            if (changes.has(rowNum)) {
              values.push(changes.get(rowNum));
            } else {
              values.push(w.rows[rowNum - 1]?.[col] ?? "");
            }
          }
          pending.push({ tab: w.tab.title, col, firstRow: first, lastRow: last, values });
        }

        tabResults.push(base);
      }

      // The write is a separate phase on purpose. Reading the workbook and
      // resolving 1 300+ accounts is minutes of work; losing all of it because
      // the account can view but not edit would be a waste of the run and would
      // erase the numbers that explain what happened.
      let writtenRanges = 0;
      let writeError: string | null = writeBlocked;
      if (pending.length > 0 && !writeBlocked) {
        try {
          writtenRanges = await flushWrites(api, sheetId, pending);
        } catch (err) {
          writeError = explainSheetsError(err, spreadsheetTitle);
          logger.error(
            { err, ranges: pending.length },
            "Karma sheet sync: write phase failed — the resolved results are kept in this run's summary",
          );
        }
      }
      if (writeBlocked) {
        logger.warn(
          { resolved: pending.length },
          "Karma sync: results resolved but not written — see the error for the fix",
        );
      }
      // Attribute written ranges back per tab (best effort, for reporting).
      const writtenByTab = new Map<string, number>();
      for (const p of pending) writtenByTab.set(p.tab, (writtenByTab.get(p.tab) ?? 0) + 1);
      for (const t of tabResults) t.written = writtenByTab.get(t.tab) ?? 0;

      const finishedAt = new Date().toISOString();
      const summary: KarmaSheetRunSummary = {
        ok: !writeError,
        error: writeError ?? undefined,
        spreadsheetId: sheetId,
        spreadsheetTitle,
        tabsProcessed: tabResults.length,
        totalUpdated: tabResults.reduce((n, t) => n + t.updated, 0),
        totalFailed: tabResults.reduce((n, t) => n + t.failed, 0),
        totalUnreachable: tabResults.reduce((n, t) => n + t.unreachable, 0),
        providerError: lastProviderError,
        sessionWarning: lastSessionWarning,
        totalBanned: tabResults.reduce((n, t) => n + t.banned, 0),
        totalDeleted: tabResults.reduce((n, t) => n + t.deleted, 0),
        totalFormulasKept: tabResults.reduce((n, t) => n + t.formulasKept, 0),
        totalStatusSkipped: tabResults.reduce((n, t) => n + t.statusSkipped, 0),
        uniqueAccounts: stats.unique,
        sliceFrom: cursor,
        sliceSize: slice.length,
        resolvedFromRemote: stats.fromRemote,
        resolvedFromChain: stats.fromChain,
        karmaApiUrl: process.env.KARMA_OSINT_URL || process.env.REDDIT_BULK_OSINT_URL || process.env.REDDIT_OSINT_URL || "default",
        apiWarmupMs: warm.ms,
        apiWarmupOk: warm.ok,
        durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
        startedAt,
        finishedAt,
        tabs: tabResults,
      };

      logger.info(
        {
          spreadsheetTitle,
          tabs: summary.tabsProcessed,
          uniqueAccounts: summary.uniqueAccounts,
          updated: summary.totalUpdated,
          unreachable: summary.totalUnreachable,
          providerError: summary.providerError ?? undefined,
          banned: summary.totalBanned,
          deleted: summary.totalDeleted,
          writtenRanges,
          durationMs: summary.durationMs,
          remoteMode: stats.remoteMode,
        },
        "Karma sheet sync complete",
      );
      // Advance by what was actually answered, not by the slice width: when
      // Reddit throttles the session the batch stops early, and moving the
      // cursor past accounts nobody looked at would silently skip them.
      let answered = 0;
      for (const outcome of results.values()) {
        if (outcome.kind !== "unreachable") answered++;
      }
      await setKarmaCursor(sheetId, (cursor + answered) % Math.max(1, all.length), all.length);

      return summary;
    });

    lastRunCache = summary;
    current.lastRun = summary;
    current.phase = "done";
    void persistLastRun(summary).catch(() => {});
    return summary;
  } catch (err) {
    const message = explainSheetsError(err);
    logger.error({ err }, "runKarmaSheetUpdate failed");
    const summary: KarmaSheetRunSummary = {
      ok: false,
      error: message,
      spreadsheetId: sheetId,
      tabsProcessed: 0, totalUpdated: 0, totalFailed: 0, totalUnreachable: 0,
      totalBanned: 0, totalDeleted: 0, totalFormulasKept: 0, totalStatusSkipped: 0,
      uniqueAccounts: 0,
      resolvedFromRemote: 0, resolvedFromChain: 0,
      karmaApiUrl: process.env.KARMA_OSINT_URL || "unset",
      apiWarmupMs: 0,
      apiWarmupOk: false,
      durationMs: Date.now() - Date.parse(startedAt),
      startedAt,
      finishedAt: new Date().toISOString(),
      tabs: [],
    };
    current.lastRun = summary;
    current.phase = "done";
    void persistLastRun(summary).catch(() => {});
    return summary;
  } finally {
    running = false;
    current.running = false;
  }
}

// ---------------------------------------------------------------------------
// Last-run persistence (so the dashboard still shows it after a restart)
// ---------------------------------------------------------------------------

// Reddit rate-limits the session: a burst of profile loads is fine for a few
// hundred requests and then everything is 429 for minutes. So each run walks a
// slice of the workbook and advances a cursor in the database; successive runs
// cover the rest. This is also why a run never needs to hold the instance for
// half an hour.
const CURSOR_KEY = "karma_sheet_cursor";

interface KarmaCursor {
  spreadsheetId: string;
  offset: number;
  total: number;
  updatedAt: string;
}

export async function getKarmaCursor(spreadsheetId: string, total: number): Promise<number> {
  try {
    const res = await db.execute<{ value: unknown }>(
      sql`SELECT "value" FROM "system_settings" WHERE "key" = ${CURSOR_KEY} LIMIT 1`,
    );
    const raw = res.rows[0]?.value as KarmaCursor | undefined;
    if (!raw || raw.spreadsheetId !== spreadsheetId) return 0;
    // The workbook gains and loses accounts between runs, so an offset past the
    // end simply wraps rather than skipping anyone.
    if (!Number.isFinite(raw.offset) || raw.offset < 0) return 0;
    return total > 0 ? raw.offset % total : 0;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "Karma sync: could not read cursor, starting at 0");
    return 0;
  }
}

async function setKarmaCursor(spreadsheetId: string, offset: number, total: number): Promise<void> {
  const value: KarmaCursor = { spreadsheetId, offset, total, updatedAt: new Date().toISOString() };
  try {
    await db.execute(
      sql`INSERT INTO "system_settings" ("key", "value", "updated_at")
          VALUES (${CURSOR_KEY}, ${JSON.stringify(value)}::jsonb, NOW())
          ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = NOW()`,
    );
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "Karma sync: could not persist cursor");
  }
}

async function persistLastRun(summary: KarmaSheetRunSummary): Promise<void> {
  await db.execute(
    sql`INSERT INTO "system_settings" ("key", "value", "updated_at")
        VALUES (${LAST_RUN_KEY}, ${JSON.stringify(summary)}::jsonb, NOW())
        ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = NOW()`,
  );
}

export async function getLastKarmaSheetRun(): Promise<KarmaSheetRunSummary | null> {
  if (lastRunCache) return lastRunCache;
  try {
    const res = await db.execute<{ value: unknown }>(
      sql`SELECT "value" FROM "system_settings" WHERE "key" = ${LAST_RUN_KEY} LIMIT 1`,
    );
    const value = res.rows[0]?.value;
    if (value && typeof value === "object") {
      lastRunCache = value as KarmaSheetRunSummary;
      return lastRunCache;
    }
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "Karma sync: could not read last run");
  }
  return null;
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

export function startKarmaSheetUpdater(): void {
  if (started) return;
  started = true;

  setTimeout(() => {
    void runKarmaSheetUpdate();
  }, 90_000).unref();

  setInterval(() => {
    void runKarmaSheetUpdate();
  }, UPDATE_INTERVAL_MS).unref();

  logger.info(
    { intervalMinutes: Math.round(UPDATE_INTERVAL_MS / 60_000), slice: process.env.KARMA_SYNC_SLICE ?? 250 },
    "Karma sheet auto-updater started",
  );
}
