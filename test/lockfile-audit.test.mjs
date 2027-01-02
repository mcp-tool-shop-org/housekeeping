// The lockfile audit exists because GitHub's alert count was a false negative
// across most of an org and nothing here could tell. These tests pin the
// parts that turn a lockfile into a finding, so the warehouse's own counter
// cannot quietly drift into the same silence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  packageMapFromLockfile, advisoriesFromBulk, countBySeverity,
  lockfilePathsFromTree, normaliseSeverity, devOnlyPackages,
} from '../src/lockfile.mjs';
import {
  isSafeBranchRef, encodeSafeBranchPath, collectLockfiles, collectDeploySettings,
} from '../src/collect.mjs';
import { analyze } from '../src/analyze.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA = readFileSync(join(ROOT, 'src', 'schema.sql'), 'utf8');

const v3 = {
  lockfileVersion: 3,
  packages: {
    '': { name: 'site', version: '0.0.1' },
    'node_modules/astro': { version: '7.2.0' },
    'node_modules/sharp': { version: '0.35.3' },
    'node_modules/a': { version: '1.0.0' },
    'node_modules/a/node_modules/sharp': { version: '0.34.0' },   // nested duplicate
    'packages/theme': { link: true, resolved: 'packages/theme' }, // workspace link
    'node_modules/@scope/pkg': { version: '2.0.0' },
  },
};

test('v3 lockfile: names come from the last node_modules segment, root is skipped, links are skipped', () => {
  const m = packageMapFromLockfile(v3);
  assert.deepEqual(m, {
    '@scope/pkg': ['2.0.0'],
    a: ['1.0.0'],
    astro: ['7.2.0'],
    sharp: ['0.34.0', '0.35.3'],
  });
});

test('v1 lockfile: nested dependencies are walked', () => {
  const m = packageMapFromLockfile({
    lockfileVersion: 1,
    dependencies: {
      astro: { version: '5.17.0', dependencies: { sharp: { version: '0.34.0' } } },
    },
  });
  assert.deepEqual(m, { astro: ['5.17.0'], sharp: ['0.34.0'] });
});

test('an unparseable or empty lockfile yields an empty map, not a throw', () => {
  assert.deepEqual(packageMapFromLockfile(null), {});
  assert.deepEqual(packageMapFromLockfile({}), {});
  assert.deepEqual(packageMapFromLockfile({ packages: { '': {} } }), {});
});

test('the map is deterministic: same set of packages, same bytes', () => {
  const a = packageMapFromLockfile(v3);
  const shuffled = { lockfileVersion: 3, packages: Object.fromEntries(Object.entries(v3.packages).reverse()) };
  assert.equal(JSON.stringify(a), JSON.stringify(packageMapFromLockfile(shuffled)));
});

// Real shape from the registry on 2026-09-18 for {"astro":["7.2.0"]}.
const bulk = {
  astro: [
    { id: 1, url: 'https://github.com/advisories/GHSA-26w7-cxv4-gfx2', title: 'Astro: Remote code execution through AVIF image optimization', severity: 'critical', vulnerable_versions: '<7.2.8' },
    { id: 2, url: 'https://github.com/advisories/GHSA-376h-93r7-7g6f', title: 'Astro: Authorization bypass', severity: 'moderate', vulnerable_versions: '<=7.2.3' },
  ],
  'js-yaml': [
    { id: 3, url: 'https://github.com/advisories/GHSA-2883-xcg3-v3hh', title: 'js-yaml: maxTotalMergeKeys', severity: 'high', vulnerable_versions: '>=4.0.0 <4.3.2' },
  ],
};

test('bulk response flattens to one row per resolved version, with GHSA id and GitHub severity names', () => {
  const rows = advisoriesFromBulk({ astro: ['7.2.0'], 'js-yaml': ['4.3.1'] }, bulk);
  assert.equal(rows.length, 3);
  const rce = rows.find(r => r.ghsa === 'GHSA-26w7-cxv4-gfx2');
  assert.equal(rce.package, 'astro');
  assert.equal(rce.version, '7.2.0');
  assert.equal(rce.severity, 'critical');
  // npm's "moderate" must become GitHub's "medium", because the report and
  // repo_security already speak that dialect.
  assert.equal(rows.find(r => r.ghsa === 'GHSA-376h-93r7-7g6f').severity, 'medium');
});

test('a package the registry flags but the lockfile does not resolve produces no rows', () => {
  // The registry answers only for names it was sent, but defend anyway: a row
  // with no version would name an exposure that is not in the tree.
  assert.deepEqual(advisoriesFromBulk({ astro: ['7.2.0'] }, { 'left-pad': [{ url: 'x', severity: 'high' }] }), []);
});

test('severity counts are per distinct advisory, not per (advisory x version)', () => {
  // sharp at two vulnerable versions is ONE thing to fix.
  const rows = advisoriesFromBulk({ sharp: ['0.34.0', '0.35.3'] }, {
    sharp: [{ url: 'https://github.com/advisories/GHSA-rgj7-g3m4-5g8c', severity: 'high', vulnerable_versions: '<0.35.4' }],
  });
  assert.equal(rows.length, 2);
  // sharp carries no dev flag in this fixture, so it ships: prod_high follows high.
  assert.deepEqual(countBySeverity(rows), { critical: 0, high: 1, medium: 0, low: 0, prod_critical: 0, prod_high: 1 });
});

test('dev-only means dev on EVERY edge; one prod edge makes it prod', () => {
  // vitest is a test runner that never ships. sharp is pulled by astro (prod)
  // AND by a dev tool -- it ships, so it is prod. astro has no dev flag at all.
  const dev = devOnlyPackages({
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/vitest': { version: '3.2.4', dev: true },
      'node_modules/@vitest/mocker': { version: '3.2.4', dev: true },
      'node_modules/astro': { version: '5.18.0' },
      'node_modules/sharp': { version: '0.34.0' },
      'node_modules/some-tool/node_modules/sharp': { version: '0.34.0', dev: true },
    },
  });
  assert.deepEqual(dev, ['@vitest/mocker', 'vitest']);
});

test('a critical in a dev-only package is counted, but not as PROD exposure', () => {
  const rows = advisoriesFromBulk(
    { vitest: ['3.2.4'], astro: ['5.18.0'] },
    {
      vitest: [{ url: 'https://github.com/advisories/GHSA-5xrq-8626-4rwp', severity: 'critical', vulnerable_versions: '<4.2.0' }],
      astro: [{ url: 'https://github.com/advisories/GHSA-26w7-cxv4-gfx2', severity: 'critical', vulnerable_versions: '<7.2.8' }],
    },
    ['vitest'],
  );
  assert.equal(rows.find(r => r.package === 'vitest').dev, true);
  assert.equal(rows.find(r => r.package === 'astro').dev, false);
  const c = countBySeverity(rows);
  assert.equal(c.critical, 2, 'both are real advisories in the tree');
  assert.equal(c.prod_critical, 1, 'only astro ships');
  assert.equal(c.prod_high, 0);
});

test('normaliseSeverity never returns a value the schema cannot count', () => {
  for (const s of ['critical', 'HIGH', 'moderate', 'medium', 'low', 'info', undefined, 42, { toString: 0 }, Object.create(null)]) {
    assert.ok(['critical', 'high', 'medium', 'low', 'unknown'].includes(normaliseSeverity(s)), typeof s === 'string' ? s : typeof s);
  }
});

test('lockfile paths: root and nested, never inside a vendored node_modules', () => {
  const paths = lockfilePathsFromTree([
    { path: 'package-lock.json', type: 'blob', sha: 'a', size: 10 },
    { path: 'site/package-lock.json', type: 'blob', sha: 'b', size: 20 },
    { path: 'packages/kernel/site/package-lock.json', type: 'blob', sha: 'c' },
    { path: 'vendor/node_modules/x/package-lock.json', type: 'blob', sha: 'd' },
    { path: 'site', type: 'tree', sha: 'e' },
    { path: 'package.json', type: 'blob', sha: 'f' },
  ]).map(p => p.path);
  assert.deepEqual(paths, ['package-lock.json', 'site/package-lock.json', 'packages/kernel/site/package-lock.json']);
});

test('branch ref validation rejects traversal segments and special URL characters', () => {
  for (const good of ['main', 'master', 'release/v1.2', 'feat/foo-bar_1']) {
    assert.equal(isSafeBranchRef(good), true, good);
    assert.equal(encodeSafeBranchPath(good), good.split('/').map(encodeURIComponent).join('/'));
  }
  for (const bad of ['', '.', '..', 'main/../other', '../issues', 'main/.', '/main', 'main/', 'a//b', 'main?foo=1', 'main#frag', 'main\\x', '%2e%2e', 'main\nnext', null, undefined]) {
    assert.equal(isSafeBranchRef(bad), false, String(bad));
    assert.throws(() => encodeSafeBranchPath(bad), /unsafe defaultBranch ref/);
  }
});

test('collectLockfiles and collectDeploySettings block crafted defaultBranch traversal before calling GitHub API', async () => {
  const lockCalls = [];
  const lockOut = await collectLockfiles('org', [{ name: 'demo', isArchived: false, defaultBranch: '..' }], {
    get: async (url) => { lockCalls.push(url); return { tree: [] }; },
    audit: async () => ({}),
    cache: {},
    writeCache: false,
    log: () => {},
  });
  assert.deepEqual(lockCalls, []);
  assert.match(lockOut.demo[0].error, /unsafe defaultBranch ref/);

  const deployCalls = [];
  const deployOut = await collectDeploySettings(
    'org',
    [{ name: 'demo', isArchived: false, isEmpty: false, defaultBranchRef: { name: 'main/../../issues' } }],
    new Map([['demo', [{ path: '.github/workflows/pages.yml', text: 'on: push\njobs:\n  d:\n    environment: github-pages\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/deploy-pages@v4\n' }]]]),
    {
      get: async (url) => {
        deployCalls.push(url);
        if (url.includes('/environments')) {
          return { status: 200, body: { environments: [{ name: 'github-pages', deployment_branch_policy: { protected_branches: true } }] } };
        }
        return { status: 404, body: {} };
      },
    },
  );
  assert.ok(deployCalls.every(u => !u.includes('/branches/') && !u.includes('/rules/branches/')));
  assert.equal(deployOut.errors.length, 1);
  assert.match(deployOut.errors[0].message, /unsafe defaultBranch ref/);
});

function createLockfileDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare(
    'INSERT INTO snapshot (id, taken_at, org, collector_version, repo_count, duration_ms, gh_login, notes) VALUES (?,?,?,?,?,?,?,?)',
  ).run(1, '2026-10-01T00:00:00Z', 'org', '1.6.5', 1, 10, 'bot', null);
  return db;
}

test('analyze matches lockfile advisories by exact (repo, path) without cross-path or cross-repo leakage', () => {
  const db = createLockfileDb();
  const addRepo = db.prepare(
    'INSERT INTO repo (snapshot_id, name, is_archived, is_empty, default_branch) VALUES (?,?,?,?,?)',
  );
  const addSec = db.prepare(
    'INSERT INTO repo_security (snapshot_id, repo, vuln_alerts, auto_security_fixes, alerts_total, critical, high, medium, low) VALUES (?,?,?,?,?,?,?,?,?)',
  );
  const addLock = db.prepare(
    'INSERT INTO lockfile (snapshot_id, repo, path, blob_sha, size_bytes, lockfile_version, packages, critical, high, medium, low, prod_critical, prod_high, github_alerts, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const addAdv = db.prepare(
    'INSERT INTO lockfile_advisory (snapshot_id, repo, path, package, version, severity, ghsa, title, url, vulnerable_versions, dev) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );

  for (const repo of ['mono', 'other']) {
    addRepo.run(1, repo, 0, 0, 'main');
    addSec.run(1, repo, 1, 1, 0, 0, 0, 0, 0);
  }

  // Lockfile A: prod high + prod critical + dev critical + medium (ignored).
  addLock.run(1, 'mono', 'packages/a/package-lock.json', 's1', 100, 3, 10, 2, 1, 1, 0, 1, 1, 0, null);
  addAdv.run(1, 'mono', 'packages/a/package-lock.json', 'pkg-prod-hi', '1.0.0', 'high', 'GHSA-PROD-HIGH', 'h', 'u', '<2', 0);
  addAdv.run(1, 'mono', 'packages/a/package-lock.json', 'pkg-prod-crit', '1.0.0', 'critical', 'GHSA-PROD-CRIT', 'c', 'u', '<2', 0);
  addAdv.run(1, 'mono', 'packages/a/package-lock.json', 'pkg-dev-crit', '1.0.0', 'critical', 'GHSA-DEV-CRIT', 'dc', 'u', '<2', 1);
  addAdv.run(1, 'mono', 'packages/a/package-lock.json', 'pkg-med', '1.0.0', 'medium', 'GHSA-MED', 'm', 'u', '<2', 0);

  // Lockfile B: legacy snapshot (prod_critical NULL), only high advisory on this path.
  addLock.run(1, 'mono', 'packages/b/package-lock.json', 's2', 100, 3, 10, 0, 1, 0, 0, null, null, 0, null);
  addAdv.run(1, 'mono', 'packages/b/package-lock.json', 'pkg-b-hi', '2.0.0', 'high', 'GHSA-B-HIGH', 'bh', 'u', '<3', 0);

  // Lockfile C: dev-only exposure.
  addLock.run(1, 'mono', 'packages/c/package-lock.json', 's3', 100, 3, 10, 1, 0, 0, 0, 0, 0, 0, null);
  addAdv.run(1, 'mono', 'packages/c/package-lock.json', 'pkg-c-dev', '3.0.0', 'critical', 'GHSA-C-DEV', 'cd', 'u', '<4', 1);

  // Lockfile D: already reported by GitHub; skipped.
  addLock.run(1, 'mono', 'packages/d/package-lock.json', 's4', 100, 3, 10, 1, 0, 0, 0, 1, 0, 1, null);
  addAdv.run(1, 'mono', 'packages/d/package-lock.json', 'pkg-d-prod', '4.0.0', 'critical', 'GHSA-D-PROD', 'dp', 'u', '<5', 0);

  // Separate repo sharing the exact same manifest path as Lockfile A.
  addLock.run(1, 'other', 'packages/a/package-lock.json', 's5', 100, 3, 10, 1, 0, 0, 0, 1, 0, 0, null);
  addAdv.run(1, 'other', 'packages/a/package-lock.json', 'pkg-other-crit', '5.0.0', 'critical', 'GHSA-OTHER-CRIT', 'oc', 'u', '<6', 0);

  analyze(db, 1, { metaRepos: [] });
  const rows = db.prepare(
    "SELECT repo, code, message, evidence FROM finding WHERE snapshot_id = 1 AND code IN ('SECURITY_LOCKFILE_UNREPORTED', 'SECURITY_LOCKFILE_UNREPORTED_DEV') ORDER BY repo, code, message",
  ).all();

  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map(r => [r.repo, r.code, r.evidence.split(' ')[1]]),
    [
      ['mono', 'SECURITY_LOCKFILE_UNREPORTED', 'GHSA-PROD-CRIT'],
      ['mono', 'SECURITY_LOCKFILE_UNREPORTED', 'GHSA-B-HIGH'],
      ['mono', 'SECURITY_LOCKFILE_UNREPORTED_DEV', 'GHSA-DEV-CRIT'],
      ['mono', 'SECURITY_LOCKFILE_UNREPORTED_DEV', 'GHSA-C-DEV'],
      ['other', 'SECURITY_LOCKFILE_UNREPORTED', 'GHSA-OTHER-CRIT'],
    ],
  );
});

test('analyze scales linearly on monorepos with many lockfiles and advisories', () => {
  const db = createLockfileDb();
  const lockCount = 150;
  const advPerLock = 65;

  db.exec('BEGIN');
  db.prepare(
    'INSERT INTO repo (snapshot_id, name, is_archived, is_empty, default_branch) VALUES (?,?,?,?,?)',
  ).run(1, 'prototypes', 0, 0, 'main');
  db.prepare(
    'INSERT INTO repo_security (snapshot_id, repo, vuln_alerts, auto_security_fixes, alerts_total, critical, high, medium, low) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run(1, 'prototypes', 1, 1, 0, 0, 0, 0, 0);

  const addLock = db.prepare(
    'INSERT INTO lockfile (snapshot_id, repo, path, blob_sha, size_bytes, lockfile_version, packages, critical, high, medium, low, prod_critical, prod_high, github_alerts, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const addAdv = db.prepare(
    'INSERT INTO lockfile_advisory (snapshot_id, repo, path, package, version, severity, ghsa, title, url, vulnerable_versions, dev) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  for (let i = 0; i < lockCount; i++) {
    const path = `apps/pkg-${i}/package-lock.json`;
    addLock.run(1, 'prototypes', path, `sha-${i}`, 100, 3, 10, 1, advPerLock - 1, 0, 0, 1, advPerLock - 1, 0, null);
    for (let j = 0; j < advPerLock; j++) {
      const sev = j === advPerLock - 1 ? 'critical' : 'high';
      const ghsa = j === advPerLock - 1 ? `GHSA-LOCK-${i}-CRIT` : `GHSA-LOCK-${i}-${j}`;
      addAdv.run(1, 'prototypes', path, `dep-${j}`, '1.0.0', sev, ghsa, 't', 'u', '<2', 0);
    }
  }
  db.exec('COMMIT');

  const start = performance.now();
  analyze(db, 1, { metaRepos: [] });
  const elapsedMs = performance.now() - start;

  const findings = db.prepare(
    "SELECT message, evidence FROM finding WHERE snapshot_id = 1 AND code = 'SECURITY_LOCKFILE_UNREPORTED'",
  ).all();
  assert.equal(findings.length, lockCount);
  for (let i = 0; i < lockCount; i++) {
    const row = findings.find(f => f.message.includes(`apps/pkg-${i}/package-lock.json`));
    assert.ok(row, `missing finding for apps/pkg-${i}/package-lock.json`);
    assert.match(row.evidence, new RegExp(`GHSA-LOCK-${i}-CRIT \\(critical\\)`));
  }
  assert.ok(elapsedMs < 2000, `analyze took ${elapsedMs.toFixed(1)}ms on ${lockCount * advPerLock} advisories`);
});
