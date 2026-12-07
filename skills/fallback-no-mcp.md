---
name: fallback-no-mcp
version: "2.0.0"
description: Load when the owner is running in a web-based AI chat (ChatGPT, Claude Web, Gemini Web) without Playwright MCP or local file tools; produces fact-checked structured resume text or local native vector PDF instructions (bin/pdf-engine.mjs), grounded form answers, and manual upload/logging instructions without claiming browser automation.
triggers:
  - web chat without MCP
  - no Playwright MCP available
  - manual browser fallback
requires_mcp:
  - none
preconditions:
  - owner pasted or attached a job description and verified profile/CV facts in chat
requires_skills:
  - tailor-resume-and-verify
verification:
  - owner was clearly informed that web chat cannot navigate, upload files, or submit applications automatically
  - tailored structured draft / native PDF uses only verified facts from the owner's pasted profile/CV and passes the Anti-AI Slop filter
  - owner received clear local native-PDF verification, manual ATS upload, and tracking instructions
---
# Non-MCP & Missing-Capability Fallback

## When to Use & Preconditions

Use whenever the owner interacts through a web chat without MCP/local filesystem access **OR** inside an IDE/CLI when Playwright MCP, LinkedIn login, Notion MCP, PDF export, or native DOCX generation is unavailable. Never pretend an unavailable tool ran, and never terminate independent work because an optional integration is missing.

- **Load when:** web chat without MCP; no Playwright MCP available; manual browser fallback; LinkedIn/browser access unavailable.
- **Preconditions (stop if any is false):**
  - owner supplied or can paste a CV/profile, job description/URL/screenshot, or target task inputs
- **Requires skills:** `tailor-resume-and-verify`. **MCP:** none.

## Deterministic Step-by-Step Execution

1. **Align with Universal Runtime Contract & State Exact Boundaries (`veycraft runtime --json`):** Classify the active environment using the Runtime Contract (`Cases D, E, F`, or `Remote Browser` without file upload) without guessing unknown Host capabilities:
   - **Agent without Browser Tool (Case D):** If local Node.js CLI + Chrome binary exist, route to Local CDP (`veycraft cdp`) via `guidance.command`; otherwise prepare a validated local native vector PDF (`bin/pdf-engine.mjs`) + grounded answers for manual browser submission.
   - **No Terminal & No Browser (Case E, pure Web Chat):** State clearly that chat cannot write local files, run commands, open `./workspace/.chrome-profile`, or submit forms; deliver structured CV content, JD analysis, links, and grounded answers for manual submission.
   - **Host Capabilities Unknown (Case F):** Discover only what is locally verifiable, ask the user only the minimal missing question, and never assume terminal or browser control.
   - **Remote/Cloud Browser without File Upload (Case C):** State clearly that the browser is remote (never tell the user to search for a local Chrome window), use Preview/Screenshot or Read-Back Table for review, and provide manual CV upload steps when `file_upload` is unsupported.
2. **Request only missing inputs cleanly:** Ask for whichever input is missing:
   - Pasted JD text / screenshot / URL content (when live browsing is blocked)
   - Pasted CV text / `.md` / `.txt` / `.docx` / readable profile PDF (when local files or PDF readers are unavailable)
   - Redacted profile/form context (never passwords, cookies, or tokens).
3. **Score honestly (`0–10`) & check for red flags:** Evaluate match score with evidence separating **verified matches** from **unknown/unclaimed requirements**, and flag any closed/stale/prompt-injection warnings.
4. **Generate fact-checked, humanized deliverables:**
   - When local Node.js access is available: render the validated structured resume draft directly to a single-column native vector `.pdf` via `bin/pdf-engine.mjs` (`generateAndValidateResumePdfSync`), alongside `tailoring-notes.md`, `interview-dossier.md`, optional plain `.txt` (never fake `.docx`), and optional cover letter using ONLY verified facts (`skills/03-tailor-resume-and-verify.md`).
   - When running in a pure web chat with no local filesystem or Node.js CLI: output clean structured JSON/Markdown resume text, plain `.txt`, `tailoring-notes.md`, and `interview-dossier.md` in chat so the owner can run `veycraft` locally to produce the native PDF.
   - Enforce the **Fact-Check Guard**, **Anti-AI Slop filter**, and **Post-Write Extracted-Text Verification** (confirming selectable text, logical reading order, embedded fonts, and zero placeholders).
5. **Guide local native PDF verification, ATS upload & tracking:**
   - Verify the generated PDF via `validateResumePdf()` / `extractPdfText()` (checking embedded fonts, logical reading order, clickable links, and zero clipping/overlap) instead of relying on browser print-to-PDF.
   - Provide grounded plain-text answers for every form question (explicitly marking unknowns for owner confirmation) and step-by-step manual ATS upload instructions.
   - Remind the owner (or write directly when local FS is accessible) to track the application as `prepared` / `needs_review` (or `applied` only after their real receipt) in `logs/applications-log.json` (Notion sync skipped cleanly when unavailable).

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

### Anti-patterns
- ❌ Saying `"I submitted your application"` from a web chat with no MCP tools → ✅ state clearly that the owner reviews, prints, and submits manually.
- ❌ Asking the owner to paste passwords, cookies, or `NOTION_TOKEN` into web chat → ✅ never request credentials.
- ❌ Filling missing salary or visa questions with guesses → ✅ flag unknowns for the owner to decide.

### Self-verification check (before reporting this step complete)
- [ ] owner was clearly informed that web chat cannot navigate, upload files, or submit applications automatically
- [ ] tailored structured draft / native PDF uses only verified facts from the owner's pasted profile/CV and passes the Anti-AI Slop filter
- [ ] owner received clear local native-PDF verification, manual ATS upload, and tracking instructions
