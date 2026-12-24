---
name: taleo
version: "1.2.0"
description: Load when an application lands on Taleo (taleo.net / oraclecloud.com); these account-gated portals are always manual_apply + needs_review.
triggers:
  - Taleo hostname detected
requires_mcp:
  - playwright
preconditions:
  - readiness gates passed, auth verified via Playwright MCP, and context loaded
requires_skills:
  - log-and-insights
verification:
  - apply_type manual_apply and status needs_review logged with the canonical posting ID
  - no account created, no terms accepted, no Submit clicked
---
# Taleo — manual only

## When to Use & Preconditions

Use to hand Taleo jobs to the owner.

- **Load when:** Taleo hostname detected.
- **Preconditions (stop if any is false):**
  - readiness gates passed, context loaded, and auth verified via `playwright` or `veycraft cdp`
- **Requires skills:** `log-and-insights`. **MCP:** `playwright` or `veycraft cdp`.

## Deterministic Step-by-Step Execution

Detect `taleo.net` or `oraclecloud.com`. Snapshot posting and preserve canonical ID. Set `apply_type: manual_apply`, `status: needs_review`, reason: complex/account-gated portal (`max_per_platform: 0` -> `manual_handoff`). Do not create accounts, accept new legal terms, or click Submit automatically. CAPTCHA/2FA/login walls abort the run and trigger handoff. Log locally first; run one-way Notion sync only when explicitly enabled and approval-gated (`dry_run: true` default).

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

### Anti-patterns
- ❌ Creating a portal account to continue → ✅ never.
- ❌ Accepting new legal terms → ✅ owner only.
- ❌ Retrying through another login path → ✅ hand off.

### Self-verification check (before reporting this step complete)
- [ ] apply_type manual_apply and status needs_review logged with the canonical posting ID
- [ ] no account created, no terms accepted, no Submit clicked

Evidence comes from a fresh snapshot, a file read or a command exit code observed after the action (skills/meta-self-verification.md). If any box cannot be ticked, report the step as unverified or needs_review — never as done.
