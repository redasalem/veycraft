---
name: keka
version: "1.0.0"
description: Load when an application's final HTTPS hostname is *.keka.com (Keka Hire) and the hosted form must be filled, reviewed, and handed off safely at CAPTCHA/Submit.
triggers:
  - final hostname keka.com
  - fill-and-apply routes to keka
requires_mcp:
  - playwright
preconditions:
  - readiness gates passed, context loaded, and tailored CV PDF verified
  - employer and role on the Keka page match the posting
requires_skills:
  - fill-and-apply
verification:
  - keka:<jobId> or ATS URL stored in notes for duplicate checks
  - resume upload verified by filename and native alert dialogs handled cleanly
  - paused at CAPTCHA and Apply Now for human completion; receipt observed before applied
---
# Keka ATS playbook

## When to Use & Preconditions

Use only on Keka-hosted career portals (`<company>.keka.com/careers/applyjob/<id>`).

- **Load when:** final hostname ends with `.keka.com`; `fill-and-apply` routes to `keka`.
- **Preconditions (stop if any is false):**
  - readiness gates passed and verified `context/` loaded
  - employer and role on the Keka page match the posting
- **Requires skills:** `fill-and-apply`. **MCP:** `playwright` or `veycraft cdp`.

## Deterministic Step-by-Step Execution

1. Confirm final HTTPS hostname is `<company>.keka.com` matching the employer and posting; store `keka:<jobId>` in notes for 60-day deduplication.
2. Fill verified text inputs (`#firstName`, `#lastName`, `#email`, `mobilePhone.number`, `#workExperience`, `#availability`, `#currentLocation`, LinkedIn/Website URLs, and screening answers) before triggering heavy resume auto-parse when possible.
3. Upload the tailored PDF to `#resume-upload` and verify filename attachment. Note: Keka's PDF parser may emit native JS `alert("Skill already added")` dialogs for duplicate parsed skills; dismiss only benign duplicate-skill alerts and never auto-accept destructive dialogs.
4. Select verified dropdowns (`Country Code`, `Gender`, `Nationality`, `How did you learn about this opportunity?`) and pause for owner input on unverified `Current Salary` / `Expected Salary` fields.
5. **Mandatory CAPTCHA & Submit Gate:** Keka forms require `#captcha` before `Apply Now`. NEVER solve or bypass CAPTCHA; stop cleanly, present the Live DOM Read-Back Table, and hand off to the owner to enter CAPTCHA and click `Apply Now`.
6. Verify confirmation receipt before logging `status: applied` via `06-log-and-insights.md`; otherwise log `needs_review`.

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

### Anti-patterns
- ❌ Attempting to solve or bypass `#captcha` → ✅ always pause and hand off to the owner in visible Chrome.
- ❌ Fabricating Current/Expected Salary numbers → ✅ pause and ask the owner if not verified in `context/`.
- ❌ Auto-clicking `Apply Now` without human approval → ✅ stop before final Submit with Live DOM Read-Back.

### Self-verification check (before reporting this step complete)
- [ ] `keka:<jobId>` or ATS URL stored in notes for duplicate checks
- [ ] resume upload verified by filename
- [ ] paused at CAPTCHA and `Apply Now` for human completion; receipt observed before `applied`

Evidence comes from a fresh snapshot, a file read, or a command exit code observed after the action (`skills/meta-self-verification.md`).
