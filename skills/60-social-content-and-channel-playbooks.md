---
name: social-content-and-channel-playbooks
version: "1.0.0"
description: Load when generating platform-native social content (X, Reddit 90/10, Show HN, Product Hunt, Facebook/Reels/Shorts) or Founder/Service direct outreach for the first 20 users/clients (/marketing-content); delegates personal LinkedIn rules to skills/linkedin-growth.md, enforces Banned AI Slop hygiene, and stays strictly DRAFT_ONLY.
triggers:
  - /marketing-content
  - write social media posts threads or launch announcements
  - draft Show HN Product Hunt Reddit or X marketing content
  - write direct outreach messages for first 20 users or clients
requires_mcp:
  - none
optional_mcp:
  - none
tags:
  - marketing
  - content-creation
  - social-media
  - outreach
  - launch-kit
  - cross-agent
preconditions:
  - grounded `logs/marketing/<slug>/product-context.md` (if missing, run `skills/57-product-marketing-context.md` first)
  - target channel(s) and language (English, Arabic, or bilingual)
requires_skills:
  - product-marketing-context
  - linkedin-growth
  - privacy-pii-shield
  - meta-self-verification
verification:
  - personal LinkedIn channel requests delegate algorithm, format, and profile rules to `skills/linkedin-growth.md` with zero conflicting duplication
  - every post matches its platform's native culture (Reddit 90/10, Show HN Maker Comment, X no-link hook, Product Hunt kit)
  - zero banned English AI slop clichés, zero stiff Arabic translations, zero unverified claims, and zero prose em-dashes appear in any draft
  - Founder/Service Direct Outreach drafts stay `<= 75` words each, remain strictly `DRAFT_ONLY`, and require explicit `APPROVE SEND` before any message is sent
---
# Platform-Native Social Content Factory & First-20 Direct Outreach

## When to Use & Preconditions

Use this skill to produce ready-to-review, high-trust social content and direct outreach messages tailored to each platform's real culture (2025/2026) — in natural English or natural Arabic, with zero generic AI fluff.

- **Load when:** `/marketing-content`; drafting launch posts, build-in-public threads, Reddit value posts, `Show HN`, Product Hunt copy, short-form video scripts, or direct outreach for your first 20 users/clients/design partners.
- **Standalone Readiness:** Requires no `/setup` gate. Output is strictly **`DRAFT_ONLY`** saved to `logs/marketing/<slug>/content-pack.md`.
- **Requires skills:** `product-marketing-context`, `linkedin-growth`, `privacy-pii-shield`, `meta-self-verification`. **MCP:** `none`.

## Deterministic Step-by-Step Execution

### 1. Load Root Context & Delegate Personal LinkedIn Cleanly
- Read `logs/marketing/<slug>/product-context.md` (and `logs/marketing/<slug>/growth-plan.md` if present).
- **Zero-Duplication LinkedIn Delegation Rule:** Whenever the target channel is a **personal LinkedIn profile** (`entity_type: personal_brand` or founder-led posts/carousels/Services Page), load and follow [`skills/linkedin-growth.md`](linkedin-growth.md) for all LinkedIn algorithm, dwell-time, carousel, comment-first, and anti-pod rules. Use `product-context.md` only to supply the grounded product/service proof points.

### 2. Platform-Native Content Playbooks (Pick Only Active Channels)
Draft content exclusively for the user's selected channels (default: the 1–2 channels in `growth-plan.md`):
1. **X / Twitter (Build-in-Public & Threads):**
   - **Tweet 1 (Hook):** 1 concrete outcome, lesson, or visual artifact — **zero external links** in Tweet 1 (put the link in the final reply to protect reach).
   - **Thread (5–8 tweets):** Problem -> what broke -> concrete fix/architecture -> real screenshot/demo -> clear link/CTA.
2. **Reddit (Strict 90/10 Anti-Spam Rule):**
   - 90% genuine standalone value (walkthrough, benchmark, lesson learned, or open dataset) that helps readers even if they never click a link; 10% transparent disclosure ("I built X to solve this").
   - Never drop bare self-promo links, never fake a third-party persona (zero astroturfing), and check subreddit self-promotion rules first.
3. **Hacker News (`Show HN`):**
   - **Title:** Plain, factual `Show HN: <Name> - <what it does in <= 65 chars>` (zero hype adjectives).
   - **Maker's Comment (mandatory):** Explain why you built it, key technical trade-offs, architecture choices, what is still rough/missing, and ask 1 honest technical question.
4. **Product Hunt (Launch Kit):**
   - Tagline (`<= 60` chars), concise description (`<= 260` chars), 4–5 gallery slide captions (problem -> workflow -> proof -> setup), and a candid **Maker's First Comment** (origin story + who it is for + honest limitation).
5. **Facebook / Instagram / Short-Form Video (Reels, Shorts, TikTok):**
   - **0–3s Hook:** Visual pattern-interrupt + exact pain in plain spoken language (natural Egyptian/Gulf/MSA Arabic or conversational English).
   - **3–40s Proof Demo:** Show 1 real screen/workflow solving the problem step-by-step.
   - **40–55s CTA:** 1 low-friction next step (comment a keyword, check bio link, or try the repo).

### 3. Founder / Service Direct Outreach (First 20 Users, Clients, or Design Partners)
For early traction before algorithms kick in, draft personalized 1-to-1 outreach messages (email, LinkedIn DM, X DM, or GitHub/community reply) for the first 20 target contacts:
- **Hard Word Cap:** **`<= 75 words`** per message.
- **3-Part Non-Spam Structure:**
  1. **Specific Personal Observation (1 sentence):** Reference their real post, repo, job/problem, or workflow (never generic "I saw your profile").
  2. **Grounded Value / Proof (1–2 sentences):** Share 1 concrete relevant proof point from `product-context.md` (free audit, open tool, or matched shipped work).
  3. **Low-Friction Question (1 sentence):** Easy yes/no or 1-line reply ("Worth sending a 2-min walkthrough?" — never push a 30-min calendar link on cold touch 1).
- **Mandatory Gate:** Strictly `DRAFT_ONLY`. Every individual outbound message requires explicit owner **`APPROVE SEND`** (zero bulk auto-DMing strangers).

### 4. Banned AI Slop Filter (EN + Arabic Hygiene)
Before saving, verify **zero** banned terms across all posts and outreach:
- **Banned EN:** `revolutionary`, `game-changer`, `delve`, `unlock`, `unleash`, `elevate`, `seamless`, `cutting-edge`, `next-gen`, `supercharge`, `empower`, `synergy`, `transformative`, `in today's fast-paced world`, `excited to announce` (replace with concrete hook), `thrilled to share`.
- **Banned Robotic Arabic:** `ثورة حقيقية`, `نقلة نوعية`, `في عالم اليوم سريع التطور`, `لا مثيل له`, `انطلق نحو المستقبل`, `أطلق العنان لـ`, `يسعدني ويشرفني أن أعلن`, `حل شامل ومتكامل`, `يغير قواعد اللعبة`.
- **Format Hygiene:** Zero prose em-dashes (`—`), zero hashtag spam (`0–3` relevant tags max where native), and 100% verified claims from `product-context.md`.

Save all drafts to `logs/marketing/<slug>/content-pack.md`.

### 5. Mandatory Stage-by-Stage Next-Step Handoff
Close in the **user's active conversation language**:
- **Completed (1–2 bullets):** Generated platform-native drafts (+ First-20 outreach templates if requested) in `logs/marketing/<slug>/content-pack.md` with zero AI slop.
- **Next Action (1 clear choice):** Reply `EDIT <item>` to refine any draft, `APPROVE SEND` for specific reviewed outreach drafts, or run `/marketing-publish` to stage approved posts in your visible browser (`APPROVE PUBLISH` gated).

## Anti-Patterns (What NEVER To Do) & Self-Verification Check

- **NEVER** duplicate or contradict `skills/linkedin-growth.md` rules for personal LinkedIn accounts — delegate directly to it.
- **NEVER** write spammy Reddit link-drops, hype-filled `Show HN` titles, fake testimonials, or bulk cold DMs (`> 75` words or unapproved).
- **NEVER** auto-post or auto-send from this skill; all outputs remain `DRAFT_ONLY`.
- **Self-Verification Check:** Confirm `product-context.md` loaded, LinkedIn personal rules delegated to `skills/linkedin-growth.md`, zero banned EN/AR slop terms, outreach drafts `<= 75` words with `APPROVE SEND` gate, and drafts saved to `logs/marketing/<slug>/content-pack.md`.
