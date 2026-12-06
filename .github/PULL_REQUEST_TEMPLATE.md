## Summary
Describe the Markdown skill, ATS fixture, platform playbook, IDE integration, documentation, or zero-dependency CLI improvement in this PR.

## Professionalism impact
Explain in 2–4 bullets how this PR makes Veycraft safer, clearer, more consistent, or easier for first-time contributors and users (not only "adds a feature").

## Risk / non-goals
- What this PR intentionally does **not** change:
- Any behavior or check that becomes stricter (call it out):

## Checklist
- [ ] **Zero-Dependency Core Standard:** `package.json` preserves `"dependencies": {}` and `"devDependencies": {}`; no backend servers, databases, SaaS wrappers, or npm packages added.
- [ ] **Acceptance Contract:** Change matches [`ACCEPTANCE.md`](../ACCEPTANCE.md) (update that file if you change a non-negotiable invariant).
- [ ] **Skill Contract (if adding/editing skills):** Includes all 8 YAML frontmatter keys (`name`, `version`, `description`, `triggers`, `requires_mcp`, `preconditions`, `requires_skills`, `verification`) and the 3 mandatory H2 sections (`When to Use & Preconditions`, `Deterministic Step-by-Step Execution`, `Anti-Patterns (What NEVER To Do) & Self-Verification Check`), with `skills/REGISTRY.md` and `skills/skills-manifest.json` updated.
- [ ] **Accessibility & Safe Wedge:** Platform/ATS playbooks use `browser_snapshot` roles/labels/refs (no brittle CSS selectors), preserve unconditional job-specific `APPROVE`, and include zero CAPTCHA/ToS bypasses.
- [ ] **Safety & Privacy:** No real CVs, personal `context/` files, `logs/`, `*.pdf`, `.env`, cookies, `browser-profile/`, personal emails/tokens, or local user paths included; new `targets.yaml.example` entries ship with `enabled: false`; examples stay 100% synthetic.
- [ ] **CI Hardening (if editing `.github/workflows/`):** Preserves minimal `permissions:`, `timeout-minutes:`, `persist-credentials: false` on read-only checkouts, full 40-char commit-SHA action pins with version comments, and zero untrusted `${{ github.event.* }}` inside `run:`/`script:`.
- [ ] **Negative-Test Proof (for bug fixes / new guards):** New or updated tests fail when the fix/guard is removed and pass with it.
- [ ] **Verified Locally:** `node scripts/verify-repo-integrity.mjs`, `npm run prepublishOnly` (`node --check`, `npm test`, `npm run pack:check`), and `git diff --check` pass.

## Test plan
List the exact commands you ran and the expected results (e.g., `node scripts/verify-repo-integrity.mjs` -> `0 findings`; `npm test` -> `20/20` baseline, `20/20` live-eval, `240/240` journey/unit suites; `npm run pack:check` -> `OK`).
