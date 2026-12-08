# Contributing to housekeeping

Thank you for contributing to `@mcptoolshop/housekeeping`.

## Setup

Requires **Node.js 22.5+** and npm:

```sh
npm ci
```

## Local Checks

Run the verification suite before opening a pull request:

```sh
npm run lint    # ESLint zero-warning check (eslint . --max-warnings 0)
npm test        # Unit tests and fast-check property-based fuzz tests
npm run verify  # Test suite + CLI smoke check
npm audit       # Verify 0 known dependency vulnerabilities
```

If you add, move, or remove tracked files, update and verify the repository map with Atlas:

```sh
npx --yes @dogfood-lab/atlas@1.28.0 map
npx --yes @dogfood-lab/atlas@1.28.0 check
```

## Fuzzing

Property-based fuzzing runs as part of `npm test` via `fast-check` in `test/fuzz/fuzz.property.test.js`, exercising configuration parsing, read-only SQL validation, npm/pnpm lockfile parsing, prototype-key safety, cron frequency bounds, glob pattern matching, workflow YAML inspection, semver comparison, canonical JSON fingerprinting, remediation queue classification, cost arithmetic, and path resolution.

## Pull Request Workflow

1. Branch from `main` (never push directly to `main`).
2. Never commit snapshots, reports, secrets, tokens, credentials, personal emails, or local home paths.
3. Ensure `npm run lint`, `npm test`, `npm audit`, and `atlas check` pass locally.
4. Open a pull request against `main` and wait for all CI and CodeQL checks to pass.
