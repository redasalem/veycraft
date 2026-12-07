---
name: apply-url
description: Load when the owner pastes a single HTTPS job URL (/apply-url) to score, tailor, fill, and safely gate one application without broader board discovery (with manual-prep fallback if browser automation is unavailable).
---

# Veycraft Apply Single URL

1. Read `AGENTS.md` and `skills/REGISTRY.md` first.
2. Follow `.agent/workflows/apply-url.md`: run Guided Startup (`node ./bin/cli.mjs runtime --json`), audit `skills/00-interrogate-and-onboard.md` (asking concisely for any missing gates), verify auth if browser automation is active, then run `skills/02-discover-and-triage.md`, `skills/03-tailor-resume-and-verify.md`, `skills/04-fill-and-apply.md` (upload-first native `resume.pdf` + Live DOM Read-Back + `can_enter_user_review` + explicit job-specific `APPROVE`), `skills/05-outreach-and-interview-prep.md`, and `skills/06-log-and-insights.md` on that single URL.
3. If browser automation is unavailable or the portal hits Workday/Taleo/account-creation/CAPTCHA, still generate and validate the role-named native vector `resume.pdf` (`bin/pdf-engine.mjs`, or structured text draft in pure web chat), `interview-dossier.md`, and grounded copy-paste answers (`skills/fallback-no-mcp.md`) for frictionless manual submission.
