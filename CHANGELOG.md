# Changelog

All notable changes to this project are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.6.6] - 2027-01-02

### Security, Performance & Accessibility
- **Workflow template ReDoS fix & `defaultBranch` path validation (`#34`):** Eliminated catastrophic backtracking in workflow template matching and validated `defaultBranch` path inputs.
- **Indexed lockfile advisories & parallelized collection (`#33`, `#35`):** Indexed lockfile advisories by `(repo, path)` for linear-time analysis, indexed findings by repository, parallelized collection sweeps, and improved handbook accessibility.

## [1.6.5] - 2026-12-29

### Security & Performance
- **Strict ISO calendar date validation & collection optimizations (`#30`):** Enforced strict calendar date validation on snapshot import (`src/load.mjs`) and report output (`src/report.mjs`), plus batched GraphQL collection, bounded workflow parser caching, and transactional analysis updates (`109/109` focused tests, `98.02%` changed-line coverage).

## [1.6.4] - 2026-12-29

### Performance
- Added 22 snapshot-scoped SQLite indexes plus composite `(snapshot_id, run_id)` indexes to eliminate full-table scans during reporting and analysis (#28)
- Replaced subprocess `gh api` calls with native Node `fetch`, a one-time `gh auth token` fetch, and a configurable `HK_GH_CONCURRENCY` limiter (#28)
- Added DAG-scheduled `sweep()` execution and parallelized 5 inner collection loops (`4.26x` speedup on mocked full sweeps) (#28)

### Security
- Parameterized GraphQL queries with `$variables` instead of string interpolation (#28)
- Updated transitive `hono` and `postcss-selector-parser` lockfile entries to clear dependency audit advisories (`0` root / `0` site vulnerabilities) (#28)

### Accessibility & Site
- Upgraded `site/` to `@mcptoolshop/site-theme` `^2.4.1`, added scoped dark/light WCAG 2.2 AA contrast tokens, fixed `.expressive-code .copy button` visibility (`opacity: 1`), added `Search.astro`, and added `test/site-a11y.test.mjs` coverage (#28)

## [1.6.3] - 2026-12-08

### Fixed
- Guarded `normaliseSeverity` against non-string/unstringifiable values (such as `{ toString: 0 }` or null-prototype objects) so advisory normalization never throws `TypeError` (`src/lockfile.mjs`).
- Constrained `fc.date` in the `billableMinutes` property fuzz test with `{ noInvalidDate: true }` so invalid `Date(NaN)` samples do not throw in `.toISOString()` (`test/fuzz/fuzz.property.test.js`).

### Security
- Added OpenSSF Scorecard workflow (`scorecard.yml`) and Dependabot configuration (`.github/dependabot.yml`) for GitHub Actions and npm (`/`, `/site`), plus OpenSSF Best Practices passing badge (#21, #22, #23).
- Hardened CI, Pages, and Release workflows with SHA-pinned GitHub Actions, scoped least-privilege permissions, `persist-credentials: false`, SLSA build provenance (`actions/attest-build-provenance`), keyless Cosign `.sigstore.json` artifact signing, draft-first immutable GitHub Releases, and OIDC Trusted Publishing (`release.yml`) (#22).
- Replaced regex glob matching with linear-time DP `matchGlob` (eliminating ReDoS risk), tightened cron field bounds and lockfile prototype-key guards (`src/analyze.mjs`, `src/collect.mjs`, `src/lockfile.mjs`, `src/queue.mjs`, `src/workflow-risks.mjs`) (#22).
- Added ESLint zero-warning check (`eslint.config.mjs`), `fast-check` property-based fuzz tests (`test/fuzz/fuzz.property.test.js`), `CONTRIBUTING.md`, and updated `SECURITY.md` (#22).

## [1.6.2] - 2026-12-06

### Fixed
- Added explicit 4-hint `READ_ONLY` `ToolAnnotations` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`) across all 11 `hk` MCP tools (#19).
- Preserved literal job names containing parenthesized suffixes during `classifyRequiredChecks` analysis, and added M8ven Live Score badge.

## [1.6.1] - 2026-12-05

### Fixed

- `WF_NO_PATHS_FILTER` no longer fires on a `push:` trigger gated to tags alone
  (`on: { push: { tags: [v*] } }` with no `branches:`), the shape of a tag-push
  release workflow. Its tag patterns already narrow the trigger, and a `paths:`
  filter there would stop the release from firing at all — a tag push carries no
  changed file a paths filter can match. A push that also fires on a branch
  (with or without tags), a bare `on: push`, and `pull_request` (which has no
  tag form) are still flagged. `WF_NO_CONCURRENCY` and `WF_NO_DISPATCH` are
  unchanged and still hold a tag-only release to the same concurrency and
  manual-dispatch rules.

### Changed

- The Atlas engine pin moves from 1.27.0 to 1.28.0: the export (`ATLAS_PIN`),
  the regenerated map, and the CI `atlas check` move together, as
  `rules/atlas-map.md` asks.

## [1.6.0] - 2026-12-05

### Added

- `hk queue` and MCP tool `hk_queue`: deterministic, read-only remediation queue
  grouping every finding from the newest snapshot into seven actionable sweep
  lanes (`security-alerts`, `lockfile-cves`, `mainline-ci`, `atlas-rollout`,
  `workflow-rules`, `pr-backlog`, `repo-hygiene`), ranked by severity and
  health penalty (`--by-lane`, `--lane`, `--category`, `--severity`, `--repo`,
  `--limit`, `--include-meta`, `--json`).
- `hk atlas` and MCP tool `hk_atlas`: fleet-wide Atlas rollout auditor showing
  engine distribution, unmapped active repositories (`--missing`), repositories
  behind the fleet target or a `--target <semver>` override (`--behind`), and
  aggregated `D1`/`D2` door findings (`--doors`, `--json`).

### Security

- Updated `cross-spawn` in root `package-lock.json` (`7.1.2`, clearing
  `GHSA-ghv9-86vm-4v8m`, `GHSA-m6qr-m48x-3xhh`, `GHSA-w3gc-668g-rf8f`) and
  bumped `astro` (`7.3.5 -> 7.4.12`) in `site/` (0 audit vulnerabilities,
  cross-platform native bindings preserved).

## [1.5.0] - 2026-11-07

### Added

- A branch pass (collector 1.6.0): every branch of every non-archived
  repository, the pull requests it was the head of, and the repository's
  "automatically delete head branches" setting, in the `branch` and
  `repo_branches` tables. A merged branch whose tip moved after the merge is
  `merged_moved`, not `merged`: those commits cannot be restored from the pull
  request page. About 1 GraphQL point per repository.
- `hk branches [repo]`: branches by state.
- `hk watch [repo ...]` and the `watch` config key: open pull requests, open
  alerts and branches for a short list of repositories.

### Fixed

- `CI_PAGES_NOT_ENABLED` no longer fires on a private repository whose deploy
  job is gated to public repositories (`if: !github.event.repository.private`,
  or a job it needs is). That job is skipped, so Pages being off refuses
  nothing. A gate joined with `||`, or one it cannot read, still counts.
- Scoped npm package names are encoded properly when the collector looks them up
  on the registry (`encodeURIComponent`, not a single slash swap).
- The landing page and handbook dependencies were updated to clear known
  advisories (`postcss-selector-parser`, `sharp`, `source-map-js`,
  `http-cache-semantics`, `smol-toml`).

### Security

- Lockfile refresh for the MCP server's dependencies: @hono/node-server 2.1.6 and hono 4.13.17 (GHSA-rmxm-3fg6-px4f, GHSA-5r4p-p66f-jhc7), body-parser 2.4.0 (GHSA-27r3-jxmh-p828, high), fast-uri 3.1.9 (GHSA-w74x-v6f9-j3xg, GHSA-xhq7-xmqj-769h, GHSA-wjr9-j795-jxcr, GHSA-333x-w4r6-6crp), qs 6.17.1 (GHSA-6pq8-jhm2-2vcw). Installs from npm resolve within the same ranges.

## [1.4.0] - 2026-10-01

### Added

- The README and handbook show how to run one AI agent over a whole organization
  through `hk-mcp`, and how housekeeping and Atlas work together.
- `homeOrgs` in the config: the organizations whose projects count as your
  own. Unset, it is the swept organization.

### Changed

- A fork of another organization's project is exempt from `ATLAS_MAP_MISSING`
  and `ATLAS_CHECK_NOT_IN_CI`, as the rule now says: its workflows are the
  upstream's. The collector reads each fork's parent owner (collector 1.5.0);
  a fork whose parent was not read keeps the rule.

### Fixed

- `ATLAS_ENGINE_BEHIND` measures maps and CI pins against the fleet's own pin
  (the `atlas check` version most repositories pin), not npm's latest. A new
  Atlas release on npm no longer makes every map "behind" before a pin-bump
  wave moves the fleet to it. Snapshots taken before the first wave ended keep
  the npm comparison they were reported with.
- `CI_REQUIRED_CHECK_GATED` names the repair: a workflow that emits a required
  check takes no paths filter on `pull_request`; `push` stays gated.
- `PRE_1_0` is retired. It filed every package below 1.0.0 as a defect, but
  1.0.0 is meant to say the product is 1.0, and unfinished work stays 0.x.
- `WF_SCHEDULED` fires only when a scheduled workflow fails a condition of the
  scheduled-workflow rule: weekly or slower, Linux runners, `timeout-minutes`, a
  `concurrency` block, no push to the branch it checked out, and
  `workflow_dispatch`. It used to fire on every schedule. A workflow that fails
  only on cadence is `low`, since the rule allows a faster schedule with a stated
  reason. New column `workflow.schedule_gaps`; rebuild the database.
- `CI_REQUIRED_CHECK_GATED` no longer counts a conflicting pull request.
  GitHub runs no `pull_request` workflow on a PR with conflicts, so a
  required check missing from it says nothing about the paths filter, and the
  repair is a rebase (which `PR_CONFLICTED` reports), not a trigger change. A
  conflicted PR that also misses the paths filter is reported once rebased.

## [1.3.1] - 2026-09-30

### Fixed

- `CI_FAILING` no longer fires on a default branch whose only non-green checks
  are cancelled runs replaced by a green run of the same check on the same
  commit. GitHub's check rollup counts a cancelled run as a failure, so a
  commit pushed twice read as red forever. `hk ci`, the MCP server and the
  report read the same decision, and the finding now names the failing checks.

## [1.3.0] - 2026-09-30

The first release on npm, as `@mcptoolshop/housekeeping`.

### Added

- Publishable to npm as `@mcptoolshop/housekeeping`, with the `hk` and
  `hk-mcp` commands. A release workflow publishes it with provenance when a
  GitHub release is published, through npm Trusted Publishing.
- `HK_HOME`: where data, reports and the config live. Unset, a clone keeps
  them in itself as before, and an installed package keeps them in the
  directory it runs from, never inside `node_modules`.
- The default-branch CI findings say where a red run broke: the failed job and
  step, matched to the workflow file by name. One REST call per red run.
- With an Atlas map, the failed step is joined to the map's entry for it, and
  a map finding recorded against that same step is cited as a prediction.
- `run_failed_step` table.
- This repository keeps its own Atlas map in `atlas/`, made by
  `@dogfood-lab/atlas` 1.24.0 and checked in CI at the same version, as the
  rule in `rules/atlas-map.md` asks of every repository that runs workflows.
- The report's Atlas section lists each map's door findings (D1: a toolchain a
  package refuses; D2: a lockfile without the job's platform) and the checks
  Atlas could not judge, counted only among maps made by Atlas 1.24.0 or later.
- The deploy rules take a job's environment from the Atlas map where the map
  records one, and keep the workflow's own reading beside it
  (`workflow_environment.source`, `.parsed`); the report counts disagreements.
- The lockfile audit reads `pnpm-lock.yaml` (lockfile versions 5, 6 and 9) as
  well as `package-lock.json`. In a 9.x lock, what ships is found by walking
  the dependency graph from every workspace package's production
  dependencies.

### Changed

- `ATLAS_ENGINE_BEHIND` is `low`, and counts in the health score, for a
  snapshot taken after the first fleet pin-bump wave ended; an earlier
  snapshot keeps it at `info`, so rebuilding it reproduces that day's
  findings. The rule's Transition section says the same.
- A new logo: a broom and a magnifier over a database. The README header,
  the handbook's header mark and the favicon all use it, and the lockup
  also ships at the repository root as `logo.png`, where the org's logo sync
  finds it (not `readme.png`, which npm would pack as a README).

### Fixed

- The Atlas map record kept a command's `directory`, a key no map writes; it
  now keeps `dir`, and keeps the door's `unresolvedChecks`. Cached records are
  re-read once.

## [1.2.0] - 2026-09-30

The first public release.

### Added

- `hk help`, and `--help` / `-h` on any command. The help text is generated
  from the table that dispatches the commands.
- Structured errors: every failure prints `error [CODE] message` and a hint.
- Exit codes: 0 ok, 1 user error, 2 runtime error, 3 partial.
- Log levels: `--quiet`, `--verbose`, `--debug`, or `HK_LOG`.
- `hk report [snapshot-id]` writes the audit report for a loaded snapshot.
- `housekeeping.config.json`: the organization to sweep, and the repositories
  that are not shipped products. A malformed file is an error.
- `npm run verify`: the test suite, then a smoke run of the CLI.
- The written rules the findings cite, under `rules/`.
- A landing page and a handbook.

### Changed

- `hk refresh` writes the report itself, and exits 3 when the sweep finished
  with collection errors or an incomplete cost pass. The snapshot and the
  report are still written.
- A sweep refused for lack of API quota exits 2, as `RATE_LIMITED`.
- An unknown command is an error with exit 1. It used to print the usage text
  and exit 0.
- `HK_DB` selects the database for the CLI as well as the MCP server.
- The MCP server returns every failure as a structured result.

### Fixed

- `hk sql` is read-only, as documented. It ran any statement on a writable
  connection.
- Running `hk help`, or mistyping a command, no longer creates a database.

### Security

- `fast-uri` 3.1.8 and `ip-address` 10.7.2, both advisory fixes in transitive
  dependencies.
- CI runs `npm audit --audit-level=high` as a blocking step.
