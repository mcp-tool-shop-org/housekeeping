// SQLite index coverage for every snapshot-keyed table and hot join path.
//
// As snapshots accumulate in the warehouse, any snapshot-keyed table lacking an
// index degrades every analyze() and CLI report query into a full table SCAN
// across historical snapshots. These checks assert via EXPLAIN QUERY PLAN that
// every snapshot-keyed table and hot join/subquery resolves via index SEARCH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA = readFileSync(join(ROOT, 'src', 'schema.sql'), 'utf8');

function openSeededDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  for (const sid of [1, 2]) {
    db.prepare(
      'INSERT INTO snapshot (id, taken_at, org, collector_version, repo_count, duration_ms, gh_login, notes) VALUES (?,?,?,?,?,?,?,?)',
    ).run(sid, `2026-10-0${sid}T00:00:00Z`, 'acme-org', '1.6.0', 2, 100, 'bot', null);
    for (const repo of ['alpha-app', 'beta-lib']) {
      db.prepare('INSERT INTO repo (snapshot_id, name, pkg_name) VALUES (?,?,?)').run(sid, repo, `@acme/${repo}`);
      db.prepare('INSERT INTO tag (snapshot_id, repo, name, tagged_at, is_semver, has_release) VALUES (?,?,?,?,?,?)')
        .run(sid, repo, 'v1.0.0', '2026-10-01T00:00:00Z', 1, 0);
      db.prepare('INSERT INTO lockfile (snapshot_id, repo, path, blob_sha) VALUES (?,?,?,?)')
        .run(sid, repo, 'package-lock.json', 'sha-1');
      db.prepare('INSERT INTO lockfile_advisory (snapshot_id, repo, path, package, version, severity) VALUES (?,?,?,?,?,?)')
        .run(sid, repo, 'package-lock.json', 'pkg-a', '1.0.0', 'high');
      db.prepare('INSERT INTO run_cost (snapshot_id, repo, run_id, workflow_name, cost_usd) VALUES (?,?,?,?,?)')
        .run(sid, repo, sid * 100 + (repo === 'alpha-app' ? 1 : 2), 'CI', 0.12);
      db.prepare('INSERT INTO run_cost_job (snapshot_id, repo, run_id, name, minutes, cost_usd) VALUES (?,?,?,?,?,?)')
        .run(sid, repo, sid * 100 + (repo === 'alpha-app' ? 1 : 2), 'test (22)', 2, 0.02);
      db.prepare('INSERT INTO collect_error (snapshot_id, repo, stage, message) VALUES (?,?,?,?)')
        .run(sid, repo, 'billing', '403 forbidden');
    }
  }
  return db;
}

function planDetails(db, sql, ...params) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail);
}

function assertIndexSearchOnly(details, label) {
  assert.ok(details.length > 0, `${label}: query plan must not be empty`);
  const scans = details.filter(d => /\bSCAN\b/.test(d));
  assert.deepEqual(scans, [], `${label}: expected zero SCAN fallbacks, got:\n${details.join('\n')}`);
  assert.ok(
    details.some(d => /\bSEARCH\b/.test(d)),
    `${label}: expected SEARCH in query plan, got:\n${details.join('\n')}`,
  );
}

test('schema defines all 12 baseline indexes plus composite run_id and 22 previously unindexed tables', () => {
  const db = openSeededDb();
  const indexes = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").all().map(r => r.name),
  );
  const expected = [
    'idx_repo_snap', 'idx_issue_snap', 'idx_pr_snap', 'idx_wf_snap', 'idx_wfrun_snap',
    'idx_finding_snap', 'idx_finding_snap_repo', 'idx_bprot_snap', 'idx_branch_snap', 'idx_ctx_snap',
    'idx_bill_snap', 'idx_rcost_snap', 'idx_rcjob_snap',
    'idx_rcost_snap_run', 'idx_rcjob_snap_run',
    'idx_atlas_fleet_snap', 'idx_cerr_snap_stage', 'idx_lock_snap', 'idx_lockadv_snap',
    'idx_atlas_map_snap', 'idx_atlas_door_snap', 'idx_atlas_cmd_snap', 'idx_topic_snap',
    'idx_pkgscript_snap', 'idx_pkgdep_snap', 'idx_lang_snap', 'idx_rel_snap', 'idx_tag_snap',
    'idx_wfenv_snap', 'idx_deploy_snap', 'idx_env_snap', 'idx_failedstep_snap',
    'idx_fp_snap', 'idx_secalert_snap', 'idx_reposec_snap', 'idx_recon_snap', 'idx_repobranch_snap',
  ];
  for (const name of expected) {
    assert.ok(indexes.has(name), `missing expected index: ${name}`);
  }
});

test('every snapshot-keyed table (all 34) uses index SEARCH on snapshot_id with zero SCANs', () => {
  const db = openSeededDb();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map(r => r.name)
    .filter(name => db.prepare(`PRAGMA table_info(${name})`).all().some(col => col.name === 'snapshot_id'));

  assert.equal(tables.length, 34, `expected 34 snapshot-keyed tables, found ${tables.length}: ${tables.join(', ')}`);

  for (const table of tables) {
    const details = planDetails(db, `SELECT * FROM ${table} WHERE snapshot_id = ?`, 1);
    assertIndexSearchOnly(details, `${table}(snapshot_id)`);
  }
});

test('every (snapshot_id, repo) table uses index SEARCH on both columns with zero SCANs', () => {
  const db = openSeededDb();
  const repoTables = [
    'atlas_map', 'atlas_door', 'atlas_door_command', 'topic', 'package_script',
    'package_dep', 'language', 'issue', 'pull_request', 'release', 'tag',
    'workflow', 'workflow_environment', 'deploy_settings', 'environment',
    'workflow_run', 'run_failed_step', 'file_presence', 'security_alert',
    'repo_security', 'lockfile', 'lockfile_advisory', 'branch_protection',
    'check_context', 'billing_usage', 'run_cost', 'run_cost_job',
    'cost_reconciliation', 'branch', 'repo_branches', 'finding',
  ];
  for (const table of repoTables) {
    const details = planDetails(db, `SELECT * FROM ${table} WHERE snapshot_id = ? AND repo = ?`, 1, 'alpha-app');
    assertIndexSearchOnly(details, `${table}(snapshot_id, repo)`);
  }
  const findingPlan = planDetails(db, 'SELECT * FROM finding WHERE snapshot_id = ? AND repo = ?', 1, 'alpha-app');
  assert.ok(
    findingPlan.some(d => d.includes('idx_finding_snap_repo')),
    `expected idx_finding_snap_repo in finding(snapshot_id, repo) plan:\n${findingPlan.join('\n')}`,
  );
});

test('run_cost_job / run_cost join on (snapshot_id, run_id) uses composite indexes with zero SCANs', () => {
  const db = openSeededDb();
  const matrixPlan = planDetails(db, `
    SELECT j.repo, c.workflow_name, j.name, j.conclusion, c.created_at
    FROM run_cost_job j JOIN run_cost c
      ON c.snapshot_id = j.snapshot_id AND c.run_id = j.run_id
    WHERE j.snapshot_id = ?`, 1);
  assertIndexSearchOnly(matrixPlan, 'analyze matrixWidths join');
  assert.ok(matrixPlan.some(d => d.includes('idx_rcost_snap_run') || d.includes('idx_rcjob_snap_run')),
    `expected composite run_id index in plan:\n${matrixPlan.join('\n')}`);

  const cliPlan = planDetails(db, `
    SELECT j.repo, c.workflow_name, j.name, j.minutes, j.cost_usd
    FROM run_cost_job j JOIN run_cost c
      ON c.snapshot_id = j.snapshot_id AND c.run_id = j.run_id
    WHERE j.snapshot_id = ? AND j.repo = ?`, 1, 'alpha-app');
  assertIndexSearchOnly(cliPlan, 'cli cost-jobs join');
  assert.ok(cliPlan.some(d => d.includes('idx_rcost_snap_run')),
    `expected idx_rcost_snap_run in plan:\n${cliPlan.join('\n')}`);
});

test('tag correlated subquery, lockfile join, and collect_error stage filter all use index SEARCH', () => {
  const db = openSeededDb();

  const tagPlan = planDetails(db, `
    SELECT r.name,
      (SELECT COUNT(*) FROM tag t WHERE t.snapshot_id = r.snapshot_id
         AND t.repo = r.name AND t.is_semver = 1 AND t.has_release = 0) AS untagged_rel
    FROM repo r WHERE r.snapshot_id = ? AND r.pkg_name IS NOT NULL`, 1);
  assertIndexSearchOnly(tagPlan, 'versions tag subquery');
  assert.ok(tagPlan.some(d => d.includes('idx_tag_snap')),
    `expected idx_tag_snap in plan:\n${tagPlan.join('\n')}`);

  const lockPlan = planDetails(db, `
    SELECT l.repo, l.path, a.package, a.severity
    FROM lockfile l
    JOIN lockfile_advisory a
      ON a.snapshot_id = l.snapshot_id AND a.repo = l.repo AND a.path = l.path
    WHERE l.snapshot_id = ? AND l.repo = ?`, 1, 'alpha-app');
  assertIndexSearchOnly(lockPlan, 'lockfile / lockfile_advisory join');
  assert.ok(lockPlan.some(d => d.includes('idx_lock_snap')), `expected idx_lock_snap:\n${lockPlan.join('\n')}`);
  assert.ok(lockPlan.some(d => d.includes('idx_lockadv_snap')), `expected idx_lockadv_snap:\n${lockPlan.join('\n')}`);

  const errPlan = planDetails(db, `
    SELECT message FROM collect_error WHERE snapshot_id = ? AND stage = ?`, 1, 'billing');
  assertIndexSearchOnly(errPlan, 'collect_error(snapshot_id, stage)');
  assert.ok(errPlan.some(d => d.includes('idx_cerr_snap_stage')),
    `expected idx_cerr_snap_stage in plan:\n${errPlan.join('\n')}`);
});
