---
name: copywriting-seo-and-geo
version: "1.0.0"
description: Load when writing or auditing landing page copy, README conversion sections, service pages, high-intent SEO keywords, comparison pages (X vs Y), or GEO (AI search visibility) (/marketing-seo); applies Julian Shapiro's clarity formula and strict Banned AI Slop filters grounded in product-context.md.
triggers:
  - /marketing-seo
  - write or audit landing page copy and headlines
  - build SEO keyword clusters and comparison pages
  - optimize copy for GEO and AI search engines
requires_mcp:
  - none
optional_mcp:
  - playwright
tags:
  - marketing
  - copywriting
  - seo
  - geo
  - conversion
  - cross-agent
preconditions:
  - grounded `logs/marketing/<slug>/product-context.md` (if missing, run `skills/57-product-marketing-context.md` first)
  - optional existing landing page URL, README, or service copy to audit
requires_skills:
  - product-marketing-context
  - privacy-pii-shield
  - meta-self-verification
verification:
  - hero headline, subheadline, and CTA follow Julian Shapiro's clarity formula and pass the Grandma Rule without jargon
  - every claim, benchmark, and feature cites verified evidence from `logs/marketing/<slug>/product-context.md`
  - zero banned English AI slop clichés, zero stiff robotic Arabic translations, and zero prose em-dashes appear in any draft
  - SEO keyword clusters, comparison page outline, and GEO entity-clarity checklist are saved to `logs/marketing/<slug>/copy-seo-geo.md` (`DRAFT_ONLY`)
---
# Conversion Copywriting, High-Intent SEO & GEO Engine

## When to Use & Preconditions

Use this skill to make a product landing page, GitHub README, or freelance service page convert real visitors — and get discovered by both traditional search engines (**SEO**) and AI answer engines like ChatGPT, Perplexity, and Gemini (**GEO**).

- **Load when:** `/marketing-seo`; rewriting a hero section or README; auditing low conversion; building SEO/comparison pages; optimizing for AI search (GEO).
- **Standalone Readiness:** Requires no `/setup` gate. Defaults strictly to `DRAFT_ONLY`.
- **Requires skills:** `product-marketing-context`, `privacy-pii-shield`, `meta-self-verification`. **MCP:** `none` (optional `playwright` to inspect a live page).

## Deterministic Step-by-Step Execution

### 1. Load Root Context & Existing Asset
- Read `logs/marketing/<slug>/product-context.md` (run `skills/57-product-marketing-context.md` if missing).
- If the user provided a live URL, README, or landing file, inspect it first and list the top 3 concrete friction points (unclear outcome, buried proof, or vague CTA) before rewriting.

### 2. Conversion Copywriting (Julian Shapiro Formula)
Apply **`Conversion = Desire - (Labor + Confusion)`** to every section:
1. **Above-the-Fold Hero:**
   - **Header (6–12 words):** State the exact concrete outcome + how it works (no abstract slogans).
   - **Subheader (1–2 sentences):** Explain who it is for, what painful alternative it replaces, and the verified mechanism.
   - **Primary CTA:** Action-specific label (`Install CLI in 30s`, `Book 15-Min Scope Call`, `Try Live Sandbox`) instead of vague `Learn More`.
2. **The "Grandma Rule" & Proof-Over-Fluff:**
   - Rewrite any buzzword into plain physical reality ("zero runtime dependencies, runs locally on Node 22" instead of "next-generation lightweight architecture").
   - Pair every benefit block with a real proof artifact from `product-context.md` (screenshot, CLI output, test count, or shipped case study).
3. **Objection Handling & FAQ:** Answer the top 3–5 honest buyer objections directly (privacy, pricing, setup time, limitations).

### 3. Banned AI Slop Filter (EN + Arabic Hygiene)
Scrub every drafted line before outputting. **Zero tolerance** for:
- **Banned English AI Clichés:** `revolutionary`, `game-changer`, `game-changing`, `delve`, `unlock`, `unleash`, `elevate`, `seamless`, `seamlessly`, `cutting-edge`, `next-gen`, `supercharge`, `empower`, `leverage` (as filler), `robust`, `holistic`, `synergy`, `transformative`, `dive into`, `in today's fast-paced world`, `tapestry`, `realm`, `testament`.
- **Banned Robotic / Stiff Arabic Translations:** `ثورة حقيقية`, `نقلة نوعية`, `في عالم اليوم سريع التطور`, `لا مثيل له`, `انطلق نحو المستقبل`, `أطلق العنان لـ`, `حل شامل ومتكامل`, `تجربة سلسة للغاية`, `يغير قواعد اللعبة`, `في ظل التطور المتسارع`.
- **Punctuation Hygiene:** Zero prose em-dashes (`—`) inside customer-facing copy; use short sentences, colons, or bullet lists.

### 4. High-Intent SEO & Comparison Pages
Skip broad vanity keywords with impossible competition. Build a focused, winnable map:
1. **Bottom-of-Funnel Keyword Clusters (5–10 terms):** Problem-aware and solution-aware queries (`how to <solve specific pain>`, `<category> open source`, `<tool> alternative`, `<service> for <niche>`).
2. **Comparison & Alternative Pages (`X vs Y`):** Draft a fair, verifiable comparison matrix against the real Competitive Alternatives from `product-context.md` (acknowledge where the competitor is better — honesty converts).
3. **On-Page Basics:** Exact `<title>` (`<= 60` chars), meta description (`<= 155` chars), single `H1`, clean `H2/H3` question headings, and internal links.

### 5. GEO (Generative Engine Optimization for AI Search)
Make the project easy for LLM search engines to retrieve and cite accurately:
- **Quotable Definition Block:** 2–3 factual sentences at the top of the page/README clearly stating `Entity + Category + Verified Differentiators + Target User`.
- **Structured Q&A & Fact Tables:** Concise markdown/HTML tables comparing features, requirements, and trade-offs (LLMs extract tables and direct Q&A blocks reliably).
- **Entity Consistency:** Keep product name, one-liner, GitHub/domain URLs, and `llms.txt` (when applicable) consistent across site, README, and profiles.

Save the full output (`Before/After Hero`, `Landing/README Sections`, `SEO Cluster + X vs Y Outline`, `GEO Checklist`) to `logs/marketing/<slug>/copy-seo-geo.md`.

### 6. Mandatory Stage-by-Stage Next-Step Handoff
Close in the **user's active conversation language**:
- **Completed (1–2 bullets):** Saved `logs/marketing/<slug>/copy-seo-geo.md` with Shapiro-audited copy, SEO/comparison targets, GEO checklist, and `0` AI slop matches.
- **Next Action (1 clear choice):** Apply approved copy edits to your landing page/README, or run `/marketing-content` to generate platform-native posts and outreach drafts.

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

- **NEVER** publish hype claims, unverified percentages, fake scarcity countdowns, or dishonest competitor attacks.
- **NEVER** overwrite production website or README files without showing the Before/After diff and getting explicit owner confirmation.
- **NEVER** allow any banned English or Arabic AI slop term into final copy.
- **Self-Verification Check:** Confirm `product-context.md` citations for every claim, Grandma Rule clarity check passed, zero banned EN/AR slop terms, SEO + GEO sections complete, and draft saved to `logs/marketing/<slug>/copy-seo-geo.md`.
