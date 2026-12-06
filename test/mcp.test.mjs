// hk-mcp tool annotations: every tool the server advertises over `tools/list`
// exposes all four MCP annotation hints, explicitly and as booleans.
//
// This runs purely in-process. src/mcp.mjs exports the tool table (TOOLS) and
// the exact `tools/list` payload builder (listToolsResult) the server's
// ListTools handler returns, and only opens the database / connects stdio when
// invoked directly (see its invokedDirectly guard). So importing it here needs
// NO database, never calls t.skip(), and never process.exit()s -- which also
// means it adds nothing to the export floor's skip count (EXPECTED_SKIPS).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS, listToolsResult } from '../src/mcp.mjs';

// The four hints the MCP spec defines on a tool's `annotations` block.
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];

// Every warehouse tool hk-mcp is expected to advertise. Listed so a tool
// silently dropped (or renamed) from tools/list fails here, not just in the
// hint coverage below.
const EXPECTED_TOOLS = [
  'hk_summary', 'hk_findings', 'hk_ci', 'hk_repo', 'hk_backlog', 'hk_health',
  'hk_queue', 'hk_atlas', 'hk_cost', 'hk_sql', 'hk_schema',
];

// The exact object the server returns from ListToolsRequestSchema, built
// without a database (the handlers close over the db but tools/list never
// invokes them).
const result = listToolsResult();
const tools = result.tools;

test('tools/list advertises every declared tool, by hk_ name, with no duplicates', () => {
  assert.equal(tools.length, TOOLS.length, 'tools/list exposes every tool in TOOLS');
  const names = tools.map(t => t.name);
  assert.equal(new Set(names).size, names.length, 'tool names are unique (the dispatcher finds by name)');
  for (const n of names) assert.match(n, /^hk_[a-z_]+$/, `${n} is an hk_ tool`);
  for (const n of EXPECTED_TOOLS) assert.ok(names.includes(n), `tools/list includes ${n}`);
});

test('100% of tools expose all four explicit boolean hints -- no exceptions', () => {
  const complete = tools.filter(t =>
    t.annotations
    && typeof t.annotations === 'object'
    && HINTS.every(h => typeof t.annotations[h] === 'boolean'));
  assert.equal(complete.length, tools.length,
    `${complete.length}/${tools.length} tools expose all four boolean hints`);
});

test('each tool declares exactly the four hints, each a real boolean (no typos, no extras)', () => {
  for (const t of tools) {
    assert.ok(t.annotations && typeof t.annotations === 'object',
      `${t.name} has an annotations object`);
    // Exactly the four spec hints -- a misspelled key (readonlyHint) or a stray
    // field would be caught here, where a mere "has the key" check would not.
    assert.deepEqual(Object.keys(t.annotations).slice().sort(), HINTS.slice().sort(),
      `${t.name} declares exactly the four hints`);
    for (const h of HINTS) {
      assert.equal(typeof t.annotations[h], 'boolean',
        `${t.name}.${h} is an explicit boolean`);
    }
  }
});

test('every tool is annotated read-only, non-destructive, idempotent and closed-world', () => {
  // Grounded in the handlers: all of them only run SELECTs against a database
  // opened { readOnly: true }, and none of their helpers (readOnlyQuery,
  // runQueue, runAtlas) write, spawn a process, or touch the network. The hints
  // must say exactly that -- the anti-"Caution" rule.
  for (const t of tools) {
    assert.equal(t.annotations.readOnlyHint, true, `${t.name} is read-only`);
    assert.equal(t.annotations.destructiveHint, false, `${t.name} is non-destructive`);
    assert.equal(t.annotations.idempotentHint, true, `${t.name} is idempotent`);
    assert.equal(t.annotations.openWorldHint, false, `${t.name} is closed-world`);
  }
});

test('the tools/list payload carries name, description, object inputSchema and annotations -- and nothing else', () => {
  for (const t of tools) {
    // No run() or other internal field leaks onto the wire.
    assert.deepEqual(Object.keys(t).slice().sort(),
      ['annotations', 'description', 'inputSchema', 'name'],
      `${t.name} exposes exactly name/description/inputSchema/annotations`);
    assert.equal(typeof t.name, 'string');
    assert.ok(t.name.length > 0, `${t.name} has a name`);
    assert.equal(typeof t.description, 'string');
    assert.ok(t.description.length > 0, `${t.name} has a description`);
    assert.ok(t.inputSchema && t.inputSchema.type === 'object',
      `${t.name} has an object inputSchema`);
  }
});
