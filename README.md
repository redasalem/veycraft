<div align="center">

# Veycraft

**Local-First Career, Freelance & Growth Execution Engine for AI Agents (63 skills, 11 read-only MCP tools): zero dependencies, local Chrome CDP + read-only MCP, tailors native PDF and `.docx` CVs (incl. native RTL Arabic) from verified facts, fills forms in local Chrome, and stops for explicit human approval before every submit or publish.**

[![npm version](https://img.shields.io/npm/v/veycraft?color=cb3837&logo=npm)](https://www.npmjs.com/package/veycraft)
[![Glama MCP Grade A](https://img.shields.io/badge/Glama_MCP-Grade_A_(4.5%2F5)-2ea44f)](https://glama.ai/mcp/servers/redasalem/veycraft)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0_runtime_%2F_0_dev-2ea44f)](package.json)
[![CI](https://github.com/redasalem/veycraft/actions/workflows/validate-repo.yml/badge.svg?branch=main)](https://github.com/redasalem/veycraft/actions/workflows/validate-repo.yml)
[![Release v3.6.1](https://img.shields.io/badge/release-v3.6.1-0969da)](https://github.com/redasalem/veycraft/releases/tag/v3.6.1)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=node.js&logoColor=white)](package.json)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Language:** **English** · **[العربية (RTL)](README.ar.md)**

[Quick Start](#quick-start) · [Workflow](#architecture-and-workflow) · [Capabilities](#key-capabilities) · [Safety Model](#safety-model) · [Limitations](#compatibility-and-limitations) · [Documentation](#documentation-and-links)

</div>

Most AI job-apply bots either invent skills on your resume or auto-submit broken forms behind your back. **Veycraft** runs locally on Node.js 22+ with **`0` runtime and `0` dev dependencies**, connects only to local Chrome (`127.0.0.1`), and is **human-in-the-loop by design**: it prepares tailored PDF/Word CVs, fills verified fields, reads back the live DOM, and halts at one review screen until you approve.

```bash
# Try in < 60 seconds (no personal data required):
npx veycraft doctor                    # Inspect environment & runtime readiness
npm install -g veycraft && veycraft init   # Initialize local workspace, then run /demo in your AI IDE
```

<p align="center">
  <img src="assets/veycraft-demo.gif" alt="Veycraft v3.1.1 animated terminal demonstration: start, PDF tailoring and validation, Chrome CDP upload, live DOM read-back, consolidated review, explicit approval gate, and safe stop under dry_run: true" width="100%" />
</p>

> *Recorded from real Veycraft `v3.1.1` CLI execution against a local `127.0.0.1` mock ATS in headless Chrome using synthetic candidate data (`dry_run: true`, `approve_before_submit`, `0` external submissions).*
> *(Formerly `job-hunter-os` — GitHub redirects, existing `~/.job-hunter-os` homes, and `job-hunter` / `job-hunter-os` CLI aliases remain supported.)*

---

## What Veycraft Does

Veycraft separates safe local preparation from final submission across one deterministic pipeline:

**Job discovery & preparation** → **tailored PDF resume** → **Chrome CDP navigation** → **PDF upload & verification** → **verified form filling** → **live DOM read-back** → **consolidated review** → **explicit human approval** → **controlled single-attempt submission** → **outcome receipt & local follow-up**

| Stage | Automated by Veycraft | Requires Human Involvement |
|---|---|---|
| **CV Ingestion & Triage** | Extracts local PDF/DOCX/MD/TXT/HTML into `context/resume-data.json`, scans RSS/Atom/JSON feeds (`feed-scan`), deduplicates, and scores openings deterministically. | Confirming extracted CV facts (`owner_verified: true`), shortlisting/rejecting roles, and reviewing tailored drafts. |
| **PDF Resume Tailoring** | Generates a validated per-job PDF (`resume.pdf`) from verified facts only, verifying layout, text extraction, links, and SHA-256 without modifying your original CV. | Approving tailored wording or supplying corrections when needed. |
| **Browser Fill & Read-Back** | Opens the application in isolated Chrome CDP (`127.0.0.1`), uploads `resume.pdf`, fills verified fields, leaves unknown/password/honeypot fields blank, and reads back live DOM values. | Answering genuinely missing required questions (collected once in a consolidated request) and signing in privately on login walls/CAPTCHA/MFA. |
| **Review & Submission** | Builds one Consolidated Pre-Submit Review bound to `form_state_sha256` and `payload_sha256`, enforces 13 preconditions, and prevents duplicate local attempts. | Explicit, single-use, job-specific human authorization (`veycraft cdp approve-submit` → `veycraft submit`, or manual click in Chrome) and enabling `dry_run: false` when ready for live runs. |
| **Receipts & Follow-Ups** | Classifies on-page confirmation evidence, persists redacted local receipts, syncs ledger/triage/UI, and tracks local follow-up schedules. | Manually confirming email-only or cross-origin iframe receipts and sending any external follow-up messages yourself. |

---

## Key Capabilities

### PDF Resume Generation & Validation
- **Genuine native PDF CV engine (`bin/pdf-engine.mjs`, `bin/pdf-ttf.mjs`, `bin/pdf-bidi.mjs`, `bin/cv-tailor.mjs`):** Renders tailored resumes and cached baseline CVs **directly from structured candidate data via native vector PDF drawing operations** (zero HTML or browser intermediary) with bundled OFL-1.1 fonts (`IBM Plex Sans Arabic` Regular & Bold embedded as `CIDFontType2` + `/ToUnicode` CMap), UAX #9 Bidirectional layout, Arabic contextual shaping (including Lam-Alef ligatures), clickable `/URI` link annotations, logical reading-order verification, and anti-clipping/anti-overlap checks.
- **Structural & truth checks:** Validates `%PDF-`/`%%EOF`, page dimensions, extracted text, link annotations, SHA-256 hashes, zero placeholders, and zero fabricated skills/metrics; never modifies original CVs and never generates HTML CVs.
- **Native OOXML Word (`.docx`) CV engine (`bin/docx-engine.mjs`):** Zero-dependency `.docx` generator with explicit Left-to-Right layout enforcement (`<w:bidi w:val="0"/>`, `en-US`) so English CVs render strictly LTR even on Arabic-locale Microsoft Word.
- **Senior Marketing Operations Suite (`skills/57`–`61`, `/marketing-init`, `/marketing-plan`, `/marketing-seo`, `/marketing-content`, `/marketing-publish`):** Grounded 3-entity positioning (`product`, `service`, `personal_brand`) under gitignored `logs/marketing/<slug>/`, AARRR 1+1 channel launch plans, Julian Shapiro copy + SEO/GEO + EN/AR Banned AI Slop filter, platform-native social content + `<= 75`-word First-20 outreach (delegating personal LinkedIn to `skills/linkedin-growth.md`), and `APPROVE PUBLISH`-gated visible-browser staging + UTM analytics (`MIN_N = 5`).

### Chrome / CDP Session Management & Universal Agent Runtime (`veycraft runtime`)
- **Zero-dependency loopback CDP (`bin/cdp-ops.mjs`):** Connects exclusively to `127.0.0.1` using Node.js built-in WebSocket and a canonical isolated browser profile (`workspace/.chrome-profile/`).
- **Universal Agent & Browser Capability System (`bin/runtime-capabilities.mjs`, `schemas/runtime-capabilities.schema.json`, `veycraft runtime`):** Separates explicit Host capabilities (`declared_unverified`; omitted fields remain `unknown`), locally probed Machine capabilities (OS, shell, interactive TTY vs background shell, Chrome binary), and observed Browser Session state (`cdp_connected`, `os_window_detected`, `window_foreground`, `user_confirmed_visible`, `remote_cloud`). Emits OS- and install-mode-aware Arabic/English step-by-step guidance (`local_repo`, `global_cli`, `npx`), supports optional preferences in `config/runtime.json`, and enforces interactive TTY-only visibility confirmation (`veycraft runtime confirm-visible --port 9223`) strictly separate from Submit approval (`can_submit: false` in Runtime; final Submit always requires `approve-submit` or manual click).
- **Target locking & blocker handling:** Locks operations onto the canonical `targetId`, preserves active tabs across redirects, performs bounded WebSocket reconnection without silently switching tabs, validates redirect hops against SSRF (`Fetch` interception), and halts cleanly on CAPTCHA, MFA, login walls, or cross-origin iframes.

### Upload & Attachment Verification
- **Upload-first discipline:** Uploads the job's validated `resume.pdf` via `DOM.setFileInputFiles` / `Page.fileChooserOpened` before populating text fields.
- **Honest verification scope:** Distinguishes `browser_input_file_selected` (DOM file input populated) from `visible_attachment_confirmed` (ATS filename/badge rendered on page) and explicitly marks `server_receipt_verified: false` so file upload is never confused with application submission.

### Form Filling & Live DOM Read-Back Verification
- **Fact-grounded filling (`bin/guided-fill.mjs`, `veycraft assist`):** Populates supported inputs strictly from owner-verified `context/` files, leaves unknown required questions, passwords, and hidden honeypots untouched, and verifies every populated control via live DOM read-back (`read_back_stale` detection on drift).
- **Single-shot batch efficiency:** Distills forms locally (`browser-script distill-form`) and fills fields in one WebSocket session (`cdp fill-many --stdin` so PII never appears in `argv`).

### Consolidated Review & Job-Bound Approvals
- **Unified 17-state application lifecycle (`bin/application-state.mjs`):** Enforces valid state progression from `discovered` through `resume_ready`, `upload_verified`, `fields_filling`, `ready_for_approval`, and `approved_for_submission`.
- **One review, zero approval leakage:** Collects multiple missing required questions into a single Consolidated Information Request, presents one Consolidated Pre-Submit Review per application bound to `resume.pdf` SHA-256 + `form_state_sha256` + `payload_sha256`, and distinguishes review-only corrections (`Case A`) from explicit single-application authorization (`Case B`). Any edit immediately invalidates prior approvals.

### Submission Safeguards & Receipts
- **Guarded local single-attempt submission (`bin/submission-engine.mjs`, `veycraft submit`):** Enforces 13 preconditions (state eligibility, unconsumed token, exact `job_id`, URL/origin, `targetId`, PDF SHA-256, required completeness, live DOM read-back, payload SHA-256, `dry_run` check), acquires an exclusive `.submit.lock`, atomically consumes the single-use grant in `submit-approvals.json`, dispatches at most one Submit click, and polls for confirmation across transient redirects.
- **Truthful outcome classification & recovery (`bin/post-submit.mjs`, `veycraft receipt`):** Classifies outcomes into `submitted_confirmed`, `submitted_unconfirmed`, `submission_failed`, or `submission_uncertain` (button disappearance or generic `"Done"` never counts as confirmation), writes redacted local receipts (`receipt-attempt-*.json`), blocks automatic retries (`do_not_retry: true`) on ambiguous outcomes, and supports crash recovery via `veycraft submit recover` and `veycraft receipt recover`.

### Local Follow-Up Tracking & Ecosystem Tools
- **Local follow-ups (`veycraft followup`):** Tracks local follow-up statuses (`scheduled`, `due`, `completed`, `postponed`, `not_needed`) derived only from configured `follow_up_days` or explicit user dates — zero background daemons and zero auto-sending.
- **Local Mission Control UI & Native MCP:** Includes an offline `127.0.0.1` Web UI (`veycraft ui`), an 11-tool read-only `stdio` MCP server (`veycraft mcp`), and 63 Markdown skills covering CV tailoring, LinkedIn optimization, portfolio builds, freelance bidding/services, marketing operations, and zero-clone GitHub CLI operations ([`docs/SKILL_CATALOG.md`](docs/SKILL_CATALOG.md)).

### Freelance Mission Control (`veycraft freelance`)
- **Local-First Freelance CRM (`bin/freelance-store.mjs`):** Registers and deduplicates freelance opportunities across sources, tracks client evidence, logs responses and follow-ups, stores versioned proposals in private gitignored storage (`logs/freelance/mission-control.json`) with single-writer locking and backup/quarantine recovery, and migrates legacy `tracker/freelance-proposals.md` rows idempotently (`veycraft freelance migrate --dry-run | --apply`).
- **Opportunity & Evidence-Only Client Risk Intelligence (`bin/freelance-intelligence.mjs`):** Matches project requirements against verified owner skills, highlights missing qualifications and uncertainties, checks budget feasibility against owner floors, flags unrealistic deadlines and suspicious requirements or prompt injections, and evaluates client risk strictly from verifiable evidence without inventing client trust scores.
- **Proposal Generation & Human-Controlled Approval (`veycraft freelance draft`, `proposal review|approve|submit`):** Generates grounded anti-slop proposals with scope-calibrated pricing and delivery estimates, deliverables, exclusions, clarification questions, and advisory negotiation guidance. Every external submission requires explicit human approval bound to a SHA-256 payload hash; editing a proposal automatically invalidates prior approval.
- **Project Delivery, Bookkeeping & Business Analytics (`bin/freelance-delivery.mjs`):** Manages accepted-proposal agreements, milestones, tasks/deliverables, client feedback and revision rounds (with revision-limit and out-of-scope warnings), completion evidence, bookkeeping-only multi-currency payment records, and deterministic business analytics + Markdown reports (`veycraft freelance analytics`, `report`) separating recorded facts from estimates and incomplete data ([`docs/FREELANCE_MISSION_CONTROL.md`](docs/FREELANCE_MISSION_CONTROL.md)).

---

## Quick Start

### Prerequisites
- **Node.js `>= 22.0.0`** (Windows, macOS, Linux; built-in WebSocket; `0` npm dependencies).
- **Optional:** Local Chrome, Chromium, or Edge (only for `127.0.0.1` browser form-fill assistance; native PDF CV generation works 100% offline with zero browser dependency). Playwright MCP and Notion MCP are optional.

### 1. Install and Initialize

```bash
# Global install from npm (or run directly via npx without installing)
npm install -g veycraft

# Initialize a local workspace and non-destructively link detected AI coding IDEs
veycraft init

# Run the 60-second setup wizard and verify workspace readiness (read-only)
veycraft onboard
veycraft doctor
```

Inspect all available commands at any time:

```bash
veycraft --help
```

### 2. Shortest Safe First-Run Workflow

Everything runs locally with `dry_run: true` by default — safe to test end-to-end without sending external applications:

```bash
# 1. Extract your existing CV locally (marks owner_verified: false until you confirm)
veycraft resume extract ./path/to/your-cv.pdf --write

# 2. Scan configured RSS/Atom/JSON feeds at zero LLM tokens
veycraft feed-scan --all

# 3. Inspect deduplicated openings and shortlist a role
veycraft triage list
veycraft triage shortlist <triage-id>

# 4. Generate and review a fact-grounded tailored PDF resume package
veycraft triage prepare <triage-id>
veycraft triage review <triage-id> --mark-reviewed

# 5. Fill verified fields in Chrome CDP and stop at the Consolidated Pre-Submit Review
veycraft assist <triage-id> --auto-prepare

# 6. Inspect the filled form in Chrome. When ready for a real submission (after setting dry_run: false):
#    Click Submit manually in Chrome, OR issue a one-time job-bound token and run submit:
veycraft cdp approve-submit --job-id <job-id> --company "<company>" --url "<url>" --selector "<selector>"
veycraft submit <triage-id> --approval-token <token> --selector "<selector>"

# 7. Capture post-submit confirmation evidence and track local follow-ups
veycraft receipt capture <triage-id> --user-submitted
veycraft followup list
```

Launch the local `127.0.0.1` Mission Control UI or register the native read-only MCP server:

```bash
veycraft ui                          # Local 127.0.0.1 dashboard (0 external requests)
veycraft sync-mcp --with-veycraft    # Registers Veycraft MCP with .veycraft.bak backups
```

<details>
<summary>Alternative installation methods (npx, global home, source clone, shell installers)</summary>

```bash
# Run directly with npx
npx veycraft@latest init && npx veycraft@latest doctor

# Global agent home (~/.veycraft on macOS/Linux, %USERPROFILE%\.veycraft on Windows)
npm install -g veycraft
veycraft init --global --ide all
veycraft doctor --global

# Source clone (zero build step)
git clone https://github.com/redasalem/veycraft.git && cd veycraft
node bin/cli.mjs doctor
```

Inspectable installers (`--dry-run` / `--uninstall`): [`scripts/install.sh`](scripts/install.sh) (macOS/Linux) and [`scripts/install.ps1`](scripts/install.ps1) (Windows PowerShell). Legacy CLI aliases `job-hunter` and `job-hunter-os` map directly to `bin/cli.mjs`.

</details>

---

## Architecture and Workflow

Veycraft enforces a strict separation between automated preparation and per-application human authorization:

```mermaid
flowchart TD
    A["1. Discover, Match & Triage<br/>feed-scan / match / triage"] --> B["2. Tailor & Validate PDF<br/>triage prepare (PDF-only + SHA-256)"]
    B --> C["3. Open Page & Upload PDF<br/>Chrome CDP 127.0.0.1 · upload_verified"]
    C --> D["4. Fill Verified Fields & Live Read-Back<br/>assist · 0 guesses · honeypots blank"]
    D --> E{"Missing Required<br/>Answers?"}
    E -- "Yes" --> F["One Consolidated Info Request<br/>User answers or corrects"]
    F --> D
    E -- "No (ready_for_approval)" --> G["5. Consolidated Pre-Submit Review<br/>PDF SHA-256 · Read-Back · Payload Hash"]
    G --> H{"Independent Per-Job<br/>Human Approval Gate"}
    H -- "Corrections (Case A) / Skip" --> D
    H -- "dry_run: true (Default)" --> I["Safe Stop Before Submit<br/>blocked_by: dry_run · 0 Submit clicks"]
    H -- "dry_run: false + Fresh One-Time Token" --> J["6. Guarded Single-Attempt Submit<br/>13 Preconditions · .submit.lock · Consume Token"]
    J --> K["7. Confirmation Polling & Durable Receipt<br/>submitted_confirmed | unconfirmed | uncertain | failed"]
    K --> L["8. 4-Way Local Sync & Follow-Up<br/>Ledger · Triage · UI · followup (0 auto-send)"]
```

For full system internals, state transition rules, and deterministic vs. agent-level control boundaries, see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/execution-safety.md`](docs/execution-safety.md).

---

## Safety Model

Safety controls are enforced in code (`bin/submission-engine.mjs`, `bin/cdp-ops.mjs`, `bin/application-state.mjs`, `bin/guided-fill.mjs`) alongside [`config/guardrails.yaml`](config/guardrails.yaml):

- **`dry_run: true` by default:** Preparation, PDF validation, upload verification, form filling, and read-back run normally, while final Submit execution fails closed (`blocked_by: dry_run`) until you explicitly set `dry_run: false` in `config/guardrails.yaml`.
- **`approval_mode: approve_before_submit`:** Every live submission requires fresh, explicit human approval.
- **No autopilot submissions:** Autopilot automatic submission is permanently removed from the codebase and policy files.
- **No reusable blanket approvals:** Each approval token is single-use and cryptographically bound to one `job_id`, normalized URL/origin, `targetId`, `resume.pdf` SHA-256, `form_state_sha256`, and `payload_sha256`. Modifying any field or artifact invalidates the token immediately.
- **Local single-attempt execution & duplicate prevention:** An exclusive `.submit.lock` (`O_EXCL` + dead-PID stale recovery), atomic one-time token consumption (`submit-approvals.json`), and durable `submission-attempt.json` journals prevent concurrent or repeated local Submit clicks.
- **No automatic retries on uncertain outcomes:** `submitted_confirmed`, `submitted_unconfirmed`, and `submission_uncertain` set `do_not_retry: true` and block automated resubmission; interrupted writes recover via `veycraft submit recover` without re-clicking Submit.
- **Honest delivery semantics:** Local single-attempt execution and duplicate prevention **do not guarantee external ATS server-side exactly-once delivery** if a network connection drops, a WebSocket disconnects mid-POST, or an external ATS redirects without on-page confirmation. Ambiguous outcomes classify conservatively as `submitted_unconfirmed` or `submission_uncertain` for human verification.

---

## Compatibility and Limitations

### Verified Scope vs. External Production ATS
- **What is verified automatically:** Native offline PDF tests verify zero-HTML/zero-browser PDF generation, Arabic/BiDi shaping, link annotations, and reading order; real headless Chrome integration tests verify browser navigation, upload verification, form filling, DOM read-back, consolidated review, tamper rejection, one-time submission, delayed confirmation, HTTP `200` rejection/non-confirmation, unconfirmed `303` redirects, and duplicate blocking against **local `127.0.0.1` mock ATS fixtures**.
- **External production ATS caveat:** Not every external production ATS or custom employer portal has been live-tested. Complex SPAs, bot-protection vendors, custom widgets, or unexpected multi-step flows may require manual completion.

### Known Operational Boundaries & Residual Risks
- **Manual intervention triggers:** CAPTCHA, 2FA/MFA, login walls, unsupported custom controls, and cross-origin iframes halt automation safely (`manual_handoff` / `needs_review`) and trip the 24-hour platform circuit breaker on anti-bot signals (`logs/circuit-breaker.json`). Veycraft never uses stealth plugins or challenge bypasses.
- **Enterprise account portals (`Workday`, `Taleo`):** Intentionally set to `max_per_platform: 0` (`manual_handoff`) in [`config/guardrails.yaml`](config/guardrails.yaml) to protect candidate accounts.
- **Cross-origin iframe & email-only receipts:** Post-submit verification inspects the live rendered DOM via CDP; confirmations sent only by email or rendered strictly inside cross-origin iframes classify conservatively as `submitted_unconfirmed` or `submission_uncertain` until confirmed by the user.
- **Windows NTFS ACL residual risk:** Private logs, attempt journals, approvals, receipts, and session metadata use POSIX `mode: 0o600` on Linux and macOS. On Windows NTFS, Node.js `0o600` does not apply restrictive per-file NTFS ACLs (`icacls`), so multi-user Windows host isolation relies on the OS user-profile boundary alongside `.gitignore`, pre-commit hooks, and `pack:check`.
- **Scanned PDFs & local-only follow-ups:** Image-only PDF resumes are rejected from silent empty ingestion (run local OCR or supply text-based PDF/DOCX/Markdown). `veycraft followup` is strictly local and never sends emails or messages.
- **Freelance Mission Control boundaries:** Opportunity, client risk, and proposal intelligence currently use deterministic local rules rather than live external LLM API calls. CRM commands perform no automatic marketplace browsing, external proposal submission, or negotiation commitments (external proposal submission always requires explicit user approval and respects `dry_run: true`). Payment records are strictly local bookkeeping (`bookkeeping_only: true`) with no payment gateway, wallet custody, cryptocurrency transfer, or automated currency conversion.
- **Offline Gmail Career Intelligence Foundation (`veycraft gmail`):** Ships as an offline-validated foundation (`gwscli v1.0.6` contract validation, Unicode-safe HTML DOM sanitizer, opportunity/response classification, and in-memory `observed -> proposed -> confirmed | dismissed` lifecycle). Real Gmail-derived persistence (`logs/gmail/events.json`) and automatic transfers to `logs/applications-log.json` remain hard-disabled behind `PRIVACY_REVIEW_GATE` pending Google data-retention/Limited Use review; no live Gmail OAuth login, mailbox reading, or external AI email forwarding is enabled (`external_ai_processing_opt_in: false`, `gmail_mcp` deferred), and standalone CLI lifecycle commands report `cross_process_supported: false` while persistence is disabled.

### Supported AI Coding Agents
Works alongside **Claude Code**, **Gemini CLI**, **OpenAI Codex CLI**, **Cursor**, **Windsurf**, **GitHub Copilot / VS Code**, **Antigravity**, and **MCP Hosts** (plus Cline, Roo Code, OpenCode, AWS Kiro, JetBrains Junie, Zed, Goose, and Aider — see [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md)).

---

## Testing & Verification

Every release is verified locally and in GitHub Actions ([`.github/workflows/validate-repo.yml`](.github/workflows/validate-repo.yml)) across **Ubuntu, macOS, and Windows on Node.js 22**:

```bash
# Run unit & real-Chrome integration tests
npm run test:unit

# Run the full release verification gate (syntax checks, 20/20 evals, journey tests, pack:check)
npm run prepublishOnly
```

Verified `v3.6.1` test & package results:
- **Deterministic skill eval harness:** `20/20` baseline assertions and `20/20` live fixture assertions passing.
- **Full automated test matrix (`eval --journeys` + `evals/*.test.mjs`):** `322/322` passing across unit, integration, and real-Chrome E2E suites.
- **Repository engineering integrity gate (`node scripts/verify-repo-integrity.mjs`):** `381` files scanned, `0` findings.
- **Cross-platform CI (`validate-repo.yml`):** `validate` + `cli-smoke` passing on `ubuntu-latest`, `macos-latest`, and `windows-latest` (including isolated `init`, `doctor`, `eval`, and `mcp` checks).
- **Package hygiene (`npm run pack:check`):** `329` files, `0` runtime dependencies, `0` dev dependencies, `0` private files included.

---

## Repository Structure

```text
veycraft/
├── bin/          # Zero-dependency CLI, PDF engine, CDP ops, state machine, submission & receipt engines, MCP & UI servers
├── skills/       # 63 Markdown playbooks (47 core/meta + 16 platform/ATS playbooks) + REGISTRY.md
├── config/       # Default safety guardrails (guardrails.yaml: dry_run: true) and invariants.txt
├── schemas/      # JSON schemas for resume data, ledger, runs, profile plans, and receipts
├── templates/    # Single-column semantic ATS resume and cover-letter templates
├── ui/           # Loopback-only 127.0.0.1 Mission Control UI (zero external requests)
├── evals/        # Deterministic 20-assertion eval harness, synthetic fixtures, and node:test suites
├── docs/         # Architecture, execution safety, compatibility, skill catalog, and command guides
├── mcp/          # Native 11-tool read-only MCP setup guides and templates
├── scripts/      # Inspectable cross-OS installers (install.sh, install.ps1)
└── assets/       # Public demo GIF and proof-card assets
```

---

## Security & Privacy

- **Zero supply-chain dependencies:** `package.json` enforces `"dependencies": {}` and `"devDependencies": {}`.
- **Local-first privacy boundaries:** Private `context/*` (except `*.example`), `logs/`, `tracker/`, `*.pdf`, `workspace/.chrome-profile/`, `browser-profile/`, and `.env` are gitignored, blocked by `.git/hooks/pre-commit`, and excluded from npm tarballs (`npm run pack:check`).
- **Prompt-injection & SSRF defenses:** External job descriptions are stripped of invisible Unicode/BiDi characters and treated as untrusted data; `feed-scan` and CDP navigation validate resolved IPs against private/loopback ranges (`SEC-01`); ZIP/DOCX parsing and workspace path boundaries fail closed (`SEC-03`/`SEC-04`).
- **Signed releases & provenance:** Official commits/tags are signed by `@redasalem` and npm packages publish via GitHub OIDC Trusted Publishing with Sigstore SLSA provenance. Note that your chosen AI IDE/model processes prompts under its own provider policy; use a local model if full offline execution is required.

See [`SECURITY.md`](SECURITY.md) for vulnerability reporting and [`docs/execution-safety.md`](docs/execution-safety.md) for exact control boundaries.

---

## Contributing

Contributions are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md), [`ACCEPTANCE.md`](ACCEPTANCE.md), and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md). Pull requests must preserve:
- **Zero npm dependencies** (`dependencies: {}`, `devDependencies: {}`, Node.js `>= 22.0.0`).
- **Zero autopilot and mandatory per-application human approval** before every final submission.
- **Full verification passing** (`npm run test:unit` and `npm run prepublishOnly`).

---

## Documentation and Links

- **Package & Releases:** [npm (`veycraft@3.6.1`)](https://www.npmjs.com/package/veycraft) · [Glama MCP (`Grade A`)](https://glama.ai/mcp/servers/redasalem/veycraft) · [Release `v3.6.1`](https://github.com/redasalem/veycraft/releases/tag/v3.6.1) · [All Releases](https://github.com/redasalem/veycraft/releases) · [Changelog](CHANGELOG.md)
- **Guides:** [`AGENTS.md`](AGENTS.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/FREELANCE_MISSION_CONTROL.md`](docs/FREELANCE_MISSION_CONTROL.md) · [`docs/execution-safety.md`](docs/execution-safety.md) · [`docs/SKILL_CATALOG.md`](docs/SKILL_CATALOG.md) · [`docs/chat-commands.md`](docs/chat-commands.md) · [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) · [`docs/AGENT_QUEUE_PLAYBOOK.md`](docs/AGENT_QUEUE_PLAYBOOK.md) · [`mcp/README.md`](mcp/README.md) · [`PLATFORMS.md`](PLATFORMS.md)
- **Support & Issues:** [GitHub Issues](https://github.com/redasalem/veycraft/issues) · [Interactive Demo](https://redasalem.github.io/veycraft/) · [`HIRED.md`](HIRED.md)

## License & Attribution

Licensed under the [MIT License](LICENSE) — Copyright (c) 2026 Reda Salem (`@redasalem`). See [`NOTICE`](NOTICE), [`AUTHORS.md`](AUTHORS.md), and [`PROVENANCE.json`](PROVENANCE.json).

Inspired by open-source patterns from [`career-ops-hq/career-ops`](https://github.com/career-ops-hq/career-ops), [`obra/superpowers`](https://github.com/obra/superpowers), and [`anthropics/skills`](https://github.com/anthropics/skills) / [`agentskills.io`](https://agentskills.io/).
