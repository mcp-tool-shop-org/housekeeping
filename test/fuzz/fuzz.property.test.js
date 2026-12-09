import test from 'node:test';
import assert from 'node:assert/strict';
import fc from "fast-check";
import { parse as parseYaml } from 'yaml';

import { parseConfig } from '../../src/config.mjs';
import { readOnlyQuery, HkError } from '../../src/errors.mjs';
import {
  packageMapFromLockfile,
  devOnlyPackages,
  advisoriesFromBulk,
  countBySeverity,
  lockfilePathsFromTree,
  parsePnpmKey,
  pnpmPackageMap,
  readLockfile,
  normaliseSeverity,
} from '../../src/lockfile.mjs';
import {
  cronFiresPerYear,
  filterMatches,
  isTagOnlyPush,
  pushAdmitsBranch,
  jobRunsOnDefaultBranch,
  resolveFailedStep,
} from '../../src/workflow-risks.mjs';
import {
  deploymentPatternMatches,
  failingHeadChecks,
  jobBaseName,
} from '../../src/analyze.mjs';
import { inspectWorkflow, parseSemver, compareSemver } from '../../src/load.mjs';
import { canonicalJson, snapshotFingerprint } from '../../src/collect.mjs';
import { LANES, laneFor } from '../../src/queue.mjs';
import { runnerClass, RUNNER_CLASSES, billableMinutes, ratesFromUsage } from '../../src/cost.mjs';
import { workDir } from '../../src/paths.mjs';

const PROTO_KEY_ARB = fc.constantFrom('__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty');
const SAFE_NAME_ARB = fc.stringMatching(/^[a-z0-9][a-z0-9._-]{0,20}$/);

test('fuzz: parseConfig rejects arbitrary non-object/unknown-key inputs and accepts valid configs', () => {
  fc.assert(
    fc.property(fc.string(), (raw) => {
      try {
        const parsed = parseConfig(raw);
        assert.ok(parsed && typeof parsed === 'object');
        assert.ok(Array.isArray(parsed.metaRepos));
        assert.ok(Array.isArray(parsed.watch));
      } catch (e) {
        assert.ok(e instanceof HkError);
        assert.equal(e.code, 'CONFIG_INVALID');
      }
    }),
    { numRuns: 200 },
  );

  fc.assert(
    fc.property(
      PROTO_KEY_ARB,
      fc.jsonValue(),
      (key, val) => {
        const text = `{"${key}": ${JSON.stringify(val)}}`;
        assert.throws(
          () => parseConfig(text),
          (e) => e instanceof HkError && e.code === 'CONFIG_INVALID',
        );
      },
    ),
    { numRuns: 50 },
  );

  fc.assert(
    fc.property(
      fc.record({
        org: SAFE_NAME_ARB,
        metaRepos: fc.array(SAFE_NAME_ARB, { maxLength: 5 }),
        homeOrgs: fc.array(SAFE_NAME_ARB, { minLength: 1, maxLength: 4 }),
        watch: fc.array(SAFE_NAME_ARB, { maxLength: 5 }),
      }),
      (cfg) => {
        const parsed = parseConfig(JSON.stringify(cfg));
        assert.deepEqual(parsed, { ...cfg });
      },
    ),
    { numRuns: 100 },
  );
});

test('fuzz: readOnlyQuery only allows single SELECT/WITH queries and never crashes', () => {
  fc.assert(
    fc.property(fc.string(), (q) => {
      try {
        const out = readOnlyQuery(q);
        assert.match(out, /^(select|with)\b/i);
        assert.equal(out.includes(';'), false);
      } catch (e) {
        assert.ok(e instanceof HkError);
        assert.ok(e.code === 'USAGE' || e.code === 'SQL_REFUSED');
      }
    }),
    { numRuns: 300 },
  );

  fc.assert(
    fc.property(
      fc.constantFrom('DROP', 'DELETE', 'INSERT', 'UPDATE', 'ALTER', 'PRAGMA', 'ATTACH'),
      fc.string(),
      (verb, tail) => {
        assert.throws(
          () => readOnlyQuery(`${verb} ${tail}`),
          (e) => e instanceof HkError && e.code === 'SQL_REFUSED',
        );
      },
    ),
    { numRuns: 100 },
  );
});

test('fuzz: lockfile parsers and advisory helpers resist prototype collisions and arbitrary shapes', () => {
  fc.assert(
    fc.property(
      fc.dictionary(
        fc.oneof(PROTO_KEY_ARB, SAFE_NAME_ARB.map((n) => `node_modules/${n}`), SAFE_NAME_ARB),
        fc.record({
          version: fc.string({ maxLength: 20 }),
          dev: fc.boolean(),
          link: fc.boolean(),
        }),
      ),
      fc.dictionary(
        fc.oneof(PROTO_KEY_ARB, SAFE_NAME_ARB),
        fc.array(
          fc.record({
            id: fc.integer({ min: 1, max: 99999 }),
            url: fc.string({ maxLength: 60 }),
            severity: fc.oneof(
              fc.constantFrom('critical', 'high', 'moderate', 'medium', 'low', 'info'),
              PROTO_KEY_ARB,
              fc.string({ maxLength: 12 }),
            ),
            title: fc.string({ maxLength: 300 }),
          }),
          { maxLength: 4 },
        ),
      ),
      (packages, response) => {
        const lock = { lockfileVersion: 3, packages };
        const pkgMap = packageMapFromLockfile(lock);
        const dev = devOnlyPackages(lock);
        assert.ok(Array.isArray(dev));
        const rows = advisoriesFromBulk(pkgMap, response, dev);
        assert.ok(Array.isArray(rows));
        for (const r of rows) {
          assert.ok(['critical', 'high', 'medium', 'low', 'unknown'].includes(r.severity));
          assert.ok(r.title.length <= 200);
        }
        const counts = countBySeverity(rows);
        assert.equal(typeof counts.critical, 'number');
        assert.equal(typeof counts.prod_critical, 'number');
        assert.ok(counts.prod_critical <= counts.critical);
        assert.ok(counts.prod_high <= counts.high);
      },
    ),
    { numRuns: 150 },
  );

  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          path: fc.oneof(
            PROTO_KEY_ARB,
            fc.constantFrom('package-lock.json', 'site/package-lock.json', 'pnpm-lock.yaml', 'node_modules/x/package-lock.json'),
            fc.string({ maxLength: 40 }),
          ),
          type: fc.constantFrom('blob', 'tree'),
          sha: fc.string({ maxLength: 40 }),
        }),
      ),
      (entries) => {
        const found = lockfilePathsFromTree(entries);
        for (const item of found) {
          assert.ok(item.kind === 'npm' || item.kind === 'pnpm');
          assert.equal(item.path.includes('node_modules/'), false);
        }
      },
    ),
    { numRuns: 150 },
  );

  fc.assert(
    fc.property(fc.string({ maxLength: 80 }), (key) => {
      const parsed = parsePnpmKey(key);
      if (parsed !== null) {
        assert.equal(typeof parsed.name, 'string');
        assert.equal(typeof parsed.version, 'string');
        assert.ok(parsed.name.length > 0);
      }
    }),
    { numRuns: 200 },
  );

  fc.assert(
    fc.property(
      fc.dictionary(
        fc.oneof(PROTO_KEY_ARB, fc.constantFrom('foo@1.0.0', '@scope/bar@2.3.4')),
        fc.record({ dev: fc.boolean() }),
      ),
      fc.dictionary(
        fc.oneof(PROTO_KEY_ARB, fc.constantFrom('foo@1.0.0', '@scope/bar@2.3.4')),
        fc.record({
          dependencies: fc.dictionary(
            fc.oneof(PROTO_KEY_ARB, SAFE_NAME_ARB),
            fc.constantFrom('1.0.0', '2.3.4', 'link:../local'),
          ),
        }),
      ),
      (packages, snapshots) => {
        const res = pnpmPackageMap({
          lockfileVersion: '9.0',
          packages,
          importers: { '.': { dependencies: { toString: '1.0.0', foo: '1.0.0' } } },
          snapshots,
        });
        assert.ok(res && typeof res.packages === 'object');
        assert.ok(Array.isArray(res.dev));
      },
    ),
    { numRuns: 100 },
  );

  fc.assert(
    fc.property(fc.string(), fc.constantFrom('npm', 'pnpm'), (text, kind) => {
      try {
        const res = readLockfile(text, kind, parseYaml);
        assert.ok(res && typeof res.packages === 'object');
      } catch {
        // Invalid JSON/YAML is expected to throw for the collector to record.
      }
    }),
    { numRuns: 100 },
  );

  fc.assert(
    fc.property(fc.anything(), (s) => {
      assert.ok(['critical', 'high', 'medium', 'low', 'unknown'].includes(normaliseSeverity(s)));
    }),
    { numRuns: 100 },
  );
});

test('fuzz: workflow cron, glob filters, and YAML inspection are bounded and crash-free', () => {
  fc.assert(
    fc.property(
      fc.oneof(
        fc.string({ maxLength: 60 }),
        fc.constantFrom('0-999999999 * * * *', '* * 0-99999999 * *', '0/0 * * * *', '1-2-3 * * * *'),
      ),
      (expr) => {
        const n = cronFiresPerYear(expr);
        assert.ok(n === null || (Number.isFinite(n) && n >= 0));
      },
    ),
    { numRuns: 200 },
  );

  fc.assert(
    fc.property(
      fc.oneof(
        fc.string({ maxLength: 60 }),
        fc.constantFrom('**************************************a', '**a**b**c**d**e**f**z'),
      ),
      fc.string({ maxLength: 60 }),
      (pattern, branch) => {
        const m1 = filterMatches([pattern], branch);
        assert.ok(m1 === 0 || m1 === 1 || m1 === null);
        const m2 = deploymentPatternMatches(pattern, branch);
        assert.ok(m2 === 0 || m2 === 1 || m2 === null);
      },
    ),
    { numRuns: 200 },
  );

  fc.assert(
    fc.property(fc.string({ maxLength: 300 }), SAFE_NAME_ARB, (yamlText, branch) => {
      const inspected = inspectWorkflow(yamlText, '.github/workflows/ci.yml', branch);
      assert.ok(inspected.state === 'ok' || inspected.state === 'parse_error');
      assert.equal(inspected.path, '.github/workflows/ci.yml');
    }),
    { numRuns: 150 },
  );

  fc.assert(
    fc.property(fc.anything(), fc.anything(), fc.string({ maxLength: 30 }), (doc, job, branch) => {
      const r = jobRunsOnDefaultBranch(doc, job, branch);
      assert.ok(r === 0 || r === 1 || r === null);
      const t = isTagOnlyPush(doc);
      assert.equal(typeof t, 'boolean');
      const p = pushAdmitsBranch(doc, branch);
      assert.ok(p === 0 || p === 1 || p === null);
      const fs = resolveFailedStep(doc, branch, 'step');
      assert.ok(fs && typeof fs === 'object');
    }),
    { numRuns: 150 },
  );
});

test('fuzz: semver, canonicalJson, snapshotFingerprint, laneFor, cost, and workDir invariants hold', () => {
  const semverArb = fc.tuple(
    fc.integer({ min: 0, max: 50 }),
    fc.integer({ min: 0, max: 50 }),
    fc.integer({ min: 0, max: 50 }),
  ).map(([a, b, c]) => `${a}.${b}.${c}`);

  fc.assert(
    fc.property(semverArb, semverArb, (sa, sb) => {
      const va = parseSemver(`v${sa}`);
      const vb = parseSemver(sb);
      assert.ok(va && vb);
      assert.equal(Math.sign(compareSemver(va, vb)), -Math.sign(compareSemver(vb, va)));
      assert.equal(compareSemver(va, va), 0);
    }),
    { numRuns: 150 },
  );

  fc.assert(
    fc.property(
      fc.dictionary(fc.oneof(PROTO_KEY_ARB, SAFE_NAME_ARB), fc.jsonValue()),
      (obj) => {
        const entries = Object.entries(obj);
        const rev = Object.create(null);
        for (const [k, v] of entries.reverse()) {
          Object.defineProperty(rev, k, { value: v, enumerable: true, configurable: true, writable: true });
        }
        assert.equal(canonicalJson(obj), canonicalJson(rev));
        assert.equal(snapshotFingerprint(obj), snapshotFingerprint(rev));
      },
    ),
    { numRuns: 100 },
  );

  fc.assert(
    fc.property(fc.string({ maxLength: 50 }), fc.string({ maxLength: 30 }), (code, category) => {
      const lane = laneFor(code, category);
      assert.ok(LANES.includes(lane));
    }),
    { numRuns: 200 },
  );

  fc.assert(
    fc.property(
      fc.array(fc.string({ maxLength: 30 })),
      fc.option(fc.date({ noInvalidDate: true }), { nil: null }),
      fc.option(fc.date({ noInvalidDate: true }), { nil: null }),
      (labels, d1, d2) => {
        const cls = runnerClass(labels);
        assert.ok(RUNNER_CLASSES.includes(cls));
        const mins = billableMinutes(d1?.toISOString(), d2?.toISOString());
        assert.ok(Number.isInteger(mins) && mins >= 0);
      },
    ),
    { numRuns: 150 },
  );

  fc.assert(
    fc.property(
      fc.array(fc.record({
        product: fc.constantFrom('actions', 'packages', 'other'),
        sku: fc.string({ maxLength: 30 }),
        price_per_unit: fc.double({ min: -1, max: 10, noNaN: true }),
      })),
      (items) => {
        const r = ratesFromUsage(items);
        assert.equal(typeof r.estimated, 'boolean');
        assert.ok(Array.isArray(r.unmapped));
      },
    ),
    { numRuns: 100 },
  );

  fc.assert(
    fc.property(
      fc.array(fc.record({ name: fc.string({ maxLength: 30 }), state: fc.string({ maxLength: 20 }) })),
      fc.string({ maxLength: 40 }),
      (contexts, jname) => {
        const out = failingHeadChecks(contexts);
        assert.ok(out === null || Array.isArray(out));
        assert.equal(typeof jobBaseName(jname), 'string');
      },
    ),
    { numRuns: 100 },
  );

  fc.assert(
    fc.property(SAFE_NAME_ARB, fc.boolean(), (home, hasGit) => {
      const w = workDir({ env: { HK_HOME: home }, root: '/r', cwd: '/c', exists: () => hasGit });
      assert.equal(typeof w, 'string');
      assert.ok(w.length > 0);
      const w2 = workDir({ env: {}, root: '/r', cwd: '/c', exists: () => hasGit });
      assert.equal(w2, hasGit ? '/r' : '/c');
    }),
    { numRuns: 50 },
  );

  // Explicit regression assertions for prototype-collision and DoS fixes
  assert.deepEqual(advisoriesFromBulk({ astro: ['7.2.0'] }, { toString: [{ url: 'x', severity: 'high' }] }), []);
  assert.deepEqual(countBySeverity([{ package: 'a', ghsa: 'G1', severity: 'toString' }]), {
    critical: 0, high: 0, medium: 0, low: 0, prod_critical: 0, prod_high: 0,
  });
  assert.deepEqual(lockfilePathsFromTree([{ path: 'toString', type: 'blob', sha: 'x' }]), []);
  assert.equal(cronFiresPerYear('0-999999999 * * * *'), null);
  assert.equal(filterMatches(['**************************************a'], 'b'.repeat(40)), 0);
  assert.equal(
    snapshotFingerprint(JSON.parse('{"__proto__":{"polluted":true},"a":1}')),
    snapshotFingerprint(JSON.parse('{"a":1,"__proto__":{"polluted":true}}')),
  );
});
