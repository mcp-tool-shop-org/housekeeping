// WF_NO_PATHS_FILTER must not fire on a tag-push release workflow.
//
// A workflow gated to `on: { push: { tags: [v*] } }` with no `branches:` is
// already narrowed by its tag patterns; a paths: filter there would stop the
// release from ever firing, because a tag push carries no changed file a paths
// filter can match. So the paths finding must stay silent on it -- while
// WF_NO_CONCURRENCY and WF_NO_DISPATCH, which every workflow owes regardless of
// its trigger, must still fire. A push on branches, a push on branches AND
// tags, and a tags-only push beside a pull_request are all ungated and must
// still be flagged.
//
// This drives the whole pipeline (loadSnapshot -> analyze -> finding rows), so
// it proves the finding the analyzer actually files, not only the column it
// reads. (v1.6.1 regression.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSnapshot } from '../src/load.mjs';
import { analyze } from '../src/analyze.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA = readFileSync(join(ROOT, 'src', 'schema.sql'), 'utf8');

// Each case is one repo with one workflow file, so a finding's repo names the
// case. None of the workflows declares concurrency or workflow_dispatch, so the
// two trigger-independent rules fire on every one -- including the tag-only
// release, which is how we show the paths exemption is surgical.
const CASES = {
  'tags-only':         'on: { push: { tags: ["v*"] } }',
  'branches-only':     'on: { push: { branches: [main] } }',
  'branches-and-tags': 'on: { push: { branches: [main], tags: ["v*"] } }',
  'tags-and-pr':       'on: { push: { tags: ["v*"] }, pull_request: {} }',
};

function sweep() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const repos = Object.keys(CASES);
  const sid = loadSnapshot(db, {
    taken_at: '2026-12-05T00:00:00Z', org: 'org', collector_version: 'test', repo_count: repos.length, duration_ms: 1,
    repos: repos.map((name, i) => ({
      name, id: `R_${i}`, description: 'x', isPrivate: false, isArchived: false, isEmpty: false,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-12-04T00:00:00Z', pushedAt: new Date().toISOString(),
      defaultBranchRef: { name: 'main' },
    })),
    workflow_files: Object.fromEntries(repos.map(name => {
      const text = `${CASES[name]}\njobs:\n  go: { runs-on: ubuntu-latest }\n`;
      return [name, [{ path: '.github/workflows/go.yml', name: 'go.yml', text, byteSize: text.length }]];
    })),
    workflow_runs: [],
  });
  analyze(db, sid, { metaRepos: [] });
  const codesByRepo = {};
  for (const { repo, code } of db.prepare('SELECT repo, code FROM finding WHERE snapshot_id = ?').all(sid)) {
    (codesByRepo[repo] ??= new Set()).add(code);
  }
  return codesByRepo;
}

const has = (codes, repo, code) => (codes[repo]?.has(code) ?? false);

test('WF_NO_PATHS_FILTER fires on every ungated push but not on a tag-only push', () => {
  const codes = sweep();
  assert.equal(has(codes, 'tags-only', 'WF_NO_PATHS_FILTER'), false,
    'a tag-push release is already filtered by its tags; paths would break it');
  assert.equal(has(codes, 'branches-only', 'WF_NO_PATHS_FILTER'), true, 'a branch push is ungated');
  assert.equal(has(codes, 'branches-and-tags', 'WF_NO_PATHS_FILTER'), true, 'the branch half is ungated');
  assert.equal(has(codes, 'tags-and-pr', 'WF_NO_PATHS_FILTER'), true, 'pull_request has no tag form and is ungated');
});

test('the tag-only exemption is for paths only: concurrency and dispatch still fire', () => {
  const codes = sweep();
  assert.equal(has(codes, 'tags-only', 'WF_NO_CONCURRENCY'), true,
    'every workflow owes a concurrency block, release or not');
  assert.equal(has(codes, 'tags-only', 'WF_NO_DISPATCH'), true,
    'every workflow owes a workflow_dispatch fallback, release or not');
});
