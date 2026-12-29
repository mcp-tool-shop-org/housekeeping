import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { workflowParser } from '../src/load.mjs';
import { collectBranches, collectLockfiles } from '../src/collect.mjs';

test('branch queries group six repositories and paginate only the incomplete one', async () => {
  const targets = Array.from({ length: 125 }, (_, i) => ({ name: 'repo-' + i }));
  let calls = 0;
  const query = async (q, vars) => {
    calls++;
    const data = {};
    for (const [key, name] of Object.entries(vars).filter(([k]) => k.startsWith('name'))) {
      assert.ok(q.includes('name:$' + key + ')'));
      const alias = key === 'name' ? 'repository' : 'r' + key.slice(4);
      if (alias !== 'repository') assert.ok(q.includes(alias + ':repository'));
      const hasNextPage = !vars.cursor && name === 'repo-7';
      data[alias] = { refs: { nodes: [{ name: name + (vars.cursor ?? '') }], pageInfo: { hasNextPage, endCursor: 'next' } } };
    }
    return { data };
  };
  const result = await collectBranches('org', targets, { query });
  assert.equal(calls, 22);
  for (const r of targets) assert.equal(result.repos[r.name].branches[0].name, r.name);
  assert.equal(result.repos['repo-7'].branches[1].name, 'repo-7next');
  console.log('branches for 125 repos plus one cursor:', calls, 'requests');
  const failed = await collectBranches('org', targets.slice(0, 2), { query: async () => { throw new Error('offline'); } });
  assert.equal(failed.errors.length, 2);
});

test('identical blobs share advisory calls within one sweep and retry on the next', async () => {
  let blobs = 0, posts = 0;
  const repos = Array.from({ length: 43 }, (_, i) => ({ name: 'repo-' + i }));
  const opts = {
    cache: {}, writeCache: false,
    get: async path => {
      if (path.includes('/trees/')) return { tree: [{ type: 'blob', path: 'package-lock.json', sha: 'abc', size: 90 }] };
      blobs++;
      return { content: JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/lib': { version: '1.0.0' } } }) };
    },
    audit: async () => {
      if (++posts === 1) throw new Error('offline');
      return {};
    },
  };
  const failed = await collectLockfiles('org', repos, opts);
  const ok = await collectLockfiles('org', repos, opts);
  for (const { name } of repos) {
    assert.equal(failed[name][0].error, 'offline');
    assert.equal(ok[name][0].packages, 1);
  }
  assert.deepEqual([blobs, posts], [2, 2]);
  console.log('two 43-repo sweeps made', blobs, 'blob requests and', posts, 'advisory calls');
});

test('repeated valid and malformed workflow files parse once each until evicted', () => {
  let calls = 0;
  const read = workflowParser(text => { calls++; return parse(text); }, 2);
  for (let i = 0; i < 50; i++) {
    assert.equal(read('name: CI').name, 'CI');
    assert.equal(read('['), null);
  }
  assert.equal(calls, 2);
  console.log('YAML parses for 100 reads:', calls);
  read('name: CD');
  read('name: CI');
  assert.equal(calls, 4);
});
