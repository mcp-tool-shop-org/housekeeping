#!/usr/bin/env node
// Collect a full operational snapshot of a GitHub org into data/snapshots/<ts>.json
// Raw JSON is the source of truth (diffable, replayable); the SQLite DB is derived.
import { writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync, appendFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { graphql, rest, restPaged, restStatus, restWithStatus, pMap, whoami, looksTransient } from './gh.mjs';
import { resolveOrg } from './config.mjs';
import { exitCodeFor, formatError } from './errors.mjs';
import { info, isDebug } from './log.mjs';
import { readLockfile, advisoriesFromBulk, countBySeverity, lockfilePathsFromTree } from './lockfile.mjs';
import { priceRun, ratesFromUsage, withFallback, runnerClass } from './cost.mjs';
import { pagesDeployJobs, jobEnvironment } from './workflow-risks.mjs';
import { DATA_DIR } from './paths.mjs';

export const COLLECTOR_VERSION = '1.6.0';

/**
 * Validate a git branch name before interpolating it into a GitHub REST API
 * path. Rejects dot segments (`.` / `..`), backslashes, query/fragment
 * delimiters, percent signs, ASCII control characters, and empty/leading/
 * trailing slashes so URL normalization cannot escape the repository path.
 */
export function isSafeBranchRef(branch) {
  if (typeof branch !== 'string' || !branch) return false;
  for (let i = 0; i < branch.length; i++) {
    const code = branch.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (/[\\?#%]/.test(branch)) return false;
  const segments = branch.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}

/**
 * Validate and segment-encode a branch ref for GitHub REST API path segments.
 */
export function encodeSafeBranchPath(branch) {
  if (!isSafeBranchRef(branch)) {
    throw new Error(`unsafe defaultBranch ref: ${String(branch).slice(0, 80)}`);
  }
  return branch.split('/').map(encodeURIComponent).join('/');
}

const REPO_FIELDS = `
  id name description url homepageUrl
  isPrivate isArchived isFork isTemplate isEmpty
  parent { owner { login } }
  createdAt updatedAt pushedAt diskUsage
  stargazerCount forkCount
  watchers { totalCount }
  hasIssuesEnabled hasWikiEnabled hasDiscussionsEnabled
  primaryLanguage { name }
  licenseInfo { spdxId }
  repositoryTopics(first:25) { nodes { topic { name } } }
  languages(first:10, orderBy:{field:SIZE, direction:DESC}) { totalSize edges { size node { name } } }
  openIssues:     issues(states:OPEN)         { totalCount }
  closedIssues:   issues(states:CLOSED)       { totalCount }
  openPRsCount:   pullRequests(states:OPEN)   { totalCount }
  mergedPRsCount: pullRequests(states:MERGED) { totalCount }
  closedPRsCount: pullRequests(states:CLOSED) { totalCount }
  issueList: issues(states:OPEN, first:30, orderBy:{field:CREATED_AT, direction:ASC}) {
    nodes { number title createdAt updatedAt url
            comments { totalCount } author { login }
            labels(first:10) { nodes { name } } }
  }
  prList: pullRequests(states:OPEN, first:50, orderBy:{field:CREATED_AT, direction:ASC}) {
    nodes { number title createdAt updatedAt url isDraft mergeable reviewDecision
            additions deletions changedFiles headRefName baseRefName
            author { login } labels(first:10) { nodes { name } }
            # The head commit's rollup. Required contexts absent HERE but
            # present on the default branch are the paths-gated case: the job
            # exists and runs, just not for this PR's file set.
            commits(last:1) { nodes { commit { statusCheckRollup {
              state
              contexts(first:100) { totalCount nodes {
                __typename
                ... on CheckRun      { name conclusion }
                ... on StatusContext { context state }
              } }
            } } } } }
  }
  releases(first:10, orderBy:{field:CREATED_AT, direction:DESC}) {
    totalCount nodes { tagName name publishedAt isLatest isDraft isPrerelease }
  }
  tags: refs(refPrefix:"refs/tags/", first:30, orderBy:{field:TAG_COMMIT_DATE, direction:DESC}) {
    totalCount
    nodes { name target { __typename ... on Commit { committedDate } ... on Tag { tagger { date } } } }
  }
  # requiredStatusCheckContexts is the list branch protection GATES on; the
  # rollup beneath it is what CI actually REPORTED on that same commit. A
  # context in the first list and in neither rollup is a gate nothing can
  # satisfy: every per-run view still reads green, and every PR is BLOCKED
  # forever. Both sides come from this one query, so the pairing is free.
  defaultBranchRef {
    name
    branchProtectionRule {
      requiresStatusChecks requiresStrictStatusChecks requiredStatusCheckContexts
    }
    target { ... on Commit { oid committedDate statusCheckRollup {
      state
      contexts(first:100) { totalCount nodes {
        __typename
        ... on CheckRun      { name conclusion }
        ... on StatusContext { context state }
      } }
    } } }
  }
  rootTree: object(expression:"HEAD:")                  { ... on Tree { entries { name type } } }
  wfTree:   object(expression:"HEAD:.github/workflows") { ... on Tree { entries { name type } } }
  ghTree:   object(expression:"HEAD:.github")           { ... on Tree { entries { name type } } }
  pkg:      object(expression:"HEAD:package.json")      { ... on Blob { text byteSize isTruncated } }
  # Read, don't just count: pnpm 11 writes pnpm-workspace.yaml into
  # single-package repos to hold settings, so only a packages: key proves a
  # workspace. Sibling fields in the same query -- no extra round trip. Both
  # spellings are fetched because both are in WORKSPACE_MARKERS.
  # (No backticks in here: this fragment is a JS template literal.)
  pnpmWs:    object(expression:"HEAD:pnpm-workspace.yaml") { ... on Blob { text } }
  pnpmWsYml: object(expression:"HEAD:pnpm-workspace.yml")  { ... on Blob { text } }
  # The handbook site's sidebar shape and the Starlight version it is declared
  # against. Both are needed because neither is a defect alone: Starlight 0.39
  # removed the top-level autogenerate key on a labelled group and added the
  # nested items form, so each shape is correct for exactly one side of that
  # boundary and wrong for the other. Sibling fields in the same query.
  # (No backticks in here: this fragment is a JS template literal.)
  siteAstroCfg: object(expression:"HEAD:site/astro.config.mjs") { ... on Blob { text byteSize isTruncated } }
  sitePkg:      object(expression:"HEAD:site/package.json")     { ... on Blob { text } }
  # The committed Atlas map, by id only: maps run to megabytes, so its content
  # is fetched in the atlas pass and only when this id is not already cached.
  # null here means no such file on the default branch.
  atlasMap: object(expression:"HEAD:atlas/structure.json") { ... on Blob { oid byteSize } }
`;

const PAGE_QUERY = `
query($owner:String!, $n:Int!, $cursor:String) {
  rateLimit { remaining cost resetAt }
  organization(login:$owner) {
    repositories(first:$n, after:$cursor, orderBy:{field:NAME, direction:ASC}, ownerAffiliations:OWNER) {
      pageInfo { hasNextPage endCursor }
      totalCount
      nodes { ${REPO_FIELDS} }
    }
  }
}`;

const log = (...a) => info('[collect]', ...a);

export function safeJson(t) {
  try { return t ? JSON.parse(t) : null; } catch { return null; }
}

// Fields that differ on every sweep no matter what the org did. They are
// excluded from the content fingerprint ONLY -- the snapshot itself always
// carries them. `collector_version` and `gh_login` are deliberately NOT here:
// a different collector, or a different token's visibility, produces a
// genuinely different observation even when the bytes look similar.
const VOLATILE_FIELDS = new Set(['taken_at', 'duration_ms', 'rate_limit_remaining']);

/**
 * Serialise with object keys sorted recursively, arrays left in order.
 *
 * Needed because key order in the snapshot is not stable across sweeps. The
 * lockfile pass builds its result as an object keyed by repo and fills it from
 * `pMap` at concurrency 6, so keys land in COMPLETION order -- two sweeps that
 * observed exactly the same org can serialise the same data in a different
 * order. Hashing raw `JSON.stringify` output would then report every sweep as
 * changed and the dedupe guard would never fire. Array order is left alone: it
 * is meaningful everywhere it appears here, and reordering would hide real
 * drift.
 *
 * `undefined` is handled the way JSON.stringify does -- dropped from objects,
 * rendered as null in arrays -- so the fingerprint matches what gets written.
 */
export function canonicalJson(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    return '[' + value.map(v => canonicalJson(v) ?? 'null').join(',') + ']';
  }
  const parts = [];
  for (const k of Object.keys(value).sort()) {
    const v = canonicalJson(value[k]);
    if (v !== undefined) parts.push(JSON.stringify(k) + ':' + v);
  }
  return '{' + parts.join(',') + '}';
}

/** Content identity of a snapshot: everything the sweep observed, nothing about when. */
export function snapshotFingerprint(snapshot) {
  const stable = {};
  for (const [k, v] of Object.entries(snapshot ?? {})) {
    if (!VOLATILE_FIELDS.has(k)) stable[k] = v;
  }
  return createHash('sha256').update(canonicalJson(stable) ?? 'null').digest('hex');
}

/** Newest snapshot already on disk, or null. Filenames are ISO-derived, so they sort. */
function latestSnapshotOnDisk(dir) {
  try {
    const files = readdirSync(dir).filter(f => f.endsWith('.json')).sort();
    return files.length ? join(dir, files.at(-1)) : null;
  } catch { return null; }
}

/** Read the latest written content_hash matching `expectedFile` from sweeps.jsonl, or null. */
export function lastWrittenSweepHash(sweepLogPath, expectedFile) {
  if (!expectedFile || !existsSync(sweepLogPath)) return null;
  try {
    const lines = readFileSync(sweepLogPath, 'utf8').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.result === 'written' && entry.file === expectedFile && typeof entry.content_hash === 'string' && entry.content_hash.length > 0) {
        return entry.content_hash;
      }
      // Once we pass any written entry for a different file, stop searching older history.
      if (entry?.result === 'written' && entry.file && entry.file !== expectedFile) {
        return null;
      }
    }
  } catch { /* unreadable log falls back to reading snapshot file */ }
  return null;
}

// Every sweep appends one line here whether or not it produced a snapshot. This
// is what keeps the append-only rule honest while skipping a duplicate write:
// the 9 MB payload is dropped, the fact that we looked is not.
const SWEEP_LOG = join(DATA_DIR, 'sweeps.jsonl');

function recordSweep(entry) {
  try { appendFileSync(SWEEP_LOG, JSON.stringify(entry) + '\n'); }
  catch (e) { log(`WARNING could not append to sweeps.jsonl: ${e.message}`); }
}

// A failing gh call's message opens with the command line ("Command failed:
// ...gh.exe api graphql --input <temp file>") and says why only on its last
// line ("gh: HTTP 502"). Keep the line that says why.
export function failureReason(e) {
  const lines = String(e?.message ?? e ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const why = /^Command failed:/.test(lines[0] ?? '') && lines.length > 1 ? lines.at(-1) : lines[0];
  return (why ?? 'unknown error').slice(0, 300);
}

/**
 * Run a sweep so that dying is recorded too. Three sweeps on 2026-09-30 threw
 * before a snapshot existed and left no line at all, which broke "every sweep
 * appends one line" exactly when the log mattered: a sweep that failed is the
 * one you most want to know was attempted. The error is rethrown untouched --
 * recording a failure must never turn it into a success.
 */
export async function recordingFailure(ctx, fn, record = recordSweep) {
  try {
    return await fn();
  } catch (e) {
    record({
      at: ctx.takenAt, result: 'failed', stage: ctx.stage, error: failureReason(e),
      duration_ms: Date.now() - ctx.started, collector_version: COLLECTOR_VERSION,
      ...(ctx.login ? { gh_login: ctx.login } : {}),
    });
    throw e;
  }
}

/** Pass 1 - every repo's metadata, open issues, open PRs, releases, trees, package.json. */
async function collectRepos(org, pageSize = 8) {
  const repos = [];
  let cursor = null, page = 0, total = null, rl;
  // for(;;), not do/while: `continue` in a do/while re-tests `cursor`, which is
  // null on page 1, so a retry of the first page would end the sweep empty.
  for (;;) {
    // A page that keeps timing out server-side is too heavy, not unlucky: the
    // transport has already retried it. Halve and re-ask from the same cursor,
    // so no repo is skipped. Only the first page's size is fixed by the caller.
    let body;
    try {
      body = await graphql(PAGE_QUERY, { owner: org, n: pageSize, cursor });
    } catch (e) {
      if (!looksTransient(e.message) || pageSize === 1) throw e;
      pageSize = Math.max(1, pageSize >> 1);
      log(`  page timed out; retrying at ${pageSize} repos/page`);
      continue;
    }
    const conn = body.data?.organization?.repositories;
    if (!conn) throw new Error(`no repositories visible for org ${org}`);
    rl = body.data.rateLimit;
    if (total === null) total = conn.totalCount;
    repos.push(...conn.nodes.filter(Boolean));
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    log(`page ${++page}: ${repos.length}/${total} repos (rateLimit ${rl.remaining} left)`);
    if (body._softErrors) log('  soft errors:', body._softErrors);
    if (!cursor) break;
  }
  return { repos, total, rateLimit: rl };
}

/** Pass 2 - raw YAML for every workflow file, batched via aliased GraphQL (no per-file REST). */
export async function collectWorkflowFiles(org, repos, opts = {}) {
  const { batchSize = 6, query = graphql, concurrency = 4 } =
    typeof opts === 'number' ? { batchSize: opts } : opts;
  const targets = repos
    .map(r => ({
      name: r.name,
      files: (r.wfTree?.entries ?? [])
        .filter(e => e.type === 'blob' && /\.ya?ml$/i.test(e.name))
        .map(e => e.name),
    }))
    .filter(t => t.files.length);

  const batches = [];
  for (let i = 0; i < targets.length; i += batchSize) {
    batches.push(targets.slice(i, i + batchSize));
  }

  let firstErr = null;
  let completedRepos = 0;
  const results = await pMap(batches, async batch => {
    const varDecls = ['$owner:String!'];
    const variables = { owner: org };
    const parts = batch.map((t, ri) => {
      const rVar = `r${ri}`;
      varDecls.push(`$${rVar}:String!`);
      variables[rVar] = t.name;
      const files = t.files.slice(0, 12).map((f, fi) => {
        const eVar = `e${ri}_${fi}`;
        varDecls.push(`$${eVar}:String!`);
        variables[eVar] = `HEAD:.github/workflows/${f}`;
        return `f${fi}: object(expression:$${eVar}) { ... on Blob { text byteSize } }`;
      }).join('\n      ');
      return `r${ri}: repository(owner:$owner, name:$${rVar}) {\n      ${files}\n    }`;
    });
    try {
      const body = await query(`query(${varDecls.join(', ')}){\n  ${parts.join('\n  ')}\n}`, variables);
      completedRepos += batch.length;
      log(`workflow files: ${completedRepos}/${targets.length} repos`);
      return batch.map((t, ri) => {
        const node = body.data?.[`r${ri}`];
        if (!node) return [t.name, null];
        const files = t.files.slice(0, 12).map((f, fi) => ({
          path: `.github/workflows/${f}`,
          name: f,
          text: node[`f${fi}`]?.text ?? null,
          byteSize: node[`f${fi}`]?.byteSize ?? 0,
        })).filter(f => f.text);
        return [t.name, files];
      });
    } catch (e) {
      if (!firstErr) firstErr = e;
      throw e;
    }
  }, concurrency);

  if (firstErr) throw firstErr;
  const out = new Map();
  for (const res of results) {
    if (!res.ok) throw new Error(res.error);
    for (const [name, files] of res.value) {
      if (files !== null) out.set(name, files);
    }
  }
  return out;
}

const shape = (repo, w) => ({
  repo,
  workflow_name: w.name,
  path: w.path,
  run_id: w.id,
  run_number: w.run_number,
  event: w.event,
  status: w.status,
  conclusion: w.conclusion,
  branch: w.head_branch,
  created_at: w.created_at,
  updated_at: w.updated_at,
  url: w.html_url,
});

/**
 * The 30-run window is the N most recent runs across ALL of a repo's workflows,
 * so a workflow that broke and was then abandoned falls out of it entirely and
 * its redness becomes invisible. A repo was reported CI-clean while two of its
 * workflows had been failing on main for seven months -- caught by
 * test/verify-findings.mjs.
 *
 * Fill only the holes: one targeted call per workflow the window did not observe
 * on the default branch. A repo with chatty CI costs nothing extra, and the
 * default-branch claim stops depending on how busy its neighbours were.
 */
export async function backfillDefaultBranchRuns(org, repo, branch, wfFiles, seenPaths, opts = {}) {
  const { cap = 12, concurrency = 4, get = rest } =
    typeof opts === 'number' ? { cap: opts } : opts;
  const gaps = wfFiles.filter(f => !seenPaths.has(f)).slice(0, cap);
  if (!gaps.length) return [];
  const results = await pMap(gaps, async file => {
    try {
      const data = await get(
        `repos/${org}/${repo}/actions/workflows/${encodeURIComponent(file)}/runs`
        + `?branch=${encodeURIComponent(branch)}&per_page=1`);
      const w = (data.workflow_runs ?? [])[0];
      return w ? shape(repo, w) : null;
    } catch {
      /* workflow never registered, or deleted upstream: nothing to claim */
      return null;
    }
  }, concurrency);
  const found = [];
  for (const res of results) {
    if (res.ok && res.value) found.push(res.value);
  }
  return found;
}

/** Pass 3 - recent Actions runs. GraphQL has no Actions surface, so REST is the only path. */
export async function collectRuns(org, repos, opts = {}) {
  const { concurrency = 10, backfillConcurrency = 4, get = rest } =
    typeof opts === 'number' ? { concurrency: opts } : opts;
  const live = repos.filter(r => !r.isEmpty && (r.wfTree?.entries?.length ?? 0) > 0);
  const results = await pMap(live, async r => {
    const data = await get(`repos/${org}/${r.name}/actions/runs?per_page=30`);
    const window = (data.workflow_runs ?? []).map(w => shape(r.name, w));
    const branch = r.defaultBranchRef?.name;
    // Skip backfill when archived, missing a default branch, or when the repo has
    // fewer than 30 runs total (every run that ever existed is already in `window`).
    if (!branch || r.isArchived || window.length < 30) return window;
    const wfFiles = (r.wfTree?.entries ?? [])
      .filter(e => e.type === 'blob' && /\.ya?ml$/i.test(e.name)).map(e => e.name);
    const seen = new Set(window
      .filter(x => x.branch === branch)
      .map(x => (x.path ?? '').split('/').pop()));
    const extra = await backfillDefaultBranchRuns(org, r.name, branch, wfFiles, seen, {
      concurrency: backfillConcurrency,
      get,
    });
    return window.concat(extra);
  }, concurrency);
  log(`actions runs: ${results.filter(r => r.ok).length}/${live.length} repos ok`);
  const runs = [], errors = [];
  results.forEach((res, i) => {
    if (res.ok) runs.push(...res.value);
    else errors.push({ repo: live[i].name, stage: 'actions_runs', message: res.error });
  });
  return { runs, errors };
}

const RED = new Set(['failure', 'timed_out']);

/**
 * The runs whose failure the CI rules report: per repo and workflow file, the
 * newest run on the default branch, when it is red. Pure. Runs arrive newest
 * first, so the first sighting of a path is its latest -- the loader's own
 * `is_latest_on_default`. Dependabot's dynamic workflows have no file in the
 * repository and so no step to name; they are left out.
 */
export function failedStepTargets(runs, repos) {
  const branchOf = new Map((repos ?? []).map(r => [r.name, r.defaultBranchRef?.name ?? null]));
  const seen = new Set(), out = [];
  for (const x of runs ?? []) {
    const branch = branchOf.get(x.repo);
    if (!branch || x.branch !== branch) continue;
    const key = `${x.repo}\n${x.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (RED.has(x.conclusion) && /^\.github\/workflows\//.test(x.path ?? '')) out.push(x);
  }
  return out;
}

/**
 * The failed jobs and steps of one run, from the Actions API. Pure.
 * A job that timed out has no failed step: the step it was in is `cancelled`.
 * That one is kept, and only when the job has no failed step, so a cancelled
 * step never stands in for the one that actually broke.
 */
export function failedJobs(apiJobs) {
  return (apiJobs ?? []).filter(j => RED.has(j.conclusion)).map(j => {
    const steps = (j.steps ?? []).map(s => ({ number: s.number, name: s.name, conclusion: s.conclusion }));
    const red = steps.filter(s => RED.has(s.conclusion));
    return { name: j.name, conclusion: j.conclusion, steps: red.length ? red : steps.filter(s => s.conclusion === 'cancelled').slice(0, 1) };
  });
}

/**
 * Pass 3a - where each red default-branch run broke. One REST call per run in
 * failedStepTargets (seven red runs on 2026-09-30, five with a workflow file),
 * so nothing is cached. `filter=latest` asks for the last attempt only: the
 * run's conclusion is the last attempt's, and so are the jobs that explain it.
 * A failed call is recorded against the run and the loader stores nothing for
 * it, which the rules read as "not measured".
 */
export async function collectFailedSteps(org, runs, repos, { get = rest, concurrency = 6 } = {}) {
  const targets = failedStepTargets(runs, repos);
  const results = await pMap(targets, x =>
    get(`repos/${org}/${x.repo}/actions/runs/${x.run_id}/jobs?filter=latest&per_page=100`), concurrency);
  const out = results.map((res, i) => {
    const x = targets[i];
    const base = { repo: x.repo, run_id: x.run_id, path: x.path };
    // `job_count` keeps "no job failed" apart from "no job ran": a run GitHub
    // rejects before it starts (an invalid workflow file) has no jobs at all.
    return res.ok
      ? { ...base, job_count: (res.value?.jobs ?? []).length, jobs: failedJobs(res.value?.jobs) }
      : { ...base, error: String(res.error).slice(0, 160) };
  });
  log(`failed steps: ${out.filter(r => !r.error).length}/${targets.length} red runs read`);
  return { ok: true, runs: out };
}

/**
 * What a repo's workflows need from its settings, read from the workflow text
 * the sweep already holds. Pure. Parse failures are skipped: a file GitHub
 * cannot parse deploys nothing, and WF_PARSE_ERROR already reports it.
 */
export function deployNeeds(files) {
  let pages = false;
  const envs = new Map();                       // lower-cased -> as written
  for (const f of files ?? []) {
    let doc;
    try { doc = parseYaml(f.text, { logLevel: 'silent' }); } catch { continue; }
    if (!doc || typeof doc !== 'object') continue;
    const jobs = doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs)
      ? Object.entries(doc.jobs) : [];
    if (pagesDeployJobs(jobs).length) pages = true;
    for (const [, job] of jobs) {
      const name = jobEnvironment(job);
      // GitHub treats environment names case-insensitively.
      if (name && !envs.has(name.toLowerCase())) envs.set(name.toLowerCase(), name);
    }
  }
  return { pages, environments: [...envs.values()] };
}

/**
 * Pass 3b - the repository settings a deploy depends on.
 *
 * A red default branch can be caused by settings, not code: Pages switched off
 * under a workflow that deploys to
 * it, and an environment whose branch policy still named the old default
 * branch. Neither is visible in a workflow file or a run list, so they are read
 * here, and only where a workflow needs them -- a repo with no deploy-pages step
 * is not asked about Pages, and a repo whose jobs name no environment is not
 * asked about environments. That keeps the REST cost to the repos it concerns.
 *
 * Every answer is stored as the HTTP status plus the few fields a rule reads.
 * The status is kept rather than a verdict because only two statuses mean
 * anything to `repos/{r}/pages` (200 on, 404 off); a 403 or a gateway error must
 * reach the loader as unknown, never as "off". The same holds for every call
 * below, and a throttled call throws to pMap, which records the repo as errored.
 *
 * The default branch's protection is asked only for an environment restricted
 * to "protected branches", because that is the only policy whose answer depends
 * on it. GitHub also lets every branch deploy to such an environment when no
 * branch in the repo is protected, so that is asked too, and a ruleset on the
 * default branch is counted because this cannot tell whether GitHub treats a
 * ruleset as protection for this purpose -- the rule reads a non-zero count as
 * unknown.
 */
export async function collectDeploySettings(org, repos, workflowFiles, {
  get = restWithStatus, concurrency = 8, policyConcurrency = 6,
} = {}) {
  const targets = repos
    .filter(r => !r.isArchived && !r.isEmpty)
    .map(r => ({ r, need: deployNeeds(workflowFiles.get(r.name)) }))
    .filter(t => t.need.pages || t.need.environments.length);

  let calls = 0;
  const ask = path => { calls++; return get(path); };
  const out = {};

  const results = await pMap(targets, async ({ r, need }) => {
    const base = `repos/${org}/${r.name}`;
    const rec = {};

    const pagesTask = need.pages
      ? ask(`${base}/pages`).then(({ status, body }) => {
        rec.pages = {
          status,
          build_type: status === 200 ? (body?.build_type ?? null) : null,
          source_branch: status === 200 ? (body?.source?.branch ?? null) : null,
        };
      })
      : Promise.resolve();

    const envsTask = need.environments.length
      ? (async () => {
        const named = new Set(need.environments.map(n => n.toLowerCase()));
        const { status, body } = await ask(`${base}/environments?per_page=100`);
        rec.environments = { status, named: need.environments, total_count: null, list: null };
        let wantProtection = false;
        const customTargets = [];
        if (status === 200 && Array.isArray(body?.environments)) {
          rec.environments.total_count = body.total_count ?? null;
          rec.environments.list = body.environments.map(e => {
            const policy = e.deployment_branch_policy ?? null;
            const row = {
              name: e.name,
              // null is GitHub's "all branches"; an object carries the two flags.
              deployment_branch_policy: policy && {
                protected_branches: policy.protected_branches === true,
                custom_branch_policies: policy.custom_branch_policies === true,
              },
            };
            if (named.has(String(e.name).toLowerCase()) && policy) {
              if (policy.custom_branch_policies === true) customTargets.push({ row, name: e.name });
              if (policy.protected_branches === true) wantProtection = true;
            }
            return row;
          });
        }

        const customPoliciesTask = customTargets.length
          ? (async () => {
            let firstErr = null;
            const bpResults = await pMap(customTargets, async ({ name }) => {
              try {
                return await ask(`${base}/environments/${encodeURIComponent(name)}/deployment-branch-policies?per_page=100`);
              } catch (e) {
                if (!firstErr) firstErr = e;
                throw e;
              }
            }, policyConcurrency);
            if (firstErr) throw firstErr;
            bpResults.forEach((res, idx) => {
              if (!res.ok) throw new Error(res.error);
              const bp = res.value;
              customTargets[idx].row.branch_policies = {
                status: bp.status,
                total_count: bp.status === 200 ? (bp.body?.total_count ?? null) : null,
                list: bp.status === 200 && Array.isArray(bp.body?.branch_policies)
                  ? bp.body.branch_policies.map(p => ({ name: p.name, type: p.type ?? null }))
                  : null,
              };
            });
          })()
          : Promise.resolve();

        const branch = r.defaultBranchRef?.name;
        const protectionTask = wantProtection && branch
          ? (async () => {
            if (!isSafeBranchRef(branch)) {
              throw new Error(`unsafe defaultBranch ref: ${String(branch).slice(0, 80)}`);
            }
            const b = await ask(`${base}/branches/${encodeURIComponent(branch)}`);
            const db = { name: branch, status: b.status,
              protected: b.status === 200 && typeof b.body?.protected === 'boolean' ? b.body.protected : null,
              any_protected: null, ruleset_rules: null };
            if (db.protected === false) {
              const any = await ask(`${base}/branches?protected=true&per_page=1`);
              db.any_protected = any.status === 200 && Array.isArray(any.body) ? any.body.length > 0 : null;
              if (db.any_protected === true) {
                const rs = await ask(`${base}/rules/branches/${encodeURIComponent(branch)}?per_page=100`);
                db.ruleset_rules = rs.status === 200 && Array.isArray(rs.body) ? rs.body.length : null;
              }
            }
            rec.default_branch = db;
          })()
          : Promise.resolve();

        await Promise.all([customPoliciesTask, protectionTask]);
      })()
      : Promise.resolve();

    await Promise.all([pagesTask, envsTask]);
    return rec;
  }, concurrency);

  const errors = [];
  results.forEach((res, i) => {
    const name = targets[i].r.name;
    if (res.ok) out[name] = res.value;
    else {
      // Recorded, and left out of `repos`: the loader then has no row for it,
      // which the rules read as not measured.
      errors.push({ repo: name, stage: 'deploy_settings', message: res.error });
    }
  });
  const pagesOff = Object.values(out).filter(x => x.pages?.status === 404).length;
  log(`deploy settings: ${Object.keys(out).length}/${targets.length} repos read in ${calls} REST calls ` +
      `(${pagesOff} with Pages off, ${errors.length} errors)`);
  return { ok: true, calls, repos: out, errors };
}

// ---------------------------------------------------------------------------
// The committed Atlas map (rules/atlas-map.md). A map runs from tens of KB to
// over a megabyte, almost all of it lists no org-level question needs: the
// landings, reach and edges that let Atlas answer about one repository. What
// the org view reads is the map's identity (blob, engine, the commit it was
// made from) and each door's outline, so that is all the snapshot keeps.
//
// Bump when the trimmed shape changes: a cached record trimmed by an older
// version is then fetched again rather than served in the old shape.
// 2 (2026-09-30): commands keep `dir`, the key Atlas writes (1 read
// `directory`, which no map has); doors keep `unresolvedChecks`.
export const ATLAS_TRIM_VERSION = 2;
const ATLAS_CACHE = join(DATA_DIR, 'atlas-map-cache.json');
const ATLAS_PACKAGE = '@dogfood-lab/atlas';

const pick = (obj, keys) => {
  const out = {};
  for (const k of keys) if (obj?.[k] !== undefined) out[k] = obj[k];
  return out;
};

/**
 * One door without its long lists. Pure.
 *
 * Kept: what the door is (file, name, kind), what starts it (triggers), what
 * each command runs (job, step, programs, and `dir` once maps record it),
 * what it sends, and its counts. `jobs`, `findings` and `unresolvedChecks` are
 * kept whole whenever a door carries them -- Atlas 1.24.0 adds all three: the
 * runtime of each job, the D1/D2 door findings, and what a door check could
 * not judge -- so the slices that read them need no collector change.
 * Dropped: landings, reach, runs, readers, mentions and the other per-file
 * lists; each is recoverable from the map at the commit the record names.
 */
export function trimAtlasDoor(door) {
  if (!door || typeof door !== 'object') return null;
  const out = pick(door, ['file', 'name', 'kind', 'triggers', 'sends']);
  out.commands = Array.isArray(door.commands)
    ? door.commands.map(c => pick(c, ['job', 'step', 'programs', 'dir']))
    : [];
  const counts = {};
  for (const [k, v] of Object.entries(door)) if (/Count$/.test(k) && typeof v === 'number') counts[k] = v;
  out.counts = counts;
  if (door.jobs !== undefined) out.jobs = door.jobs;
  if (door.findings !== undefined) out.findings = door.findings;
  if (door.unresolvedChecks !== undefined) out.unresolvedChecks = door.unresolvedChecks;
  return out;
}

/** A whole map reduced to the record the snapshot keeps. Pure. */
export function trimAtlasMap(map) {
  return {
    // Maps made before Atlas 1.23.0 carry no engine field; null says so.
    engine: typeof map?.engine === 'string' ? map.engine : null,
    commit: map?.generatedFrom?.commit ?? null,
    doors: Array.isArray(map?.doors) ? map.doors.map(trimAtlasDoor).filter(Boolean) : [],
  };
}

function readAtlasCache() {
  try { return existsSync(ATLAS_CACHE) ? JSON.parse(readFileSync(ATLAS_CACHE, 'utf8')) : {}; } catch { return {}; }
}

/**
 * The engine version the fleet is measured against: the latest published
 * @dogfood-lab/atlas. One registry request, not GitHub. A failure is stored as
 * an error with no version, so the engine-behind check stays silent rather
 * than measuring against nothing.
 */
async function atlasFleetVersion(fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(ATLAS_PACKAGE)}`, {
      headers: { accept: 'application/vnd.npm.install-v1+json' }, signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return { version: null, source: 'npm dist-tags latest', error: `http_${res.status}` };
    const j = await res.json();
    return { version: j['dist-tags']?.latest ?? null, source: 'npm dist-tags latest' };
  } catch (e) {
    return { version: null, source: 'npm dist-tags latest', error: String(e.message ?? e).slice(0, 160) };
  }
}

/**
 * Pass 6b - each repository's committed map, by blob id.
 *
 * The id rides the repo pass (`atlasMap` in REPO_FIELDS, no extra GraphQL
 * cost). The blob is fetched only when its id is not in data/atlas-map-cache.json,
 * the lockfile pass's pattern: a blob id names its content, so a cached record
 * for that id is correct forever. The cache holds trimmed records only, and it
 * is never the only holder -- the snapshot carries every record it used, which
 * is what lets `npm run rebuild` work offline.
 *
 * Archived repositories are exempt from the map rule and are not fetched.
 * A fetch or parse failure is recorded against the repo with its blob id, and
 * the loader stores it as a map that exists but could not be read.
 */
export async function collectAtlasMaps(org, repos, { get = rest, fetchImpl = fetch, cache = readAtlasCache(), writeCache = true } = {}) {
  const nextCache = {};
  const out = {};
  let fetched = 0, cached = 0, errored = 0;
  const targets = repos.filter(r => !r.isArchived && r.atlasMap?.oid);

  const fleetPromise = atlasFleetVersion(fetchImpl);
  const results = await pMap(targets, async r => {
    const oid = r.atlasMap.oid;
    const size = r.atlasMap.byteSize ?? null;
    const hit = cache[oid];
    if (hit && hit.trim === ATLAS_TRIM_VERSION && hit.record) {
      cached++;
      return { name: r.name, oid, cacheEntry: hit, record: { blob: oid, size, ...hit.record } };
    }
    try {
      const blob = await get(`repos/${org}/${r.name}/git/blobs/${oid}`);
      const text = Buffer.from(String(blob?.content ?? ''), blob?.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
      const record = trimAtlasMap(JSON.parse(text));
      fetched++;
      return {
        name: r.name,
        oid,
        cacheEntry: { trim: ATLAS_TRIM_VERSION, record },
        record: { blob: oid, size, ...record },
      };
    } catch (e) {
      errored++;
      return { name: r.name, oid, cacheEntry: null, record: { blob: oid, size, error: String(e.message ?? e).slice(0, 160) } };
    }
  }, 6);

  for (const res of results) {
    if (!res.ok) continue;
    const { name, oid, cacheEntry, record } = res.value;
    if (cacheEntry) nextCache[oid] = cacheEntry;
    out[name] = record;
  }

  if (writeCache) {
    try { writeFileSync(ATLAS_CACHE, JSON.stringify(nextCache)); } catch { /* cache is a convenience */ }
  }
  const fleet = await fleetPromise;
  log(`atlas maps: ${targets.length} committed (${fetched} fetched, ${cached} from cache, ${errored} errors); ` +
      // npm's newest, not the fleet's version: the fleet carries what the repos
      // pin (analyze.mjs fleetPin), which moves by a pin-bump wave.
      `npm latest ${fleet.version ?? `unknown (${fleet.error})`}`);
  return { ok: true, fleet_version: fleet, fetched, cached, repos: out };
}

/** Pass 4 - npm dist-tags, to catch repo-version vs published-version drift. */
async function collectNpm(repos, concurrency = 12) {
  const named = repos
    .map(r => ({ repo: r.name, pkg: safeJson(r.pkg?.text) }))
    .filter(x => x.pkg && x.pkg.name && !x.pkg.private);

  const results = await pMap(named, async x => {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(x.pkg.name)}`, {
      headers: { accept: 'application/vnd.npm.install-v1+json' },
    });
    if (res.status === 404) return { repo: x.repo, pkg_name: x.pkg.name, status: 'unpublished' };
    if (!res.ok) return { repo: x.repo, pkg_name: x.pkg.name, status: `http_${res.status}` };
    const j = await res.json();
    const latest = j['dist-tags']?.latest ?? null;
    return {
      repo: x.repo,
      pkg_name: x.pkg.name,
      status: 'published',
      latest,
      published_at: j.time?.[latest] ?? j.modified ?? null,
    };
  }, concurrency);

  log(`npm: ${results.filter(r => r.ok).length}/${named.length} packages checked`);
  return results.map((r, i) => r.ok
    ? r.value
    : { repo: named[i].repo, pkg_name: named[i].pkg.name, status: 'error', error: r.error });
}

/**
 * Pass 1b - GitHub computes `mergeable` asynchronously: the first query only
 * triggers the computation and returns UNKNOWN. Re-query those PRs so conflict
 * counts are real. Skipping this undercounted conflicts sevenfold on one sweep.
 */
export async function refreshMergeable(org, repos, opts = {}) {
  const { batchSize = 8, concurrency = 4, query = graphql, delayMs = 3000 } =
    typeof opts === 'number' ? { batchSize: opts } : opts;
  const pending = [];
  for (const r of repos) {
    for (const p of r.prList?.nodes ?? []) {
      if (p.mergeable === 'UNKNOWN') pending.push({ repo: r.name, number: p.number });
    }
  }
  if (!pending.length) return 0;
  log(`mergeable: ${pending.length} PRs returned UNKNOWN, re-querying`);
  if (delayMs > 0) await new Promise(res => setTimeout(res, delayMs));   // let GitHub finish computing

  const byRepo = new Map();
  for (const r of repos) {
    byRepo.set(r.name, new Map((r.prList?.nodes ?? []).map(p => [p.number, p])));
  }

  const batches = [];
  for (let i = 0; i < pending.length; i += batchSize) {
    batches.push(pending.slice(i, i + batchSize));
  }

  const results = await pMap(batches, async batch => {
    const varDecls = ['$owner:String!'];
    const variables = { owner: org };
    const parts = batch.map((t, k) => {
      varDecls.push(`$r${k}:String!`, `$n${k}:Int!`);
      variables[`r${k}`] = t.repo;
      variables[`n${k}`] = t.number;
      return `p${k}: repository(owner:$owner, name:$r${k}) { pullRequest(number:$n${k}) { number mergeable } }`;
    });
    let body;
    try {
      body = await query(`query(${varDecls.join(', ')}){ ${parts.join(' ')} }`, variables);
    } catch (e) {
      log(`  mergeable batch failed: ${e.message?.slice(0, 120)}`);
      return 0;
    }
    let batchResolved = 0;
    batch.forEach((t, k) => {
      const pr = body.data?.[`p${k}`]?.pullRequest;
      if (!pr || pr.mergeable === 'UNKNOWN') return;
      const node = byRepo.get(t.repo)?.get(pr.number);
      if (node) { node.mergeable = pr.mergeable; batchResolved++; }
    });
    return batchResolved;
  }, concurrency);

  let resolved = 0;
  for (const res of results) {
    if (res.ok) resolved += res.value;
  }
  log(`mergeable: resolved ${resolved}/${pending.length}`);
  return resolved;
}

// Open Dependabot alerts, plus whether the repo is allowed to fix them.
//
// Both are read-only GETs. The org endpoint returns every open alert across the
// org in one paginated call, so this costs one request plus one per repo -- far
// cheaper than asking each repo for its alerts.
//
// The pairing is the point. An alert count alone says "this repo is exposed";
// automated-security-fixes says whether anything is coming to fix it. A repo
// with alerts and the setting OFF will never receive a Dependabot PR, which is
// how alerts reach seven months old unnoticed.
export async function collectSecurity(org, repos, opts = {}) {
  const { concurrency = 10, getPaged = restPaged, getStatus = restStatus, getRest = rest } =
    typeof opts === 'number' ? { concurrency: opts } : opts;

  const alertsTask = (async () => {
    try {
      const raw = await getPaged(`/orgs/${org}/dependabot/alerts?state=open&per_page=100`);
      return {
        ok: true,
        alerts: raw.map(a => ({
          repo: a.repository?.name ?? null,
          number: a.number ?? null,
          severity: a.security_advisory?.severity ?? null,
          ecosystem: a.dependency?.package?.ecosystem ?? null,
          package: a.dependency?.package?.name ?? null,
          manifest: a.dependency?.manifest_path ?? null,
          ghsa: a.security_advisory?.ghsa_id ?? null,
          summary: (a.security_advisory?.summary ?? '').slice(0, 200),
          created_at: a.created_at ?? null,
          // Null when the advisory has no patched release: those cannot be fixed by
          // a version bump and should not be counted as actionable.
          fixed_version: a.security_vulnerability?.first_patched_version?.identifier ?? null,
          url: a.html_url ?? null,
        })),
      };
    } catch (e) {
      log(`security: org alert sweep failed (${String(e.message ?? e).slice(0, 80)})`);
      return { ok: false, alerts: [] };
    }
  })();

  const activeRepos = repos.filter(r => !r.isArchived);

  const scanTask = pMap(activeRepos, async r => {
    // Whether the repo is scanned AT ALL. Without this, an unscanned repo
    // reports zero alerts and is indistinguishable from a clean one -- which
    // is how a repo sits unscanned while the sweep calls it healthy.
    // 204 = enabled, 404 = disabled; the endpoint has no body either way.
    const st = await getStatus(`repos/${org}/${r.name}/vulnerability-alerts`);
    return {
      repo: r.name,
      scanned: st === 204 ? 1 : st === 404 ? 0 : null,
    };
  }, concurrency);

  const [{ ok: alertsOk, alerts }, scanResults] = await Promise.all([alertsTask, scanTask]);
  const scanned = {};
  for (const res of scanResults) {
    if (!res.ok) continue;
    scanned[res.value.repo] = res.value.scanned;
  }

  // Downstream analysis only reads `auto_security_fixes` for active repositories
  // with open alerts, so probe only alerted active repositories.
  const alertedSet = new Set(alerts.map(a => a.repo).filter(Boolean));
  const fixTargets = activeRepos.filter(r => alertedSet.has(r.name));
  const fixResults = await pMap(fixTargets, async r => {
    const fix = await getRest(`repos/${org}/${r.name}/automated-security-fixes`)
      .then(d => (d?.enabled === true ? 1 : 0))
      .catch(e => {
        if (e?.isRateLimit) throw e;
        return null;   // no permission, or alerts are off entirely
      });
    return { repo: r.name, fix };
  }, concurrency);

  const fixes = {};
  for (const res of fixResults) {
    if (!res.ok) continue;
    fixes[res.value.repo] = res.value.fix;
  }

  log(`security: ${alerts.length} open alerts, ${Object.values(fixes).filter(v => v === 0).length} repos with auto-fixes off, ${Object.values(scanned).filter(v => v === 0).length} not scanned at all`);
  return { ok: alertsOk, alerts, auto_security_fixes: fixes, vulnerability_alerts: scanned };
}

// Every branch, the pull requests it was the head of, and whether the repo
// deletes a head branch when its pull request merges.
//
// A merged PR's branch is restorable from the PR page only while its tip is
// the commit the PR merged; a branch pushed to after its merge carries work
// that exists nowhere else. So the head commit is kept beside each PR's
// headRefOid, and the loader tells the two apart.
//
// Cost: one GraphQL query per six active repos, plus one per
// further 100 branches. Measured 2026-10-11 by rateLimit(dryRun): 1 point per
// repo at first:100 with five associated PRs per branch (8 repos: 8 points).
const BRANCH_FIELDS = `{
    deleteBranchOnMerge
    refs(refPrefix:"refs/heads/", first:100, after:$cursor) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        target { ... on Commit { oid committedDate } }
        associatedPullRequests(first:5, orderBy:{field:UPDATED_AT, direction:DESC}) {
          nodes { number state headRefOid }
        }
      }
    }
  }`;

async function branchPage(query, owner, batch, cursor = null) {
  const variables = { owner, cursor };
  const names = batch.map((r, i) => {
    const key = batch.length === 1 ? 'name' : `name${i}`;
    variables[key] = r.name;
    return key;
  });
  const params = names.map(key => `$${key}:String!`);
  const fields = names.map((key, i) => {
    const alias = batch.length === 1 ? '' : `r${i}:`;
    return `${alias}repository(owner:$owner, name:$${key}) ${BRANCH_FIELDS}`;
  });
  const body = await query(`query($owner:String!, $cursor:String, ${params.join(',')}) { ${fields.join(' ')} }`, variables);
  return names.map((_, i) => body.data?.[batch.length === 1 ? 'repository' : `r${i}`]);
}

export async function collectBranches(org, repos, { query = graphql, concurrency = 6 } = {}) {
  const out = {};
  const errors = [];
  const targets = repos.filter(r => !r.isArchived && !r.isEmpty);
  const batches = [];
  for (let i = 0; i < targets.length; i += 6) batches.push(targets.slice(i, i + 6));
  const first = await pMap(batches, batch => branchPage(query, org, batch), concurrency);
  const results = await pMap(targets, async (r, i) => {
    const page = first[Math.floor(i / 6)];
    if (!page.ok) throw new Error(page.error);
    const branches = [];
    let cursor = null, total, deleteOnMerge;
    for (;;) {
      const repo = cursor ? (await branchPage(query, org, [r], cursor))[0] : page.value[i % 6];
      if (!repo) throw new Error('repository not visible');
      deleteOnMerge = repo.deleteBranchOnMerge ?? null;
      total = repo.refs?.totalCount ?? 0;
      for (const b of repo.refs?.nodes ?? []) {
        branches.push({
          name: b.name,
          oid: b.target?.oid ?? null,
          committed_at: b.target?.committedDate ?? null,
          prs: (b.associatedPullRequests?.nodes ?? []).map(p => ({
            number: p.number, state: p.state, head_oid: p.headRefOid ?? null,
          })),
        });
      }
      cursor = repo.refs?.pageInfo?.hasNextPage ? repo.refs.pageInfo.endCursor : null;
      if (!cursor) break;
    }
    return { delete_branch_on_merge: deleteOnMerge, total, branches };
  }, concurrency);
  results.forEach((res, i) => {
    const name = targets[i].name;
    if (res.ok) out[name] = res.value;
    else {
      // A repo that could not be read gets no record at all, never an empty
      // one: no branches would read as "nothing to clean up".
      errors.push({ repo: name, stage: 'branches', message: String(res.error ?? '').slice(0, 200) });
    }
  });
  const n = Object.values(out).reduce((s, x) => s + x.branches.length, 0);
  log(`branches: ${n} in ${Object.keys(out).length} repos, ${errors.length} unreadable`);
  return { ok: errors.length === 0, repos: out, errors };
}

// ---------------------------------------------------------------------------
// Committed lockfiles, audited by the warehouse itself. See lockfile.mjs for
// why GitHub's own count cannot be trusted per manifest.
//
// Cost: one recursive tree call per repo (REST), plus one blob fetch per
// lockfile whose SHA changed since the last sweep. The parsed package map is
// cached by blob SHA in data/lockfile-cache.json (gitignored, rebuildable), so
// steady state is ~99 REST calls. The advisory lookup itself goes to the npm
// registry, not GitHub, and is re-run EVERY sweep on purpose: an audit verdict
// is a function of (lockfile, wall-clock), and caching it by SHA would let a
// newly published advisory hide behind an unchanged file -- the exact trap
// that made a green PR go red with no commit on 2026-09-17.
const NPM_BULK = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk';
const CACHE_FILE = join(DATA_DIR, 'lockfile-cache.json');

function readPackageMapCache() {
  try { return existsSync(CACHE_FILE) ? JSON.parse(readFileSync(CACHE_FILE, 'utf8')) : {}; } catch { return {}; }
}

async function auditPackageMap(map) {
  if (!Object.keys(map).length) return {};
  const res = await fetch(NPM_BULK, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(map),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`npm bulk advisory ${res.status}`);
  return res.json();
}

export async function collectLockfiles(org, repos, opts = {}) {
  const {
    concurrency = 6,
    fileConcurrency = 6,
    get = rest,
    audit = auditPackageMap,
    cache = readPackageMapCache(),
    writeCache = true,
  } = typeof opts === 'number' ? { concurrency: opts } : opts;
  const nextCache = {};
  const out = {};                           // { repo: [ {path, sha, size, ...} ] }
  let fetched = 0, cached = 0, audited = 0, errored = 0;

  // Share work within this sweep only. The next sweep must refresh advisories.
  const pending = new Map();
  async function inspect(r, f) {
    let entry = cache[f.sha];
    if (!entry) {
      const blob = await get(`repos/${org}/${r.name}/git/blobs/${f.sha}`);
      const text = Buffer.from(String(blob?.content ?? ''), blob?.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
      // npm's package-lock.json or pnpm's pnpm-lock.yaml; the cache is
      // keyed by blob SHA, so a cached entry is already the right kind's.
      entry = readLockfile(text, f.kind, t => parseYaml(t, { logLevel: 'silent' }));
      fetched++;
    } else {
      cached++;
    }

    const bulk = await audit(entry.packages);
    const advisories = advisoriesFromBulk(entry.packages, bulk, entry.dev ?? []);
    audited++;
    return { entry, result: {
      lockfile_version: entry.version,
      packages: Object.keys(entry.packages).length,
      counts: countBySeverity(advisories),
      advisories,
    } };
  }

  const active = repos.filter(r => !r.isArchived);
  const repoResults = await pMap(active, async r => {
    let tree;
    try {
      const branchPath = encodeSafeBranchPath(r.defaultBranch ?? 'main');
      tree = await get(`repos/${org}/${r.name}/git/trees/${branchPath}?recursive=1`);
    } catch (e) {
      errored++;
      return { rows: [{ path: null, error: `tree: ${String(e.message ?? e).slice(0, 120)}` }], cacheEntries: [] };
    }
    const files = lockfilePathsFromTree(tree?.tree);
    const fileResults = await pMap(files, async f => {
      const row = { path: f.path, sha: f.sha, size: f.size, truncated_tree: tree?.truncated === true };
      let cacheEntry = null;
      try {
        const key = f.kind + ':' + f.sha;
        if (!pending.has(key)) pending.set(key, inspect(r, f));
        const { entry, result } = await pending.get(key);
        cacheEntry = [f.sha, entry];
        Object.assign(row, result);
      } catch (e) {
        // UNKNOWN, never clean: the loader writes `error` and the analyzer
        // skips the row rather than reading it as zero exposure.
        row.error = String(e.message ?? e).slice(0, 160);
        errored++;
      }
      return { row, cacheEntry };
    }, fileConcurrency);

    const rows = [];
    const cacheEntries = [];
    for (const res of fileResults) {
      if (!res.ok) continue;
      rows.push(res.value.row);
      if (res.value.cacheEntry) cacheEntries.push(res.value.cacheEntry);
    }
    return { rows, cacheEntries };
  }, concurrency);

  repoResults.forEach((res, i) => {
    if (!res.ok) return;
    out[active[i].name] = res.value.rows;
    for (const [sha, entry] of res.value.cacheEntries) nextCache[sha] = entry;
  });

  if (writeCache) {
    try { writeFileSync(CACHE_FILE, JSON.stringify(nextCache)); } catch { /* cache is a convenience */ }
  }
  const total = Object.values(out).flat().filter(x => x.path).length;
  log(`lockfiles: ${total} audited across ${Object.keys(out).length} repos (${fetched} fetched, ${cached} from cache, ${audited} registry lookups, ${errored} errors)`);
  return out;
}

/**
 * Pass 7 - the Actions invoice.
 *
 * ONE REST call for the whole org. The enhanced billing endpoint returns a line
 * per (day, product, SKU, repository) with gross, discount and net, which is
 * the only authoritative statement of what Actions cost. Everything downstream
 * treats this as truth and the per-job arithmetic as an attribution of it.
 *
 * Returns `{ ok:false }` rather than throwing. The endpoint needs a scope the
 * collector does not otherwise require, and a missing scope must degrade to "no
 * cost data" -- never to a zero that reads as "this org spends nothing".
 */
async function collectBilling(org, when = new Date()) {
  const year = when.getUTCFullYear(), month = when.getUTCMonth() + 1;
  try {
    const data = await rest(
      `organizations/${org}/settings/billing/usage?year=${year}&month=${month}`);
    const items = (data.usageItems ?? []).map(i => ({
      date: i.date, product: i.product, sku: i.sku,
      unit_type: i.unitType, quantity: i.quantity, price_per_unit: i.pricePerUnit,
      gross: i.grossAmount, discount: i.discountAmount, net: i.netAmount,
      repo: i.repositoryName || null,
    }));
    const gross = items.reduce((a, i) => a + (i.gross ?? 0), 0);
    const net = items.reduce((a, i) => a + (i.net ?? 0), 0);
    log(`billing: ${items.length} line items for ${year}-${String(month).padStart(2, '0')} ` +
        `(gross $${gross.toFixed(2)}, net $${net.toFixed(2)})`);
    return { ok: true, year, month, items };
  } catch (e) {
    // 403 here is the ordinary case on a token without the billing scope.
    log(`billing: UNAVAILABLE (${e.message?.slice(0, 120)})`);
    return { ok: false, year, month, items: [], error: e.message?.slice(0, 300) ?? String(e) };
  }
}

const RUN_COST_CACHE = join(DATA_DIR, 'run-cost-cache.json');

// How many repos get the per-job drill-down, and the ceiling on job fetches per
// sweep. Both exist because this pass is the only expensive thing the collector
// does: a job list is one REST call per run, and an org can produce thousands
// of runs a month. The billing pass already tells us which repos carry the cost,
// so the drill follows that ranking instead of sweeping everything -- ~1 call
// per run in the top repos on a cold cache, near zero afterwards.
const DRILL_REPOS = Number(process.env.HK_COST_REPOS ?? 12);
export const DRILL_BUDGET = Number(process.env.HK_COST_BUDGET ?? 1500);

function readRunCostCache() {
  try { return existsSync(RUN_COST_CACHE) ? JSON.parse(readFileSync(RUN_COST_CACHE, 'utf8')) : {}; }
  catch { return {}; }
}

/**
 * Pass 8 - per-run cost attribution for the repos that carry the spend.
 *
 * The invoice says which repo. Only the jobs say which WORKFLOW, which matrix
 * cell and which runner, and GitHub's own /timing endpoints return zeros for
 * all of it (verified 2026-09-21: workflow timing returns `{"billable":{}}` and
 * run timing returns total_ms 0 on runs that plainly billed minutes). So the
 * durations are read per job and priced here.
 *
 * Caching is keyed by run id and holds ONLY completed runs. A finished run is
 * immutable, so its billable minutes are a pure function of the run -- the
 * condition that makes a cache correct. An in-progress run is deliberately
 * never cached and never priced: its cost is still moving, and freezing a
 * partial duration would under-report it permanently. This is the same reason
 * the lockfile pass caches parsed package maps by blob SHA but refuses to cache
 * advisory verdicts.
 *
 * The window is the billing month, so the result is directly comparable with
 * the invoice. Repos outside the drill get NO rows rather than empty ones --
 * the analyzer reads absence as "not measured", never as "costs nothing".
 */
export async function collectRunCosts(org, repos, billing, opts = {}) {
  const {
    concurrency = 8,
    runConcurrency = 6,
    get = rest,
    cache = readRunCostCache(),
    writeCache = true,
    cacheOut = null,
    budget = DRILL_BUDGET,
    drillRepos = DRILL_REPOS,
  } = typeof opts === 'number' ? { concurrency: opts } : opts;
  if (!billing.ok) { log('run costs: skipped (no billing data to rank repos by)'); return { ok: false, repos: [], runs: [] }; }

  const { rates, estimated, unmapped } = ratesFromUsage(billing.items);
  const priced = withFallback(rates);
  if (estimated) log('run costs: WARNING billing revealed no rates; using published list prices');
  if (unmapped.length) log(`run costs: unmapped SKUs (left unpriced): ${unmapped.join(', ')}`);

  const spend = new Map();
  for (const i of billing.items) {
    if (i.product !== 'actions' || i.sku === 'Actions storage' || !i.repo) continue;
    spend.set(i.repo, (spend.get(i.repo) ?? 0) + (i.gross ?? 0));
  }
  const live = new Set(repos.filter(r => !r.isEmpty).map(r => r.name));
  const targets = [...spend.entries()]
    .filter(([name]) => live.has(name))
    .sort((a, b) => b[1] - a[1])
    .slice(0, drillRepos)
    .map(([name, gross]) => ({ name, gross }));

  const since = `${billing.year}-${String(billing.month).padStart(2, '0')}-01`;
  const nextCache = {};
  let fetched = 0, cachedHits = 0, skippedLive = 0, budgetHit = false;

  const results = await pMap(targets, async t => {
    const runs = [];
    for (let page = 1; page <= 10; page++) {
      const data = await get(`repos/${org}/${t.name}/actions/runs`
        + `?per_page=100&page=${page}&created=%3E%3D${since}`);
      const batch = data.workflow_runs ?? [];
      runs.push(...batch);
      if (batch.length < 100) break;
    }

    let firstErr = null;
    const runResults = await pMap(runs, async run => {
      if (run.status !== 'completed') { skippedLive++; return null; }
      const key = String(run.id);
      let jobs = cache[key];
      if (jobs) {
        cachedHits++;
      } else {
        // Reserve budget synchronously BEFORE any await so concurrent workers
        // can never oversubscribe DRILL_BUDGET.
        if (fetched >= budget) { budgetHit = true; return null; }
        fetched++;
        try {
          const collected = [];
          for (let page = 1; page <= 5; page++) {
            const d = await get(`repos/${org}/${t.name}/actions/runs/${run.id}/jobs`
              + `?per_page=100&page=${page}&filter=all`);
            const batch = d.jobs ?? [];
            // Only the three fields pricing needs. Storing whole job objects would
            // grow the cache by two orders of magnitude for no extra answer.
            collected.push(...batch.map(j => ({
              name: j.name, labels: j.labels ?? [],
              started_at: j.started_at, completed_at: j.completed_at,
              conclusion: j.conclusion,
            })));
            if (batch.length < 100) break;
          }
          jobs = collected;
        } catch (e) {
          if (!firstErr) firstErr = e;
          throw e;
        }
      }
      const p = priceRun(jobs, priced);
      return {
        key,
        jobs,
        record: {
          repo: t.name, run_id: run.id, workflow_name: run.name,
          path: run.path ?? null, event: run.event, conclusion: run.conclusion,
          created_at: run.created_at,
          ...p,
          jobs: jobs.map(j => {
            const one = priceRun([j], priced);
            return {
              name: j.name,
              runner_labels: (j.labels ?? []).join(','),
              // Classified once, here, so no downstream query has to guess from
              // the label string.
              runner_class: runnerClass(j.labels ?? []),
              conclusion: j.conclusion,
              minutes: one.billable_minutes + one.self_hosted_minutes + one.unpriced_minutes,
              cost_usd: one.cost_usd,
            };
          }),
        },
      };
    }, runConcurrency);

    if (firstErr) throw firstErr;
    const out = [];
    const cacheEntries = [];
    for (const res of runResults) {
      if (!res.ok) throw new Error(res.error);
      if (!res.value) continue;
      out.push(res.value.record);
      cacheEntries.push([res.value.key, res.value.jobs]);
    }
    return { out, cacheEntries };
  }, concurrency);

  const runs = [], errors = [];
  results.forEach((res, i) => {
    if (res.ok) {
      runs.push(...res.value.out);
      for (const [key, jobs] of res.value.cacheEntries) nextCache[key] = jobs;
    } else {
      errors.push({ repo: targets[i].name, stage: 'run_costs', message: res.error });
    }
  });

  if (cacheOut && typeof cacheOut === 'object') {
    Object.assign(cacheOut, nextCache);
  }
  if (writeCache) {
    try { writeFileSync(RUN_COST_CACHE, JSON.stringify(nextCache)); }
    catch { /* cache is a convenience, never a correctness requirement */ }
  }

  const total = runs.reduce((a, r) => a + r.cost_usd, 0);
  log(`run costs: ${runs.length} runs priced across ${targets.length} repos ` +
      `($${total.toFixed(2)} attributed; ${fetched} fetched, ${cachedHits} cached, ` +
      `${skippedLive} still running)${budgetHit ? ` -- BUDGET ${budget} HIT, attribution INCOMPLETE` : ''}`);

  return {
    ok: true, since, rates: priced, rates_estimated: estimated, unmapped_skus: unmapped,
    budget_hit: budgetHit, drilled: targets.map(t => t.name),
    repos: targets, runs, errors,
  };
}

export async function collect(org) {
  const ctx = { started: Date.now(), takenAt: new Date().toISOString(), stage: 'start', login: null };
  return recordingFailure(ctx, () => sweep(org, ctx));
}

// ctx.stage names the pass that failed, so a failed line in sweeps.jsonl says
// where it died even when independent passes execute concurrently in the DAG.
export async function sweep(org, ctx, deps = {}) {
  const { started, takenAt } = ctx;
  const d = {
    whoami,
    collectRepos,
    refreshMergeable,
    collectWorkflowFiles,
    collectRuns,
    collectFailedSteps,
    collectDeploySettings,
    collectNpm,
    collectSecurity,
    collectBranches,
    collectLockfiles,
    collectAtlasMaps,
    collectBilling,
    collectRunCosts,
    writeSnapshot: true,
    ...deps,
  };
  const runStage = (name, fn) => Promise.resolve().then(fn).catch(err => {
    if (!ctx.failedStage) ctx.failedStage = name;
    ctx.stage = ctx.failedStage;
    throw err;
  });

  ctx.stage = 'start';
  const login = ctx.login = await d.whoami();
  log(`org=${org} collector=${COLLECTOR_VERSION} as=${login}`);

  // Wave 1: billing (1 REST call) starts in parallel with the paginated repo pass.
  ctx.stage = 'repos';
  const billingPromise = runStage('billing', () => d.collectBilling(org));
  let reposResult;
  try {
    reposResult = await runStage('repos', () => d.collectRepos(org));
  } catch (err) {
    billingPromise.catch(() => {});
    throw err;
  }
  const { repos, total, rateLimit } = reposResult;

  // Wave 2: independent pass chains run concurrently behind gh.mjs's shared limiter.
  const [
    mergeableResolved,
    { workflowFiles, deploySettings },
    { runs, errors, failedSteps },
    npm,
    security,
    branches,
    lockfiles,
    atlasMaps,
    { billing, runCosts },
  ] = await Promise.all([
    runStage('mergeable', () => d.refreshMergeable(org, repos)),
    runStage('workflow_files', () => d.collectWorkflowFiles(org, repos)).then(async workflowFiles => {
      const deploySettings = await runStage('deploy_settings', () => d.collectDeploySettings(org, repos, workflowFiles));
      return { workflowFiles, deploySettings };
    }),
    runStage('runs', () => d.collectRuns(org, repos)).then(async ({ runs, errors }) => {
      const failedSteps = await runStage('failed_steps', () => d.collectFailedSteps(org, runs, repos));
      return { runs, errors, failedSteps };
    }),
    runStage('npm', () => d.collectNpm(repos)),
    runStage('security', () => d.collectSecurity(org, repos)),
    runStage('branches', () => d.collectBranches(org, repos)),
    runStage('lockfiles', () => d.collectLockfiles(org, repos)),
    runStage('atlas_maps', () => d.collectAtlasMaps(org, repos)),
    billingPromise.then(async billing => {
      const runCosts = await runStage('run_costs', () => d.collectRunCosts(org, repos, billing));
      return { billing, runCosts };
    }),
  ]);

  ctx.stage = 'write';

  const snapshot = {
    schema: 1,
    taken_at: takenAt,
    org,
    collector_version: COLLECTOR_VERSION,
    gh_login: login,
    repo_count: repos.length,
    declared_total: total,
    duration_ms: Date.now() - started,
    rate_limit_remaining: rateLimit?.remaining ?? null,
    mergeable_resolved: mergeableResolved,
    repos,
    workflow_files: Object.fromEntries(workflowFiles),
    workflow_runs: runs,
    failed_steps: failedSteps,
    deploy_settings: { ok: deploySettings.ok, calls: deploySettings.calls, repos: deploySettings.repos },
    npm,
    security,
    branches: { ok: branches.ok, repos: branches.repos },
    lockfiles,
    // fetched/cached counts are left out: they describe this machine's cache,
    // not the org, and would make two identical observations look different.
    atlas_maps: { ok: atlasMaps.ok, fleet_version: atlasMaps.fleet_version, repos: atlasMaps.repos },
    billing,
    run_costs: runCosts,
    errors: errors.concat(deploySettings.errors ?? [], runCosts.errors ?? [], branches.errors,
      failedSteps.runs.filter(x => x.error).map(x => ({ repo: x.repo, stage: 'failed_steps', message: x.error }))),
  };

  const fingerprint = snapshotFingerprint(snapshot);
  if (!d.writeSnapshot) {
    return { snapshot, file: null, duplicate: false, fingerprint };
  }

  const dir = d.snapshotsDir ?? join(DATA_DIR, 'snapshots');
  const sweepLogPath = d.sweepLogPath ?? SWEEP_LOG;
  const writeSweepLog = d.recordSweep ?? ((entry) => {
    try { appendFileSync(sweepLogPath, JSON.stringify(entry) + '\n'); }
    catch (e) { log(`WARNING could not append to sweeps.jsonl: ${e.message}`); }
  });
  mkdirSync(dir, { recursive: true });

  // Skip writing a snapshot that observed exactly what the previous one did.
  // Look up the previous snapshot's recorded content_hash in sweeps.jsonl first
  // so changed sweeps avoid reading, parsing, and re-hashing a 10+ MB file.
  const prevFile = latestSnapshotOnDisk(dir);
  let prevHash = prevFile ? lastWrittenSweepHash(sweepLogPath, basename(prevFile)) : null;
  let prevSnap = null;
  if (prevFile && !prevHash) {
    try {
      prevSnap = JSON.parse(readFileSync(prevFile, 'utf8'));
      prevHash = snapshotFingerprint(prevSnap);
    } catch (e) {
      log(`previous snapshot unreadable (${e.message}); writing this one`);
    }
  }
  if (prevFile && prevHash === fingerprint) {
    if (!prevSnap) {
      try { prevSnap = JSON.parse(readFileSync(prevFile, 'utf8')); }
      catch (e) { log(`previous snapshot unreadable (${e.message}); writing this one`); }
    }
    if (prevSnap) {
      writeSweepLog({
        at: takenAt, result: 'duplicate', identical_to: basename(prevFile),
        content_hash: fingerprint, duration_ms: snapshot.duration_ms,
        repo_count: snapshot.repo_count, collector_version: COLLECTOR_VERSION,
      });
      log(`identical to ${basename(prevFile)} - no snapshot written, sweep recorded in data/sweeps.jsonl`);
      // Return the snapshot that EXISTS on disk, so a caller loading this result
      // puts a row in the database that `npm run rebuild` can reproduce.
      return { snapshot: prevSnap, file: prevFile, duplicate: true, fingerprint };
    }
  }

  const file = join(dir, `${takenAt.replace(/[:.]/g, '-')}.json`);
  const serialized = JSON.stringify(snapshot, null, 1);
  writeFileSync(file, serialized);
  writeSweepLog({
    at: takenAt, result: 'written', file: basename(file),
    content_hash: fingerprint, duration_ms: snapshot.duration_ms,
    repo_count: snapshot.repo_count, collector_version: COLLECTOR_VERSION,
  });
  log(`wrote ${file} (${(Buffer.byteLength(serialized, 'utf8') / 1e6).toFixed(2)} MB) in ${snapshot.duration_ms}ms`);
  return { snapshot, file, duplicate: false, fingerprint };
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;

if (invokedDirectly) {
  Promise.resolve().then(() => collect(resolveOrg(process.argv[2])))
    .catch(e => { console.error(formatError(e, { debug: isDebug() })); process.exit(exitCodeFor(e)); });
}
