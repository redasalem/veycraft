---
name: smartrecruiters
version: "1.2.0"
description: Load when an application's final HTTPS hostname is jobs.smartrecruiters.com (SmartRecruiters) and the hosted form must be filled, reviewed and submitted safely.
triggers:
  - final hostname jobs.smartrecruiters.com
  - fill-and-apply routes to smartrecruiters
requires_mcp:
  - playwright
preconditions:
  - readiness gates passed, auth verified via Playwright MCP, and context loaded
  - employer and role on the ATS page match the posting
requires_skills:
  - fill-and-apply
verification:
  - smartrecruiters:<id> or ATS URL stored in notes for duplicate checks
  - resume upload verified by filename after the auto-parse wait
  - receipt text/URL observed after submit, else needs_review
---
# SmartRecruiters ATS playbook

## When to Use & Preconditions

Use only on SmartRecruiters-hosted forms.

- **Load when:** final hostname jobs.smartrecruiters.com; fill-and-apply routes to smartrecruiters.
- **Preconditions (stop if any is false):**
  - readiness gates passed, auth verified via Playwright MCP, and context loaded
  - employer and role on the ATS page match the posting
- **Requires skills:** `fill-and-apply`. **MCP:** `playwright` or `veycraft cdp`.

## Deterministic Step-by-Step Execution

1. Confirm final HTTPS hostname is jobs.smartrecruiters.com, matching the employer and the posting; lookalike/mismatched domains go to review. Use owner-approved board URLs, never submit to these template homepages.
2. Open company role link and numeric posting ID. I am interested may open a modal/application flow. Continue without account only if offered explicitly; no social sign-in or new account creation.
3. Capture employer, role, location, full requirements and stable smartrecruiters:id. For redirects retain original discovery job_id; store ATS URL in notes to avoid duplicate submissions across boards.
4. Snapshot form before each interaction; use labels/roles/refs with random 3–9 second pacing. Upload through 04-fill-and-apply.md. Verify resume filename and only owner-approved contact/legal answers.
5. Unknown required field, account requirement, CAPTCHA, 2FA or inaccessible upload is NOT a reason to invent answers or inject DOM code. Unknown field -> review; CAPTCHA/2FA -> abort entire run.
6. Next/Continue can be irreversible: inspect accessible text. Before any submitting action reserve journal, validate and re-read caps/deduplication. Always stop before final Submit, present the 6-line review card + Live DOM Read-Back Table, and require explicit one-time human approval (`veycraft cdp approve-submit` -> `--approval-token` or manual click; `dry_run: true` default). Verify confirmation URL/text and receipt before updating `applied`; uncertain -> `needs_review`.
7. Use `06-log-and-insights.md` for local-first write and optional one-way approval-gated Notion sync (never automatic). Never retry a timed-out submission automatically.

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

### Anti-patterns
- ❌ Filling fields before the resume auto-parse finishes → ✅ upload first, wait, re-snapshot.
- ❌ Treating "Next" as harmless → ✅ read its accessible text; it may submit.
- ❌ Injecting DOM code to reach a hidden input → ✅ use the visible upload control or hand off.

### Self-verification check (before reporting this step complete)
- [ ] smartrecruiters:<id> or ATS URL stored in notes for duplicate checks
- [ ] resume upload verified by filename after the auto-parse wait
- [ ] receipt text/URL observed after submit, else needs_review

Evidence comes from a fresh snapshot, a file read or a command exit code observed after the action (skills/meta-self-verification.md). If any box cannot be ticked, report the step as unverified or needs_review — never as done.
