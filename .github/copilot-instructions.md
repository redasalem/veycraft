# Veycraft — GitHub Copilot

Read [AGENTS.md](../AGENTS.md) and [skills/REGISTRY.md](../skills/REGISTRY.md) first (or auto-discover wrappers in [`.agents/skills/`](../.agents/skills/)); only load a full skill body when its trigger matches the current phase of work (such as `skills/54-github-cli-remote-manager.md` for no-clone `gh` CLI operations, `skills/55-freelance-profile-and-service-publisher.md` for freelance service publishing, and `skills/56-freelance-offer-radar-and-batch-bidder.md` for freelance offer radar and approved batch bidding).

This is a **Markdown-first career operations repository with a zero-dependency Node.js CLI (`bin/cli.mjs`)**, native offline 8-tool `veycraft` MCP (`veycraft_route`, `veycraft_get_skill`, `veycraft://manifest`, `veycraft://skill/<name>`), low-token CLI fast-path commands (`veycraft brief`, `veycraft feed-scan`, `veycraft browser-script distill-feed|distill-form|batch-fill`), and optional Playwright/Notion MCP. Use `docs/chat-commands.md` for `/demo`, `/quick-tailor`, `/setup`, `/daily-run`, `/tailor-cv`, `/apply-url`, `/weekly-report`, `/github-audit`, `/github-remote`, `/freelance-service`, `/freelance-bid`, and `/linkedin-growth`. Connect optional Playwright MCP and Notion MCP from `mcp/mcp.template.json`. Never invent facts, bypass challenges, or submit without explicit job-specific human `APPROVE`.

## PR & Code Review Focus

- **Core invariants:** `package.json` stays `0/0` dependencies (`dependencies: {}`, `devDependencies: {}`); preserve workspace containment/symlink/SSRF/OOXML guards (`bin/fs-safety.mjs`), single-use job-bound `APPROVE` gates, and third-party CV isolation.
- **No leaks or artifacts:** Flag any private `context/`, `logs/`, `*.pdf`, tokens, local OS user paths, invisible Unicode/BiDi chars, or AI tool-output compression/archive/truncation markers.
- **Verification & CI hardening:** Flag silent skips, missing negative-test coverage on bug fixes/guards, `.github/workflows/` missing `permissions:`/`timeout-minutes:`/`persist-credentials: false`/SHA pins, or stale counts across `ACCEPTANCE.md` and `skills/skills-manifest.json`.
