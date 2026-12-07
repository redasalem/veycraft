---
name: growth-strategy-and-launch-planner
version: "1.0.0"
description: Load when designing a focused marketing strategy, AARRR funnel diagnosis, channel selection, or 3-phase launch calendar for a product, service, or personal brand (/marketing-plan); reads logs/marketing/<slug>/product-context.md and outputs an actionable 4-week plan without overwhelming non-marketers.
triggers:
  - /marketing-plan
  - create a marketing strategy or launch plan
  - build a 4-week growth plan and channel roadmap
  - diagnose AARRR funnel and pick best marketing channels
requires_mcp:
  - none
optional_mcp:
  - none
tags:
  - marketing
  - growth-strategy
  - launch-plan
  - aarrr
  - cross-agent
preconditions:
  - grounded `logs/marketing/<slug>/product-context.md` (if missing, run `skills/57-product-marketing-context.md` first)
  - owner weekly time budget (hours/week) and budget ceiling (`$0` organic default unless stated)
requires_skills:
  - product-marketing-context
  - privacy-pii-shield
  - meta-self-verification
verification:
  - `logs/marketing/<slug>/product-context.md` was read before recommending any channel or tactic
  - AARRR bottleneck is diagnosed and channel plan is strictly constrained to 1 primary + 1 secondary channel for Weeks 1–4
  - 3-Phase Launch Playbook (Pre-Launch, Launch Week, Post-Launch) and concrete 4-week calendar are saved to `logs/marketing/<slug>/growth-plan.md`
  - zero paid-ad spend, bulk spam automation, or unverified ROI promises are recommended
---
# Growth Strategy, AARRR Funnel & 3-Phase Launch Planner

## When to Use & Preconditions

Use this skill to turn a verified `product-context.md` into a realistic, senior-grade **4-week marketing execution plan** designed specifically for builders and non-marketers: focus on the highest-leverage bottleneck, pick 1–2 channels instead of 8, and execute a structured launch.

- **Load when:** `/marketing-plan`; planning a product/feature launch; choosing marketing channels; fixing low traffic or low conversion.
- **Standalone Readiness:** Requires no `/setup` gate and zero browser MCP.
- **Requires skills:** `product-marketing-context`, `privacy-pii-shield`, `meta-self-verification`. **MCP:** `none`.

## Deterministic Step-by-Step Execution

### 1. Load Root Context & Check Readiness
- Read `logs/marketing/<slug>/product-context.md`. If it does not exist, invoke [`skills/57-product-marketing-context.md`](57-product-marketing-context.md) first — never guess positioning or ICP.
- Confirm 2 lightweight constraints if unknown: **weekly hours available** (default `3–5 hrs/week`) and **cash budget** (default `$0` organic-first).

### 2. AARRR Pirate Metrics Bottleneck Diagnosis
Evaluate the 5 funnel stages and identify the **single biggest leak** to fix first (never pour traffic into a broken landing page or unclear offer):
1. **Acquisition:** Can the ICP discover the product/service organically today?
2. **Activation:** Within 60 seconds of landing, can a stranger understand the value and reach the "aha moment" (demo, CLI run, booking call, or sample)?
3. **Retention:** What brings a user/reader back in Week 2 (newsletter, changelog, GitHub release, recurring content series)?
4. **Referral:** Is there a natural shareable artifact (open-source repo, free tool, carousel, case study)?
5. **Revenue / Conversion:** Is the next step frictionless (pricing, service CTA, or booking link)?

Rule: **Fix Activation before scaling Acquisition.** If the README/landing page is unclear, schedule `/marketing-seo` (`skills/59-copywriting-seo-and-geo.md`) in Week 1 before any launch push.

### 3. Strict 1+1 Channel Selection Matrix (No Channel Overload)
Choose **1 Primary Channel** (80% effort) + **1 Secondary Channel** (20% effort) matched to `entity_type` and ICP:
- **`product` (DevTool / Open-Source / Technical SaaS):** Primary = GitHub + Hacker News (`Show HN`) / X Build-in-Public or Reddit technical communities; Secondary = High-intent SEO/GEO + Product Hunt launch wave.
- **`product` (B2B / Prosumer SaaS):** Primary = Founder-led LinkedIn (`skills/linkedin-growth.md`) + Direct Outreach (first 20 design partners); Secondary = SEO comparison pages + Product Hunt.
- **`service` (Freelance / Consulting):** Primary = Direct Outreach + Freelance Marketplaces (`skills/55` & `skills/56`); Secondary = LinkedIn authority case studies (`skills/linkedin-growth.md`).
- **`personal_brand`:** Primary = LinkedIn (`skills/linkedin-growth.md`); Secondary = X or GitHub/Portfolio proof (`skills/11`, `skills/29`).

Explicitly list **Deferred Channels (Not Now)** so the user stays disciplined.

### 4. Build the 3-Phase Launch Playbook & 4-Week Calendar
Generate a concrete, checkbox-driven plan saved to `logs/marketing/<slug>/growth-plan.md`:
- **Phase 1 — Pre-Launch (Week 1: Foundation & First 20 Proof):** Polish Hero/README (`/marketing-seo`), build 3–5 proof assets (screenshots, short demo GIF/video, benchmarks), and run non-spammy direct outreach to 10–20 target users/design partners (`/marketing-content`).
- **Phase 2 — Launch Week (Week 2: Coordinated Wave):** Publish primary launch post (e.g., `Show HN`, Product Hunt, or flagship LinkedIn/X thread), post maker's comment immediately, engage every real comment within 2 hours, and collect verbatim user feedback.
- **Phase 3 — Post-Launch Compounding (Weeks 3–4: Repeatable Loop):** Turn user questions into 2 SEO/GEO articles or comparison pages, ship 1 changelog/build-in-public update per week, and review tracked UTM/conversion results (`/marketing-publish`, `MIN_N = 5` before pivoting channels).

### 5. Mandatory Stage-by-Stage Next-Step Handoff
Close in the **user's active conversation language**:
- **Completed (1–2 bullets):** Diagnosed AARRR priority, locked Primary + Secondary channels, and saved `logs/marketing/<slug>/growth-plan.md`.
- **Next Action (1 clear choice):** Run `/marketing-seo` to sharpen landing/README copy first, or run `/marketing-content` to generate Week 1–2 posts and first-20 outreach drafts.

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

- **NEVER** recommend posting daily across 5+ social networks to a solo builder — enforce the `1 Primary + 1 Secondary` cap.
- **NEVER** recommend paid ads before organic Activation and messaging clarity are validated.
- **NEVER** invent projected traffic, viral multipliers, or guaranteed revenue numbers.
- **Self-Verification Check:** Confirm `product-context.md` was loaded, AARRR leak is identified, `1 Primary + 1 Secondary` channels are justified by `entity_type` & ICP, `logs/marketing/<slug>/growth-plan.md` exists with zero placeholders, and next action is clear.
