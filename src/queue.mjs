#!/usr/bin/env node
// The org-wide remediation QUEUE: every finding in the latest snapshot, sorted
// into the lane that would fix it and ranked so the worst repo reads first.
//
// `hk analyze` says WHAT is wrong; this says WHERE TO START. Each lane is one
// remediation sweep -- a batch a maintainer can pick up and close end to end,
// rather than a flat list of unrelated defects. The lanes are ordered by the
// damage left unfixed costs: an open security advisory outranks a missing
// CHANGELOG, so `security-alerts` sits first and `repo-hygiene` last.
//
// Read-only and pure: the module issues one SELECT per call and never writes.
// Given the same database state and the same options it returns byte-identical
// output -- no Date.now(), no randomness -- so a rebuild reproduces a queue.
//
// The ranking weights (SEV_WEIGHT) and the severity order (SEVERITIES) are
// imported from analyze.mjs rather than copied, so the queue's per-repo score
// cannot drift out of step with the health score the analyzer computes.
import { SEVERITIES, SEV_WEIGHT } from './analyze.mjs';
import { userError } from './errors.mjs';

// The lanes, in priority order. Each is a remediation SWEEP: a batch of
// findings that one maintainer closes with one kind of change.
//   security-alerts  open Dependabot exposure and the settings that keep it open
//   lockfile-cves    advisories the committed lockfile carries that GitHub missed
//   mainline-ci       the default branch's checks are red, or Pages/handbook is broken
//   atlas-rollout    the committed Atlas map is missing, behind, or not in CI
//   workflow-rules   a workflow breaks rules/github-actions.md (cost, shape)
//   pr-backlog       pull requests and issues piling up, conflicted or stale
//   repo-hygiene     documentation, topics, tags, releases -- the slow leaks
export const LANES = [
  'security-alerts', 'lockfile-cves', 'mainline-ci', 'atlas-rollout',
  'workflow-rules', 'pr-backlog', 'repo-hygiene',
];
const LANE_INDEX = new Map(LANES.map((l, i) => [l, i]));

// Exact code -> lane. Checked FIRST, so a code listed here never reaches the
// fallbacks below. Every code in a lane shares that lane's one repair.
const EXPLICIT = new Map(Object.entries({
  // security-alerts
  SECURITY_ALERTS_OPEN: 'security-alerts',
  SECURITY_FIXES_DISABLED: 'security-alerts',
  SECURITY_SCANNING_DISABLED: 'security-alerts',
  SECURITY_AUDIT_GATE_DEFANGED: 'security-alerts',
  // lockfile-cves
  SECURITY_LOCKFILE_UNREPORTED: 'lockfile-cves',
  SECURITY_LOCKFILE_UNREPORTED_DEV: 'lockfile-cves',
  // mainline-ci
  CI_RUN_FAILING: 'mainline-ci',
  CI_FAILING: 'mainline-ci',
  CI_PAGES_NOT_ENABLED: 'mainline-ci',
  HANDBOOK_SIDEBAR_INCOMPATIBLE: 'mainline-ci',
  CI_SCHEDULED_FAILING: 'mainline-ci',
  CI_REQUIRED_CHECK_GATED: 'mainline-ci',
  // atlas-rollout
  ATLAS_MAP_MISSING: 'atlas-rollout',
  ATLAS_ENGINE_BEHIND: 'atlas-rollout',
  ATLAS_CHECK_NOT_IN_CI: 'atlas-rollout',
  // pr-backlog
  PR_PILEUP: 'pr-backlog',
  PR_CONFLICTED: 'pr-backlog',
  PR_STALE: 'pr-backlog',
  CI_DEPENDABOT_FAILING: 'pr-backlog',
  CI_BRANCH_FAILING: 'pr-backlog',
  // repo-hygiene
  NO_SECURITY: 'repo-hygiene',
  NO_CHANGELOG: 'repo-hygiene',
  NO_TOPICS: 'repo-hygiene',
  NO_TRANSLATIONS: 'repo-hygiene',
  PKG_CHECKER_NEVER_RUN: 'repo-hygiene',
  NEVER_TAGGED: 'repo-hygiene',
  RELEASE_MISSING: 'repo-hygiene',
}));

/**
 * The remediation lane a finding belongs to. Pure, total, deterministic:
 * every (code, category) maps to exactly one member of LANES.
 *
 * The explicit map wins first; the ordered fallbacks then catch codes this
 * version has not seen by name, so a finding code added to analyze.mjs later
 * still lands in a sensible lane without a change here. `category` is only
 * consulted after every code-prefix rule has missed.
 */
export function laneFor(code, category) {
  const c = String(code ?? '');
  const explicit = EXPLICIT.get(c);
  if (explicit) return explicit;
  // Fallbacks, first match wins. Prefix rules read the code; the last two read
  // the category only once no prefix matched.
  if (c.startsWith('ATLAS_')) return 'atlas-rollout';
  if (c.startsWith('WF_') || c.startsWith('ACTIONS_COST')) return 'workflow-rules';
  if (c.startsWith('SECURITY_LOCKFILE')) return 'lockfile-cves';
  if (c.startsWith('SECURITY_')) return 'security-alerts';
  if (c.startsWith('PR_') || c.startsWith('ISSUE_')) return 'pr-backlog';
  if (category === 'backlog') return 'pr-backlog';
  if (c.startsWith('CI_') || c.startsWith('HANDBOOK_')) return 'mainline-ci';
  if (category === 'ci') return 'mainline-ci';
  return 'repo-hygiene';
}

// Severity ordinal: index in SEVERITIES (critical=0 ... info=4). A smaller
// ordinal is worse. `severity:'high'` keeps ordinal <= 1, i.e. critical+high.
const ORD = new Map(SEVERITIES.map((s, i) => [s, i]));
const ordOf = sev => (ORD.has(sev) ? ORD.get(sev) : SEVERITIES.length);

const isPosInt = n => Number.isInteger(n) && n > 0;

/**
 * Pull every finding of snapshot `sid`, classify each into a lane, and group
 * and rank them. Read-only: one SELECT, no writes.
 *
 * opts:
 *   metaRepos  (array, default [])     repos exempt from the queue unless includeMeta
 *   includeMeta(bool,  default false)  keep meta repos too
 *   lane       (one of LANES)          keep only this lane; else USAGE
 *   category   (string)                keep only this finding category
 *   repo       (string)                keep only this repo
 *   severity   (one of SEVERITIES)     minimum floor: keep ordinal <= floor; else USAGE
 *   limit      (positive int, def 50)  cap on the number of GROUPS; else USAGE
 *   byLane     (bool)                  group by lane instead of by repo
 */
export function collectQueue(db, sid, opts = {}) {
  const {
    metaRepos = [], includeMeta = false,
    lane = null, category = null, repo = null, severity = null,
    byLane = false,
  } = opts;
  const limit = opts.limit === undefined ? 50 : opts.limit;

  if (lane !== null && !LANE_INDEX.has(lane)) {
    throw userError('USAGE', `unknown lane "${lane}"`, `one of: ${LANES.join(', ')}`);
  }
  if (severity !== null && !ORD.has(severity)) {
    throw userError('USAGE', `unknown severity "${severity}"`, `one of: ${SEVERITIES.join(', ')}`);
  }
  if (!isPosInt(limit)) {
    throw userError('USAGE', `limit must be a positive integer, got ${JSON.stringify(opts.limit)}`,
      'try --limit 20');
  }
  const floor = severity === null ? SEVERITIES.length - 1 : ordOf(severity);

  const snap = db.prepare('SELECT org, taken_at FROM snapshot WHERE id = ?').get(sid);
  const org = snap?.org ?? null;
  const takenAt = snap?.taken_at ?? null;

  const meta = new Set(metaRepos);

  // One SELECT, findings joined to their repo (same snapshot) so is_archived is
  // known and the lane can be computed. Ordering here is not relied on -- the
  // deterministic sort happens in JS below -- but a stable order keeps the
  // query itself reproducible.
  const all = db.prepare(`
    SELECT f.repo AS repo, f.code AS code, f.severity AS severity,
           f.category AS category, f.message AS message, f.evidence AS evidence,
           r.is_archived AS is_archived
    FROM finding f
    JOIN repo r ON r.snapshot_id = f.snapshot_id AND r.name = f.repo
    WHERE f.snapshot_id = ?
    ORDER BY f.repo, f.code`).all(sid);

  // Filter. Archived repos are always out; meta repos out unless includeMeta;
  // then the equality filters and the severity floor.
  const kept = [];
  for (const row of all) {
    if (row.is_archived === 1) continue;
    if (!includeMeta && meta.has(row.repo)) continue;
    const ln = laneFor(row.code, row.category);
    if (lane !== null && ln !== lane) continue;
    if (category !== null && row.category !== category) continue;
    if (repo !== null && row.repo !== repo) continue;
    if (ordOf(row.severity) > floor) continue;
    kept.push({
      repo: row.repo, lane: ln, severity: row.severity, code: row.code,
      category: row.category, message: row.message, evidence: row.evidence,
      ord: ordOf(row.severity), weight: Object.hasOwn(SEV_WEIGHT, row.severity) ? SEV_WEIGHT[row.severity] : 0,
    });
  }

  // ---- per-repo rollup -----------------------------------------------------
  const repoMap = new Map();
  for (const f of kept) {
    let r = repoMap.get(f.repo);
    if (!r) { r = { repo: f.repo, worstOrd: Infinity, score: 0, findings: 0, lanes: {} }; repoMap.set(f.repo, r); }
    r.findings += 1;
    r.score += f.weight;
    if (f.ord < r.worstOrd) r.worstOrd = f.ord;
    r.lanes[f.lane] = (r.lanes[f.lane] ?? 0) + 1;
  }
  // Ranked: worst severity ASC (lowest ordinal first), then score DESC, then name ASC.
  const repoRank = [...repoMap.values()].sort((a, b) =>
    a.worstOrd - b.worstOrd || b.score - a.score || a.repo.localeCompare(b.repo));
  const repoOrder = new Map(repoRank.map((r, i) => [r.repo, i]));
  const repos = repoRank.map(r => ({
    repo: r.repo, worst: SEVERITIES[r.worstOrd] ?? null, score: r.score,
    findings: r.findings,
    // Lane counts in LANES order, so the object is deterministic.
    lanes: orderedLanes(r.lanes),
  }));

  // ---- per-lane summary ----------------------------------------------------
  const laneMap = new Map();
  for (const f of kept) {
    let l = laneMap.get(f.lane);
    if (!l) { l = { lane: f.lane, findings: 0, repos: new Set(), critical: 0, high: 0, medium: 0, low: 0, info: 0 }; laneMap.set(f.lane, l); }
    l.findings += 1;
    l.repos.add(f.repo);
    if (f.severity in l) l[f.severity] += 1;
  }
  const laneSummary = LANES.filter(l => laneMap.has(l)).map(l => {
    const s = laneMap.get(l);
    return { lane: l, findings: s.findings, repos: s.repos.size,
      critical: s.critical, high: s.high, medium: s.medium, low: s.low, info: s.info };
  });

  // ---- the flat, fully sorted rows ----------------------------------------
  // repo rank, then lane order, then severity ordinal, then code.
  const rows = kept.slice().sort((a, b) =>
    (repoOrder.get(a.repo) - repoOrder.get(b.repo))
    || (LANE_INDEX.get(a.lane) - LANE_INDEX.get(b.lane))
    || (a.ord - b.ord)
    || a.code.localeCompare(b.code)
  ).map(f => ({ repo: f.repo, lane: f.lane, severity: f.severity, code: f.code,
    category: f.category, message: f.message, evidence: f.evidence }));

  // ---- groups, honouring `limit` ------------------------------------------
  let groups, total;
  if (byLane) {
    const full = laneSummary.map(s => ({
      lane: s.lane, findings: s.findings, repos: s.repos,
      rows: rows.filter(r => r.lane === s.lane),
    }));
    total = full.length;
    groups = full.slice(0, limit);
  } else {
    const full = repos.map(r => ({
      repo: r.repo, worst: r.worst, score: r.score,
      rows: rows.filter(x => x.repo === r.repo),
    }));
    total = full.length;
    groups = full.slice(0, limit);
  }
  const truncated = groups.length < total;

  return {
    sid, org, takenAt,
    filters: { lane, category, severity, repo, byLane, includeMeta, limit },
    totals: { findings: kept.length, repos: repoMap.size, lanes: laneMap.size },
    laneSummary,
    repos,
    rows,
    groups,
    truncated,
    shown: groups.length,
    total,
  };
}

// A lane->count object rebuilt in LANES order, dropping empty lanes.
function orderedLanes(counts) {
  const out = {};
  for (const l of LANES) if (counts[l]) out[l] = counts[l];
  return out;
}

// ---- rendering --------------------------------------------------------------
// Strings only; the module never prints. The aesthetic follows cli.mjs table()
// (padded columns) and mcp.mjs asTable() (pipe tables) so a reader sees the
// same shapes the rest of the tool produces.

const MSG_WIDTH = 80;               // messages are clipped so a row stays on one line
const ROWS_PER_GROUP = 20;          // a group shows at most this many rows, then "... N more"
const clip = (s, n = MSG_WIDTH) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

// A padded table in the spirit of cli.mjs table(): a header, a rule, padded
// cells joined by two spaces. Returns the lines (no trailing newline).
function padTable(cols, rows) {
  const w = cols.map((c, i) => Math.max(c.length, ...rows.map(r => String(r[i] ?? '').length), 1));
  const line = cells => cells.map((s, i) => String(s ?? '').padEnd(w[i])).join('  ');
  return [line(cols), w.map(n => '-'.repeat(n)).join('  '), ...rows.map(line)].join('\n');
}

/**
 * Render the queue as a string. Pure.
 *   opts.json  return JSON.stringify(data, null, 2) instead of the report.
 */
export function formatQueue(data, opts = {}) {
  if (opts.json || opts.format === 'json') return JSON.stringify(data, null, 2);

  const out = [];
  const { sid, org, takenAt, totals, laneSummary, groups, filters } = data;
  out.push(`queue: snapshot ${sid} of ${org}, taken ${takenAt}`);
  out.push(`${totals.findings} findings across ${totals.repos} repos in ${totals.lanes} lanes`);
  out.push('');

  // The lane-summary table, every non-empty lane in priority order.
  if (laneSummary.length) {
    out.push(padTable(
      ['lane', 'findings', 'repos', 'crit', 'high', 'med', 'low', 'info'],
      laneSummary.map(s => [s.lane, s.findings, s.repos, s.critical, s.high, s.medium, s.low, s.info]),
    ));
    out.push('');
  }

  // Per-group blocks.
  for (const g of groups) {
    if (filters.byLane) {
      out.push(`## ${g.lane}  (${g.findings} findings, ${g.repos} repos)`);
      const rows = g.rows.slice(0, ROWS_PER_GROUP);
      out.push(padTable(['repo', 'severity', 'code', 'message'],
        rows.map(r => [r.repo, r.severity, r.code, clip(r.message)])));
      if (g.rows.length > rows.length) out.push(`... ${g.rows.length - rows.length} more`);
    } else {
      out.push(`## ${g.repo}  score ${g.score}, worst ${g.worst}`);
      const rows = g.rows.slice(0, ROWS_PER_GROUP);
      out.push(padTable(['severity', 'lane', 'code', 'message'],
        rows.map(r => [r.severity, r.lane, r.code, clip(r.message)])));
      if (g.rows.length > rows.length) out.push(`... ${g.rows.length - rows.length} more`);
    }
    out.push('');
  }

  if (data.truncated) out.push(`... ${data.total - data.shown} more ${filters.byLane ? 'lanes' : 'repos'}`);

  return out.join('\n').replace(/\n+$/, '\n');
}

/** The one call the CLI/MCP make: collect then format. */
export function runQueue(db, sid, opts = {}) {
  return formatQueue(collectQueue(db, sid, opts), opts);
}
