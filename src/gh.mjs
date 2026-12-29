// Native Node fetch transport for the GitHub REST & GraphQL APIs.
// Deliberately NOT a new MCP server: the org-scoped token is read once from
// GH_TOKEN / GITHUB_TOKEN or a single `gh auth token` lookup, avoiding storing
// any new credential in this repo while eliminating per-request subprocesses
// and temp files.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { verbose } from './log.mjs';

const pexec = promisify(execFile);

let GH = null;
let ghResolvePromise = null;
let tokenPromise = null;

// ---- shared GitHub concurrency limiter ----------------------------------
//
// Bounds total in-flight GitHub HTTP requests across all concurrent sweep
// passes. Slots are acquired per HTTP attempt and released in `finally` before
// any retry sleep or follow-up `budget()` probe so `HK_GH_CONCURRENCY=1` can
// never deadlock.

let activeRequests = 0;
const waitQueue = [];

function maxConcurrency() {
  const raw = process.env.HK_GH_CONCURRENCY;
  if (raw === undefined || raw === '') return 10;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 10;
}

async function acquireSlot() {
  if (activeRequests < maxConcurrency()) {
    activeRequests++;
    return;
  }
  await new Promise(resolve => waitQueue.push(resolve));
}

function releaseSlot() {
  if (waitQueue.length > 0 && activeRequests <= maxConcurrency()) {
    const next = waitQueue.shift();
    next();
  } else {
    activeRequests = Math.max(0, activeRequests - 1);
  }
}

async function withLimit(fn) {
  await acquireSlot();
  try {
    return await fn();
  } finally {
    releaseSlot();
  }
}

/** Reset cached process-wide transport state between unit tests. */
export function resetTransportForTest() {
  GH = null;
  ghResolvePromise = null;
  tokenPromise = null;
  activeRequests = 0;
  waitQueue.length = 0;
}

export async function resolveGh() {
  if (GH) return GH;
  if (process.env.GH_PATH) return (GH = process.env.GH_PATH);
  if (!ghResolvePromise) {
    ghResolvePromise = pexec(process.platform === 'win32' ? 'where' : 'which', ['gh'], {
      encoding: 'utf8', windowsHide: true,
    })
      .then(({ stdout }) => stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || 'gh')
      .catch(() => 'gh')
      .then(bin => {
        GH = bin;
        ghResolvePromise = null;
        return bin;
      });
  }
  return ghResolvePromise;
}

async function resolveToken() {
  if (!tokenPromise) {
    tokenPromise = (async () => {
      const fromEnv = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
      if (fromEnv) return fromEnv;
      const bin = await resolveGh();
      const { stdout } = await pexec(bin, ['auth', 'token'], {
        encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 20,
      });
      const tok = String(stdout ?? '').trim();
      if (!tok) throw new Error('gh auth token returned empty output; set GH_TOKEN or run `gh auth login`');
      return tok;
    })().catch(err => {
      tokenPromise = null;
      throw err;
    });
  }
  return tokenPromise;
}

function apiBaseUrl() {
  const override = (process.env.HK_GITHUB_API_URL || '').trim();
  if (override) return override.replace(/\/+$/, '');
  const host = (process.env.GH_HOST || '').trim();
  if (host && host.toLowerCase() !== 'github.com') {
    const bare = host.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    return `https://${bare}/api/v3`;
  }
  return 'https://api.github.com';
}

function restUrl(path) {
  if (/^https?:\/\//i.test(path)) return path;
  const clean = String(path).replace(/^\/+/, '');
  return `${apiBaseUrl()}/${clean}`;
}

function graphqlUrl() {
  const base = apiBaseUrl();
  if (/\/api\/v3$/i.test(base)) return `${base.slice(0, -3)}/graphql`;
  return `${base}/graphql`;
}

// ---- rate limiting ------------------------------------------------------
//
// GitHub enforces two limits and they fail very differently.
//
//   PRIMARY   a per-account hourly quota. Visible in `rate_limit`, resets on a
//             known clock. Waiting it out can mean an hour, so we surface it
//             rather than sleep.
//   SECONDARY burst/concurrency. NOT visible in `rate_limit` -- on 2026-09-17 a
//             sweep took a hard 403 "API rate limit exceeded" while that
//             endpoint still reported core 5000/5000. Short-lived, so we back
//             off and retry.
//
// The message text does not reliably distinguish them: the secondary limit also
// says "API rate limit exceeded". So the quota is what disambiguates -- if the
// quota is healthy and we were refused anyway, it was secondary.
//
// The failure that actually costs you is neither of these: it is a throttled
// call being read as an empty result. A 403 misread as "this repo has no
// dependabot.yml" inverts a finding. Every path here THROWS rather than
// returning a value a caller could mistake for data.

const RATE_LIMIT_TEXT = /rate limit|abuse detection|secondary rate|too many requests/i;
const RETRY_AFTER = /retry-after:\s*(\d+)/i;

export class RateLimitError extends Error {
  constructor(kind, waitMs, detail) {
    super(`GitHub ${kind} rate limit hit${waitMs ? `; retry in ${Math.ceil(waitMs / 1000)}s` : ''}${detail ? ` -- ${detail}` : ''}`);
    this.name = 'RateLimitError';
    this.kind = kind;          // 'primary' | 'secondary'
    this.waitMs = waitMs;
    this.isRateLimit = true;
  }
}

/** Does this failure look like throttling? Pure, so it is unit-testable. */
export function looksRateLimited(text) {
  return RATE_LIMIT_TEXT.test(String(text ?? ''));
}

// A gateway error is GitHub failing, not GitHub answering: nothing was read, so
// a retry cannot double-count anything, and every call here is a read. Two
// sweeps on 2026-09-30 each died on a lone "gh: HTTP 502" at a different page,
// and a third on "unexpected end of JSON input" -- a body cut off mid-stream,
// the same server-side timeout arriving by a different road.
const TRANSIENT_TEXT = /HTTP 50[234]\b|unexpected end of JSON input/i;

/** Does this failure look like a transient gateway error? Pure. */
export function looksTransient(text) {
  return TRANSIENT_TEXT.test(String(text ?? ''));
}

/** Exponential backoff with jitter. Pure. */
export function backoffMs(attempt, base = 2000, cap = 60000) {
  const exp = Math.min(cap, base * 2 ** attempt);
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

function retryBaseMs() {
  const raw = process.env.HK_GH_BACKOFF_MS;
  if (raw === undefined || raw === '') return 2000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 2000;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function extractMessage(text) {
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch { /* non-JSON body */ }
  return String(text ?? '').trim().slice(0, 200);
}

function safeParseJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function parseRetryAfterMs(headers, text) {
  const header = headers?.get('retry-after');
  if (header !== null && header !== undefined && header !== '') {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
    const when = Date.parse(header);
    if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  }
  const hinted = RETRY_AFTER.exec(String(text ?? ''));
  if (hinted) return Number(hinted[1]) * 1000;
  return null;
}

function isRateLimitResponse(status, headers, text) {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headers.get('x-ratelimit-remaining') === '0') return true;
  if (headers.get('retry-after') !== null) return true;
  return looksRateLimited(text);
}

async function handleRateLimit(headers, text, attempt, retries, checkQuota) {
  const remHeader = headers?.get('x-ratelimit-remaining');
  if (remHeader !== null && remHeader !== undefined && remHeader !== '') {
    const rem = Number(remHeader);
    if (Number.isFinite(rem) && rem < 50) {
      const resetSec = Number(headers.get('x-ratelimit-reset'));
      const waitMs = Number.isFinite(resetSec) && resetSec > 0
        ? Math.max(0, resetSec * 1000 - Date.now()) : 0;
      const limit = headers.get('x-ratelimit-limit') || '?';
      throw new RateLimitError('primary', waitMs, `core ${rem}/${limit}`);
    }
  } else if (checkQuota) {
    const b = await budget().catch(() => null);
    if (b && b.core.remaining < 50) {
      const waitMs = Math.max(0, b.core.reset * 1000 - Date.now());
      throw new RateLimitError('primary', waitMs, `core ${b.core.remaining}/${b.core.limit}`);
    }
  }
  if (attempt >= retries) {
    throw new RateLimitError('secondary', 0, `gave up after ${retries + 1} attempts`);
  }
  const hintedMs = parseRetryAfterMs(headers, text);
  await sleep(hintedMs !== null ? hintedMs : backoffMs(attempt, retryBaseMs()));
}

/**
 * Execute one GitHub HTTP request with shared concurrency limiting and retries
 * on transient 502/503/504 errors, truncated JSON, and secondary rate limits.
 * Never logs Authorization headers or GraphQL bodies.
 */
async function ghRequest(url, {
  method = 'GET',
  body = undefined,
  retries = 4,
  throwOnHttpError = true,
  expectJson = false,
  checkQuota = true,
  logTarget = null,
} = {}) {
  const target = logTarget ?? url.replace(/^https?:\/\/[^/]+/, '');
  verbose('[gh]', method, target);

  for (let attempt = 0; ; attempt++) {
    let status, statusText, headers, text;
    try {
      const token = await resolveToken();
      const reqHeaders = {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'housekeeping',
      };
      if (body !== undefined) reqHeaders['content-type'] = 'application/json';

      const res = await withLimit(async () => {
        const response = await fetch(url, {
          method,
          headers: reqHeaders,
          body,
        });
        const responseText = await response.text();
        return {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
          text: responseText,
        };
      });
      ({ status, statusText, headers, text } = res);
    } catch (e) {
      if (e?.isRateLimit) throw e;
      const msg = String(e?.message ?? e);
      if (looksTransient(msg) && attempt < retries) {
        await sleep(backoffMs(attempt, retryBaseMs()));
        continue;
      }
      throw e;
    }

    if (status === 502 || status === 503 || status === 504) {
      if (attempt < retries) {
        await sleep(backoffMs(attempt, retryBaseMs()));
        continue;
      }
      if (!throwOnHttpError) {
        return { status, headers, text, json: safeParseJson(text) };
      }
      const detail = extractMessage(text) || statusText || 'Gateway Error';
      throw new Error(`HTTP ${status}: ${detail}`);
    }

    if (isRateLimitResponse(status, headers, text)) {
      await handleRateLimit(headers, text, attempt, retries, checkQuota);
      continue;
    }

    if (status < 200 || status >= 300) {
      if (!throwOnHttpError) {
        return { status, headers, text, json: safeParseJson(text) };
      }
      const detail = extractMessage(text) || statusText || 'Request Failed';
      throw new Error(`HTTP ${status}: ${detail}`);
    }

    if (expectJson) {
      try {
        const json = JSON.parse(text);
        return { status, headers, text, json };
      } catch (e) {
        if (looksTransient(e.message) && attempt < retries) {
          await sleep(backoffMs(attempt, retryBaseMs()));
          continue;
        }
        throw e;
      }
    }

    return { status, headers, text, json: safeParseJson(text) };
  }
}

/** Current quota. `rate_limit` is explicitly exempt, so this is free to call. */
export async function budget() {
  const { json } = await ghRequest(restUrl('rate_limit'), {
    expectJson: true,
    checkQuota: false,
    logTarget: 'rate_limit',
  });
  const d = json.resources;
  return { core: d.core, graphql: d.graphql, checkedAt: Date.now() };
}

/**
 * Refuse to start a sweep that the remaining quota cannot finish.
 * A full collect costs roughly 90 GraphQL points and 80+ REST calls; running it
 * at low headroom produces a half-collected snapshot, which is worse than none
 * because `load.mjs` will happily store it.
 */
export async function preflight({ rest: needRest = 200, graphql: needGraphql = 200 } = {}) {
  const b = await budget().catch(() => null);
  if (!b) return { ok: true, unknown: true };      // never block on an unreadable probe

  const quotaOk = b.core.remaining >= needRest && b.graphql.remaining >= needGraphql;
  const out = {
    ok: quotaOk,
    unknown: false,
    limit: quotaOk ? null : 'primary',
    core: b.core.remaining,
    graphql: b.graphql.remaining,
    resetsInS: Math.max(0, Math.round(b.core.reset - Date.now() / 1000)),
  };
  if (!quotaOk) return out;

  // The quota says nothing about the SECONDARY limit, which is the one that
  // actually stops a sweep. Verified live on 2026-09-17: this function returned
  // core 5000/5000 while the very next real request came back 403 "API rate
  // limit exceeded". A quota check alone would have waved the sweep into a wall.
  //
  // Only a real request can detect it, so spend exactly one. `rate_limit` is
  // exempt and therefore useless as a canary; `user` is the cheapest endpoint
  // that is not.
  try {
    await ghRequest(restUrl('user'), {
      retries: 0,
      checkQuota: false,
      logTarget: 'user',
    });
  } catch (e) {
    if (e?.isRateLimit || looksRateLimited(e?.message)) {
      return { ...out, ok: false, limit: 'secondary' };
    }
    // Anything else (auth, network) is not ours to judge -- let the sweep try
    // and fail with its own error rather than blocking on a guess.
  }
  return out;
}

/** POST a GraphQL document directly in memory (no temp files or subprocesses). */
export async function graphql(query, variables = {}) {
  const payload = JSON.stringify({ query, variables });
  const retries = 4;
  for (let attempt = 0; ; attempt++) {
    const { headers, text, json: body } = await ghRequest(graphqlUrl(), {
      method: 'POST',
      body: payload,
      expectJson: true,
      logTarget: 'graphql',
    });
    // GraphQL returns 200 with partial data + errors. Surface them, keep the data.
    if (body?.errors?.length) {
      const fatal = !body.data;
      const msg = body.errors.map(e => e.message).join('; ');
      if (fatal) {
        const rateLimited = body.errors.some(e => e?.type === 'RATE_LIMITED' || looksRateLimited(e?.message));
        if (rateLimited) {
          await handleRateLimit(headers, text, attempt, retries, true);
          continue;
        }
        throw new Error(`GraphQL: ${msg}`);
      }
      body._softErrors = msg;
    }
    return body;
  }
}

export async function rest(path) {
  const { json } = await ghRequest(restUrl(path), {
    expectJson: true,
    logTarget: String(path),
  });
  return json;
}

function nextLinkUrl(linkHeader, currentUrl) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const m = /<([^>]+)>\s*;\s*([^,]*)/.exec(part);
    if (!m) continue;
    if (/\brel\s*=\s*(?:"next"|next(?:\s|;|$))/i.test(m[2])) {
      const next = new URL(m[1], currentUrl);
      const base = new URL(currentUrl);
      if (next.origin !== base.origin) {
        throw new Error(`Refusing cross-origin pagination link: ${next.origin}`);
      }
      return next.href;
    }
  }
  return null;
}

// Paginated GET following RFC 5988 `Link` headers (`rel="next"`), merging
// top-level JSON arrays identically to `gh api --paginate`.
export async function restPaged(path) {
  const merged = [];
  const seen = new Set();
  let url = restUrl(path);
  let pageCount = 0;
  let single = null;

  while (url && !seen.has(url)) {
    seen.add(url);
    const { headers, json } = await ghRequest(url, {
      expectJson: true,
      logTarget: pageCount === 0 ? String(path) : url.replace(/^https?:\/\/[^/]+/, ''),
    });
    pageCount++;
    if (Array.isArray(json)) {
      merged.push(...json);
    } else if (pageCount === 1) {
      single = json;
    }
    url = nextLinkUrl(headers.get('link'), url);
  }
  return single !== null && merged.length === 0 ? single : merged;
}

// Some GitHub endpoints answer with a bare 204 or 404 and no body, so neither
// rest() nor restPaged() can read them: JSON.parse('') throws either way, which
// makes "enabled" and "disabled" indistinguishable. Return the status instead.
export async function restStatus(path) {
  try {
    const { status } = await ghRequest(restUrl(path), {
      throwOnHttpError: false,
      logTarget: String(path),
    });
    return status;
  } catch (e) {
    // A throttled probe is NOT a 404. Returning null here would tell the caller
    // "this endpoint says disabled", which is how a rate limit becomes a wrong
    // finding. Let it propagate.
    if (e?.isRateLimit) throw e;
    return null;
  }
}

/**
 * Split `gh api -i` output into its status and its JSON body. Pure.
 *
 * `-i` prints the status line, the headers, a blank line, then the body; on a
 * non-2xx answer gh also appends its own "gh: Not Found (HTTP 404)" line after
 * the body, which is not part of the JSON. The body is parsed up to its last
 * closing brace or bracket so that line is dropped. A body that does not parse
 * comes back as null beside its status: the status is still an answer.
 */
export function parseIncluded(text) {
  const s = String(text ?? '');
  const m = /^HTTP\/[\d.]+ (\d{3})/m.exec(s);
  if (!m) return { status: null, body: null };
  const split = /\r?\n\r?\n/.exec(s.slice(m.index));
  let body = null;
  if (split) {
    const restText = s.slice(m.index + split.index + split[0].length);
    const end = Math.max(restText.lastIndexOf('}'), restText.lastIndexOf(']'));
    if (end >= 0) {
      try { body = JSON.parse(restText.slice(0, end + 1)); } catch { body = null; }
    }
  }
  return { status: Number(m[1]), body };
}

/**
 * GET that answers with its status and body instead of throwing on a non-2xx.
 *
 * Needed where a 404 IS the observation: `repos/{r}/pages` answers 404 when
 * Pages is off, which rest() cannot tell from a missing repository or a
 * permissions problem. The caller decides what each status means; a status of
 * null (no HTTP answer at all) must be read as unknown. Throttling still throws,
 * for the reason restStatus() gives.
 */
export async function restWithStatus(path) {
  try {
    const { status, json } = await ghRequest(restUrl(path), {
      throwOnHttpError: false,
      logTarget: String(path),
    });
    return { status, body: json };
  } catch (e) {
    if (e?.isRateLimit) throw e;
    return { status: null, body: null };
  }
}

export async function whoami() {
  try {
    const d = await rest('user');
    return d?.login ? String(d.login).trim() : 'unknown';
  } catch { return 'unknown'; }
}

/** Bounded-concurrency map that never rejects: failures come back as {error}. */
export async function pMap(items, fn, concurrency = 8) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      try { out[idx] = { ok: true, value: await fn(items[idx], idx) }; }
      catch (e) { out[idx] = { ok: false, error: e.message?.slice(0, 400) ?? String(e) }; }
    }
  });
  await Promise.all(workers);
  return out;
}
