---
name: universal-cv-builder
version: "2.0.0"
description: Load whenever building, rebuilding, auditing, or iteratively updating a professional ATS-ready PDF CV for ANY person (repo owner or third party, tech or non-tech, fresh graduate or senior, English/Arabic/bilingual, with or without an existing CV); enforces workspace isolation, fact-confirmation gates, native vector PDF rendering via bin/pdf-engine.mjs (zero HTML/browser intermediary), extracted-text verification, and persistent revision state.
triggers:
  - create a CV for someone or from scratch
  - build a professional CV with or without an existing resume
  - rebuild, upgrade, or iteratively revise a saved CV
  - non-tech, fresh-graduate, or third-party CV creation
requires_mcp:
  - none
optional_mcp:
  - none
preconditions:
  - user requested creating, rebuilding, or revising a CV for themselves or another person
requires_skills:
  - resume-ingestion
  - tailor-resume-and-verify
  - recruiter-brand-and-domain-intelligence
  - meta-self-verification
verification:
  - third-party CVs are strictly isolated under logs/resumes/cv-<person-slug>/ without modifying owner context/ files
  - Fact Table was explicitly confirmed before final rendering with 0 fabricated metrics, dates, titles, degrees, or tools
  - section order, standard ATS headings, bullet quality, Anti-AI Slop filter, and 1-page or balanced multi-page budget passed
  - cv-profile.json, cv-changelog.md, native vector resume.pdf (via bin/pdf-engine.mjs, zero HTML/browser intermediary), and optional resume.txt were verified including extracted text and logical reading order
---
# Universal Professional Native-PDF CV Builder & Revision Standard

## When to Use & Preconditions

Use as the canonical rulebook whenever creating a professional ATS-oriented PDF CV from scratch (no prior CV), rebuilding an existing CV, or making iterative revisions — for **any person** (owner or third party), **any field** (tech or non-tech), **any seniority** (student/fresh grad to executive), and **any language** (English LTR, Arabic RTL, or mixed bilingual). No `/setup` or browser login is required.

- **Load when:** `create a CV for someone or from scratch`; `build a professional CV with or without an existing resume`; `rebuild, upgrade, or iteratively revise a saved CV`; `non-tech, fresh-graduate, or third-party CV creation`.
- **Preconditions (stop if any is false):**
  - user requested creating, rebuilding, or revising a CV for themselves or another person
- **Requires skills:** `resume-ingestion`, `tailor-resume-and-verify`, `recruiter-brand-and-domain-intelligence`, `meta-self-verification` (plus `multilingual-adaptation` if Arabic/bilingual/EU). **MCP:** none.

## Deterministic Step-by-Step Execution

### 1. Workspace Isolation & Mode Detection
- **Determine Subject:** Confirm whether the CV is for **(a) the repo owner** or **(b) another person (third party)**.
  - **Third-Party Isolation Rule:** If building for another person, **NEVER** read from, mix with, or overwrite `context/profile.md`, `context/cv.md`, or `context/resume-data.json`. Save all files strictly inside `logs/resumes/cv-<person-slug>/`. If tracked in `logs/cv-versions.json`, mark `owner_scope: "third_party"` so third-party CVs stay strictly excluded from owner analytics and Notion sync.
  - **Revision Check First:** If `logs/resumes/cv-<person-slug>/cv-profile.json` already exists, load it immediately and jump to **Step 5 (Iterative Revision Mode)** — never restart from scratch or re-ask confirmed facts.

### 2. Fixed Intake Path (Path A: No CV vs. Path B: Existing CV)
- **Path A — No Existing CV (Guided Interview in Batches of 3–4 Questions):**
  - **Batch 1 (Target & Identity):** Target job title(s), CV language (`EN` / `AR` / bilingual), career stage, full name, city/country, email, phone, and verified links (LinkedIn/Portfolio/GitHub).
  - **Batch 2 (Experience / Internships / Volunteering):** Organization, title, location, `YYYY-MM` start/end dates, core responsibilities, and real verified outcomes (never guess numbers).
  - **Batch 3 (Education, Projects, Certifications, Skills & Languages):** Degree, university, graduation year, notable projects/certifications, hard skills/tools, and spoken languages.
- **GitHub Project Dossier Hook (Owner CVs Only):** When `context/github-projects.md` exists for the repo owner, pull code-verified project entries (strictly holding back `requires_user_confirmation` metrics and NDA/private repos until explicitly confirmed).
- **Path B — Has an Existing CV (Diagnostic Audit & Gap-Fill):**
  - Ingest via `skills/01-resume-ingestion.md` while keeping the original file untouched. If a PDF is scanned/image-only, warn clearly and request pasted text or `.docx`/`.md`/`.txt`.
  - Present a concise **5-Point Diagnostic Audit** before rewriting: (1) ATS extractability & reading order, (2) section order & relevance, (3) bullet strength (passive duties vs. impact), (4) missing scope/dates/metrics, (5) length/bloat/clichés.
  - Ask ONLY 1–4 targeted gap-filling questions for missing or ambiguous items.

### 3. Fact-Confirmation Gate & Role/Field Adaptation
- **Mandatory Fact Table:** Present all structured facts (contact, titles, organizations, `YYYY-MM` dates, education, skills, metrics) and obtain explicit user confirmation before final rendering.
- **Adaptive Section Order (by Career Stage):**
  - **Student / Fresh Graduate (`0–1` yr):** Header -> Summary -> Education -> Projects / Internships -> Skills -> Certifications -> Languages.
  - **Experienced (`2+` yrs):** Header -> Professional Summary (2–3 lines) -> Core Skills -> Professional Experience -> Selected Projects -> Certifications -> Education -> Languages.
  - **Career Switcher:** Header -> Target-Aligned Summary -> Transferable Skills & Selected Projects -> Experience (framed around transferable verified results) -> Education & Certifications.
- **Field-Aware Positioning & Multilingual Direction:** Apply `skills/28-recruiter-brand-and-domain-intelligence.md` (Steps 1 & 3) for authentic peer voice, standard ATS headings, and truthful risk framing. For Arabic or mixed Arabic/English CVs, set `language: "ar"` (RTL) or `"en"` (LTR) in the structured draft so Veycraft's native PDF engine (`bin/pdf-engine.mjs` + `bin/pdf-bidi.mjs`) applies UAX #9 BiDi and Arabic contextual shaping automatically.

### 4. Native PDF Rendering, Quality Gates & Verification
Apply all non-negotiable gates from `skills/03-tailor-resume-and-verify.md`:
1. **Bullet Engineering & Proof Density:** Start every bullet with a strong plain action verb (`Built`, `Managed`, `Reduced`, `Designed`, `Closed`, `Audited`, `Coordinated`). Ban passive openers (`Responsible for`, `Duties included`, `Helped with`, `Worked on`). Keep bullets concise (`<= 160` characters, 1–2 lines).
2. **Zero Hallucination & Anti-AI Slop:** Zero unverified `%`, `$`, multipliers, dates, titles, or tools. Zero banned AI clichés and zero prose em-dashes (`—`).
3. **Genuine Native PDF Rendering (Zero HTML / Zero Browser):**
   - Render `resume.pdf` directly from the confirmed structured draft via `bin/pdf-engine.mjs` (`generateAndValidateResumePdfSync`). When the user requests Word format, render a genuine OOXML `resume.docx` via `bin/docx-engine.mjs` (`generateAndValidateResumeDocxSync`, with explicit LTR direction for English CVs — never HTML or fake `.docx`).
   - Enforces single-column A4 vector layout, bundled OFL-1.1 embedded fonts (`IBM Plex Sans Arabic`), exact glyph width wrapping, UAX #9 BiDi + Arabic shaping, clickable `/URI` link annotations, zero tables/sidebars/graphic-only text, and clean 1-page (`< 8` yrs) or balanced 2-page (`>= 8` yrs) pagination without orphan headings.
4. **Persistent Deliverables & Extracted-Text Verification (`skills/meta-self-verification.md`):**
   - Save inside `logs/resumes/cv-<person-slug>/`:
     - `cv-profile.json` — canonical verified structured facts, target role, language, and `version` (`1`, `2`, ...)
     - `cv-changelog.md` — dated log of initial build and every revision
     - `resume.pdf` — native vector PDF generated via `bin/pdf-engine.mjs`
     - `resume.txt` — optional clean plain-text copy when requested for plain-text form boxes
   - Run `validateResumePdf()` / `extractPdfText()` and inspect the actual extracted text to verify selectable text, logical reading order (including Arabic/mixed lines), embedded fonts, clickable links, 0 placeholders, 0 clichés, and 100% factual match. Never claim ATS compatibility solely from keyword matching; report both improvements and remaining weaknesses honestly.

### 5. Iterative Revision Mode (Frequent Changes Without Restarting)
Whenever the user returns with edits (*"change the summary"*, *"add a project"*, *"rewrite bullet 2"*, *"shorten to 1 page"*, *"translate to Arabic"*):
1. Read `logs/resumes/cv-<person-slug>/cv-profile.json` and `cv-changelog.md` directly — never re-ask unchanged details.
2. Confirm any newly introduced factual claims (dates, metrics, titles) if ambiguous.
3. Apply **surgical edits** only to the requested section(s) in `cv-profile.json`, increment `version`, and append a 1-line entry to `cv-changelog.md`.
4. Regenerate `resume.pdf` via `bin/pdf-engine.mjs` (and `resume.txt` if present), inspect extracted text and layout metrics, and report exact paths + what changed.

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

### Anti-patterns
- ❌ Overwriting or mixing a third-party candidate's data into the repo owner's `context/` files → ✅ isolate every external CV inside `logs/resumes/cv-<person-slug>/`.
- ❌ Generating CV PDFs via HTML templates or browser Print-to-PDF → ✅ render directly from structured JSON via `bin/pdf-engine.mjs`.
- ❌ Inventing metrics (`"increased sales by 30%"`), inflating titles, or adding unverified tools → ✅ ask for real numbers or use truthful qualitative scope.
- ❌ Asking a returning user to re-enter their entire CV for a small edit → ✅ load `cv-profile.json`, apply surgical edits, bump `version`, and regenerate.
- ❌ Claiming ATS compatibility solely because keywords appear in the CV → ✅ verify extracted text, logical reading order, embedded fonts, single-column structure, and link annotations.

### Self-verification check (before reporting this step complete)
- [ ] third-party CVs are strictly isolated under `logs/resumes/cv-<person-slug>/` without modifying owner `context/` files
- [ ] Fact Table was explicitly confirmed before final rendering with 0 fabricated metrics, dates, titles, degrees, or tools
- [ ] section order, standard ATS headings, bullet quality, Anti-AI Slop filter, and A4 page-budget rules passed
- [ ] `cv-profile.json`, `cv-changelog.md`, and native vector `resume.pdf` were written and verified via `validateResumePdf()` / `extractPdfText()` with 0 remaining placeholders
