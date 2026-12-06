# Architecture Decision Log (`DECISIONS.md`)

Lightweight Architecture Decision Records (ADRs) capturing why Veycraft's core safety, runtime, and governance boundaries exist.
Do **not** edit the decision of an `Accepted` entry; append a new record and mark the prior entry `Superseded by D-xx`.

Related: [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) · [`docs/execution-safety.md`](execution-safety.md) · [`ACCEPTANCE.md`](../ACCEPTANCE.md)

## Index

| ID | Decision | Status |
|---|---|---|
| D-01 | Zero-dependency Node.js CLI core paired with Markdown skills | Accepted |
| D-02 | Permanent removal of autopilot; single-use bound human approval tokens | Accepted |
| D-03 | Canonical Chrome session under `workspace/.chrome-profile/` | Accepted |
| D-04 | Local-first `logs/` ledger authority and one-way gated Notion sync | Accepted |
| D-05 | Third-party CV workspace isolation and fail-closed tarball exclusion | Accepted |
| D-06 | Check-only zero-dependency repo integrity & CI workflow hardening gate | Accepted |
| D-07 | Local-first Freelance Mission Control CRM, intelligence & bookkeeping boundary | Accepted |

---

## D-01 Zero-dependency Node.js CLI core paired with Markdown skills

- **Context:** Career automation touches private CVs, local browser sessions, and external job boards across 25+ AI coding IDEs and CLIs. Heavy npm dependency trees expand supply-chain exposure and break offline/sandboxed installs.
- **Options considered:** (1) Bundle framework/runtime npm packages (`playwright`, `zod`, `js-yaml`) for convenience. (2) Keep `"dependencies": {}` and `"devDependencies": {}` using Node.js 22+ built-ins (`node:test`, `node:crypto`, `node:http`) plus Markdown skills and optional external MCP.
- **Decision:** Keep core `package.json` strictly zero-dependency (`0/0`) and enforce it in CI and `npm run pack:check`.
- **Consequences:** Minimal supply-chain footprint and portable `npx`/global installs across OSes; parsers, schema validators, and browser CDP framing must stay well-tested inside `bin/` and `evals/`.
- **Related:** `ACCEPTANCE.md` (`A1`), `CONTRIBUTING.md`, `.github/workflows/validate-repo.yml`.

## D-02 Permanent removal of autopilot; single-use bound human approval tokens

- **Context:** Score-based or flag-based auto-submit paths risk sending unreviewed applications, wrong attachments, or drifted DOM state after page edits.
- **Options considered:** (1) Keep opt-in `autopilot.auto_submit` behind guardrails. (2) Remove autopilot permanently and bind every live submission click to an interactive, single-use token over exact URL/origin, `job_id`, `targetId`, `resume.pdf` SHA-256, `form_state_sha256`, and `payload_sha256`.
- **Decision:** Permanently remove autopilot (`approval_mode: approve_before_submit`) and enforce single-attempt local submission locking (`.submit.lock`, atomic `submit-approvals.json` consumption, `do_not_retry: true`).
- **Consequences:** Eliminates unattended submit drift and duplicate local clicks; requires explicit human review and confirmation before every submission.
- **Related:** `bin/submission-engine.mjs`, `bin/cdp-ops.mjs`, `evals/approval-gate.test.mjs`, `evals/submission-engine.test.mjs`.

## D-03 Canonical Chrome session under `workspace/.chrome-profile/`

- **Context:** Storing browser state under root `./browser-profile/` mixed user session artifacts with repository root clutter and caused inconsistent MCP vs. `veycraft cdp` profile locations.
- **Options considered:** (1) Maintain separate profile directories per tool. (2) Standardize on `./workspace/.chrome-profile/` with explicit legacy migration (`veycraft cdp migrate-profile`) and `.gitignore` / tarball blocks on both paths.
- **Decision:** Standardize active CDP and Playwright MCP configs on `./workspace/.chrome-profile/` while preserving legacy `browser-profile/` exclusions and migration guards.
- **Consequences:** Consistent authenticated sessions across `veycraft cdp` and IDE MCP servers without leaking browser profiles into git or npm tarballs.
- **Related:** `mcp/mcp.template.json`, `opencode.json`, `bin/core-ops.mjs`, `bin/cdp-ops.mjs`.

## D-04 Local-first `logs/` ledger authority and one-way gated Notion sync

- **Context:** Treating an external SaaS database (Notion) as bidirectional or primary state risks stale overwrites, secret leakage, and partial-write corruption.
- **Options considered:** (1) Two-way sync between local JSON and Notion. (2) Strictly local authoritative `logs/` with single-writer locking + write-ahead recovery, and strictly one-way approval-gated Notion sync (`--plan-hash`, `dry_run: false`, `storage_adapters.notion_mcp: true`).
- **Decision:** Local `logs/applications-log.json` remains authoritative; Notion sync (`bin/notion-sync.mjs`) is one-way, offline-planned, redacted, and explicitly approved per plan hash.
- **Consequences:** Offline resilience and zero accidental remote overwrites of local application history; remote Notion dashboards require explicit `veycraft career sync` runs to refresh.
- **Related:** `bin/career-intelligence.mjs`, `bin/notion-sync.mjs`, `docs/execution-safety.md`.

## D-05 Third-party CV workspace isolation and fail-closed tarball exclusion

- **Context:** Helping another person draft a CV (`skills/27-universal-cv-builder.md`) inside the owner's workspace could contaminate owner analytics, daily caps, or Notion sync, while git/npm mistakes could leak real `context/` or `.pdf` artifacts.
- **Options considered:** (1) Rely solely on Markdown prompts to skip third-party rows. (2) Enforce deterministic isolation (`owner_scope: "third_party"`, `logs/resumes/cv-<slug>/`) in CLI analytics/sync plus `.git/hooks/pre-commit`, CI security checks, and `npm run pack:check`.
- **Decision:** Isolate third-party CVs structurally in code and fail closed across pre-commit hooks, CI audits, and npm packaging checks.
- **Consequences:** Clean separation between owner career ops and third-party CV help with deterministic PII leakage defense.
- **Related:** `bin/career-intelligence.mjs`, `bin/notion-sync.mjs`, `bin/fs-safety.mjs`, `package.json`.

## D-06 Check-only zero-dependency repo integrity & CI workflow hardening gate

- **Context:** Inline CI checks previously scanned only a subset of `bin/*.mjs` syntax, scanned only `skills/` for invisible Unicode/BiDi characters, missed broken `#anchor` / GFM table / tool-artifact checks, and left documentation counts (`ACCEPTANCE.md`, `docs/repository-audit.md`, `llms.txt`) prone to drift.
- **Options considered:** (1) Keep fragmented inline Python/Ruby snippets in `.github/workflows/validate-repo.yml`. (2) Add a single check-only, zero-dependency Node.js gate (`scripts/verify-repo-integrity.mjs`) backed by negative-probe tests (`evals/repo-integrity.test.mjs`) and workflow hardening (`persist-credentials: false`, `timeout-minutes`, `concurrency`).
- **Decision:** Enforce unified repo integrity, CI workflow hardening, syntax-check parity, secret/path hygiene, and computed doc-fact parity via `scripts/verify-repo-integrity.mjs` without altering existing CI invariants.
- **Consequences:** Cross-platform deterministic checks run identically locally and in CI with zero external dependencies; new `bin/` or doc changes must keep CI and `ACCEPTANCE.md` facts synchronized.
- **Related:** `scripts/verify-repo-integrity.mjs`, `evals/repo-integrity.test.mjs`, `.github/workflows/validate-repo.yml`.

## D-07 Local-first Freelance Mission Control CRM, intelligence & bookkeeping boundary

- **Context:** Freelance workflows previously relied on a flat Markdown table (`tracker/freelance-proposals.md`) without client evidence tracking, versioned proposal approval binding, delivery milestone/revision tracking, or multi-currency revenue analytics.
- **Options considered:** (1) Duplicate Career Intelligence application ledgers or embed third-party CRM/payment SDKs. (2) Add a zero-dependency local-first store (`logs/freelance/mission-control.json`, schema v1.0) that reuses `bin/fs-safety.mjs` and `bin/job-matching.mjs`, enforces payload-bound human approval with edit invalidation, keeps payments strictly bookkeeping-only, and migrates `tracker/freelance-proposals.md` idempotently.
- **Decision:** Keep freelance records separated from `logs/applications-log.json` under `logs/freelance/`, enforce strict state machines and explicit human approval before any proposal submission or commitment, keep client risk strictly evidence-based (zero fabricated trust scores), and restrict payment tracking to local bookkeeping.
- **Consequences:** Preserves full compatibility with job-application workflows, `dry_run: true`, `approval_mode: approve_before_submit`, zero npm dependencies, and private gitignored storage while enabling end-to-end freelance operations.
- **Related:** `docs/FREELANCE_MISSION_CONTROL.md`, `schemas/freelance-mission-control.schema.json`, `bin/freelance-store.mjs`, `bin/freelance-intelligence.mjs`, `bin/freelance-delivery.mjs`, `bin/freelance-cli.mjs`.
