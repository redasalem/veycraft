---
name: workable
version: "1.0.0"
description: Load when an application's final HTTPS hostname is apply.workable.com (Workable) and the hosted form must be filled, reviewed, and approval-gated safely.
triggers:
  - final hostname apply.workable.com
  - fill-and-apply routes to workable
requires_mcp:
  - playwright
preconditions:
  - readiness gates passed, context loaded, and tailored CV PDF verified
  - employer and role on the Workable page match the posting
requires_skills:
  - fill-and-apply
verification:
  - workable:<shortcode> or ATS URL stored in notes for duplicate checks
  - resume upload verified by filename after auto-parse finishes
  - Live DOM Read-Back reviewed before final Submit; receipt text/URL observed after submit, else needs_review
---
# Workable ATS playbook

## When to Use & Preconditions

Use only on Workable-hosted application forms (`apply.workable.com/<org>/j/<shortcode>/`).

- **Load when:** final hostname `apply.workable.com`; `fill-and-apply` routes to `workable`.
- **Preconditions (stop if any is false):**
  - readiness gates passed and verified `context/` loaded
  - employer and role on the Workable page match the posting
- **Requires skills:** `fill-and-apply`. **MCP:** `playwright` or `veycraft cdp`.

## Deterministic Step-by-Step Execution

1. Confirm final HTTPS hostname is `apply.workable.com` matching the employer and role; store `workable:<shortcode>` and canonical URL in notes for 60-day deduplication.
2. Switch to the **Application** tab (if the page opens on Overview) and snapshot all visible fields before interacting.
3. **Upload CV first:** attach the tailored PDF (`<First>-<Last>-<Role>-<Company>.pdf`) to the resume file input and wait for Workable's autofill parser to settle before filling text fields so parsed values do not overwrite edits.
4. **Standard contact fields:** fill `First name`, `Last name`, `Email`, `Phone`, `Headline`/`Summary`, and `Address`/`Location` strictly from verified `context/`.
5. **Screening questions & Yes/No pills:** answer each required screening question honestly from verified facts (`YES`/`NO` toggle buttons, dropdowns, salary expectations with currency, LinkedIn/GitHub/Portfolio URLs, and optional References PDF upload). Never fabricate experience or work authorization; pause and ask the owner for any unknown required question.
6. **Mandatory CAPTCHA & Submit Gate:** if a CAPTCHA, hCaptcha, reCAPTCHA, or Cloudflare Turnstile appears, STOP immediately and hand off to the owner (never bypass). Always stop before clicking **Submit application**, present the 6-line review card + Live DOM Read-Back Table, and require explicit one-time human approval (`veycraft cdp approve-submit` or manual click).
7. After human-approved submission, verify the confirmation page (`Your application has been submitted successfully.`) before logging `status: applied` via `06-log-and-insights.md`; otherwise log `needs_review`.

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

### Anti-patterns
- ❌ Filling contact fields before Workable's resume autofill finishes → ✅ upload CV first, wait, then re-snapshot and fill.
- ❌ Guessing Yes/No screening answers or salary expectations → ✅ use verified facts or pause for owner input.
- ❌ Attempting to bypass CAPTCHA or auto-clicking Submit → ✅ pause at CAPTCHA and stop before Submit for human approval.

### Self-verification check (before reporting this step complete)
- [ ] `workable:<shortcode>` or ATS URL stored in notes for duplicate checks
- [ ] resume upload verified by filename after the auto-parse wait
- [ ] receipt text/URL observed after submit, else `needs_review`

Evidence comes from a fresh snapshot, a file read, or a command exit code observed after the action (`skills/meta-self-verification.md`).
