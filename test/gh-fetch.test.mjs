// Native Node fetch transport tests against a real local node:http server.
//
// Exercises token resolution, zero child-process spawning, shared concurrency
// limiting + slot release on throw, GraphQL POST + _softErrors, RFC 5988 Link
// pagination + origin safety, 502/503/504 retries, primary vs secondary
// RateLimitError handling, and non-2xx restStatus/restWithStatus semantics.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RateLimitError,
  looksTransient,
  resolveGh,
  budget,
  preflight,
  graphql,
  rest,
  restPaged,
  restStatus,
  restWithStatus,
  whoami,
  resetTransportForTest,
} from '../src/gh.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_TOKEN = 'inert-test-token-value';

let server;
let baseUrl;
let handler = (_req, res) => { res.writeHead(404).end('{}'); };
const savedEnv = {};
const ENV_KEYS = ['HK_GITHUB_API_URL', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_PATH', 'HK_GH_CONCURRENCY', 'HK_GH_BACKOFF_MS'];

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

before(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  server = http.createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetTransportForTest();
});

beforeEach(() => {
  resetTransportForTest();
  process.env.HK_GITHUB_API_URL = baseUrl;
  process.env.GH_TOKEN = TEST_TOKEN;
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_HOST;
  delete process.env.GH_PATH;
  delete process.env.HK_GH_CONCURRENCY;
  process.env.HK_GH_BACKOFF_MS = '5';
});

test('src/gh.mjs removes temp-file and synchronous child-process APIs completely', () => {
  const src = readFileSync(join(ROOT, 'src', 'gh.mjs'), 'utf8');
  assert.doesNotMatch(src, /\bmkdtempSync\b/);
  assert.doesNotMatch(src, /\bwriteFileSync\b/);
  assert.doesNotMatch(src, /\bexecFileSync\b/);
});

test('token resolves from GH_TOKEN / GITHUB_TOKEN with 0 child spawns and never leaks in errors', async () => {
  const authHeaders = [];
  handler = (req, res) => {
    authHeaders.push(req.headers.authorization);
    if (req.url === '/user') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ login: 'octo-tester' }));
      return;
    }
    if (req.url === '/repos/acme-org/alpha-app/boom') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }
    res.writeHead(404).end('{}');
  };

  // Point GH_PATH at a nonexistent binary: if any subprocess were spawned it would fail.
  process.env.GH_PATH = join(ROOT, '__nonexistent_gh_binary__');
  assert.equal(await resolveGh(), process.env.GH_PATH);
  assert.equal(await whoami(), 'octo-tester');
  assert.equal(authHeaders[0], `Bearer ${TEST_TOKEN}`);

  // Errors must never include the token string.
  let caught = null;
  try {
    await rest('/repos/acme-org/alpha-app/boom');
  } catch (e) {
    caught = e;
  }
  assert.ok(caught);
  assert.doesNotMatch(String(caught.message), new RegExp(TEST_TOKEN));

  // GITHUB_TOKEN fallback when GH_TOKEN is unset.
  resetTransportForTest();
  delete process.env.GH_TOKEN;
  process.env.GITHUB_TOKEN = 'inert-fallback-token';
  assert.equal(await whoami(), 'octo-tester');
  assert.equal(authHeaders.at(-1), 'Bearer inert-fallback-token');
});

test('HK_GH_CONCURRENCY caps in-flight requests and releases slots on throw', async () => {
  process.env.HK_GH_CONCURRENCY = '2';
  let active = 0;
  let peak = 0;
  handler = (req, res) => {
    active++;
    peak = Math.max(peak, active);
    setTimeout(() => {
      active--;
      if (req.url.startsWith('/fail/')) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Server error' }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      }
    }, 20);
  };

  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => rest(`repos/acme-org/item-${i}`)));
  assert.equal(results.length, 8);
  assert.equal(peak, 2, `expected concurrency capped at 2, observed peak=${peak}`);

  // Failing requests must release their slots in `finally` so subsequent calls proceed.
  const settled = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => rest(`fail/${i}`)));
  assert.ok(settled.every(s => s.status === 'rejected'));

  const afterFail = await Promise.all(Array.from({ length: 4 }, (_, i) => rest(`repos/acme-org/after-${i}`)));
  assert.equal(afterFail.length, 4);
  assert.ok(afterFail.every(r => r.ok === true));
});

test('graphql() POSTs JSON in memory, preserves _softErrors on partial data, and throws on fatal errors', async () => {
  const received = [];
  handler = async (req, res) => {
    const raw = await readBody(req);
    const parsed = JSON.parse(raw);
    received.push({ method: req.method, url: req.url, contentType: req.headers['content-type'], parsed });
    if (parsed.variables?.mode === 'partial') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: { repository: { name: 'alpha-app' } },
        errors: [{ message: 'Field denied' }],
      }));
      return;
    }
    if (parsed.variables?.mode === 'fatal') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ errors: [{ message: 'Syntax error' }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { ok: true } }));
  };

  const ok = await graphql('query($mode:String){ viewer { login } }', { mode: 'ok' });
  assert.deepEqual(ok, { data: { ok: true } });
  assert.equal(received[0].method, 'POST');
  assert.equal(received[0].url, '/graphql');
  assert.match(received[0].contentType, /application\/json/);

  const partial = await graphql('query($mode:String){ repository { name } }', { mode: 'partial' });
  assert.equal(partial.data.repository.name, 'alpha-app');
  assert.equal(partial._softErrors, 'Field denied');

  await assert.rejects(
    graphql('query($mode:String){ bad }', { mode: 'fatal' }),
    /GraphQL: Syntax error/,
  );
});

test('restPaged() follows RFC 5988 Link headers, merges arrays, and rejects cross-origin links', async () => {
  handler = (req, res) => {
    if (req.url === '/orgs/acme-org/items?per_page=2') {
      res.writeHead(200, {
        'content-type': 'application/json',
        link: `<${baseUrl}/orgs/acme-org/items?per_page=2&page=2>; rel="next", <${baseUrl}/orgs/acme-org/items?per_page=2&page=3>; rel="last"`,
      });
      res.end(JSON.stringify([{ id: 1 }, { id: 2 }]));
      return;
    }
    if (req.url === '/orgs/acme-org/items?per_page=2&page=2') {
      res.writeHead(200, {
        'content-type': 'application/json',
        link: `<${baseUrl}/orgs/acme-org/items?per_page=2&page=3>; rel="next"`,
      });
      res.end(JSON.stringify([{ id: 3 }, { id: 4 }]));
      return;
    }
    if (req.url === '/orgs/acme-org/items?per_page=2&page=3') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: 5 }]));
      return;
    }
    if (req.url === '/orgs/acme-org/evil-link') {
      res.writeHead(200, {
        'content-type': 'application/json',
        link: '<https://evil.example.invalid/steal-token>; rel="next"',
      });
      res.end(JSON.stringify([{ id: 1 }]));
      return;
    }
    res.writeHead(404).end('{}');
  };

  // Leading-slash path normalized identically to relative path.
  const all = await restPaged('/orgs/acme-org/items?per_page=2');
  assert.deepEqual(all.map(x => x.id), [1, 2, 3, 4, 5]);

  await assert.rejects(
    restPaged('orgs/acme-org/evil-link'),
    /Refusing cross-origin pagination link/,
  );
});

test('transient 502/503/504 responses are retried and exhausted 504 throws transient error', async () => {
  let flakyCount = 0;
  let deadCount = 0;
  handler = (req, res) => {
    if (req.url === '/repos/acme-org/flaky') {
      flakyCount++;
      if (flakyCount === 1) { res.writeHead(502).end('Bad Gateway'); return; }
      if (flakyCount === 2) { res.writeHead(503).end('Service Unavailable'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ recovered: true }));
      return;
    }
    if (req.url === '/repos/acme-org/dead') {
      deadCount++;
      res.writeHead(504).end('Gateway Timeout');
      return;
    }
    res.writeHead(404).end('{}');
  };

  const res = await rest('repos/acme-org/flaky');
  assert.deepEqual(res, { recovered: true });
  assert.equal(flakyCount, 3);

  let err = null;
  try {
    await rest('repos/acme-org/dead');
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.equal(deadCount, 5, 'initial attempt + 4 retries');
  assert.equal(looksTransient(err.message), true);
});

test('primary vs secondary RateLimitError and non-2xx restStatus/restWithStatus semantics', async () => {
  const futureReset = Math.floor(Date.now() / 1000) + 1800;
  let primaryCalls = 0;
  let secondaryCalls = 0;

  handler = (req, res) => {
    if (req.url === '/repos/acme-org/primary') {
      primaryCalls++;
      res.writeHead(403, {
        'content-type': 'application/json',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-reset': String(futureReset),
      });
      res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      return;
    }
    if (req.url === '/repos/acme-org/secondary') {
      secondaryCalls++;
      res.writeHead(429, {
        'content-type': 'application/json',
        'x-ratelimit-remaining': '4990',
        'retry-after': '0',
      });
      res.end(JSON.stringify({ message: 'You have exceeded a secondary rate limit' }));
      return;
    }
    if (req.url === '/repos/acme-org/pages-on') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ build_type: 'workflow', source: { branch: 'main' } }));
      return;
    }
    if (req.url === '/repos/acme-org/pages-off') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not Found' }));
      return;
    }
    if (req.url === '/repos/acme-org/vuln-on') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/repos/acme-org/forbidden') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Forbidden' }));
      return;
    }
    res.writeHead(404).end('{}');
  };

  // Primary rate limit throws immediately with 0 retries.
  await assert.rejects(
    rest('repos/acme-org/primary'),
    e => e instanceof RateLimitError && e.kind === 'primary' && e.isRateLimit === true && e.waitMs > 0,
  );
  assert.equal(primaryCalls, 1);

  // Secondary rate limit retries and throws RateLimitError('secondary') on exhaustion.
  await assert.rejects(
    rest('repos/acme-org/secondary'),
    e => e instanceof RateLimitError && e.kind === 'secondary' && e.isRateLimit === true,
  );
  assert.equal(secondaryCalls, 5);

  // restStatus and restWithStatus NEVER swallow RateLimitError as null/404.
  await assert.rejects(
    restStatus('repos/acme-org/primary'),
    e => e instanceof RateLimitError && e.kind === 'primary',
  );
  await assert.rejects(
    restWithStatus('repos/acme-org/primary'),
    e => e instanceof RateLimitError && e.kind === 'primary',
  );

  // Ordinary statuses (204, 404, 403 permission denial) return accurately.
  assert.equal(await restStatus('repos/acme-org/vuln-on'), 204);
  assert.equal(await restStatus('repos/acme-org/pages-off'), 404);
  assert.equal(await restStatus('repos/acme-org/forbidden'), 403);
  assert.deepEqual(await restWithStatus('repos/acme-org/pages-on'), {
    status: 200,
    body: { build_type: 'workflow', source: { branch: 'main' } },
  });
  assert.deepEqual(await restWithStatus('repos/acme-org/pages-off'), {
    status: 404,
    body: { message: 'Not Found' },
  });
  assert.deepEqual(await restWithStatus('repos/acme-org/forbidden'), {
    status: 403,
    body: { message: 'Forbidden' },
  });
});

test('budget() and preflight() report quota and secondary canary status accurately', async () => {
  let canaryThrottled = false;
  let coreRemaining = 4500;
  const reset = Math.floor(Date.now() / 1000) + 600;

  handler = (req, res) => {
    if (req.url === '/rate_limit') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        resources: {
          core: { limit: 5000, remaining: coreRemaining, reset },
          graphql: { limit: 5000, remaining: 4800, reset },
        },
      }));
      return;
    }
    if (req.url === '/user') {
      if (canaryThrottled) {
        res.writeHead(403, {
          'content-type': 'application/json',
          'x-ratelimit-remaining': '4500',
        });
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ login: 'octo-tester' }));
      return;
    }
    res.writeHead(404).end('{}');
  };

  const b = await budget();
  assert.equal(b.core.remaining, 4500);
  assert.equal(b.graphql.remaining, 4800);

  const ok = await preflight({ rest: 200, graphql: 200 });
  assert.equal(ok.ok, true);
  assert.equal(ok.limit, null);

  canaryThrottled = true;
  const sec = await preflight({ rest: 200, graphql: 200 });
  assert.equal(sec.ok, false);
  assert.equal(sec.limit, 'secondary');

  canaryThrottled = false;
  coreRemaining = 25;
  const pri = await preflight({ rest: 200, graphql: 200 });
  assert.equal(pri.ok, false);
  assert.equal(pri.limit, 'primary');
});
