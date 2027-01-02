// DAG sweep orchestration and parallelized inner-loop tests.
//
// Verifies:
//   1. Deterministic output ordering and snapshotFingerprint() equivalence
//      between DAG execution and a sequential baseline under out-of-order latency.
//   2. Strict DRILL_BUDGET enforcement under concurrency + zero partial runs in
//      run-cost cache when a repo/run fails mid-pagination.
//   3. Concurrent inner loops in deploy settings, security, lockfiles, and atlas maps.
//   4. Accurate recordingFailure() stage attribution when a concurrent pass throws.
//   5. Measurable DAG speedup over sequential execution under mocked I/O latency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sweep,
  recordingFailure,
  snapshotFingerprint,
  refreshMergeable,
  collectRuns,
  backfillDefaultBranchRuns,
  collectDeploySettings,
  collectSecurity,
  collectLockfiles,
  collectAtlasMaps,
  collectRunCosts,
} from '../src/collect.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

const PAGES_WF = [
  'name: Deploy',
  'on:',
  '  push: { branches: [main] }',
  'jobs:',
  '  deploy:',
  '    environment: github-pages',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: actions/deploy-pages@v4',
  '  release:',
  '    environment: npm-prod',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: npm publish',
].join('\n');

test('DAG sweep produces an identical snapshotFingerprint() to a sequential baseline', async () => {
  const mkRepos = () => [
    {
      name: 'alpha-app',
      isArchived: false,
      isEmpty: false,
      defaultBranch: 'main',
      defaultBranchRef: { name: 'main' },
      wfTree: { entries: [{ name: 'deploy.yml', type: 'blob' }] },
      prList: { nodes: [{ number: 1, mergeable: 'UNKNOWN' }] },
    },
    {
      name: 'beta-lib',
      isArchived: false,
      isEmpty: false,
      defaultBranch: 'main',
      defaultBranchRef: { name: 'main' },
      wfTree: { entries: [{ name: 'ci.yml', type: 'blob' }] },
      prList: { nodes: [] },
    },
  ];

  // Build identical pass stubs with variable completion latency so DAG finishes
  // passes out of declaration order while still producing identical snapshots.
  const makeDeps = (delays) => ({
    whoami: async () => 'acme-bot',
    collectRepos: async () => {
      await sleep(delays.repos);
      return { repos: mkRepos(), total: 2, rateLimit: { remaining: 4950 } };
    },
    refreshMergeable: async (_org, repos) => {
      await sleep(delays.mergeable);
      repos[0].prList.nodes[0].mergeable = 'MERGEABLE';
      return 1;
    },
    collectWorkflowFiles: async () => {
      await sleep(delays.workflow_files);
      return new Map([
        ['alpha-app', [{ path: '.github/workflows/deploy.yml', name: 'deploy.yml', text: PAGES_WF, byteSize: PAGES_WF.length }]],
        ['beta-lib', [{ path: '.github/workflows/ci.yml', name: 'ci.yml', text: 'on: push\njobs:\n  t: { runs-on: ubuntu-latest }\n', byteSize: 45 }]],
      ]);
    },
    collectDeploySettings: async () => {
      await sleep(delays.deploy_settings);
      return { ok: true, calls: 2, repos: { 'alpha-app': { pages: { status: 200, build_type: 'workflow', source_branch: 'main' } } }, errors: [] };
    },
    collectRuns: async () => {
      await sleep(delays.runs);
      return {
        runs: [{ repo: 'alpha-app', run_id: 101, path: '.github/workflows/deploy.yml', branch: 'main', conclusion: 'failure' }],
        errors: [{ repo: 'beta-lib', stage: 'actions_runs', message: 'timeout' }],
      };
    },
    collectFailedSteps: async () => {
      await sleep(delays.failed_steps);
      return { ok: true, runs: [{ repo: 'alpha-app', run_id: 101, path: '.github/workflows/deploy.yml', job_count: 1, jobs: [] }] };
    },
    collectNpm: async () => {
      await sleep(delays.npm);
      return [{ repo: 'beta-lib', pkg_name: '@acme/beta-lib', status: 'published', latest: '1.0.0', published_at: '2026-10-01T00:00:00Z' }];
    },
    collectSecurity: async () => {
      await sleep(delays.security);
      return { ok: true, alerts: [], auto_security_fixes: { 'alpha-app': 1, 'beta-lib': 0 }, vulnerability_alerts: { 'alpha-app': 1, 'beta-lib': 1 } };
    },
    collectBranches: async () => {
      await sleep(delays.branches);
      return { ok: true, repos: { 'alpha-app': { delete_branch_on_merge: true, total: 1, branches: [] } }, errors: [] };
    },
    collectLockfiles: async () => {
      await sleep(delays.lockfiles);
      return { 'alpha-app': [{ path: 'package-lock.json', sha: 'abc', packages: 3, counts: { critical: 0, high: 0, medium: 0, low: 0 }, advisories: [] }] };
    },
    collectAtlasMaps: async () => {
      await sleep(delays.atlas_maps);
      return { ok: true, fleet_version: { version: '1.28.0', source: 'npm dist-tags latest' }, fetched: 0, cached: 0, repos: {} };
    },
    collectBilling: async () => {
      await sleep(delays.billing);
      return { ok: true, year: 2026, month: 10, items: [{ date: '2026-10-01', product: 'actions', sku: 'Actions Linux', repo: 'alpha-app', gross: 1.5, discount: 1.5, net: 0 }] };
    },
    collectRunCosts: async (_org, _repos, billing) => {
      await sleep(delays.run_costs);
      assert.equal(billing.ok, true);
      return { ok: true, since: '2026-10-01', rates: {}, rates_estimated: false, unmapped_skus: [], budget_hit: false, drilled: ['alpha-app'], repos: [{ name: 'alpha-app', gross: 1.5 }], runs: [], errors: [] };
    },
    writeSnapshot: false,
  });

  // Run sequential baseline manually with identical data.
  const seqDeps = makeDeps({
    repos: 0, mergeable: 0, workflow_files: 0, deploy_settings: 0, runs: 0,
    failed_steps: 0, npm: 0, security: 0, branches: 0, lockfiles: 0,
    atlas_maps: 0, billing: 0, run_costs: 0,
  });
  const login = await seqDeps.whoami();
  const { repos, total, rateLimit } = await seqDeps.collectRepos('acme-org');
  const mergeableResolved = await seqDeps.refreshMergeable('acme-org', repos);
  const workflowFiles = await seqDeps.collectWorkflowFiles('acme-org', repos);
  const { runs, errors } = await seqDeps.collectRuns('acme-org', repos);
  const failedSteps = await seqDeps.collectFailedSteps('acme-org', runs, repos);
  const deploySettings = await seqDeps.collectDeploySettings('acme-org', repos, workflowFiles);
  const npm = await seqDeps.collectNpm(repos);
  const security = await seqDeps.collectSecurity('acme-org', repos);
  const branches = await seqDeps.collectBranches('acme-org', repos);
  const lockfiles = await seqDeps.collectLockfiles('acme-org', repos);
  const atlasMaps = await seqDeps.collectAtlasMaps('acme-org', repos);
  const billing = await seqDeps.collectBilling('acme-org');
  const runCosts = await seqDeps.collectRunCosts('acme-org', repos, billing);
  const seqSnap = {
    schema: 1, taken_at: '2026-10-01T00:00:00.000Z', org: 'acme-org',
    collector_version: '1.6.0', gh_login: login, repo_count: repos.length,
    declared_total: total, duration_ms: 1, rate_limit_remaining: rateLimit.remaining,
    mergeable_resolved: mergeableResolved, repos,
    workflow_files: Object.fromEntries(workflowFiles), workflow_runs: runs,
    failed_steps: failedSteps,
    deploy_settings: { ok: deploySettings.ok, calls: deploySettings.calls, repos: deploySettings.repos },
    npm, security, branches: { ok: branches.ok, repos: branches.repos }, lockfiles,
    atlas_maps: { ok: atlasMaps.ok, fleet_version: atlasMaps.fleet_version, repos: atlasMaps.repos },
    billing, run_costs: runCosts,
    errors: errors.concat(deploySettings.errors, runCosts.errors, branches.errors, []),
  };

  // Run DAG with staggered completion order.
  const dagCtx = { started: Date.now(), takenAt: '2026-10-01T01:00:00.000Z', stage: 'start', login: null };
  const { snapshot: dagSnap, fingerprint: dagFp } = await sweep('acme-org', dagCtx, makeDeps({
    repos: 10, billing: 5, mergeable: 25, workflow_files: 15, deploy_settings: 10,
    runs: 5, failed_steps: 20, npm: 30, security: 12, branches: 8,
    lockfiles: 18, atlas_maps: 6, run_costs: 14,
  }));

  assert.equal(dagFp, snapshotFingerprint(seqSnap));
  assert.equal(dagSnap.repos[0].prList.nodes[0].mergeable, 'MERGEABLE');
  assert.deepEqual(dagSnap.errors, seqSnap.errors);
});

test('collectRunCosts enforces DRILL_BUDGET strictly under concurrency and never caches partial/failed runs', async () => {
  const repos = ['alpha-app', 'beta-lib', 'gamma-svc', 'delta-pkg'].map(name => ({ name, isEmpty: false }));
  const billing = {
    ok: true,
    year: 2026,
    month: 10,
    items: [
      { product: 'actions', sku: 'Actions Linux', repo: 'alpha-app', gross: 40, price_per_unit: 0.008 },
      { product: 'actions', sku: 'Actions Linux', repo: 'beta-lib', gross: 30, price_per_unit: 0.008 },
      { product: 'actions', sku: 'Actions Linux', repo: 'gamma-svc', gross: 20, price_per_unit: 0.008 },
      { product: 'actions', sku: 'Actions Linux', repo: 'delta-pkg', gross: 10, price_per_unit: 0.008 },
    ],
  };

  let jobFetches = 0;
  const cacheOut = {};
  const get = async path => {
    await sleep(5);
    const runsMatch = /^repos\/acme-org\/([^/]+)\/actions\/runs\?/.exec(path);
    if (runsMatch) {
      const idx = repos.findIndex(r => r.name === runsMatch[1]);
      const baseId = (idx + 1) * 100;
      return {
        workflow_runs: [
          { id: baseId + 1, status: 'completed', name: 'CI', path: '.github/workflows/ci.yml', event: 'push', conclusion: 'success', created_at: '2026-10-05T00:00:00Z' },
          { id: baseId + 2, status: 'in_progress', name: 'CI', path: '.github/workflows/ci.yml', event: 'push', conclusion: null, created_at: '2026-10-05T01:00:00Z' },
          { id: baseId + 3, status: 'completed', name: 'CI', path: '.github/workflows/ci.yml', event: 'push', conclusion: 'success', created_at: '2026-10-04T00:00:00Z' },
          { id: baseId + 4, status: 'completed', name: 'CI', path: '.github/workflows/ci.yml', event: 'push', conclusion: 'success', created_at: '2026-10-03T00:00:00Z' },
        ],
      };
    }
    const jobsMatch = /^repos\/acme-org\/([^/]+)\/actions\/runs\/(\d+)\/jobs\?/.exec(path);
    if (jobsMatch) {
      jobFetches++;
      return {
        jobs: [{
          name: 'test',
          labels: ['ubuntu-latest'],
          started_at: '2026-10-05T00:00:00Z',
          completed_at: '2026-10-05T00:02:00Z',
          conclusion: 'success',
        }],
      };
    }
    throw new Error(`unexpected path: ${path}`);
  };

  const res = await collectRunCosts('acme-org', repos, billing, {
    get,
    cache: {},
    writeCache: false,
    cacheOut,
    budget: 5,
    concurrency: 4,
    runConcurrency: 4,
  });

  assert.equal(jobFetches, 5, 'budget must cap concurrent job fetches at exactly 5');
  assert.equal(res.budget_hit, true);
  assert.equal(res.runs.length, 5);
  assert.equal(Object.keys(cacheOut).length, 5);
  // In-progress runs must never enter nextCache.
  for (const id of ['102', '202', '302', '402']) {
    assert.equal(cacheOut[id], undefined);
  }

  // Partial / failed run pagination must NOT leak into nextCache.
  const partialCacheOut = {};
  const failingGet = async path => {
    if (path.includes('/actions/runs?')) {
      return {
        workflow_runs: [
          { id: 501, status: 'completed', name: 'CI', path: '.github/workflows/ci.yml', event: 'push', conclusion: 'success', created_at: '2026-10-05T00:00:00Z' },
          { id: 502, status: 'completed', name: 'CI', path: '.github/workflows/ci.yml', event: 'push', conclusion: 'failure', created_at: '2026-10-04T00:00:00Z' },
        ],
      };
    }
    if (path.includes('/runs/501/jobs')) {
      return {
        jobs: [{ name: 'ok', labels: ['ubuntu-latest'], started_at: '2026-10-05T00:00:00Z', completed_at: '2026-10-05T00:01:00Z', conclusion: 'success' }],
      };
    }
    if (path.includes('/runs/502/jobs') && path.includes('&page=1&')) {
      // Return 100 jobs on page 1 so page 2 is requested and fails mid-run.
      return {
        jobs: Array.from({ length: 100 }, (_, i) => ({
          name: `job-${i}`, labels: ['ubuntu-latest'],
          started_at: '2026-10-04T00:00:00Z', completed_at: '2026-10-04T00:01:00Z', conclusion: 'success',
        })),
      };
    }
    throw new Error('HTTP 502: Bad Gateway');
  };

  const failedRes = await collectRunCosts('acme-org', [repos[0]], {
    ok: true, year: 2026, month: 10,
    items: [{ product: 'actions', sku: 'Actions Linux', repo: 'alpha-app', gross: 10, price_per_unit: 0.008 }],
  }, {
    get: failingGet,
    cache: {},
    writeCache: false,
    cacheOut: partialCacheOut,
    budget: 20,
  });

  assert.equal(failedRes.errors.length, 1);
  assert.equal(failedRes.errors[0].repo, 'alpha-app');
  assert.deepEqual(failedRes.runs, []);
  assert.deepEqual(partialCacheOut, {}, 'failed repo must not write partial runs to nextCache');
});

test('parallelized inner loops overlap I/O while preserving deterministic output order', async () => {
  // 1. collectDeploySettings: Pages + environments + multiple custom branch policies
  let dsInFlight = 0, dsPeak = 0;
  const dsGet = async path => {
    dsInFlight++;
    dsPeak = Math.max(dsPeak, dsInFlight);
    await sleep(path.includes('github-pages') ? 25 : 10);
    dsInFlight--;
    if (path.endsWith('/pages')) return { status: 200, body: { build_type: 'workflow', source: { branch: 'main' } } };
    if (path.includes('/environments?')) {
      return {
        status: 200,
        body: {
          total_count: 2,
          environments: [
            { name: 'github-pages', deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
            { name: 'npm-prod', deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
          ],
        },
      };
    }
    return { status: 200, body: { total_count: 1, branch_policies: [{ name: 'main', type: 'branch' }] } };
  };
  const dsOut = await collectDeploySettings(
    'acme-org',
    [{ name: 'alpha-app', isArchived: false, isEmpty: false, defaultBranchRef: { name: 'main' } }],
    new Map([['alpha-app', [{ text: PAGES_WF }]]]),
    { get: dsGet },
  );
  assert.ok(dsPeak >= 2, `expected concurrent deploy-settings calls, peak=${dsPeak}`);
  assert.deepEqual(dsOut.repos['alpha-app'].environments.list.map(e => e.name), ['github-pages', 'npm-prod']);

  // 2. collectSecurity: org alerts + per-repo vuln/auto-fixes overlap
  let secInFlight = 0, secPeak = 0;
  const secOut = await collectSecurity(
    'acme-org',
    [{ name: 'alpha-app' }, { name: 'beta-lib' }],
    {
      getPaged: async () => { secInFlight++; secPeak = Math.max(secPeak, secInFlight); await sleep(20); secInFlight--; return []; },
      getStatus: async () => { secInFlight++; secPeak = Math.max(secPeak, secInFlight); await sleep(20); secInFlight--; return 204; },
      getRest: async () => { secInFlight++; secPeak = Math.max(secPeak, secInFlight); await sleep(20); secInFlight--; return { enabled: true }; },
    },
  );
  assert.ok(secPeak >= 3, `expected org alerts + per-repo security overlap, peak=${secPeak}`);
  assert.deepEqual(Object.keys(secOut.vulnerability_alerts), ['alpha-app', 'beta-lib']);

  // 3. collectLockfiles: multiple lockfiles in one repo fetched in parallel, ordered by tree path
  let lfInFlight = 0, lfPeak = 0;
  const lockJson = JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/pkg-a': { version: '1.0.0' } } });
  const lfOut = await collectLockfiles('acme-org', [{ name: 'alpha-app', isArchived: false, defaultBranch: 'main' }], {
    writeCache: false,
    cache: {},
    get: async path => {
      if (path.includes('/git/trees/')) {
        return {
          truncated: false,
          tree: [
            { path: 'package-lock.json', type: 'blob', sha: 'sha-root', size: 100 },
            { path: 'packages/sub/package-lock.json', type: 'blob', sha: 'sha-sub', size: 100 },
          ],
        };
      }
      lfInFlight++;
      lfPeak = Math.max(lfPeak, lfInFlight);
      await sleep(path.endsWith('sha-root') ? 25 : 5);
      lfInFlight--;
      return { encoding: 'base64', content: Buffer.from(lockJson).toString('base64') };
    },
    audit: async () => ({}),
  });
  assert.ok(lfPeak >= 2, `expected concurrent lockfile fetches, peak=${lfPeak}`);
  assert.deepEqual(lfOut['alpha-app'].map(r => r.path), ['package-lock.json', 'packages/sub/package-lock.json']);

  // 4. collectAtlasMaps: atlasFleetVersion overlaps with blob fetches
  let atlasInFlight = 0, atlasPeak = 0;
  const mapBlob = Buffer.from(JSON.stringify({ engine: '1.28.0', generatedFrom: { commit: 'abc' }, doors: [] })).toString('base64');
  const atlasOut = await collectAtlasMaps('acme-org', [{ name: 'alpha-app', atlasMap: { oid: 'oid-1', byteSize: 50 } }], {
    writeCache: false,
    cache: {},
    get: async () => { atlasInFlight++; atlasPeak = Math.max(atlasPeak, atlasInFlight); await sleep(25); atlasInFlight--; return { encoding: 'base64', content: mapBlob }; },
    fetchImpl: async () => { atlasInFlight++; atlasPeak = Math.max(atlasPeak, atlasInFlight); await sleep(25); atlasInFlight--; return { ok: true, json: async () => ({ 'dist-tags': { latest: '1.28.0' } }) }; },
  });
  assert.equal(atlasPeak, 2, `expected fleet version + blob fetch overlap, peak=${atlasPeak}`);
  assert.equal(atlasOut.fleet_version.version, '1.28.0');
});

test('recordingFailure records the exact failing stage under concurrent DAG execution', async () => {
  const mkBaseDeps = () => ({
    whoami: async () => 'acme-bot',
    collectRepos: async () => ({ repos: [{ name: 'alpha-app' }], total: 1, rateLimit: { remaining: 4999 } }),
    refreshMergeable: async () => { await sleep(30); return 0; },
    collectWorkflowFiles: async () => { await sleep(5); return new Map(); },
    collectDeploySettings: async () => { await sleep(30); return { ok: true, calls: 0, repos: {}, errors: [] }; },
    collectRuns: async () => { await sleep(30); return { runs: [], errors: [] }; },
    collectFailedSteps: async () => ({ ok: true, runs: [] }),
    collectNpm: async () => { await sleep(30); return []; },
    collectSecurity: async () => { await sleep(30); return { ok: true, alerts: [], auto_security_fixes: {}, vulnerability_alerts: {} }; },
    collectBranches: async () => { await sleep(30); return { ok: true, repos: {}, errors: [] }; },
    collectLockfiles: async () => { await sleep(30); return {}; },
    collectAtlasMaps: async () => { await sleep(30); return { ok: true, fleet_version: { version: '1.28.0' }, repos: {} }; },
    collectBilling: async () => ({ ok: true, year: 2026, month: 10, items: [] }),
    collectRunCosts: async () => { await sleep(30); return { ok: true, runs: [], errors: [] }; },
    writeSnapshot: false,
  });

  // Case A: independent concurrent pass (`security`) fails while siblings are in flight.
  const linesA = [];
  const ctxA = { started: Date.now(), takenAt: '2026-10-01T00:00:00.000Z', stage: 'start', login: null };
  const errSec = new Error('GitHub primary rate limit hit');
  await assert.rejects(
    recordingFailure(ctxA, () => sweep('acme-org', ctxA, {
      ...mkBaseDeps(),
      collectSecurity: async () => { await sleep(10); throw errSec; },
    }), l => linesA.push(l)),
    e => e === errSec,
  );
  assert.equal(linesA.length, 1);
  assert.equal(linesA[0].stage, 'security');
  assert.equal(linesA[0].result, 'failed');

  // Case B: downstream chained pass (`deploy_settings`) fails after `workflow_files` succeeds.
  const linesB = [];
  const ctxB = { started: Date.now(), takenAt: '2026-10-01T00:01:00.000Z', stage: 'start', login: null };
  const errDs = new Error('HTTP 502: Bad Gateway');
  await assert.rejects(
    recordingFailure(ctxB, () => sweep('acme-org', ctxB, {
      ...mkBaseDeps(),
      collectDeploySettings: async () => { await sleep(10); throw errDs; },
    }), l => linesB.push(l)),
    e => e === errDs,
  );
  assert.equal(linesB.length, 1);
  assert.equal(linesB[0].stage, 'deploy_settings');
});

test('DAG sweep outperforms sequential execution under mocked I/O latency', async () => {
  const DELAY = 40;
  const timed = (val) => async () => { await sleep(DELAY); return val; };

  const deps = {
    whoami: async () => 'acme-bot',
    collectRepos: timed({ repos: [{ name: 'alpha-app' }], total: 1, rateLimit: { remaining: 4999 } }),
    refreshMergeable: timed(0),
    collectWorkflowFiles: timed(new Map()),
    collectDeploySettings: timed({ ok: true, calls: 0, repos: {}, errors: [] }),
    collectRuns: timed({ runs: [], errors: [] }),
    collectFailedSteps: timed({ ok: true, runs: [] }),
    collectNpm: timed([]),
    collectSecurity: timed({ ok: true, alerts: [], auto_security_fixes: {}, vulnerability_alerts: {} }),
    collectBranches: timed({ ok: true, repos: {}, errors: [] }),
    collectLockfiles: timed({}),
    collectAtlasMaps: timed({ ok: true, fleet_version: { version: '1.28.0' }, repos: {} }),
    collectBilling: timed({ ok: true, year: 2026, month: 10, items: [] }),
    collectRunCosts: timed({ ok: true, runs: [], errors: [] }),
    writeSnapshot: false,
  };

  // Sequential execution runs all 13 passes one after another (~520ms).
  const seqStart = performance.now();
  const { repos } = await deps.collectRepos();
  await deps.refreshMergeable();
  const wf = await deps.collectWorkflowFiles();
  const { runs } = await deps.collectRuns();
  await deps.collectFailedSteps();
  await deps.collectDeploySettings();
  await deps.collectNpm();
  await deps.collectSecurity();
  await deps.collectBranches();
  await deps.collectLockfiles();
  await deps.collectAtlasMaps();
  const billing = await deps.collectBilling();
  await deps.collectRunCosts();
  const seqMs = performance.now() - seqStart;
  assert.ok(repos.length === 1 && wf instanceof Map && Array.isArray(runs) && billing.ok);

  // DAG critical path is only 3 hops: repos (40ms) + workflow_files (40ms) + deploy_settings (40ms) = ~120ms.
  const dagStart = performance.now();
  const ctx = { started: Date.now(), takenAt: '2026-10-01T00:00:00.000Z', stage: 'start', login: null };
  await sweep('acme-org', ctx, deps);
  const dagMs = performance.now() - dagStart;

  assert.ok(
    dagMs < seqMs * 0.55,
    `expected DAG (${dagMs.toFixed(0)}ms) to be >1.8x faster than sequential (${seqMs.toFixed(0)}ms)`,
  );
});

test('[d71b8bd1] collectSecurity skips archived repos and probes auto-security-fixes only for alerted repos', async () => {
  const statusCalls = [];
  const fixCalls = [];
  const out = await collectSecurity(
    'acme-org',
    [
      { name: 'alerted-app', isArchived: false },
      { name: 'clean-app', isArchived: false },
      { name: 'archived-app', isArchived: true },
    ],
    {
      getPaged: async () => [
        { repository: { name: 'alerted-app' }, number: 1, security_advisory: { severity: 'high' } },
        { repository: { name: 'archived-app' }, number: 2, security_advisory: { severity: 'low' } },
      ],
      getStatus: async (path) => { statusCalls.push(path); return 204; },
      getRest: async (path) => { fixCalls.push(path); return { enabled: false }; },
    },
  );

  assert.deepEqual(statusCalls.sort(), [
    'repos/acme-org/alerted-app/vulnerability-alerts',
    'repos/acme-org/clean-app/vulnerability-alerts',
  ]);
  assert.deepEqual(fixCalls, ['repos/acme-org/alerted-app/automated-security-fixes']);
  assert.equal(out.vulnerability_alerts['archived-app'], undefined);
  assert.equal(out.auto_security_fixes['alerted-app'], 0);
  assert.equal(out.auto_security_fixes['clean-app'], undefined);
});

test('[117eeafb] collectRuns skips backfill for archived and <30-run repos and parallelizes backfillDefaultBranchRuns', async () => {
  const calls = [];
  let backfillInFlight = 0, backfillPeak = 0;

  const mkRun = (id, path = '.github/workflows/ci.yml') => ({
    id, run_number: id, name: 'CI', path, event: 'push',
    status: 'completed', conclusion: 'success', head_branch: 'main',
    created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:01:00Z',
    html_url: `https://github.com/acme-org/r/actions/runs/${id}`,
  });

  const get = async (path) => {
    calls.push(path);
    if (path.includes('/actions/runs?per_page=30')) {
      if (path.includes('/busy-app/')) {
        return { workflow_runs: Array.from({ length: 30 }, (_, i) => mkRun(i + 1)) };
      }
      if (path.includes('/archived-app/')) {
        return { workflow_runs: Array.from({ length: 30 }, (_, i) => mkRun(100 + i)) };
      }
      return { workflow_runs: [mkRun(200)] };
    }
    backfillInFlight++;
    backfillPeak = Math.max(backfillPeak, backfillInFlight);
    await sleep(20);
    backfillInFlight--;
    return { workflow_runs: [mkRun(999, `.github/workflows/${path.split('/workflows/')[1].split('/')[0]}`)] };
  };

  const repos = [
    {
      name: 'busy-app', isEmpty: false, isArchived: false, defaultBranchRef: { name: 'main' },
      wfTree: { entries: [
        { name: 'ci.yml', type: 'blob' },
        { name: 'pages.yml', type: 'blob' },
        { name: 'release.yml', type: 'blob' },
        { name: 'audit.yml', type: 'blob' },
      ] },
    },
    {
      name: 'quiet-app', isEmpty: false, isArchived: false, defaultBranchRef: { name: 'main' },
      wfTree: { entries: [{ name: 'ci.yml', type: 'blob' }, { name: 'release.yml', type: 'blob' }] },
    },
    {
      name: 'archived-app', isEmpty: false, isArchived: true, defaultBranchRef: { name: 'main' },
      wfTree: { entries: [{ name: 'ci.yml', type: 'blob' }, { name: 'release.yml', type: 'blob' }] },
    },
  ];

  const { runs, errors } = await collectRuns('acme-org', repos, { get, backfillConcurrency: 3 });
  assert.deepEqual(errors, []);
  const backfillCalls = calls.filter(c => c.includes('/actions/workflows/'));
  assert.equal(backfillCalls.length, 3, 'only busy-app missing workflows should backfill');
  assert.ok(backfillCalls.every(c => c.includes('/busy-app/')));
  assert.ok(backfillPeak >= 2, `expected concurrent backfill calls, peak=${backfillPeak}`);
  assert.equal(runs.filter(r => r.repo === 'busy-app').length, 33);

  const emptyBackfill = await backfillDefaultBranchRuns('acme-org', 'busy-app', 'main', ['ci.yml'], new Set(['ci.yml']), { get });
  assert.deepEqual(emptyBackfill, []);
});

test('[07fb33da] refreshMergeable dispatches 8-PR GraphQL batches concurrently', async () => {
  let inFlight = 0, peak = 0;
  const repos = [{
    name: 'mega-app',
    prList: {
      nodes: Array.from({ length: 20 }, (_, i) => ({ number: i + 1, mergeable: 'UNKNOWN' })),
    },
  }];

  const resolved = await refreshMergeable('acme-org', repos, {
    batchSize: 8,
    concurrency: 3,
    delayMs: 0,
    query: async (_q, vars) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await sleep(25);
      inFlight--;
      const data = {};
      for (let k = 0; k < 8; k++) {
        if (vars[`n${k}`] !== undefined) {
          data[`p${k}`] = { pullRequest: { number: vars[`n${k}`], mergeable: 'MERGEABLE' } };
        }
      }
      return { data };
    },
  });

  assert.equal(resolved, 20);
  assert.ok(peak >= 2, `expected concurrent mergeable GraphQL batches, peak=${peak}`);
  assert.ok(repos[0].prList.nodes.every(p => p.mergeable === 'MERGEABLE'));
});
