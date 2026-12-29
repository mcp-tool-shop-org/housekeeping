// Security regression tests for parameterized workflow-file GraphQL queries.
//
// Workflow filenames come from repository trees and can contain quotes,
// backslashes, or braces. Interpolating them into a GraphQL query string allows
// breaking out of the string literal and injecting arbitrary GraphQL fields.
// All repo names and git object expressions must travel strictly in `variables`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectWorkflowFiles } from '../src/collect.mjs';

test('collectWorkflowFiles parameterizes adversarial workflow filenames strictly in variables', async () => {
  const maliciousFile = 'ci") { __typename } markerField: object(expression:"INERT_MARKER.yml';
  const backslashFile = 'build\\path"quote{brace}.yaml';
  const normalFile = 'release.yml';

  const repos = [
    {
      name: 'alpha-app',
      wfTree: {
        entries: [
          { name: maliciousFile, type: 'blob' },
          { name: backslashFile, type: 'blob' },
          { name: normalFile, type: 'blob' },
          { name: 'README.md', type: 'blob' },
        ],
      },
    },
  ];

  const seen = [];
  const query = async (doc, variables) => {
    seen.push({ doc, variables });
    return {
      data: {
        r0: {
          f0: { text: 'on: push\njobs: {}\n', byteSize: 18 },
          f1: { text: 'on: workflow_dispatch\njobs: {}\n', byteSize: 30 },
          f2: { text: 'on: release\njobs: {}\n', byteSize: 21 },
        },
      },
    };
  };

  const out = await collectWorkflowFiles('acme-org', repos, { query, batchSize: 6 });

  assert.equal(seen.length, 1);
  const [{ doc, variables }] = seen;

  // The GraphQL query document itself must contain zero user/tree literals.
  assert.doesNotMatch(doc, /INERT_MARKER/);
  assert.doesNotMatch(doc, /markerField/);
  assert.doesNotMatch(doc, /__typename/);
  assert.doesNotMatch(doc, /alpha-app/);
  assert.doesNotMatch(doc, /release\.yml/);
  assert.doesNotMatch(doc, /"/, 'query document must not interpolate quoted strings');

  // Typed variable declarations and references must be used.
  assert.match(doc, /\$owner:String!/);
  assert.match(doc, /\$r0:String!/);
  assert.match(doc, /\$e0_0:String!/);
  assert.match(doc, /\$e0_1:String!/);
  assert.match(doc, /\$e0_2:String!/);
  assert.match(doc, /repository\(owner:\$owner, name:\$r0\)/);
  assert.match(doc, /f0: object\(expression:\$e0_0\)/);

  // Every adversarial filename and repo name travels untouched in `variables`.
  assert.deepEqual(variables, {
    owner: 'acme-org',
    r0: 'alpha-app',
    e0_0: `HEAD:.github/workflows/${maliciousFile}`,
    e0_1: `HEAD:.github/workflows/${backslashFile}`,
    e0_2: `HEAD:.github/workflows/${normalFile}`,
  });

  // Output preserves exact workflow file names and contents.
  const files = out.get('alpha-app');
  assert.equal(files.length, 3);
  assert.deepEqual(files.map(f => f.name), [maliciousFile, backslashFile, normalFile]);
  assert.equal(files[0].path, `.github/workflows/${maliciousFile}`);
  assert.equal(files[0].byteSize, 18);
});

test('collectWorkflowFiles parallelizes batches deterministically and propagates errors', async () => {
  const repos = Array.from({ length: 7 }, (_, i) => ({
    name: `sample-repo-${i}`,
    wfTree: { entries: [{ name: 'ci.yml', type: 'blob' }] },
  }));

  let inFlight = 0;
  let peak = 0;
  const query = async (_doc, vars) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    // Reverse latency so later batches finish before earlier batches.
    const delay = vars.r0 === 'sample-repo-0' ? 30 : 5;
    await new Promise(r => setTimeout(r, delay));
    inFlight--;
    const data = {};
    for (const [k, v] of Object.entries(vars)) {
      if (/^r\d+$/.test(k)) {
        data[k] = { f0: { text: `name: ${v}\non: push\n`, byteSize: 20 } };
      }
    }
    return { data };
  };

  const out = await collectWorkflowFiles('acme-org', repos, { query, batchSize: 3, concurrency: 3 });
  assert.ok(peak >= 2, `expected concurrent batches, saw peak=${peak}`);
  assert.deepEqual([...out.keys()], repos.map(r => r.name));

  // A failing batch must reject rather than returning partial results silently.
  const boom = new Error('HTTP 502: Bad Gateway');
  await assert.rejects(
    collectWorkflowFiles('acme-org', repos, {
      batchSize: 3,
      query: async (_doc, vars) => {
        if (vars.r0 === 'sample-repo-3') throw boom;
        return { data: {} };
      },
    }),
    e => e === boom,
  );
});
