// ===========================================================================
// Reddit karma resolver — one code path for "give me karma for these names".
// ---------------------------------------------------------------------------
// Two layers, in order:
//   1. redditOSINT batch endpoint (fast, 30 names/request) — used ONLY when a
//      live probe proves it can actually reach Reddit. The upstream answers
//      HTTP 200 with `success:false, "Reddit API unreachable"` when its proxy
//      or session cookie is dead, so an HTTP-200 check alone is a lie.
//   2. In-process fallback chain (bot/reddit.ts → fetchRedditProfile), which
//      walks OSINT → cookie/proxy scrape → public mirrors → archive → RSS.
//
// Contract:
//   * Never throws. Every name gets an outcome.
//   * `unreachable` is a first-class outcome, distinct from `deleted`: a dead
//     proxy is not a dead account, and must never be written as karma 0.
//   * Bounded concurrency (default 6) and bounded wall-clock per name, so a
//     4 000-row sheet cannot pin the event loop or blow the run budget.
//
// No Reddit OAuth is used here. This service has always authenticated with the
// scraped session cookie + rotating residential proxy; the chain keeps that.
// ===========================================================================

import { logger } from "../lib/logger.js";
import { fetchRedditProfile } from "./reddit.js";

export interface KarmaSnapshot {
  totalKarma: number;
  postKarma: number;
  commentKarma: number;
  ageDays: number;
  /** false when karma came from the RSS/archive path (not authoritative). */
  karmaVerified: boolean;
  source: "osint" | "chain";
}

export type KarmaOutcome =
  | { kind: "ok"; snapshot: KarmaSnapshot }
  | { kind: "banned"; detail: string }
  | { kind: "deleted"; detail: string }
  | { kind: "unreachable"; detail: string };

export interface ResolveOptions {
  /** Max simultaneous in-process lookups. */
  concurrency?: number;
  /** Wall-clock budget per name in the fallback chain. */
  perNameTimeoutMs?: number;
  /** Wall-clock budget for the whole resolve phase. */
  budgetMs?: number;
  /** ce="off" skips the remote batch entirely (troubleshooting / offline mode). */
  remote?: "auto" | "off";
}

export interface ResolveStats {
  unique: number;
  resolved: number;
  fromRemote: number;
  fromChain: number;
  banned: number;
  deleted: number;
  unreachable: number;
  /** "osint" = remote batch used, "chain" = only in-process fallbacks. */
  remoteMode: "osint" | "chain" | "off";
  durationMs: number;
}

interface OsintBatchEntry {
  success?: boolean;
  message?: string;
  /** The karma service stopped the batch because Reddit is rate-limiting the
   *  session. Nothing was fetched for this name; retry on the next run. */
  throttled?: boolean;
  /** True when the service served its last-known-good snapshot instead of a
   *  fresh read because it could not reach Reddit. Never sheet-authoritative. */
  stale?: boolean;
  stale_age_secs?: number;
  data?: {
    username?: string;
    status?: string;
    total_karma?: number;
    link_karma?: number;
    comment_karma?: number;
    account_age_days?: number;
  } | null;
}

type OsintBatchResponse = {
  success?: boolean;
  results?: Record<string, OsintBatchEntry>;
  /** Set when the service's whole proxy pool is broken, e.g. an exhausted
   *  provider plan — the reason every account came back unreachable. */
  provider_error?: string | null;
};

const OSINT_TIMEOUT_MS = Number(process.env.KARMA_BATCH_TIMEOUT_MS ?? 45_000);
const OSINT_RETRIES = 1;
const OSINT_CHUNK = Math.max(1, Math.min(100, Number(process.env.KARMA_BATCH_CHUNK ?? 30)));
let warnedAboutKey = false;
let warnedAboutThrottle = false;
const UPSTREAM_DEAD = /reddit api unreachable|all fetch attempts failed|proxy .*blocked/i;

/**
 * The karma sync gets its own service so a 4 000-row workbook never competes
 * with live task verification for the same semaphore/rate budget. Order:
 *   KARMA_OSINT_URL      → dedicated `reddit-karma-api`
 *   REDDIT_BULK_OSINT_URL → previous bulk service (if still deployed)
 *   REDDIT_OSINT_URL      → last resort, the shared verification API
 */
function osintBase(): string {
  const raw =
    process.env.KARMA_OSINT_URL ||
    process.env.REDDIT_BULK_OSINT_URL ||
    process.env.REDDIT_OSINT_URL ||
    "https://redditapi-two.vercel.app";
  return raw.replace(/\/+$/, "");
}

function osintHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const key = process.env.KARMA_OSINT_KEY?.trim();
  if (key) headers["x-api-key"] = key;
  return headers;
}

/** Last pool-level failure reported by the karma service (e.g. a proxy plan
 *  that is out of bandwidth). Not a per-account result: it explains why every
 *  account came back unreachable, and it is what an operator needs to see. */
export let lastProviderError: string | null = null;

/** Last session-level warning from the karma service. A stale Reddit cookie
 *  still serves karma, but as an anonymous client — which is why a run may
 *  crawl. Renewing the cookie is the fix, and the operator should hear it. */
export let lastSessionWarning: string | null = null;

async function postBatch(base: string, usernames: string[], timeoutMs: number): Promise<OsintBatchResponse | null> {
  const { fetch: undiciFetch } = await import("undici");
  try {
    const res = await undiciFetch(`${base}/api/external/batch/karma`, {
      method: "POST",
      headers: osintHeaders(),
      body: JSON.stringify({ usernames }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 && !warnedAboutKey) {
      warnedAboutKey = true;
      logger.error(
        { base },
        "Karma resolver: karma API rejected the shared key — KARMA_OSINT_KEY does not match KARMA_API_KEY on the service",
      );
    }
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as OsintBatchResponse | null;
    const throttled = (body as any)?.throttled === true;
    if (throttled && !warnedAboutThrottle) {
      warnedAboutThrottle = true;
      logger.warn(
        { base },
        "Karma resolver: Reddit is rate-limiting the session — this run stops here, the next one continues the sweep",
      );
    }
    if ((body as any)?.session_authenticated === false) {
      const detail = String((body as any)?.session_detail ?? "the Reddit session is anonymous");
      const message = `The Reddit session cookie is not authenticated (${detail}). Karma still resolves, but Reddit limits an anonymous client to a trickle. Paste a fresh cookie from a logged-in browser into REDDIT_SESSION_COOKIE.`;
      if (message !== lastSessionWarning) {
        logger.warn({ base, detail }, "Karma resolver: the Reddit session cookie has expired");
      }
      lastSessionWarning = message;
    } else if ((body as any)?.session_authenticated === true) {
      lastSessionWarning = null;
    }
    const provider = typeof body?.provider_error === "string" ? body.provider_error.trim() : "";
    if (provider) {
      if (provider !== lastProviderError) {
        logger.error({ base, provider }, "Karma resolver: the proxy plan is broken, not Reddit");
      }
      lastProviderError = provider;
    }
    return body;
  } catch {
    return null;
  }
}

/** True when the upstream returned at least one real, current account record. */
/**
 * Did the karma service actually look at Reddit?
 *
 * A well-formed answer with a status is proof of life even when `success` is
 * false: a banned account answers `{success:false, data:{status:"banned"}}` by
 * design. Requiring `success === true` made two banned probe accounts look like
 * a dead upstream, which dropped the whole run onto the legacy Arctic Shift
 * chain — dozens of requests per account, and the exact fallback that got the
 * egress rate-limited in the first place. An unreachable result has no `data`,
 * so this still catches a genuinely broken service.
 */
function hasLiveData(resp: OsintBatchResponse | null): boolean {
  if (!resp?.results) return false;
  return Object.values(resp.results).some(
    (r) => typeof r?.data?.status === "string" && r.data.status.length > 0,
  );
}

function normalizeOsint(entry: OsintBatchEntry | undefined): KarmaOutcome | null {
  if (!entry) return null;
  const d = entry.data;
  const status = (d?.status || "").toLowerCase();

  // A stale snapshot means "the service could not reach Reddit and is reading
  // from memory". It must not be written over a real karma value as if fresh.
  if (entry.stale === true) {
    return {
      kind: "unreachable",
      detail: `stale snapshot (${entry.stale_age_secs ?? 0}s old) — upstream cannot reach Reddit`,
    };
  }


  if (entry.success === true && d && (status === "active" || status === "valid")) {
    const total = Number(d.total_karma ?? 0);
    const post = Number(d.link_karma ?? 0);
    const comment = Number(d.comment_karma ?? 0);
    return {
      kind: "ok",
      snapshot: {
        totalKarma: Number.isFinite(total) ? total : post + comment,
        postKarma: Number.isFinite(post) ? post : 0,
        commentKarma: Number.isFinite(comment) ? comment : 0,
        ageDays: Number.isFinite(Number(d.account_age_days)) ? Number(d.account_age_days) : 0,
        karmaVerified: true,
        source: "osint",
      },
    };
  }
  if (status === "suspended" || status === "banned") {
    return { kind: "banned", detail: entry.message || status };
  }
  if (status === "deleted" || status === "shadowbanned") {
    return { kind: "deleted", detail: entry.message || status };
  }
  if (entry.success === false && entry.message && UPSTREAM_DEAD.test(entry.message)) {
    return { kind: "unreachable", detail: entry.message };
  }
  return null;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      out[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return out;
}

async function resolveViaChain(name: string, timeoutMs: number): Promise<KarmaOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<KarmaOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "unreachable", detail: "local chain timeout" }), timeoutMs);
    timer.unref?.();
  });
  const work = (async (): Promise<KarmaOutcome> => {
    const res = await fetchRedditProfile(name);
    if (res.ok) {
      const p = res.profile;
      return {
        kind: "ok",
        snapshot: {
          totalKarma: p.totalKarma,
          postKarma: p.linkKarma,
          commentKarma: p.commentKarma,
          ageDays: p.accountAgeDays,
          karmaVerified: p.karmaVerified,
          source: "chain",
        },
      };
    }
    if (res.notFound) {
      return res.suspended ? { kind: "banned", detail: "suspended" } : { kind: "deleted", detail: "not found" };
    }
    return { kind: "unreachable", detail: "all fetch paths failed" };
  })().catch((err) => ({ kind: "unreachable", detail: (err as Error).message }) as KarmaOutcome);

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Resolve karma for a deduped list of usernames. Keys in the returned map are
 * lowercased; callers keep their own display casing.
 */
export async function resolveKarma(
  usernames: string[],
  opts: ResolveOptions = {},
): Promise<{ results: Map<string, KarmaOutcome>; stats: ResolveStats }> {
  const started = Date.now();
  const concurrency = Math.max(1, opts.concurrency ?? 6);
  const perNameTimeout = Math.max(5_000, opts.perNameTimeoutMs ?? 35_000);
  const budgetMs = Math.max(30_000, opts.budgetMs ?? 20 * 60_000);
  const remoteMode = opts.remote ?? "auto";

  const unique = Array.from(new Map(usernames.map((u) => [u.toLowerCase(), u])).values());
  const results = new Map<string, KarmaOutcome>();
  const stats: ResolveStats = {
    unique: unique.length,
    resolved: 0,
    fromRemote: 0,
    fromChain: 0,
    banned: 0,
    deleted: 0,
    unreachable: 0,
    remoteMode: "chain",
    durationMs: 0,
  };

  if (unique.length === 0) {
    stats.durationMs = Date.now() - started;
    return { results, stats };
  }

  const budgetLeft = () => budgetMs - (Date.now() - started);

  let pending = unique;

  // ── 1. Remote batch, only after a real-data probe ────────────────────────
  if (remoteMode !== "off") {
    const base = osintBase();
    // Probe with a name Reddit is guaranteed to know. Testing the first two
    // sheet rows tested whether those two accounts were alive, not whether the
    // service was — and they are often exactly the banned ones.
    const probeNames = ["spez"];
    const probe = await postBatch(base, probeNames, 12_000);
    if (hasLiveData(probe)) {
      stats.remoteMode = "osint";
      // The probe already answered for its sample; reuse it.
      for (const name of probeNames) {
        const outcome = normalizeOsint(probe?.results?.[name]);
        if (outcome) results.set(name.toLowerCase(), outcome);
      }
      pending = unique.filter((u) => !results.has(u.toLowerCase()));

      const chunks: string[][] = [];
      for (let i = 0; i < pending.length; i += OSINT_CHUNK) chunks.push(pending.slice(i, i + OSINT_CHUNK));

      let dead = false;
      for (const chunk of chunks) {
        if (dead || budgetLeft() <= perNameTimeout) break;
        let resp: OsintBatchResponse | null = null;
        for (let attempt = 0; attempt <= OSINT_RETRIES; attempt++) {
          resp = await postBatch(base, chunk, OSINT_TIMEOUT_MS);
          if (resp?.results) break;
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
        if (!resp?.results) continue;
        if (!hasLiveData(resp)) {
          // Whole chunk came back "unreachable" → stop hammering the upstream.
          const first = Object.values(resp.results)[0];
          if (first?.message && UPSTREAM_DEAD.test(first.message)) {
            dead = true;
            logger.warn({ base }, "Karma resolver: redditOSINT upstream cannot reach Reddit — switching to local chain");
          }
          continue;
        }
        for (const name of chunk) {
          const outcome = normalizeOsint(resp.results[name]);
          if (outcome) results.set(name.toLowerCase(), outcome);
        }
        pending = unique.filter((u) => !results.has(u.toLowerCase()));
      }
    } else {
      logger.warn({ base }, "Karma resolver: redditOSINT probe returned no live data — using local chain");
    }
  } else {
    stats.remoteMode = "off";
  }

  // ── 2. Local chain for everything the remote could not answer ─────────────
  const stillPending = unique.filter((u) => !results.has(u.toLowerCase()));
  if (stillPending.length > 0) {
    let consecutiveUnreachable = 0;
    let successes = 0;
    let aborted = false;
    const chainResults = await mapWithConcurrency(stillPending, concurrency, async (name) => {
      if (aborted) {
        return { kind: "unreachable", detail: "skipped — upstream already proven unreachable" } as KarmaOutcome;
      }
      if (Date.now() - started > budgetMs) {
        aborted = true;
        return { kind: "unreachable", detail: "skipped — run budget exhausted" } as KarmaOutcome;
      }
      const outcome = await resolveViaChain(name, perNameTimeout);
      if (outcome.kind === "unreachable") {
        consecutiveUnreachable++;
        // Five dead lookups in a row, zero successes: the egress is down.
        // Abort instead of burning 30 s per name on 2 000 more accounts.
        if (consecutiveUnreachable >= 5 && successes === 0) {
          aborted = true;
          logger.warn(
            { tried: consecutiveUnreachable },
            "Karma resolver: chain is unreachable — aborting remaining lookups for this run",
          );
        }
      } else {
        consecutiveUnreachable = 0;
        successes++;
      }
      return outcome;
    });
    stillPending.forEach((name, i) => {
      const outcome = chainResults[i]!;
      results.set(name.toLowerCase(), outcome);
    });
  }

  // ── 3. Tally ──────────────────────────────────────────────────────────────
  for (const outcome of results.values()) {
    if (outcome.kind === "ok") {
      stats.resolved++;
      if (outcome.snapshot.source === "osint") stats.fromRemote++;
      else stats.fromChain++;
    } else if (outcome.kind === "banned") stats.banned++;
    else if (outcome.kind === "deleted") stats.deleted++;
    else stats.unreachable++;
  }
  stats.durationMs = Date.now() - started;
  logger.info(stats, "Karma resolver finished");
  return { results, stats };
}

/**
 * Hand the operator's proxy pool (dashboard → Settings → Proxies, stored in
 * Postgres) to the karma service. The service keeps its own copy in memory and
 * has no database access, so this is how one place to edit proxies serves both
 * deployments. Safe to call every run: it replaces the pool and resets the
 * failure counters.
 */
export async function syncProxiesToKarmaApi(
  proxies: string[],
): Promise<{ ok: boolean; total: number; enabled: boolean } | null> {
  const base = osintBase();
  const { fetch: undiciFetch } = await import("undici");
  try {
    const res = await undiciFetch(`${base}/api/external/admin/set-proxies`, {
      method: "POST",
      headers: osintHeaders(),
      body: JSON.stringify({ proxies, enabled: proxies.length > 0 }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      logger.warn({ base, status: res.status }, "Karma sync: proxy push rejected by karma API");
      return null;
    }
    const body = (await res.json().catch(() => null)) as any;
    return {
      ok: Boolean(body?.success),
      total: Number(body?.proxy_total ?? 0),
      enabled: Boolean(body?.proxy_enabled),
    };
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "Karma sync: proxy push failed");
    return null;
  }
}

/**
 * Wake the karma service before the first batch. Render free instances sleep
 * after ~15 min idle and take 30-60 s to boot; without this the cold start
 * eats the probe timeout and the run falls back to the local chain for no
 * reason. Returns timing so the run summary can show it.
 */
export async function warmUpKarmaApi(
  timeoutMs = 90_000,
): Promise<{ ok: boolean; status: number | null; ms: number; gated: boolean | null; redditReachable: boolean | null }> {
  const base = osintBase();
  const started = Date.now();
  const { fetch: undiciFetch } = await import("undici");
  try {
    const res = await undiciFetch(`${base}/health`, {
      headers: osintHeaders(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.json().catch(() => null)) as any;
    return {
      ok: res.ok,
      status: res.status,
      ms: Date.now() - started,
      gated: typeof body?.karma_gated === "boolean" ? body.karma_gated : null,
      redditReachable: typeof body?.reddit_reachable === "boolean" ? body.reddit_reachable : null,
    };
  } catch {
    return { ok: false, status: null, ms: Date.now() - started, gated: null, redditReachable: null };
  }
}

/** Quick reachability check used by schedulers to decide whether to run at all. */
export async function canReachReddit(sample: string[]): Promise<boolean> {
  if (sample.length === 0) return false;
  const base = osintBase();
  const resp = await postBatch(base, sample.slice(0, 2), 12_000);
  if (hasLiveData(resp)) return true;
  const { fetchRedditProfile } = await import("./reddit.js");
  const probe = await fetchRedditProfile(sample[0]!).catch(() => null);
  return Boolean(probe && probe.ok);
}
