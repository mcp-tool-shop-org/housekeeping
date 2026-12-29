# housekeeping: how it works

Mapped at 2026-12-29 from commit 9b6dc5c by Atlas 1.28.0.

## What this is

An operational-health warehouse for a GitHub organization: one sweep into SQLite, audited against written rules. (written by a person)

6 parts, mostly JavaScript (55 files), Astro (2), CSS (2) and TypeScript (2). Work enters through 6 doors; CI and Release each reach 3 parts, and CI is followed because a pull request goes through it. It publishes to npm. It deploys a site to GitHub Pages. People run hk and hk-mcp.

## What changed since 2026-12-08 (714aa77)

- CI now also runs test/collect-dag.test.mjs, test/collect-workflow-graphql.test.mjs, test/gh-fetch.test.mjs and 2 more.
- Release now also runs test/collect-dag.test.mjs, test/collect-workflow-graphql.test.mjs, test/gh-fetch.test.mjs and 2 more.
- .github/workflows/ci.yml is now also read by test/collect-dag.test.mjs.
- README.md is now also read by test/collect-workflow-graphql.test.mjs.
- package-lock.json is now also read by test/collect-dag.test.mjs and test/schema-indexes.test.mjs.
- And 3 more new writers and readers of places.
- 6 files added and 15 changed content, across 4 parts.

## What comes in

1. **CI.** On a pull request to main touching 7 paths; on a push to main touching 7 paths; or by hand. Runs test/actions-cost.test.mjs, test/atlas-cli.test.mjs, test/atlas-map.test.mjs and 34 more; checks eslint.config.mjs, src/ and test/.
2. **Release.** When a tag matching `v*` is pushed; or by hand. Runs src/cli.mjs, test/actions-cost.test.mjs, test/atlas-cli.test.mjs and 35 more; checks eslint.config.mjs, src/ and test/.
3. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
4. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`37 22 * * 6`), Saturday at 22:37 UTC; or by hand. Runs no file this map can see.
5. **hk** (a command people run). Runs src/cli.mjs.
6. **hk-mcp** (a command people run). Runs src/mcp.mjs.

## What happens through CI

1. The workflow runs 37 files in test; it checks eslint.config.mjs in the repository root, src/ in src and test/ in test.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Release** runs src/cli.mjs, test/actions-cost.test.mjs, test/atlas-cli.test.mjs and 35 more, checks eslint.config.mjs, src/ and test/, publishes to npm, creates a GitHub release, and uploads release-assets/* and files named at run time to the release.

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**hk** (a command people run) runs src/cli.mjs.

**hk-mcp** (a command people run) runs src/mcp.mjs.

## What breaks what

- **src** is imported only from tests, by 1 part (test), and sits on the path of 4 doors.
- **the repository root** is imported by no other part and sits on the path of 2 doors.
- **test** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

- **src/load.mjs** and **src/workflow-risks.mjs** changed together in 4 of 8 commits, inside the src part.

Confidence is low: fewer than 25 source files reach 10 revisions in the window.

Window: 180 days; a pair counts from 3 shared commits, since 1 source file reaches 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

Every code part is imported by at least one test.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .github/, the repository root, rules/ and site/; 3 writes with paths built at run time may land here.

## Where to start

src/cli.mjs → src/log.mjs → src/errors.mjs

Read those in order to follow one run of hk end to end. This path follows hk (a command people run) from its entry, since CI runs only tests and checks.

## What this map cannot see

- 3 writes and 2 reads use paths built at run time and are not named here.
- 1 write and 42 reads go to a path their caller passes, not to this repository.
- 2 reads go to the directory the command is run in (package-lock.json and rules/), not to this repository.
- 3 commands are built at run time and not followed, 1 of them in tests.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
