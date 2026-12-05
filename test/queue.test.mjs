// The remediation queue (src/queue.mjs): laneFor's total mapping, and
// collectQueue over a REAL in-memory warehouse. Findings are inserted into the
// genuine `finding` table with the real loader's schema; one case runs the
// real analyzer so the queue is shown reading true analyzer output rather than
// hand-written rows. Synthetic repo names only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSnapshot } from '../src/load.mjs';
import { analyze } from '../src/analyze.mjs';
import { SEVERITIES } from '../src/analyze.mjs';
import { LANES, laneFor, collectQueue, formatQueue, runQueue } from '../src/queue.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA = readFileSync(join(ROOT, 'src', 'schema.sql'), 'utf8');

// ---------------------------------------------------------------- laneFor ----

// Every explicit code, with its category, mapped to the lane it must land in.
// The category here is incidental: the explicit map wins before category is
// ever read, so these also prove the explicit map beats the fallbacks.
const EXPLICIT_CASES = [
  // security-alerts
  ['SECURITY_ALERTS_OPEN', 'security', 'security-alerts'],
  ['SECURITY_FIXES_DISABLED', 'security', 'security-alerts'],
  ['SECURITY_SCANNING_DISABLED', 'security', 'security-alerts'],
  ['SECURITY_AUDIT_GATE_DEFANGED', 'security', 'security-alerts'],
  // lockfile-cves
  ['SECURITY_LOCKFILE_UNREPORTED', 'security', 'lockfile-cves'],
  ['SECURITY_LOCKFILE_UNREPORTED_DEV', 'security', 'lockfile-cves'],
  // mainline-ci
  ['CI_RUN_FAILING', 'ci', 'mainline-ci'],
  ['CI_FAILING', 'ci', 'mainline-ci'],
  ['CI_PAGES_NOT_ENABLED', 'ci', 'mainline-ci'],
  ['HANDBOOK_SIDEBAR_INCOMPATIBLE', 'ci', 'mainline-ci'],
  ['CI_SCHEDULED_FAILING', 'ci', 'mainline-ci'],
  ['CI_REQUIRED_CHECK_GATED', 'ci', 'mainline-ci'],
  // atlas-rollout
  ['ATLAS_MAP_MISSING', 'atlas', 'atlas-rollout'],
  ['ATLAS_ENGINE_BEHIND', 'atlas', 'atlas-rollout'],
  ['ATLAS_CHECK_NOT_IN_CI', 'atlas', 'atlas-rollout'],
  // pr-backlog
  ['PR_PILEUP', 'backlog', 'pr-backlog'],
  ['PR_CONFLICTED', 'backlog', 'pr-backlog'],
  ['PR_STALE', 'backlog', 'pr-backlog'],
  ['CI_DEPENDABOT_FAILING', 'backlog', 'pr-backlog'],
  ['CI_BRANCH_FAILING', 'backlog', 'pr-backlog'],
  // repo-hygiene
  ['NO_SECURITY', 'hygiene', 'repo-hygiene'],
  ['NO_CHANGELOG', 'hygiene', 'repo-hygiene'],
  ['NO_TOPICS', 'metadata', 'repo-hygiene'],
  ['NO_TRANSLATIONS', 'hygiene', 'repo-hygiene'],
  ['PKG_CHECKER_NEVER_RUN', 'hygiene', 'repo-hygiene'],
  ['NEVER_TAGGED', 'lifecycle', 'repo-hygiene'],
  ['RELEASE_MISSING', 'lifecycle', 'repo-hygiene'],
];

// Codes NOT in the explicit map, exercising each fallback branch in order.
const FALLBACK_CASES = [
  ['WF_FUTURE', 'ci', 'workflow-rules'],               // WF_ prefix
  ['ACTIONS_COST_X', 'ci', 'workflow-rules'],          // ACTIONS_COST prefix
  ['ATLAS_FUTURE', 'atlas', 'atlas-rollout'],          // ATLAS_ prefix
  ['SECURITY_LOCKFILE_FUTURE', 'security', 'lockfile-cves'], // SECURITY_LOCKFILE before SECURITY_
  ['SECURITY_FUTURE', 'security', 'security-alerts'],  // SECURITY_ prefix
  ['ISSUE_PILEUP', 'backlog', 'pr-backlog'],           // ISSUE_ prefix
  ['CI_NEVER_RAN', 'ci', 'mainline-ci'],               // CI_ prefix
  ['HANDBOOK_FUTURE', 'ci', 'mainline-ci'],            // HANDBOOK_ prefix
  ['NO_README', 'hygiene', 'repo-hygiene'],            // hygiene, no prefix -> default
  ['DEFAULT_BRANCH_NOT_MAIN', 'lifecycle', 'repo-hygiene'],
  ['NPM_DRIFT', 'version', 'repo-hygiene'],
  ['NO_DESCRIPTION', 'metadata', 'repo-hygiene'],
  ['TOTALLY_UNKNOWN', 'backlog', 'pr-backlog'],        // category backlog, no prefix
  ['TOTALLY_UNKNOWN', 'ci', 'mainline-ci'],            // category ci, no prefix
  ['TOTALLY_UNKNOWN', 'whatever', 'repo-hygiene'],     // nothing matches -> hygiene
];

test('laneFor maps every explicit code to its lane', () => {
  for (const [code, category, lane] of EXPLICIT_CASES) {
    assert.equal(laneFor(code, category), lane, `${code} -> ${lane}`);
  }
});

test('laneFor falls back by prefix then category, deterministically', () => {
  for (const [code, category, lane] of FALLBACK_CASES) {
    assert.equal(laneFor(code, category), lane, `${code}/${category} -> ${lane}`);
  }
});

test('laneFor is total: every result is a member of LANES', () => {
  for (const [code, category] of [...EXPLICIT_CASES, ...FALLBACK_CASES]) {
    assert.ok(LANES.includes(laneFor(code, category)), `${code} in LANES`);
  }
  // Even nonsense input returns a lane.
  assert.ok(LANES.includes(laneFor(undefined, undefined)));
  assert.ok(LANES.includes(laneFor('', '')));
});

test('LANES is the priority order the orchestrator imports', () => {
  assert.deepEqual(LANES, [
    'security-alerts', 'lockfile-cves', 'mainline-ci', 'atlas-rollout',
    'workflow-rules', 'pr-backlog', 'repo-hygiene',
  ]);
});

// ------------------------------------------------------------ the warehouse --

// A minimal repo record the real loader accepts. `files` drives the workflow
// tree; `readme` adds a README so the analyzer stays quiet about it.
function repoRec({ name, archived = false, priv = false, readme = true }) {
  const root = readme ? [{ name: 'README.md', type: 'blob' }] : [];
  return {
    name, id: `R_${name}`, description: 'x', isPrivate: priv, isArchived: archived, isEmpty: false,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-09-29T00:00:00Z', pushedAt: '2026-09-29T00:00:00Z',
    defaultBranchRef: { name: 'main' },
    rootTree: { entries: root },
  };
}

// Build a warehouse with four synthetic repos and no analyzer findings yet.
// repo-a, repo-b, repo-c are live; repo-archived is archived; repo-meta is a
// meta repo. Returns { db, sid }.
function warehouse() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const repos = [
    repoRec({ name: 'alpha-pkg' }),
    repoRec({ name: 'beta-tool' }),
    repoRec({ name: 'gamma-svc' }),
    repoRec({ name: 'delta-archived', archived: true }),
    repoRec({ name: 'omega-meta' }),
  ];
  const sid = loadSnapshot(db, {
    taken_at: '2026-11-20T00:00:00Z', org: 'example-org', collector_version: 'test',
    repo_count: repos.length, duration_ms: 1, repos,
    workflow_files: {}, workflow_runs: [],
  });
  return { db, sid };
}

// Insert findings into the REAL finding table -- this is genuine SQLite, no
// mock. Each entry: [repo, code, severity, category, message, evidence?].
function insertFindings(db, sid, rows) {
  const stmt = db.prepare('INSERT INTO finding VALUES (?,?,?,?,?,?,?)');
  for (const [repo, code, severity, category, message, evidence = null] of rows) {
    stmt.run(sid, repo, code, severity, category, message, evidence);
  }
}

// A controlled population spanning lanes, severities and repos.
const POP = [
  // alpha-pkg: a critical security alert + a high CI failure + a low hygiene item.
  ['alpha-pkg', 'SECURITY_ALERTS_OPEN', 'critical', 'security', 'open alerts'],
  ['alpha-pkg', 'CI_RUN_FAILING', 'high', 'ci', 'main is red'],
  ['alpha-pkg', 'NO_TOPICS', 'low', 'metadata', 'no topics'],
  // beta-tool: a high CI failure + a medium atlas item (worst=high, lower score than alpha).
  ['beta-tool', 'CI_FAILING', 'high', 'ci', 'rollup red'],
  ['beta-tool', 'ATLAS_MAP_MISSING', 'medium', 'atlas', 'no map'],
  // gamma-svc: only medium lockfile + low hygiene (worst=medium, ranks last).
  ['gamma-svc', 'SECURITY_LOCKFILE_UNREPORTED_DEV', 'medium', 'security', 'dev cves'],
  ['gamma-svc', 'NO_CHANGELOG', 'low', 'hygiene', 'no changelog'],
  // delta-archived: archived, must be excluded entirely.
  ['delta-archived', 'SECURITY_ALERTS_OPEN', 'critical', 'security', 'archived exposure'],
  // omega-meta: a hygiene item, excluded unless includeMeta.
  ['omega-meta', 'NO_CHANGELOG', 'low', 'hygiene', 'meta changelog'],
];

function loaded() {
  const { db, sid } = warehouse();
  insertFindings(db, sid, POP);
  return { db, sid };
}

const META = ['omega-meta'];

test('archived repos are excluded entirely', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META });
  assert.ok(!q.repos.some(r => r.repo === 'delta-archived'));
  assert.ok(!q.rows.some(r => r.repo === 'delta-archived'));
});

test('meta repos are excluded by default and kept with includeMeta', () => {
  const { db, sid } = loaded();
  const without = collectQueue(db, sid, { metaRepos: META });
  assert.ok(!without.repos.some(r => r.repo === 'omega-meta'));

  const withMeta = collectQueue(db, sid, { metaRepos: META, includeMeta: true });
  assert.ok(withMeta.repos.some(r => r.repo === 'omega-meta'));
});

test('snapshot header fields come from the snapshot row', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META });
  assert.equal(q.sid, sid);
  assert.equal(q.org, 'example-org');
  assert.equal(q.takenAt, '2026-11-20T00:00:00Z');
});

test('repos are ranked worst-severity first, then score, then name', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META });
  // alpha (critical) < beta (high) < gamma (medium). alpha first by worst.
  assert.deepEqual(q.repos.map(r => r.repo), ['alpha-pkg', 'beta-tool', 'gamma-svc']);
  assert.equal(q.repos[0].worst, 'critical');
  assert.equal(q.repos[1].worst, 'high');
  assert.equal(q.repos[2].worst, 'medium');
  // alpha's score: 40 (crit) + 15 (high) + 2 (low) = 57.
  assert.equal(q.repos[0].score, 57);
  // beta's score: 15 (high) + 6 (medium) = 21.
  assert.equal(q.repos[1].score, 21);
  // gamma's score: 6 (medium) + 2 (low) = 8.
  assert.equal(q.repos[2].score, 8);
});

test('ties on worst severity break by score (higher first)', () => {
  const { db, sid } = warehouse();
  // Two repos whose worst is high; beta-tool carries more weight.
  insertFindings(db, sid, [
    ['alpha-pkg', 'CI_FAILING', 'high', 'ci', 'red'],
    ['beta-tool', 'CI_FAILING', 'high', 'ci', 'red'],
    ['beta-tool', 'NO_CHANGELOG', 'low', 'hygiene', 'x'],
  ]);
  const q = collectQueue(db, sid, {});
  assert.deepEqual(q.repos.map(r => r.repo), ['beta-tool', 'alpha-pkg']);
});

test('per-repo lane counts are in LANES order and drop empty lanes', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META });
  const alpha = q.repos.find(r => r.repo === 'alpha-pkg');
  // alpha has security-alerts(1), mainline-ci(1), repo-hygiene(1).
  assert.deepEqual(Object.keys(alpha.lanes), ['security-alerts', 'mainline-ci', 'repo-hygiene']);
  assert.deepEqual(alpha.lanes, { 'security-alerts': 1, 'mainline-ci': 1, 'repo-hygiene': 1 });
});

test('laneSummary counts findings, repos and per-severity, in LANES order', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META });
  const byLane = Object.fromEntries(q.laneSummary.map(s => [s.lane, s]));
  // Lanes present: security-alerts, lockfile-cves, mainline-ci, atlas-rollout, repo-hygiene.
  assert.deepEqual(q.laneSummary.map(s => s.lane),
    ['security-alerts', 'lockfile-cves', 'mainline-ci', 'atlas-rollout', 'repo-hygiene']);
  assert.equal(byLane['security-alerts'].findings, 1);
  assert.equal(byLane['security-alerts'].critical, 1);
  assert.equal(byLane['mainline-ci'].findings, 2);     // alpha CI_RUN_FAILING + beta CI_FAILING
  assert.equal(byLane['mainline-ci'].repos, 2);
  assert.equal(byLane['mainline-ci'].high, 2);
  assert.equal(byLane['repo-hygiene'].findings, 2);    // alpha NO_TOPICS + gamma NO_CHANGELOG
  assert.equal(byLane['repo-hygiene'].low, 2);
});

test('totals reflect counts after filtering', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META });
  // 8 POP rows minus the archived one (1) minus the meta one (1) = 7.
  assert.equal(q.totals.findings, 7);
  assert.equal(q.totals.repos, 3);
  assert.equal(q.totals.lanes, 5);
});

test('lane filter keeps only that lane; unknown lane throws USAGE', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META, lane: 'mainline-ci' });
  assert.ok(q.rows.every(r => r.lane === 'mainline-ci'));
  assert.equal(q.rows.length, 2);
  assert.equal(q.filters.lane, 'mainline-ci');

  assert.throws(() => collectQueue(db, sid, { lane: 'not-a-lane' }),
    (e) => { assert.equal(e.code, 'USAGE'); return true; });
});

test('category filter keeps only that finding category', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META, category: 'security' });
  assert.ok(q.rows.every(r => r.category === 'security'));
  // alpha SECURITY_ALERTS_OPEN + gamma SECURITY_LOCKFILE_UNREPORTED_DEV.
  assert.equal(q.rows.length, 2);
});

test('repo filter keeps only that repo', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META, repo: 'alpha-pkg' });
  assert.ok(q.rows.every(r => r.repo === 'alpha-pkg'));
  assert.equal(q.rows.length, 3);
  assert.equal(q.totals.repos, 1);
});

test('severity floor keeps findings at or above the floor; unknown severity throws USAGE', () => {
  const { db, sid } = loaded();
  // floor 'high' keeps critical + high only.
  const q = collectQueue(db, sid, { metaRepos: META, severity: 'high' });
  assert.ok(q.rows.every(r => r.severity === 'critical' || r.severity === 'high'));
  // alpha: critical + high (2); beta: high (1). gamma mediums/lows dropped.
  assert.equal(q.rows.length, 3);

  // floor 'critical' keeps only criticals.
  const crit = collectQueue(db, sid, { metaRepos: META, severity: 'critical' });
  assert.ok(crit.rows.every(r => r.severity === 'critical'));
  assert.equal(crit.rows.length, 1);

  assert.throws(() => collectQueue(db, sid, { severity: 'catastrophic' }),
    (e) => { assert.equal(e.code, 'USAGE'); return true; });
});

test('rows are sorted by repo rank, then lane order, then severity, then code', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META });
  // alpha's rows come first (worst repo). Within alpha: security-alerts (lane 0)
  // then mainline-ci (lane 2) then repo-hygiene (lane 6).
  const alphaRows = q.rows.filter(r => r.repo === 'alpha-pkg');
  assert.deepEqual(alphaRows.map(r => r.lane),
    ['security-alerts', 'mainline-ci', 'repo-hygiene']);
  // The very first row overall is alpha's security finding.
  assert.equal(q.rows[0].repo, 'alpha-pkg');
  assert.equal(q.rows[0].lane, 'security-alerts');
});

test('byLane groups by lane in LANES order with findings/repos/rows', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META, byLane: true });
  assert.deepEqual(q.groups.map(g => g.lane),
    ['security-alerts', 'lockfile-cves', 'mainline-ci', 'atlas-rollout', 'repo-hygiene']);
  const ci = q.groups.find(g => g.lane === 'mainline-ci');
  assert.equal(ci.findings, 2);
  assert.equal(ci.repos, 2);
  assert.equal(ci.rows.length, 2);
  assert.ok(ci.rows.every(r => r.lane === 'mainline-ci'));
});

test('default grouping is by repo in repo-rank order', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META });
  assert.deepEqual(q.groups.map(g => g.repo), ['alpha-pkg', 'beta-tool', 'gamma-svc']);
  assert.equal(q.groups[0].worst, 'critical');
  assert.equal(q.groups[0].score, 57);
  assert.equal(q.groups[0].rows.length, 3);
});

test('limit caps the number of repo groups and sets truncated/shown/total', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META, limit: 2 });
  assert.equal(q.groups.length, 2);
  assert.equal(q.shown, 2);
  assert.equal(q.total, 3);
  assert.equal(q.truncated, true);
  // The two shown are the two worst repos.
  assert.deepEqual(q.groups.map(g => g.repo), ['alpha-pkg', 'beta-tool']);

  const full = collectQueue(db, sid, { metaRepos: META });
  assert.equal(full.truncated, false);
  assert.equal(full.shown, 3);
  assert.equal(full.total, 3);
});

test('limit caps lane groups too under byLane', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META, byLane: true, limit: 2 });
  assert.equal(q.groups.length, 2);
  assert.equal(q.truncated, true);
  assert.equal(q.total, 5);
  assert.deepEqual(q.groups.map(g => g.lane), ['security-alerts', 'lockfile-cves']);
});

test('a non-integer or non-positive limit throws USAGE', () => {
  const { db, sid } = loaded();
  for (const bad of [0, -1, 2.5, 'ten', null]) {
    assert.throws(() => collectQueue(db, sid, { limit: bad }),
      (e) => { assert.equal(e.code, 'USAGE', `limit=${bad}`); return true; });
  }
});

test('the default limit is 50 and appears in filters', () => {
  const { db, sid } = loaded();
  const q = collectQueue(db, sid, { metaRepos: META });
  assert.equal(q.filters.limit, 50);
});

// ------------------------------------------------- real analyzer output ------

test('collectQueue reads genuine analyzer findings: a repo with no README lands in repo-hygiene', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  // A live, public repo with a workflow and NO README. The real analyzer files
  // NO_README (high, hygiene); the queue must place it in repo-hygiene.
  const sid = loadSnapshot(db, {
    taken_at: '2026-11-20T00:00:00Z', org: 'example-org', collector_version: 'test',
    repo_count: 1, duration_ms: 1,
    repos: [{
      name: 'widget-lib', id: 'R_1', description: 'x', isPrivate: false, isArchived: false, isEmpty: false,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-09-29T00:00:00Z', pushedAt: '2026-09-29T00:00:00Z',
      defaultBranchRef: { name: 'main' },
      rootTree: { entries: [] },                 // no README
      wfTree: { entries: [{ name: 'ci.yml', type: 'blob' }] },
    }],
    workflow_files: { 'widget-lib': [{ path: '.github/workflows/ci.yml', name: 'ci.yml',
      text: 'on: { push: {} }\njobs: { t: { runs-on: ubuntu-latest, steps: [{ run: "true" }] } }',
      byteSize: 40 }] },
    workflow_runs: [],
  });
  const n = analyze(db, sid, { metaRepos: [] });
  assert.ok(n > 0, 'the analyzer produced findings');
  // Prove NO_README is genuinely in the DB.
  const noReadme = db.prepare("SELECT code, category FROM finding WHERE snapshot_id=? AND code='NO_README'").get(sid);
  assert.ok(noReadme, 'NO_README was filed by the analyzer');

  const q = collectQueue(db, sid, { metaRepos: [] });
  const row = q.rows.find(r => r.code === 'NO_README');
  assert.ok(row, 'NO_README reached the queue');
  assert.equal(row.lane, 'repo-hygiene');
  assert.ok(q.laneSummary.some(s => s.lane === 'repo-hygiene'));
  assert.ok(q.repos.some(r => r.repo === 'widget-lib'));
});

// ------------------------------------------------------------ formatQueue ----

test('formatQueue with json returns parseable JSON equal to the data', () => {
  const { db, sid } = loaded();
  const data = collectQueue(db, sid, { metaRepos: META });
  const s = formatQueue(data, { json: true });
  assert.equal(typeof s, 'string');
  assert.deepEqual(JSON.parse(s), data);
});

test('formatQueue default render is a string with header, lane names and repo names', () => {
  const { db, sid } = loaded();
  const data = collectQueue(db, sid, { metaRepos: META });
  const s = formatQueue(data);
  assert.equal(typeof s, 'string');
  assert.match(s, /queue: snapshot \d+ of example-org, taken 2026-11-20T00:00:00Z/);
  assert.match(s, /7 findings across 3 repos in 5 lanes/);
  // Lane names from the summary.
  assert.match(s, /security-alerts/);
  assert.match(s, /mainline-ci/);
  // Repo block headers.
  assert.match(s, /## alpha-pkg {2}score 57, worst critical/);
  assert.match(s, /## beta-tool/);
  assert.match(s, /## gamma-svc/);
});

test('formatQueue byLane render uses lane block headers', () => {
  const { db, sid } = loaded();
  const data = collectQueue(db, sid, { metaRepos: META, byLane: true });
  const s = formatQueue(data);
  assert.match(s, /## security-alerts {2}\(1 findings, 1 repos\)/);
  assert.match(s, /## mainline-ci {2}\(2 findings, 2 repos\)/);
});

test('formatQueue notes truncated groups', () => {
  const { db, sid } = loaded();
  const data = collectQueue(db, sid, { metaRepos: META, limit: 1 });
  const s = formatQueue(data);
  assert.match(s, /\.\.\. 2 more repos/);
});

test('runQueue is collect composed with format', () => {
  const { db, sid } = loaded();
  const direct = formatQueue(collectQueue(db, sid, { metaRepos: META }), { metaRepos: META });
  const via = runQueue(db, sid, { metaRepos: META });
  assert.equal(via, direct);
  // And the json path round-trips through runQueue too.
  const j = runQueue(db, sid, { metaRepos: META, json: true });
  assert.deepEqual(JSON.parse(j), collectQueue(db, sid, { metaRepos: META }));
});

// ------------------------------------------------------------ determinism ----

test('two identical collectQueue calls deep-equal', () => {
  const { db, sid } = loaded();
  const a = collectQueue(db, sid, { metaRepos: META });
  const b = collectQueue(db, sid, { metaRepos: META });
  assert.deepEqual(a, b);
  // And so do the rendered strings.
  assert.equal(formatQueue(a), formatQueue(b));
});

test('an empty snapshot yields empty structures, not an error', () => {
  const { db, sid } = warehouse();            // no findings inserted
  const q = collectQueue(db, sid, { metaRepos: META });
  assert.deepEqual(q.repos, []);
  assert.deepEqual(q.rows, []);
  assert.deepEqual(q.laneSummary, []);
  assert.deepEqual(q.groups, []);
  assert.equal(q.totals.findings, 0);
  assert.equal(q.truncated, false);
  // It still renders.
  assert.match(formatQueue(q), /0 findings across 0 repos in 0 lanes/);
});
