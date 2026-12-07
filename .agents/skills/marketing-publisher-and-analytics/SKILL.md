---
name: marketing-publisher-and-analytics
description: Load when staging approved marketing posts in a visible browser (veycraft cdp / Playwright MCP) with Live DOM Read-Back and mandatory APPROVE PUBLISH gating, building UTM links, or logging campaign analytics in logs/marketing/<slug>/campaigns.json (/marketing-publish).
---

# Approval-Gated Marketing Publisher, UTM Builder & Campaign Analytics

1. Read `AGENTS.md` and `skills/REGISTRY.md` first (Progressive Disclosure).
2. Follow `skills/61-marketing-publisher-and-analytics.md` with `skills/18-condition-based-browser-waiting.md`, `skills/24-circuit-breaker-and-antiban.md`, `skills/25-prompt-injection-defense.md`, `skills/14-privacy-pii-shield.md`, and `skills/meta-self-verification.md`.
3. Check `node ./bin/cli.mjs runtime --json`, stage posts non-submittingly, present a Live DOM Read-Back Table, **HARD STOP** for explicit `APPROVE PUBLISH` / `APPROVE SEND` (never publish while `dry_run: true`), verify post-publish snapshot receipts, and log UTM + outcomes to `logs/marketing/<slug>/campaigns.json` (`MIN_N = 5`).
