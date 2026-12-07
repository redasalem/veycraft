---
description: Stage approved marketing posts in a visible browser with Live DOM Read-Back and mandatory APPROVE PUBLISH gating, generate UTM links, and log campaign analytics to logs/marketing/<slug>/campaigns.json
---

1. Read `AGENTS.md` and `skills/REGISTRY.md` first.
2. Follow `skills/61-marketing-publisher-and-analytics.md` (`requires_mcp: none`, optional `playwright`) with `skills/18-condition-based-browser-waiting.md`, `skills/24-circuit-breaker-and-antiban.md`, `skills/25-prompt-injection-defense.md`, `skills/14-privacy-pii-shield.md`, and `skills/meta-self-verification.md`.
3. Run `node ./bin/cli.mjs runtime --json`, stage posts non-submittingly, present a Live DOM Read-Back Table, **HARD STOP** for explicit `APPROVE PUBLISH` / `APPROVE SEND` (zero live publish while `dry_run: true`), verify fresh post-publish receipts, and log UTM + metrics to `logs/marketing/<slug>/campaigns.json` (`MIN_N = 5`).
