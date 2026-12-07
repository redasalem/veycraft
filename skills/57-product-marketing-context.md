---
name: product-marketing-context
version: "1.0.0"
description: Load when initializing a grounded marketing context for any product, SaaS, open-source project, freelance service, or personal brand (/marketing-init); inspects real codebase/URL/CV facts, applies April Dunford 5-step positioning, and saves logs/marketing/<slug>/product-context.md as the single source of truth for all marketing skills.
triggers:
  - /marketing-init
  - create product marketing context
  - define positioning and ICP for my project or service
  - initialize marketing dossier for product service or personal brand
requires_mcp:
  - none
optional_mcp:
  - playwright
tags:
  - marketing
  - positioning
  - icp
  - product-context
  - cross-agent
preconditions:
  - target project path, repository, live URL, service brief, or personal brand goal (no /setup gate required)
  - verified owner facts in `context/cv.md` when `entity_type` is `service` or `personal_brand`
requires_skills:
  - privacy-pii-shield
  - meta-self-verification
verification:
  - `entity_type` is explicitly classified as `product`, `service`, or `personal_brand` with matching cross-skill links
  - every claim, feature, metric, and proof point in `logs/marketing/<slug>/product-context.md` is grounded in inspected files or owner-confirmed answers (zero invented numbers or fake testimonials)
  - April Dunford 5-step positioning (Competitive Alternatives, Unique Attributes, Value, Best-Fit Customers, Market Category) is complete and plain-language
  - output file is saved strictly under gitignored `logs/marketing/<slug>/product-context.md` with zero leaked secrets or PII
---
# Product Marketing Context & Positioning Engine

## When to Use & Preconditions

Use this foundational skill **before** writing any marketing plan, landing page copy, SEO strategy, or social post. It replaces random, generic AI marketing with one verified source of truth (`logs/marketing/<slug>/product-context.md`) that Skills `58`–`61` read automatically.

- **Load when:** `/marketing-init`; starting marketing for a new product, SaaS, open-source repo, freelance service, or personal brand; updating positioning or ICP.
- **Standalone Readiness:** Requires no `/setup` gate and zero external dependencies. Works offline from local files or pasted briefs.
- **Requires skills:** `privacy-pii-shield`, `meta-self-verification`. **MCP:** `none` (optional `playwright` only if inspecting a live URL).

## Deterministic Step-by-Step Execution

### 1. Classify `entity_type` & Inspect Grounded Sources First
Determine which of the 3 supported entities is being marketed, then inspect existing verified sources **before** asking the user any question:
1. **`product` (SaaS, Open-Source Tool, App, or Digital Product):**
   - Inspect local files first (`README.md`, `package.json`, `docs/`, landing copy, or live URL). Extract verified capabilities, architecture proof, pricing/license, and real constraints.
2. **`service` (Freelance Package, Consulting, or Agency Offer):**
   - Read `context/cv.md`, `context/github-projects.md`, and cross-link [`skills/55-freelance-profile-and-service-publisher.md`](55-freelance-profile-and-service-publisher.md). Extract verified deliverables, past project outcomes, turnaround, and floor rates.
3. **`personal_brand` (Developer, Founder, or Specialist Brand):**
   - Read `context/cv.md`, `context/profile.md`, and cross-link [`skills/linkedin-growth.md`](linkedin-growth.md) + [`skills/28-recruiter-brand-and-domain-intelligence.md`](28-recruiter-brand-and-domain-intelligence.md). Extract verified domain authority, proof projects, and target audience (recruiters, founders, or clients).

### 2. Minimal 4-Question Gap Interview (Only for Missing Facts)
Never re-ask facts already found in code, README, or `context/`. Ask at most **4 concise questions** in one batch for anything still missing:
1. **Primary Goal & 90-Day Target:** Users/stars, paying customers, freelance leads, or inbound founder/recruiter authority?
2. **Real Buyer / User Pain:** Who loses time or money today without this, and what do they currently use instead (the status quo)?
3. **Hard Proof & Boundaries:** What real proof exists today (live demos, benchmarks, repo tests, past shipped systems), and what is explicitly NOT built yet?
4. **Voice & Languages:** Active audience language(s) (e.g., English, Egyptian/MSA Arabic, bilingual) and tone (direct builder, technical educator, pragmatic consultant).

### 3. Build April Dunford's 5-Step Positioning
Synthesize verified facts into plain, jargon-free positioning:
1. **Competitive Alternatives:** What the target buyer would actually do if this did not exist (manual spreadsheets, hiring an agency, generic ChatGPT prompts, or named competitors).
2. **Unique Attributes:** Verifiable capabilities or constraints that alternatives lack (only real shipped facts).
3. **Value & Outcomes:** The concrete measurable or operational benefit each unique attribute delivers to the buyer.
4. **Best-Fit Customers (ICP):** Narrow segment that feels the pain most acutely and can adopt fastest (role, company size/stage, trigger event, and explicit **Anti-ICP** who should NOT be targeted).
5. **Market Category & One-Liner:** Clear category frame + 1-sentence plain-language pitch passable by a non-marketer.

### 4. Save Canonical Context File (`logs/marketing/<slug>/product-context.md`)
Write the verified dossier to `logs/marketing/<slug>/product-context.md` (covered by `logs/` in `.gitignore`) with these exact sections:
- `Metadata` (`slug`, `entity_type`, `updated_at`, `source_paths`, `linked_skills`, `languages`)
- `One-Liner & Elevator Pitch`
- `April Dunford Positioning Table` (Alternatives, Unique Attributes, Value, ICP, Anti-ICP, Category)
- `Verified Proof Bank` (bulleted facts with file/URL evidence — the ONLY metrics downstream skills may cite)
- `Objections & Honest Limitations` (what to acknowledge transparently so copy stays credible)
- `Brand Voice & Vocabulary` (preferred terms + banned hype words)

Run PII/secret hygiene (`skills/14-privacy-pii-shield.md`) so zero API keys, private emails, or unredacted client names enter the dossier.

### 5. Mandatory Stage-by-Stage Next-Step Handoff
Close in the **user's active conversation language**:
- **Completed (1–2 bullets):** Confirmed `entity_type`, exact path `logs/marketing/<slug>/product-context.md`, and count of verified proof points captured.
- **Next Action (1 clear choice):** Confirm positioning edits (`EDIT <section>`), or proceed to `/marketing-plan` to build the 4-week AARRR growth & launch plan.

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

- **NEVER** invent user counts, revenue figures, fake customer testimonials, or unshipped roadmap features in `product-context.md`.
- **NEVER** define ICP as "everyone" or "small businesses and enterprises" — narrow to 1–2 concrete buyer personas with a clear trigger event.
- **NEVER** write marketing dossiers into tracked repo paths outside `logs/marketing/<slug>/` or leak private credentials/PII.
- **Self-Verification Check:** Confirm `entity_type` (`product` | `service` | `personal_brand`) is set, cross-skill links are recorded, all 5 Dunford steps are grounded in verified proof, `logs/marketing/<slug>/product-context.md` exists with zero `{{...}}` placeholders, and `logs/` remains gitignored.
