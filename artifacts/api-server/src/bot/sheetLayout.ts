// ===========================================================================
// Sheet layout detection — no I/O, pure functions, unit-testable.
// ---------------------------------------------------------------------------
// The karma workbook is operator-owned and non-uniform: one tab per worker,
// columns in whatever order that worker built them, headers sometimes merged
// across two rows, usernames pasted as `name`, `u/name`, or a profile URL.
// These helpers find the real header row, score each column by how many of
// its values parse as a Reddit username, and map the karma/age/status columns
// from header text. Nothing here assumes a fixed A=username layout.
// ===========================================================================

export interface TabColumnMap {
  headerRow: number;
  /** First data row index (0-based). 2 when the tab uses a two-row header. */
  dataStart: number;
  username: number;
  totalKarma: number;
  postKarma: number;
  commentKarma: number;
  accountAge: number;
  status: number;
  updated: number;
}

export interface DetectedHeader {
  row: number;
  /** First data row index (0-based) — skips a second header row when present. */
  dataStart: number;
  headers: string[];
  /** Two-row header text merged, e.g. "karma post". */
  merged: string[];
}

export interface ColumnMap extends TabColumnMap {
  width: number;
}

const HEADER_SCAN_ROWS = 6;

const KARMA_LABEL_HINTS = [
  "karma",
  "reddit",
  "username",
  "user name",
  "account",
  "worker",
  "discord",
  "age",
  "status",
  "updated",
  "profile",
];

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

/**
 * Extract a Reddit username from a sheet cell.
 *
 * The workbook is typed by hand, so real cells look like `name`, `u/name`,
 * `/u/name`, `https://reddit.com/user/name`, `(Key-Duck-5513)`,
 * `Opposite-Try-491. 9` and `/BakerInfamous6110(90`. The rule: take the leading
 * 3-20 char name, then accept trailing junk only when it contains no letters —
 * which rejects `Paid Posts`, `u/A , u/B` and `Female, tech, 35` while keeping
 * the operator's own typos. Pure digits are rejected (dates, counts, ids).
 */
export function extractUsername(raw: unknown, strict = false): string | null {
  let s = cellText(raw).replace(/\s+/g, " ");
  if (!s) return null;

  const urlMatch = s.match(/reddit\.com\/user\/([A-Za-z0-9_-]{3,20})/i);
  if (urlMatch) return urlMatch[1]!;

  s = s.replace(/^https?:\/\//i, "");
  s = s.replace(/^(?:www\.|old\.|new\.|m\.)reddit\.com\/?/i, "");
  s = s.replace(/^[^A-Za-z0-9]+/, "");
  s = s.replace(/^(?:u|user)\/(?=[A-Za-z0-9_-])/i, "");

  const m = s.match(/^([A-Za-z0-9_-]{3,20})/);
  if (!m) return null;
  const name = m[1]!;
  if (/^\d+$/.test(name)) return null;
  const rest = s.slice(name.length);
  if (rest.length === 0) return name;

  // Trailing characters are only junk if they carry no letters — that keeps
  // the operator's own typos (`Opposite-Try-491. 9`) while rejecting prose
  // (`Paid Posts`, `Female, tech, 35`).
  if (!/[A-Za-z]/.test(rest)) return name;
  if (strict) return null;

  // Lenient mode (used only once the username column has been chosen): allow a
  // short inline tag, e.g. `Turbulent-Jeweler305 (RUBY14)`, `Ok-Captain6599 r32`.
  const tail = rest.replace(/[^A-Za-z0-9]/g, "");
  const letters = (tail.match(/[A-Za-z]/g) ?? []).length;
  if (tail.length > 0 && tail.length <= 8 && letters <= 4) return name;
  return null;
}

function headerScore(cells: unknown[]): number {
  let score = 0;
  for (const cell of cells) {
    const t = cellText(cell).toLowerCase();
    if (!t) continue;
    if (KARMA_LABEL_HINTS.some((h) => t.includes(h))) score += 2;
    if (t.length <= 24) score += 1;
  }
  return score;
}

export function detectHeader(rows: unknown[][]): DetectedHeader | null {
  const limit = Math.min(HEADER_SCAN_ROWS, rows.length);
  let best = -1;
  let bestScore = 0;
  for (let r = 0; r < limit; r++) {
    const score = headerScore(rows[r] ?? []);
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }
  if (best === -1 || bestScore < 4) return null;

  const width = Math.max(...rows.slice(0, limit).map((r) => r?.length ?? 0), 0);
  const headerRow = rows[best] ?? [];
  const leafRow = rows[best + 1] ?? [];
  const hasLeaf = looksLikeSecondHeaderRow(headerRow, leafRow, width);

  const headers: string[] = [];
  const merged: string[] = [];
  for (let c = 0; c < width; c++) {
    const group = cellText(headerRow[c]);
    const leaf = hasLeaf ? cellText(leafRow[c]) : "";
    headers.push(leaf || group);
    merged.push([group, leaf].filter((v, i) => v && (i === 0 || v.toLowerCase() !== group.toLowerCase())).join(" ").trim());
  }

  return { row: best, dataStart: best + (hasLeaf ? 2 : 1), headers, merged };
}

/**
 * A second header row is not a data row: it is all short text, has no numeric
 * cells and no Reddit usernames, and at least one of its labels sits under a
 * column whose group cell is blank (the merged-cell signature of "Karma" over
 * "Post"/"Comment").
 */
function looksLikeSecondHeaderRow(headerRow: unknown[], leafRow: unknown[], width: number): boolean {
  if (!leafRow || leafRow.length === 0) return false;
  // A data row that starts with `u/name`, `/u/name` or a profile URL is never
  // a header row, even if its other cells are short text.
  if (leafRow.some((c) => /^(?:\/?u\/|@|https?:\/\/)/i.test(cellText(c)))) return false;
  let filled = 0;
  let textish = 0;
  let spanSignature = false;
  for (let c = 0; c < width; c++) {
    const leaf = cellText(leafRow[c]);
    const group = cellText(headerRow[c]);
    if (!leaf) continue;
    filled++;
    if (leaf.length <= 20 && !/^-?\d+([.,]\d+)?$/.test(leaf)) textish++;
    if (!group && leaf) spanSignature = true;
  }
  if (filled < 2) return false;
  return textish / filled >= 0.8 && spanSignature;
}

function findCol(headers: string[], matchers: string[], exclude: string[] = []): number {
  const lower = headers.map((h) => h.toLowerCase().trim());
  for (const m of matchers) {
    const idx = lower.findIndex((h) => h === m && !exclude.some((ex) => h.includes(ex)));
    if (idx !== -1) return idx;
  }
  for (const m of matchers) {
    const idx = lower.findIndex((h) => h.includes(m) && !exclude.some((ex) => h.includes(ex)));
    if (idx !== -1) return idx;
  }
  return -1;
}

/**
 * Same as findCol, but the column must actually hold numbers. Without this a
 * "Post Link" URL column or a "Karma notes" text column would match on header
 * text and be written over with karma values.
 */
function findNumericCol(
  headers: string[],
  rows: unknown[][],
  dataStart: number,
  matchers: string[],
  exclude: string[] = [],
): number {
  const lower = headers.map((h) => h.toLowerCase().trim());
  const tryCol = (idx: number): boolean => {
    if (idx < 0) return false;
    let filled = 0;
    let numeric = 0;
    const to = Math.min(rows.length, dataStart + 60);
    for (let r = dataStart; r < to; r++) {
      const raw = rows[r]?.[idx];
      const t = cellText(raw);
      if (!t) continue;
      filled++;
      if (/^-?\d+([.,]\d+)?$/.test(t.replace(/[,\s]/g, ""))) numeric++;
    }
    return filled > 0 && numeric / filled >= 0.5;
  };

  const isFilled = (idx: number): boolean => {
    const to = Math.min(rows.length, dataStart + 60);
    for (let r = dataStart; r < to; r++) {
      if (cellText(rows[r]?.[idx])) return true;
    }
    return false;
  };

  for (const m of matchers) {
    for (let c = 0; c < lower.length; c++) {
      if (lower[c] === m && !exclude.some((ex) => lower[c]!.includes(ex)) && tryCol(c)) return c;
    }
  }
  for (const m of matchers) {
    for (let c = 0; c < lower.length; c++) {
      if (lower[c]!.includes(m) && !exclude.some((ex) => lower[c]!.includes(ex)) && tryCol(c)) return c;
    }
  }

  // Nothing numeric yet. A column whose header matches exactly and which is
  // still empty is the normal state of a karma column on a new worker tab
  // (e.g. "Karma" with no values) — that is where the first sync should land.
  for (const m of matchers) {
    for (let c = 0; c < lower.length; c++) {
      if (lower[c] === m && !exclude.some((ex) => lower[c]!.includes(ex)) && !isFilled(c)) return c;
    }
  }
  return -1;
}

const USERNAME_HEADER_HINTS = ["reddit", "user", "account", "profile", "acc"];

/**
 * Pick the column that actually holds Reddit usernames.
 *
 * Parse ratio alone is not enough: a Status column of `banned` parses as a
 * "username", and a worker-name column parses perfectly but repeats the same
 * few values. Usernames are unique per row, so uniqueness is the separator.
 */
function pickUsernameColumn(rows: unknown[][], dataStart: number, width: number, labels: string[]): number {
  interface Cand { idx: number; score: number; parseRatio: number; uniqueRatio: number; hint: boolean; filled: number }
  const dataRows = Math.max(0, rows.length - dataStart);
  const candidates: Cand[] = [];

  for (let c = 0; c < width; c++) {
    let filled = 0;
    let parsed = 0;
    const seen = new Set<string>();
    for (let r = dataStart; r < rows.length; r++) {
      const raw = rows[r]?.[c];
      if (!cellText(raw)) continue;
      filled++;
      const u = extractUsername(raw, true);
      if (u) {
        parsed++;
        seen.add(u.toLowerCase());
      }
    }
    if (filled < 3) continue;
    const parseRatio = parsed / filled;
    const uniqueRatio = parsed > 0 ? seen.size / parsed : 0;
    const label = (labels[c] ?? "").toLowerCase();
    const hint = USERNAME_HEADER_HINTS.some((h) => label.includes(h));
    const score = parseRatio * 0.55 + uniqueRatio * 0.35 + (hint ? 0.1 : 0);
    candidates.push({ idx: c, score, parseRatio, uniqueRatio, hint, filled });
  }

  if (candidates.length === 0) return -1;

  // A small tab (fewer than 10 data rows) must prove itself with a header:
  // otherwise summary tables ("Farmer | Total accounts | ...") look valid.
  const pool = dataRows < 10 ? candidates.filter((c) => c.hint) : candidates;
  const viable = pool.filter((c) => c.parseRatio >= 0.5 && c.uniqueRatio >= 0.35);
  if (viable.length === 0) return -1;
  viable.sort((a, b) => b.score - a.score);
  return viable[0]!.idx;
}

/**
 * Map a detected header onto concrete column indices. Returns null when the
 * tab has no usable username column or no karma column at all — the caller
 * reports the tab as skipped rather than inventing columns.
 */
export function mapColumns(header: DetectedHeader, rows: unknown[][]): ColumnMap | null {
  const width = header.merged.length;
  const labels = header.merged;

  const dataStart = header.dataStart;
  const username = pickUsernameColumn(rows, dataStart, width, labels);
  if (username === -1) return null;

  // Never treat a capacity/warmup/persona column as karma just because it has
  // the word "post", "comment" or "total" in its header.
  const notKarma = [
    "capacity", "warmup", "start", "date", "persona", "note", "status",
    "cook", "tag", "subreddit", "link", "url", "profile", "account",
  ];
  const totalKarma = findNumericCol(labels, rows, dataStart, ["total karma", "karma total"], notKarma);
  const postKarma = findNumericCol(labels, rows, dataStart, ["post karma", "link karma"], notKarma);
  const commentKarma = findNumericCol(labels, rows, dataStart, ["comment karma"], notKarma);
  const bareKarma = findNumericCol(labels, rows, dataStart, ["karma"], [...notKarma, "post", "link", "comment"]);
  const resolvedTotal = totalKarma !== -1 ? totalKarma : bareKarma;

  const accountAge = findNumericCol(
    labels, rows, dataStart,
    ["account age", "age days", "age", "days"],
    ["karma", "page", "creation"],
  );
  const status = findCol(labels, ["status", "state", "standing"], ["karma", "date"]);
  const updated = findCol(labels, ["updated", "last checked", "last updated", "synced"], []);

  if (resolvedTotal === -1 && postKarma === -1 && commentKarma === -1) return null;

  return {
    headerRow: header.row,
    dataStart: header.dataStart,
    username,
    totalKarma: resolvedTotal,
    postKarma,
    commentKarma,
    accountAge,
    status,
    updated,
    width,
  };
}
