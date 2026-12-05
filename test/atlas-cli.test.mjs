// `hk atlas` / `hk_atlas`: the fleet-wide Atlas rollout view (src/atlas-view.mjs).
//
// Every case loads a small snapshot through the real loader into an in-memory
// warehouse (node:sqlite), exactly as test/door-findings.test.mjs and
// test/atlas-rules.test.mjs do, so the SQL the module runs is tested against
// real tables and the atlas_maps snapshot shape the loader expects. Synthetic
// repo names only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSnapshot } from '../src/load.mjs';
import {
  fleetTarget, atlasSummary, atlasMissing, atlasBehind, atlasDoors,
  atlasView, formatAtlas, runAtlas,
} from '../src/atlas-view.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA = readFileSync(join(ROOT, 'src', 'schema.sql'), 'utf8');
const lines = (...l) => l.join('\n');

// A push-triggered CI workflow carrying a pinned atlas check, so a repo that is
// "mapped" also genuinely runs a workflow (workflow_count > 0). The pin is the
// fleet version so no ATLAS_* noise is relevant to these views.
const CI = pin => lines(
  'on:',
  '  push: { branches: [main] }',
  '  pull_request: {}',
  'jobs:',
  '  test:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: npm test',
  `      - run: npx --yes @dogfood-lab/atlas@${pin} check`,
);

// The two door-finding shapes Atlas 1.24.0 writes, reused from
// test/door-findings.test.mjs. A door's findings/unresolvedChecks are stored as
// JSON by the loader; doorFindingRows (which atlasDoors delegates to) parses
// them and only measures maps made by 1.24.0 or later.
const D1 = { rule: 'D1', job: 'test', step: 'Run tests', tool: 'vitest run', package: 'vitest', version: '5.0.0',
  requires: '^22.12.0', pins: ['20'] };
const D2 = { rule: 'D2', job: 'build', step: 'Install', tool: 'npm ci', lock: 'site/package-lock.json',
  platforms: ['linux-x64'], packages: ['esbuild', 'rollup', 'sharp', 'lightningcss'] };

const pagesDoor = (file, extra = {}) => ({
  file, name: 'CI', kind: 'workflow', triggers: [{ event: 'push' }], sends: {},
  counts: { runsCount: 1 }, jobs: [{ name: 'test' }], ...extra,
});

/**
 * Build a snapshot from a compact per-repo spec and load it. One repo spec:
 *   { name,
 *     map,            // 'none' => has_atlas_map 0 (runs a workflow, no map)
 *                     // 'uncollected' => no atlasMap key at all (NULL)
 *                     // { engine, error?, doors? } => a committed map
 *     archived, pin,  // pin defaults to the fleet version
 *   }
 * fleet is the atlas_fleet.version; omit (null) to write no fleet row.
 */
function build(repos, { fleet = '1.24.0' } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const atlasRepos = {};
  const workflow_files = {};
  const snapRepos = repos.map((spec, i) => {
    const pin = spec.pin ?? fleet ?? '1.24.0';
    const runsWorkflow = spec.map !== 'uncollected';   // an uncollected repo need not run one
    const text = CI(pin);
    const r = {
      name: spec.name, id: `R_${i}`, description: 'x',
      isPrivate: spec.isPrivate ?? false, isArchived: !!spec.archived, isEmpty: false,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-09-29T00:00:00Z',
      pushedAt: spec.pushedAt ?? '2026-09-20T00:00:00Z',
      primaryLanguage: spec.language ? { name: spec.language } : null,
      defaultBranchRef: { name: 'main' },
    };
    if (runsWorkflow) {
      r.wfTree = { entries: [{ name: 'ci.yml', type: 'blob' }] };
      workflow_files[spec.name] = [{ path: '.github/workflows/ci.yml', name: 'ci.yml', text, byteSize: text.length }];
    }
    // The committed map: a blob id makes hasAtlasMap 1; null makes it 0; an
    // absent atlasMap key makes it NULL (not collected).
    if (spec.map === 'none') r.atlasMap = null;
    else if (spec.map === 'uncollected') { /* no atlasMap key */ }
    else {
      r.atlasMap = { oid: `b${i}`, byteSize: 100 };
      atlasRepos[spec.name] = spec.map.error
        ? { blob: `b${i}`, size: 100, error: spec.map.error }
        : { blob: `b${i}`, size: 100, engine: spec.map.engine, commit: 'c', doors: spec.map.doors ?? [] };
    }
    return r;
  });

  const snap = {
    taken_at: '2026-11-01T00:00:00Z', org: 'example-org', collector_version: 'test',
    repo_count: snapRepos.length, duration_ms: 1,
    repos: snapRepos, workflow_files, workflow_runs: [],
  };
  if (fleet !== null) {
    snap.atlas_maps = { ok: true, fleet_version: { version: fleet, source: 'fleet-pin' }, repos: atlasRepos };
  } else {
    // A map pass can run without a fleet version; keep the repo maps either way.
    snap.atlas_maps = { ok: true, repos: atlasRepos };
  }
  const sid = loadSnapshot(db, snap);
  return { db, sid };
}

// A reusable fleet: one up-to-date map, one behind, one missing, one archived,
// one meta, one not collected, one unrecorded-engine, one errored map.
function fleet() {
  return build([
    { name: 'alpha-pkg', map: { engine: '1.24.0' }, language: 'TypeScript' },
    { name: 'beta-tool', map: { engine: '1.22.0' }, language: 'JavaScript' },     // behind 1.24.0
    { name: 'gamma-svc', map: 'none', language: 'Go', isPrivate: true },          // no map
    { name: 'delta-app', map: { engine: '1.24.0' }, archived: true },             // archived: excluded
    { name: 'widget-lib', map: 'none' },                                          // the meta repo
    { name: 'repo-a', map: 'uncollected' },                                       // never collected
    { name: 'repo-b', map: { engine: null } },                                    // unrecorded engine
    { name: 'acme-repo', map: { engine: '1.24.0', error: 'http 502' } },          // present, unread
  ], { fleet: '1.24.0' });
}
const META = { metaRepos: ['widget-lib'] };

// ------------------------------------------------------------- fleetTarget --

test('fleetTarget: atlas_fleet.version by default, override wins, bad override throws, null without a row', () => {
  const { db, sid } = fleet();
  assert.equal(fleetTarget(db, sid), '1.24.0');
  assert.equal(fleetTarget(db, sid, '1.28.0'), '1.28.0', 'an override replaces the fleet version');
  assert.equal(fleetTarget(db, sid, 'v1.28.0'), '1.28.0', 'the override is normalized through parseSemver');
  assert.throws(() => fleetTarget(db, sid, 'not-a-version'),
    e => e.code === 'USAGE', 'an unparseable override is a usage error');

  const bare = build([{ name: 'alpha-pkg', map: { engine: '1.24.0' } }], { fleet: null });
  assert.equal(fleetTarget(bare.db, bare.sid), null, 'no fleet row -> null');
});

// ------------------------------------------------------------ atlasSummary --

test('atlasSummary: active/mapped/missing/notCollected counts, with archived and meta excluded', () => {
  const { db, sid } = fleet();
  const s = atlasSummary(db, sid, META);
  // active excludes delta-app (archived) and widget-lib (meta): 6 remain.
  // mapped: alpha-pkg, beta-tool, repo-b, acme-repo = 4.
  // missing (has_atlas_map=0): gamma-svc = 1. notCollected (NULL): repo-a = 1.
  assert.deepEqual(
    { active: s.active, mapped: s.mapped, missing: s.missing, notCollected: s.notCollected },
    { active: 6, mapped: 4, missing: 1, notCollected: 1 });
  assert.equal(s.org, 'example-org');
  assert.equal(s.takenAt, '2026-11-01T00:00:00Z');
  assert.equal(s.fleetVersion, '1.24.0');
  assert.equal(s.target, '1.24.0');
  assert.equal(s.sid, sid);
});

test('atlasSummary: includeMeta brings the meta repo back into the active population', () => {
  const { db, sid } = fleet();
  const excluded = atlasSummary(db, sid, META);
  const included = atlasSummary(db, sid, { ...META, includeMeta: true });
  assert.equal(included.active, excluded.active + 1, 'widget-lib is counted again');
  assert.equal(included.missing, excluded.missing + 1, 'and it is one of the missing');
});

test('atlasSummary: byEngine groups engines newest-first, with an unrecorded NULL-engine map last', () => {
  const { db, sid } = build([
    { name: 'alpha-pkg', map: { engine: '1.24.0' } },
    { name: 'beta-tool', map: { engine: '1.24.0' } },
    { name: 'gamma-svc', map: { engine: '1.22.0' } },
    { name: 'repo-b', map: { engine: null } },              // unrecorded
  ], { fleet: '1.24.0' });
  const s = atlasSummary(db, sid, {});
  assert.deepEqual(s.byEngine, [
    { engine: '1.24.0', repos: 2 },
    { engine: '1.22.0', repos: 1 },
    { engine: 'unrecorded', repos: 1 },
  ], 'newest engine first, the NULL engine shown as "unrecorded" and sorted last');
});

// ------------------------------------------------------------ atlasMissing --

test('atlasMissing: only has_atlas_map=0 active non-meta repos, with the right columns', () => {
  const { db, sid } = fleet();
  const rows = atlasMissing(db, sid, META);
  // Only gamma-svc qualifies: alpha/beta/repo-b/acme are mapped, repo-a is
  // NULL (not collected, not "missing"), delta-app is archived, widget-lib meta.
  assert.deepEqual(rows.map(r => r.repo), ['gamma-svc']);
  const row = rows[0];
  assert.equal(row.primary_language, 'Go');
  assert.equal(row.is_private, 1, 'is_private is carried through');
  assert.equal(row.pushed_at, '2026-09-20T00:00:00Z');
  assert.ok('days_since_push' in row && 'workflows' in row, 'days_since_push and workflows columns present');
  assert.equal(row.workflows, 1, 'workflows = workflow_count');
});

test('atlasMissing: a mapped repo and an archived repo are never listed', () => {
  const { db, sid } = build([
    { name: 'alpha-pkg', map: { engine: '1.24.0' } },   // mapped
    { name: 'beta-tool', map: 'none', archived: true },  // archived, even though mapless
    { name: 'gamma-svc', map: 'none' },                  // the one genuine miss
  ], { fleet: '1.24.0' });
  assert.deepEqual(atlasMissing(db, sid, {}).map(r => r.repo), ['gamma-svc']);
});

// ------------------------------------------------------------- atlasBehind --

test('atlasBehind: lists a map older than the target, not one at it, ahead, NULL-engine, or errored', () => {
  const { db, sid } = build([
    { name: 'alpha-pkg', map: { engine: '1.22.0' } },               // behind
    { name: 'beta-tool', map: { engine: '1.24.0' } },               // at target
    { name: 'gamma-svc', map: { engine: '1.25.0' } },               // ahead
    { name: 'repo-b', map: { engine: null } },                      // unrecorded: not comparable
    { name: 'acme-repo', map: { engine: '1.20.0', error: 'http 502' } }, // present but unread
  ], { fleet: '1.24.0' });
  const r = atlasBehind(db, sid, {});
  assert.equal(r.target, '1.24.0');
  assert.deepEqual(r.rows.map(x => x.repo), ['alpha-pkg'], 'only the older-than-target readable map');
  assert.deepEqual(r.rows[0], { repo: 'alpha-pkg', engine: '1.22.0', target: '1.24.0', primary_language: null });
});

test('atlasBehind: oldest engine sorts first, then repo name', () => {
  const { db, sid } = build([
    { name: 'repo-b', map: { engine: '1.22.0' } },
    { name: 'repo-a', map: { engine: '1.20.0' } },
    { name: 'gamma-svc', map: { engine: '1.22.0' } },
  ], { fleet: '1.24.0' });
  assert.deepEqual(atlasBehind(db, sid, {}).rows.map(x => [x.repo, x.engine]),
    [['repo-a', '1.20.0'], ['gamma-svc', '1.22.0'], ['repo-b', '1.22.0']],
    '1.20.0 before 1.22.0; the two 1.22.0 rows ordered by repo');
});

test('atlasBehind: --target override changes the verdict; no target yields an empty list', () => {
  const { db, sid } = build([
    { name: 'alpha-pkg', map: { engine: '1.24.0' } },
  ], { fleet: '1.24.0' });
  assert.deepEqual(atlasBehind(db, sid, {}).rows, [], 'at the fleet version, nothing is behind');
  const bumped = atlasBehind(db, sid, { target: '1.28.0' });
  assert.equal(bumped.target, '1.28.0');
  assert.deepEqual(bumped.rows.map(x => x.repo), ['alpha-pkg'], 'a 1.24.0 map is behind a 1.28.0 target');

  const bare = build([{ name: 'alpha-pkg', map: { engine: '1.20.0' } }], { fleet: null });
  const none = atlasBehind(bare.db, bare.sid, {});
  assert.equal(none.target, null);
  assert.deepEqual(none.rows, [], 'with no target there is nothing to be behind');
});

test('atlasBehind: an explicitly unparseable --target is a usage error', () => {
  const { db, sid } = build([{ name: 'alpha-pkg', map: { engine: '1.20.0' } }], { fleet: '1.24.0' });
  assert.throws(() => atlasBehind(db, sid, { target: 'nope' }), e => e.code === 'USAGE');
});

// -------------------------------------------------------------- atlasDoors --

test('atlasDoors: a 1.24.0 map with a D2 door finding produces a row, grouped by rule and repo', () => {
  const { db, sid } = build([
    { name: 'alpha-pkg', map: { engine: '1.24.0', doors: [pagesDoor('.github/workflows/ci.yml', { findings: [D2] })] } },
  ], { fleet: '1.24.0' });
  const d = atlasDoors(db, sid, {});
  assert.equal(d.measured, 1);
  assert.equal(d.mapped, 1);
  assert.deepEqual(d.rows.map(r => [r.rule, r.repo, r.where]), [['D2', 'alpha-pkg', 'build / Install']]);
  assert.match(d.rows[0].says, /npm ci runs on linux-x64/);
  assert.deepEqual(d.byRule, [{ rule: 'D2', count: 1, repos: 1 }]);
  assert.deepEqual(d.byRepo, [{ repo: 'alpha-pkg', count: 1 }]);
});

test('atlasDoors: findings from a pre-1.24.0 map are not measured, not clean', () => {
  const { db, sid } = build([
    { name: 'alpha-pkg', map: { engine: '1.23.5', doors: [pagesDoor('.github/workflows/ci.yml', { findings: [D2] })] } },
  ], { fleet: '1.24.0' });
  const d = atlasDoors(db, sid, {});
  assert.equal(d.measured, 0, 'an older engine records no door checks');
  assert.equal(d.mapped, 1, 'the map is still readable');
  assert.deepEqual(d.rows, []);
  assert.deepEqual(d.byRule, []);
  assert.deepEqual(d.byRepo, []);
});

test('atlasDoors: findings across repos aggregate by rule and by repo', () => {
  const { db, sid } = build([
    { name: 'alpha-pkg', map: { engine: '1.24.0', doors: [pagesDoor('.github/workflows/ci.yml', { findings: [D1, D2] })] } },
    { name: 'beta-tool', map: { engine: '1.25.0', doors: [pagesDoor('.github/workflows/ci.yml', { findings: [D1] })] } },
  ], { fleet: '1.24.0' });
  const d = atlasDoors(db, sid, {});
  assert.equal(d.measured, 2);
  assert.deepEqual(d.byRule, [
    { rule: 'D1', count: 2, repos: 2 },   // D1 in both repos
    { rule: 'D2', count: 1, repos: 1 },   // D2 only in alpha-pkg
  ], 'ordered by count then rule');
  assert.deepEqual(d.byRepo, [
    { repo: 'alpha-pkg', count: 2 },
    { repo: 'beta-tool', count: 1 },
  ]);
});

// ------------------------------------------------- atlasView + formatAtlas --

test('atlasView: mode is summary when no section flags are set', () => {
  const { db, sid } = fleet();
  const v = atlasView(db, sid, META);
  assert.equal(v.mode, 'summary');
  assert.ok(v.summary && !('missing' in v) && !('behind' in v) && !('doors' in v));
});

test('atlasView: each flag adds its section and is named in the mode', () => {
  const { db, sid } = fleet();
  const v = atlasView(db, sid, { ...META, missing: true, behind: true, doors: true });
  assert.equal(v.mode, 'missing+behind+doors');
  assert.ok(Array.isArray(v.missing));
  assert.ok(Array.isArray(v.behind.rows));
  assert.ok(Array.isArray(v.doors.rows));
});

test('formatAtlas --json returns JSON that parses back equal to the data', () => {
  const { db, sid } = fleet();
  const v = atlasView(db, sid, { ...META, missing: true, behind: true });
  const json = formatAtlas(v, { json: true });
  // JSON.stringify strips the null prototype node:sqlite gives each row, so the
  // comparison is against the data's own JSON projection: same keys, same
  // values, proving the render is exactly the data and nothing is lost.
  assert.deepEqual(JSON.parse(json), JSON.parse(JSON.stringify(v)), 'the JSON render round-trips to the data');
});

test('formatAtlas default render contains the fleet target and section headers', () => {
  const { db, sid } = build([
    { name: 'alpha-pkg', map: { engine: '1.22.0' } },           // behind -> appears
    { name: 'gamma-svc', map: 'none' },                         // missing -> appears
  ], { fleet: '1.24.0' });
  const text = runAtlas(db, sid, { missing: true, behind: true, doors: true });
  assert.equal(typeof text, 'string');
  assert.match(text, /Atlas rollout/);
  assert.match(text, /fleet target engine: 1\.24\.0/);
  assert.match(text, /mapped 1 of 2 active/);
  assert.match(text, /## Missing a committed map/);
  assert.match(text, /## Map engine behind 1\.24\.0/);
  assert.match(text, /## Door findings/);
  assert.match(text, /gamma-svc/);   // the missing repo
  assert.match(text, /alpha-pkg/);   // the behind repo
});

test('determinism: two identical calls deep-equal, for data and for the rendered string', () => {
  const a = fleet(), b = fleet();
  const optsFull = { ...META, missing: true, behind: true, doors: true };
  assert.deepEqual(atlasView(a.db, a.sid, optsFull), atlasView(b.db, b.sid, optsFull));
  assert.equal(runAtlas(a.db, a.sid, optsFull), runAtlas(b.db, b.sid, optsFull));
});
