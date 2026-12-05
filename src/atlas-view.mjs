#!/usr/bin/env node
// Fleet-wide Atlas rollout, read from the latest snapshot. Powers `hk atlas`
// and the MCP `hk_atlas` tool (both wired by the orchestrator, not here).
//
// rules/atlas-map.md asks three questions of the fleet: which repositories keep
// a committed Atlas map, which carry a map an older engine made, and which
// doors a 1.24.0+ map flags (D1/D2). This module answers them as plain data and
// renders that data as a string -- it never prints, never writes, and runs only
// SELECTs, so a report is a pure function of one snapshot.
//
// The engine comparison is the one trap worth stating once: compareSemver sorts
// NEWEST FIRST (see load.mjs), so compareSemver(parseSemver(a), parseSemver(b))
// > 0 means a is OLDER than b. "Behind the target" is exactly that.
import { parseSemver, compareSemver } from './load.mjs';
import { doorFindingRows } from './analyze.mjs';
import { userError } from './errors.mjs';

// An engine string with no recorded version is shown under this label rather
// than dropped: a readable map made before Atlas 1.23.0 records no engine, and
// "we have a map but do not know what made it" is a real, countable state.
const UNRECORDED = 'unrecorded';

/**
 * The target engine version for a snapshot. Pure over the DB (one SELECT).
 *
 * `override` wins when given, and must parse as semver -- a caller that typed
 * `--target vNope` is a usage error, not a silent fall-through. With no override
 * it is the fleet version this snapshot was measured against (atlas_fleet),
 * which load.mjs writes from the collector's reading; null when that row is
 * absent (a snapshot before the atlas pass) or holds no version.
 */
export function fleetTarget(db, sid, override) {
  if (override != null && override !== '') {
    if (!parseSemver(override)) {
      throw userError('USAGE', `not a version: ${override}`, 'pass a semver like 1.24.0 to --target');
    }
    return parseSemver(override).version;
  }
  const row = db.prepare('SELECT version FROM atlas_fleet WHERE snapshot_id = ?').get(sid);
  return row?.version ?? null;
}

// The population every view shares: active (non-archived) repositories that are
// not org meta-repos. metaRepos is a fact about the org (config.mjs for the
// real caller; tests pass it), so it is never hard-coded here. includeMeta
// keeps them in, which the summary offers so the fleet can be seen whole.
function activeFilter(opts) {
  const metaRepos = opts.metaRepos ?? [];
  const includeMeta = opts.includeMeta === true;
  const names = includeMeta ? [] : metaRepos;
  // `r.is_archived = 0` and NOT `<> 1`: a NULL is_archived is not a known
  // archive, but no snapshot writes one, so the stricter form is honest.
  const clause = `r.is_archived = 0`
    + (names.length ? ` AND r.name NOT IN (${names.map(() => '?').join(',')})` : '');
  return { clause, params: names };
}

/**
 * The fleet rollout at a glance. JSON-serializable.
 *
 * active  = non-archived, non-meta repositories.
 * mapped  = those with a committed map on the default branch (has_atlas_map=1).
 * missing = those known to have none (has_atlas_map=0).
 * notCollected = those the snapshot never looked at (has_atlas_map IS NULL) --
 *   kept apart from `missing` because a snapshot before collector 1.3.0 reads
 *   as "unknown", never as "no map".
 * byEngine groups the mapped repositories by the engine their map records,
 *   newest engine first, with the unrecorded ones last.
 */
export function atlasSummary(db, sid, opts = {}) {
  const snap = db.prepare('SELECT org, taken_at FROM snapshot WHERE id = ?').get(sid);
  const { clause, params } = activeFilter(opts);

  const counts = db.prepare(`SELECT
      COUNT(*) active,
      SUM(CASE WHEN r.has_atlas_map = 1 THEN 1 ELSE 0 END) mapped,
      SUM(CASE WHEN r.has_atlas_map = 0 THEN 1 ELSE 0 END) missing,
      SUM(CASE WHEN r.has_atlas_map IS NULL THEN 1 ELSE 0 END) notCollected
    FROM repo r WHERE r.snapshot_id = ? AND ${clause}`).get(sid, ...params);

  // The engine of each mapped repo's map. A repo counted as mapped always has
  // an atlas_map row (the loader writes one whenever it saw the blob); engine
  // NULL means unrecorded. GROUP BY in SQL would fold NULLs together already,
  // but the ordering is a semver sort, which SQL cannot do, so group here.
  const engineRows = db.prepare(`SELECT m.engine engine, COUNT(*) repos
    FROM atlas_map m JOIN repo r ON r.snapshot_id = m.snapshot_id AND r.name = m.repo
    WHERE m.snapshot_id = ? AND r.has_atlas_map = 1 AND ${clause}
    GROUP BY m.engine`).all(sid, ...params);
  const byEngine = engineRows
    .map(e => ({ engine: e.engine ?? UNRECORDED, repos: e.repos }))
    .sort(engineSort(e => e.engine));

  const fleetVersion = db.prepare('SELECT version FROM atlas_fleet WHERE snapshot_id = ?').get(sid)?.version ?? null;

  return {
    sid, org: snap?.org ?? null, takenAt: snap?.taken_at ?? null,
    fleetVersion, target: fleetTarget(db, sid, opts.target),
    active: counts.active ?? 0, mapped: counts.mapped ?? 0,
    missing: counts.missing ?? 0, notCollected: counts.notCollected ?? 0,
    byEngine,
  };
}

// Newest-engine-first comparator over a key extractor, unrecorded/unparseable
// last. Shared by byEngine and the behind-rows so one definition of "newer"
// serves both.
function engineSort(key) {
  return (a, b) => {
    const va = parseSemver(key(a)), vb = parseSemver(key(b));
    if (va && vb) return compareSemver(va, vb);   // newest first
    if (va) return -1;
    if (vb) return 1;
    return String(key(a)).localeCompare(String(key(b)));
  };
}

/**
 * The active, non-meta repositories that run workflows but keep no committed
 * map (has_atlas_map=0): the ATLAS_MAP_MISSING population, as a worklist.
 * Ordered by repo name so two sweeps read the same.
 */
export function atlasMissing(db, sid, opts = {}) {
  const { clause, params } = activeFilter(opts);
  return db.prepare(`SELECT
      r.name repo, r.primary_language, r.is_private, r.pushed_at,
      r.days_since_push, r.workflow_count workflows
    FROM repo r
    WHERE r.snapshot_id = ? AND r.has_atlas_map = 0 AND ${clause}
    ORDER BY r.name`).all(sid, ...params);
}

/**
 * Mapped repositories whose recorded engine is OLDER than the target.
 *
 * Skipped, never counted as behind:
 *   - a map with `error` set: present but unread, so nothing is known about it;
 *   - a map whose engine is NULL or not semver: not comparable to the target.
 * With no target to measure against (no fleet row, no override) the answer is
 * empty -- there is nothing to be behind. An explicit, unparseable --target is
 * a usage error, raised by fleetTarget before we get here.
 *
 * Rows are sorted oldest engine first (then repo), because the oldest is the
 * one a pin-bump wave reaches first.
 */
export function atlasBehind(db, sid, opts = {}) {
  const target = fleetTarget(db, sid, opts.target);
  const tv = target ? parseSemver(target) : null;
  if (!tv) return { target: target ?? null, rows: [] };

  const { clause, params } = activeFilter(opts);
  const maps = db.prepare(`SELECT m.repo, m.engine, m.error, r.primary_language
    FROM atlas_map m JOIN repo r ON r.snapshot_id = m.snapshot_id AND r.name = m.repo
    WHERE m.snapshot_id = ? AND r.has_atlas_map = 1 AND ${clause}`).all(sid, ...params);

  const rows = [];
  for (const m of maps) {
    if (m.error) continue;                                   // present, unread
    const ev = parseSemver(m.engine);
    if (!ev) continue;                                       // null / not semver
    if (compareSemver(ev, tv) > 0) {                         // engine older than target
      rows.push({ repo: m.repo, engine: m.engine, target: tv.version, primary_language: m.primary_language });
    }
  }
  // Oldest engine first: compareSemver sorts newest first, so negate it.
  rows.sort((a, b) => -compareSemver(parseSemver(a.engine), parseSemver(b.engine)) || a.repo.localeCompare(b.repo));
  return { target: tv.version, rows };
}

/**
 * The door findings of the fleet, aggregated. Delegates the measured-population
 * decision and the per-finding sentence to analyze.doorFindingRows, so the
 * report and this view can never disagree about which maps are measured (only
 * a map made by Atlas 1.24.0 or later records door checks) or what a D1/D2
 * finding says. byRule and byRepo are roll-ups of the returned rows, which the
 * mission wants surfaced grouped by rule code and by repository.
 */
export function atlasDoors(db, sid, opts = {}) {
  const { clause, params } = activeFilter(opts);
  const maps = db.prepare(`SELECT m.repo, m.engine, m.error
    FROM atlas_map m JOIN repo r ON r.snapshot_id = m.snapshot_id AND r.name = m.repo
    WHERE m.snapshot_id = ? AND ${clause}`).all(sid, ...params);
  const doors = db.prepare(`SELECT d.repo, d.file, d.findings, d.unresolved_checks
    FROM atlas_door d JOIN repo r ON r.snapshot_id = d.snapshot_id AND r.name = d.repo
    WHERE d.snapshot_id = ? AND ${clause}`).all(sid, ...params);

  const { measured, mapped, rows, unresolved } = doorFindingRows(maps, doors);

  const ruleMap = new Map();     // rule -> { count, repos:Set }
  const repoMap = new Map();     // repo -> count
  for (const row of rows) {
    if (!ruleMap.has(row.rule)) ruleMap.set(row.rule, { count: 0, repos: new Set() });
    const r = ruleMap.get(row.rule);
    r.count += 1; r.repos.add(row.repo);
    repoMap.set(row.repo, (repoMap.get(row.repo) ?? 0) + 1);
  }
  const byRule = [...ruleMap].map(([rule, v]) => ({ rule, count: v.count, repos: v.repos.size }))
    .sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule));
  const byRepo = [...repoMap].map(([repo, count]) => ({ repo, count }))
    .sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));

  return { measured, mapped, rows, unresolved, byRule, byRepo };
}

/**
 * Dispatcher: always the summary, plus whichever sections the flags ask for.
 * `mode` names the sections requested ('summary' when none), so the formatter
 * and the caller can tell a bare summary from a full report. JSON-serializable.
 */
export function atlasView(db, sid, opts = {}) {
  const out = { mode: 'summary', summary: atlasSummary(db, sid, opts) };
  const parts = [];
  if (opts.missing) { out.missing = atlasMissing(db, sid, opts); parts.push('missing'); }
  if (opts.behind) { out.behind = atlasBehind(db, sid, opts); parts.push('behind'); }
  if (opts.doors) { out.doors = atlasDoors(db, sid, opts); parts.push('doors'); }
  if (parts.length) out.mode = parts.join('+');
  return out;
}

// ---- rendering --------------------------------------------------------------
// Strings only, in the pipe-table aesthetic of mcp.asTable / cli.table. Bounded:
// a section shows at most ROW_CAP rows and says how many it dropped.
const ROW_CAP = 50;

function pipeTable(rows, cap = ROW_CAP) {
  if (!rows.length) return '(none)';
  const cols = Object.keys(rows[0]);
  const shown = rows.slice(0, cap);
  const out = [
    cols.join(' | '),
    cols.map(() => '---').join(' | '),
    ...shown.map(r => cols.map(c => String(r[c] ?? '').replace(/\n/g, ' ')).join(' | ')),
  ];
  if (rows.length > shown.length) out.push(`... ${rows.length - shown.length} more`);
  return out.join('\n');
}

/**
 * Render an atlasView payload as text, or as JSON when opts.json is set. Pure.
 * The JSON branch is exactly the data, so a caller can parse it back; the text
 * branch leads with the fleet target and the mapped-vs-active headline, then
 * each requested section under its own heading.
 */
export function formatAtlas(data, opts = {}) {
  if (opts.json) return JSON.stringify(data, null, 2);
  const s = data.summary;
  const out = [];
  out.push(`Atlas rollout — snapshot ${s.sid}${s.org ? ` (${s.org})` : ''}${s.takenAt ? ` @ ${s.takenAt}` : ''}`);
  out.push(`fleet target engine: ${s.target ?? '(none recorded)'}`
    + (s.fleetVersion && s.fleetVersion !== s.target ? ` (atlas_fleet: ${s.fleetVersion})` : ''));
  out.push(`mapped ${s.mapped} of ${s.active} active`
    + `  (missing ${s.missing}, not collected ${s.notCollected})`);
  if (s.byEngine.length) {
    out.push('');
    out.push('By map engine:');
    out.push(pipeTable(s.byEngine));
  }

  if (data.missing) {
    out.push('');
    out.push(`## Missing a committed map (${data.missing.length})`);
    out.push(pipeTable(data.missing));
  }
  if (data.behind) {
    out.push('');
    out.push(`## Map engine behind ${data.behind.target ?? '(no target)'} (${data.behind.rows.length})`);
    out.push(pipeTable(data.behind.rows));
  }
  if (data.doors) {
    const d = data.doors;
    out.push('');
    out.push(`## Door findings — ${d.rows.length} across ${d.measured} measured map(s) of ${d.mapped} readable`);
    out.push('By rule:');
    out.push(pipeTable(d.byRule));
    out.push('');
    out.push('By repo:');
    out.push(pipeTable(d.byRepo));
    if (d.rows.length) {
      out.push('');
      out.push('Findings:');
      out.push(pipeTable(d.rows));
    }
    if (d.unresolved.length) {
      out.push('');
      out.push('Unresolved checks:');
      out.push(pipeTable(d.unresolved));
    }
  }
  return out.join('\n');
}

/** Everything in one call: build the view, render it. */
export function runAtlas(db, sid, opts = {}) {
  return formatAtlas(atlasView(db, sid, opts), opts);
}
