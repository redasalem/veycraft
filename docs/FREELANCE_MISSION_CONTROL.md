# Veycraft — Freelance Mission Control Architecture

Freelance Mission Control extends Veycraft into a local-first, zero-dependency freelance CRM, business intelligence, proposal preparation, delivery tracking, and bookkeeping analytics system while preserving every existing job-application workflow and human approval control.

Related: [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) · [`docs/DECISIONS.md`](DECISIONS.md) · [`schemas/freelance-mission-control.schema.json`](../schemas/freelance-mission-control.schema.json) · [`skills/56-freelance-offer-radar-and-batch-bidder.md`](../skills/56-freelance-offer-radar-and-batch-bidder.md) · [`skills/55-freelance-profile-and-service-publisher.md`](../skills/55-freelance-profile-and-service-publisher.md)

## 1. Reuse vs. New Capabilities

| Area | Reused Infrastructure | New Freelance Mission Control Layer |
|---|---|---|
| Filesystem safety & atomic I/O | `bin/fs-safety.mjs` (`writeAtomic`, `refuseSymlink`, `isWithinDir`, `isObj`) | Nonce-safe single-writer lock (`logs/freelance/.mission-control.lock`) & backup recovery |
| Candidate skill matching & floor | `bin/job-matching.mjs` (`loadCandidateMatchContext`, `normalizeSkillName`, `findSkillMentionInText`, `parseExplicitSalary`) | Freelance opportunity fit, budget feasibility, deadline realism & suspicious-brief analysis |
| Anti-slop & analytics discipline | `bin/career-intelligence.mjs` (`BANNED_AI_CLICHES`, `MIN_SAMPLE_SIZE = 5`) | Freelance conversion, multi-currency bookkeeping revenue, delivery variance & loss-reason analytics |
| Guardrails & privacy | `config/guardrails.yaml` (`dry_run: true`, `approval_mode: approve_before_submit`), `.gitignore` (`logs/`, `tracker/`) | Proposal payload-bound approval (`approval_payload_sha256`), automatic edit-invalidation, gitignored store |
| Existing playbooks | `skills/55-freelance-profile-and-service-publisher.md`, `skills/56-freelance-offer-radar-and-batch-bidder.md`, `tracker/freelance-proposals.md` | Integrated `veycraft freelance` CLI commands + idempotent migration from `tracker/freelance-proposals.md` |

## 2. Local-First Private Storage

All runtime freelance records live strictly inside gitignored directories excluded from Git commits and npm tarballs (`npm run pack:check`):

- `logs/freelance/mission-control.json` — authoritative structured JSON store (schema `v1.0`).
- `logs/freelance/.mission-control.lock` — PID + nonce single-writer lock with dead-PID recovery.
- `logs/freelance/backups/` — automatic pre-migration and pre-recovery snapshots.
- `logs/freelance/analytics/freelance-analytics.json` and `freelance-report.md` — generated only when `--write` is requested.
- `tracker/freelance-proposals.md` — preserved untouched for backward compatibility; imported via `veycraft freelance migrate --dry-run | --apply`.

## 3. Data Model & Deterministic State Machines

The schema ([`schemas/freelance-mission-control.schema.json`](../schemas/freelance-mission-control.schema.json)) defines six linked entity collections:

1. **Opportunities (`fopp_*`)** — deduplicated via canonical `source_key` (normalized URL or `platform::title::client`) and `fingerprint`.
   - Lifecycle: `discovered -> evaluated -> shortlisted -> proposal_drafted -> proposal_submitted -> negotiating -> won | lost | rejected | skipped | archived`.
2. **Clients (`fcli_*`)** — stores only verifiable recorded evidence (`payment_verified`, `hire_rate_pct`, `total_spent`, `past_hires`, `rating`, `communication_channel`, `verified_signals`, `risk_flags`). Unknown fields remain `null` and are never converted into invented trust scores.
3. **Proposals (`fprp_*`)** — versioned drafts (`versions[]`), offered price, currency, delivery estimate, deliverables, exclusions, clarification questions, negotiation notes, and explicit human approval state.
   - Lifecycle: `draft -> ready_for_approval -> approved -> submitted -> shortlisted -> negotiating -> accepted | rejected | withdrawn | expired`.
   - **Approval Binding & Invalidation:** Approving binds `approval_payload_sha256` to exact version text, offered price, currency, delivery days, deliverables, and exclusions. Any revision or edit automatically invalidates approval (`approved: false`, `invalidated_reason: "edited_after_approval"`). Corrections never constitute approval.
4. **Conversations & Follow-Ups (`fmsg_*`)** — inbound client responses, outbound drafts, response categories, and scheduled/overdue/completed follow-up reminders (zero automatic external sending).
5. **Projects (`fproj_*`)** — created from accepted proposals with formal scope agreements, milestones, tasks/deliverables, client feedback/revision rounds (`in_scope` / `out_of_scope` / `unknown` with revision-limit tracking), completion evidence, status history, and closure records.
   - Lifecycle: `onboarding -> active -> in_review -> revision_requested -> delivered -> completed` (plus `on_hold`, `cancelled`, `disputed`).
6. **Payments (`fpay_*`, bookkeeping only)** — tracks scheduled, invoiced, partial, paid, overdue, and cancelled amounts per project/milestone grouped strictly by ISO currency code. Zero payment processing, wallet custody, or financial API integrations.

## 4. Migration & Error Recovery Rules

- **Legacy Tracker Migration:** `veycraft freelance migrate --dry-run` parses pipe-delimited rows from `tracker/freelance-proposals.md` without modifying files; `--apply` writes a backup snapshot first, deduplicates idempotently by URL/platform/title, maps legacy statuses (`submitted`, `dry_run`, `needs_review`, `skipped`) to canonical states, and preserves the original Markdown tracker untouched.
- **Corrupted State Recovery:** If `logs/freelance/mission-control.json` is unreadable or fails schema validation, mutating operations fail closed rather than silently overwriting data. `veycraft freelance recover` quarantines the corrupt file under `logs/freelance/backups/` and restores the latest valid backup (or initializes a clean empty store if no backup exists).

## 5. CLI Command Surface (`veycraft freelance`)

| Command Group | Subcommands |
|---|---|
| Setup & Maintenance | `help`, `status`, `migrate [--dry-run \| --apply]`, `recover` |
| Opportunities | `opp add`, `opp update`, `opp list`, `opp show`, `opp transition` |
| Clients | `client add`, `client update`, `client list`, `client show`, `client risk` |
| Proposals | `proposal create`, `proposal revise`, `proposal list`, `proposal show`, `proposal review`, `proposal approve`, `proposal submit`, `proposal status` |
| Responses & Follow-Ups | `response add`, `response list`, `followup list`, `followup schedule`, `followup complete` |
| AI Business Intelligence | `evaluate <opp_id>`, `draft <opp_id>` |
| Delivery & Bookkeeping | `project create`, `project list`, `project show`, `project transition`, `project milestone`, `project task`, `project revision`, `project evidence`, `project close`, `payment add`, `payment update`, `payment list` |
| Analytics & Reports | `analytics [--write]`, `report [--write]` |
