---
name: tailor-resume-and-verify
version: "3.1.0"
description: Load when tailoring or revising a CV or cover letter (/quick-tailor, /tailor-cv, Tier A pre-generation, or standalone CV edits); performs deep semantic JD analysis, builds a 4-tier evidence dossier, ranks projects and experiences for the target role, writes an original fact-grounded structured resume draft (schemas/tailored-cv-draft.schema.json), validates it deterministically via bin/cv-intelligence.mjs + bin/cv-tailor.mjs, renders a genuine vector PDF via bin/pdf-engine.mjs (zero HTML/browser intermediary), and reports 5-dimension ATS quality plus remaining gaps.
triggers:
  - /tailor-cv <url>
  - /quick-tailor
  - Tier A pre-generation
  - eligible job before form upload
  - revise tailored CV or export native PDF
requires_mcp:
  - none
optional_mcp:
  - none
preconditions:
  - owner-verified context/profile.md, context/cv.md, and context/resume-data.json loaded OR verified candidate facts confirmed in the current session
  - full expanded job description captured (or standalone CV revision requested)
requires_skills:
  - resume-ingestion
  - ats-keyword-heatmap
  - recruiter-brand-and-domain-intelligence
verification:
  - evidence map links every tailored bullet and summary claim to an exact verified fact from confirmed candidate data
  - fact-check audit confirmed 0 unverified percentages, currency amounts, multipliers, years, dates, employers, degrees, or tools
  - humanized prose contains 0 banned AI-slop clichés and no prose em-dashes
  - native PDF generated directly via bin/pdf-engine.mjs (zero HTML/browser intermediate), with embedded fonts, selectable text, logical reading order, clickable verified links, and clean 1-page or balanced multi-page layout
  - generated PDF and extracted text were inspected before presenting to the user, and material changes plus remaining weaknesses/gaps were explained honestly
---
# Pure AI Tailoring, Native PDF Generation & Verification

## When to Use & Preconditions

Use for job-specific tailoring (`/quick-tailor`, `/tailor-cv`, Tier A pre-generation) and standalone CV improvements (never submits applications). Works 100% locally and offline from `context/` or verified session facts — no browser login or HTML intermediary required.

- **Load when:** `/tailor-cv <url>`; `/quick-tailor`; Tier A pre-generation; eligible job before form upload; revise tailored CV or export native PDF.
- **Native PDF & Genuine OOXML `.docx` Local Policy:** All CV PDFs are generated **directly from validated structured data** via Veycraft's zero-dependency native PDF engine (`bin/pdf-engine.mjs`, `bin/pdf-ttf.mjs`, `bin/pdf-bidi.mjs`) with bundled OFL-1.1 fonts (`IBM Plex Sans Arabic` Regular & Bold), UAX #9 BiDi, and Arabic contextual shaping. When the user requests an editable Word resume, generate a **genuine OOXML `.docx`** via `bin/docx-engine.mjs` (`generateAndValidateResumeDocxSync`, enforcing explicit LTR `<w:bidi w:val="0"/>` + `<w:jc w:val="left"/>` for English CVs so Arabic-locale Word never right-aligns them). **Never use HTML, CSS, fake `.docx`, or a headless browser (`Page.printToPDF` / `Ctrl+P`) to design or render CVs**, and never upload private CVs to external third-party web tools.
- **Preconditions (stop if any is false):**
  - verified candidate facts loaded from `context/` OR confirmed directly in the active session (`skills/01-resume-ingestion.md`)
  - full expanded job description captured (or standalone CV revision requested)
- **Requires skills:** `resume-ingestion`, `ats-keyword-heatmap`, `recruiter-brand-and-domain-intelligence`. **MCP:** none.

## Deterministic Step-by-Step Execution

### 0. No-Nagging Silent Resolution Order & Preflight Gate
Before asking the user for any missing fact, silently check all **4 verified sources in order**:
1. `context/form-answers.yaml`, `context/preferences.yaml`, `context/resume-data.json`, and `context/brief.json`.
2. `context/cv.md`, `context/profile.md`, and (for owner CVs only) `context/github-projects.md`.
3. **GitHub profile & repositories via `gh` CLI** (read-only if authenticated).
4. **LinkedIn profile data** (read-only if cached locally or already open).
- Ask the user ONLY if a mandatory fact or metric is genuinely missing from all 4 sources. Persist confirmed additions cleanly to `context/` without overwriting the original CV.
- **Preflight Gate (< 5 s):** Skip closed postings, 60-day duplicates in `logs/applications-log.json`, or Step 2.5 dealbreakers immediately with zero CV generation. For qualified open roles that hit a human-only portal wall (`manual_handoff`), still prepare and verify the role-named PDF so it is ready on disk.
- **Zero-Question CV Selection (`reuse_cv_threshold: 8.5`, `tailor_cv_threshold: 6.5`):**
  - **Strong Direct Match (`score >= 8.5/10` and core stack covered):** Retrieve/generate the cached native baseline PDF via `node ./bin/cli.mjs brief --ensure-baseline-pdf --json`, copy it to a clean `<Candidate-Name>-<Target-Role>.pdf` under `logs/resumes/`, and attach it.
  - **Tailor Needed (`6.5–8.4/10` or distinct JD emphasis):** Run Steps 1–5 below to build and verify a role-specific native PDF.

### 1. Semantic Job Analysis, Evidence Dossier & Tailoring Strategy (AI Reasoning Layer)
1. **Deep Job Description Analysis (`bin/cv-intelligence.mjs` `analyzeJobDescription`):** Analyze the JD semantically — identify job title, seniority, job family, core responsibilities, **required vs. preferred skills** (never treat preferred as mandatory), architecture expectations, product/business domain, expected engineering outcomes, collaboration expectations, experience requirements, and unmet gaps.
2. **Evidence-Grounded Candidate Dossier (`buildCandidateEvidenceDossier`):** Pull only authorized sources (`context/cv.md`, `context/resume-data.json`, `context/profile.md`, code-verified entries in `context/github-projects.md`, and `user_confirmed_additions`). Classify every fact into **(1) owner-verified**, **(2) user-confirmed additions**, **(3) inferred/unverified**, or **(4) missing information**. Distinguish actual GitHub code/contributions from unverified README claims.
3. **Job-Specific Strategy & Intelligent Project Ranking (`buildTailoringStrategy`):**
   - Rank **projects** specifically for the target role (never blindly keep original project order when another verified project is a stronger match).
   - Organize **skills** into 4 tiers: `strongly_evidenced_core`, `relevant_supporting`, `additional_technologies`, and `requires_confirmation` (omitted from CV).
   - Decide section emphasis (experience-forward vs. project-forward for project-led / limited-experience profiles) without silently dropping major verified employment history.
4. **Professional Resume Writing (`schemas/tailored-cv-draft.schema.json` `authoredDraft`):**
   - **Professional Summary:** Write an original, concise 2–3 sentence summary communicating genuine identity, relevant seniority/experience, verified technical strengths, and strongest supporting achievement aligned to the target role. **NEVER** append generic keyword lists like `"Relevant verified stack for this role: ..."`.
   - **Experience Bullets:** Rewrite verified bullets for clarity and action-oriented impact (what was built/improved, technical approach, real contribution, verified outcome) without inventing any metric, percentage, team size, revenue, responsibility, or tool.
   - **Projects:** Present top-ranked projects explaining what each actually does, verified technical decisions, relevant technologies, and truthful contribution.
   - Target a crisp **1-page A4 PDF** (`< 8` yrs) or **balanced 2-page A4 PDF** (`>= 70%` fill on page 2); never leave 1–8 orphan lines on page 2.

### 2. Anti-Hallucination Fact-Check Guard & Anti-AI Slop Filter (Mandatory)
- **Numbers, Metrics & Entities:** Verify every `%`, currency amount (`$`, `€`, `£`), multiplier, headcount, year count, employer, title, `YYYY-MM` date, degree, and skill against `context/profile.md`, `context/resume-data.json`, and confirmed session facts. Block any unverified claim and list unmet JD requirements honestly in `tailoring-notes.md` (never add forbidden or unverified skills to the CV).
- **Banned AI Clichés (keep synced with `bin/career-intelligence.mjs` `BANNED_AI_CLICHES`):** `delve`, `testament`, `tapestry`, `spearheaded`, `synergy`, `thrilled to apply`, `fast-paced environment`, `moreover`, `furthermore`, `leveraged`, `orchestrated`, `passionate about`, `dynamic environment`, `proven track record`, `hit the ground running`, `deeply excited`, `results-driven`, `seasoned professional`, `dynamic team player`.
- **Prose Hygiene:** Use **0 em-dashes (`—`)** inside prose sentences and **0 unresolved `{{...}}` placeholders**.

### 3. Deterministic Grounding Validation & Native PDF Generation
- Create folder `logs/resumes/<company-slug>-<role-slug>-<job-id-slug>/` (or `logs/resumes/quick-tailor-<slug>/` / `logs/resumes/cv-<slug>/`) and compute the role-specific slug `<Candidate-Name>-<Exact-Target-Role-Title>`.
- Pass the AI-authored structured draft (`authoredDraft` conforming to `schemas/tailored-cv-draft.schema.json`) into `generateApplicationPreparationPackage()` (`bin/cv-tailor.mjs`). Deterministic validation (`validateAndGroundAuthoredDraft` in `bin/cv-intelligence.mjs`) verifies schema compliance, blocks any invented metrics/employers/forbidden skills/clichés, and then `bin/pdf-engine.mjs` renders the native vector A4 PDF directly (zero HTML/browser involvement).
  - Keep user-confirmed additions distinguishable from original source facts, and preserve the original CV untouched.
- Save supporting audit deliverables inside `logs/resumes/<folder>/`:
  - `<Candidate-Name>-<Target-Role>.pdf` (or `resume.pdf` in automated preparation packages) — native vector PDF, upload-ready
  - `change-report.md` & `tailoring-notes.md` — structure rationale, before/after summary/bullet/project comparisons, 4-tier skill organization, strongly/partially/unmet requirements, and 5-dimension ATS quality scorecard (`evaluateAtsQuality`).
  - Optional plain-text copy (`<Candidate-Name>-<Target-Role>.txt`) only when a portal explicitly asks to paste plain text.
  - **Cover Letter (ONLY if requested):** Draft ~150–220 grounded words in chat and wait for owner approval before saving/using.

### 4. Inspect Generated PDF, Extracted Text & 5-Dimension ATS Honesty Check (Mandatory Before Presenting)
Before presenting the PDF to the user, verify all **5 separate ATS quality dimensions** via `evaluateAtsQuality()` / `validateResumePdf()` / `extractPdfText()` (never equate keyword coverage with ATS compatibility):
1. **Job Keyword Coverage** (required vs. preferred tracked separately with explicit `matched/total` formula).
2. **Evidence Coverage** (strongly evidenced in bullets/projects vs. partially evidenced vs. unmet requirements).
3. **Resume Readability & Structure** (single-column, concise boilerplate-free summary, clear hierarchy, zero AI clichés).
4. **PDF Extraction & Reading Order** (valid `%PDF-` / `%%EOF`, embedded OFL-1.1 fonts `/FontFile2` + `/CIDToGIDMap` + `/ToUnicode`, actual `extractPdfText()` in logical reading order including Arabic/mixed lines, clickable `/URI` annotations, `overflow_count === 0`, `overlap_count === 0`, `orphan_heading_count === 0`).
5. **Factual Integrity** (0 fabricated metrics/skills/employers, original CV untouched, `submission_authorized: false`).
- Explain clearly to the user: (a) what changed and why (before/after), (b) verified strengths & ranked projects aligned to JD priorities, and (c) **remaining weaknesses / unmet requirements** honestly.
- When preparing a tracked application in `logs/applications-log.json`, run `node ./bin/cli.mjs career prepare --job-id "<job_id>" [--cv-version-id <id>] [--ats-before <pct>] [--ats-after <pct>] [--json]`. Reviewing or approving a tailored CV **never** authorizes final application submission.

### 5. Iterative Revisions Without Restarting
When the user requests changes (*"tighten the summary"*, *"adjust bullet 2"*, *"switch to Arabic"*), update ONLY the requested section in the structured draft using verified facts, re-render via `bin/pdf-engine.mjs`, re-inspect extracted text and layout metrics, and report exact paths + what changed.

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

### Anti-patterns
- ❌ Rendering a CV PDF through HTML, CSS, or Chrome `Page.printToPDF` / `Ctrl+P` → ✅ render directly from structured data via `bin/pdf-engine.mjs`.
- ❌ Claiming a PDF is ATS-compatible merely because it contains JD keywords → ✅ inspect extracted text, logical reading order, embedded fonts, single-column structure, and link annotations.
- ❌ Inventing `"improved performance by 40%"`, adding unverified `"Kubernetes"`, or upgrading inferred skills to verified → ✅ keep only verified facts and report missing requirements honestly under True Gaps.
- ❌ Leaving AI-slop clichés, prose em-dashes, or `{{...}}` placeholders in the PDF → ✅ sanitize and verify via `validateResumePdf()`.
- ❌ Modifying the original CV or auto-submitting an application after CV review → ✅ keep original CV untouched and require fresh explicit per-application `APPROVE` before submission.

### Self-verification check (before reporting this step complete)
- [ ] evidence map links every tailored bullet and summary claim to an exact verified fact from confirmed candidate data
- [ ] fact-check audit confirmed 0 unverified metrics, dates, employers, degrees, or tools and 0 banned AI clichés
- [ ] native vector PDF was generated directly via `bin/pdf-engine.mjs` (zero HTML/browser intermediate) with embedded fonts, zero clipping/overlap/orphan headings, and clickable verified links
- [ ] extracted PDF text and logical reading order were inspected, and material changes plus remaining weaknesses were explained clearly to the user

### Stage-to-Stage Handoff After Tailoring
1. **If the owner already selected this job to prepare (`APPLY <n>`):** Proceed into non-submitting form preparation in `skills/04-fill-and-apply.md` (attach verified role-named PDF, fill verified fields, and stop before Submit for Live DOM Read-Back and explicit `APPROVE`).
2. **If standalone tailoring (`/tailor-cv` or `/quick-tailor`):** Close in the user's active language with **Completed** (exact PDF/notes paths + extracted-text verification pass + key changes/gaps) and **Next Action** (offer form preparation or targeted section edits).
