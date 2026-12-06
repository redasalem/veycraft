# Skill Registry — Compact Progressive Disclosure Index

Read `AGENTS.md`, then use `node ./bin/cli.mjs route "<request>" --json` (or this index) to load **only the active skill playbook** (`veycraft_get_skill` supports `section` for partial reads). Full metadata lives in `skills/skills-manifest.json` (`56` skills: `42` core/meta + `14` platform/ATS playbooks).

## Natural-Language Intent Router

| Intent | Minimal Skill Group | Readiness & Output |
|---|---|---|
| **Review / Import CV** | `01-resume-ingestion`, `14-privacy-pii-shield` | CV file/text -> Fact Table + hygiene audit |
| **Create / Edit / Convert / Translate CV** | `27-universal-cv-builder`, `01-resume-ingestion`, `03-tailor-resume-and-verify`, `28-recruiter-brand-and-domain-intelligence` (+ `15-multilingual-adaptation`) | Guided facts or existing CV -> native vector `.pdf` (via `bin/pdf-engine.mjs`, zero HTML/browser intermediary; third-party isolated in `logs/resumes/cv-<slug>/`) |
| **Tailor CV to JD** (`/quick-tailor`, `/tailor-cv`) | `01-resume-ingestion`, `03-tailor-resume-and-verify`, `21-ats-keyword-heatmap`, `28-recruiter-brand-and-domain-intelligence` | CV + 1 JD -> Tailored `.html`/`.doc`/`.txt`/PDF + Evidence Map + True Gaps |
| **LinkedIn Growth & Services** (`/linkedin-growth`) | `linkedin-growth`, `profile-intelligence-engine`, `03-tailor-resume-and-verify`, `28-recruiter-brand-and-domain-intelligence` | Profile + CV -> `0–100` SEO scorecard, Feed/Carousel/Services drafts (`DRAFT_ONLY` -> `APPROVE`) |
| **Multi-Platform Profile Sync** (`/profile-update`) | `profile-intelligence-engine`, `01-resume-ingestion`, `03-tailor-resume-and-verify`, `11-portfolio-and-github-auditor`, `28-recruiter-brand-and-domain-intelligence`, `meta-self-verification` | CV + target role -> Schema-validated `profile-update-plan` (`DRAFT_ONLY` -> `APPROVE`) |
| **Portfolio Design & Build** (`/portfolio-design`, `/build-portfolio`) | `29-portfolio-builder-and-deployer`, `30-portfolio-design-system-and-qa`, `01-resume-ingestion`, `11-portfolio-and-github-auditor`, `28-recruiter-brand-and-domain-intelligence`, `meta-self-verification` | CV/project facts -> Isolated `logs/portfolio/<slug>/` + WCAG tokens + 3-layer QA + `APPROVE` deploy |
| **GitHub Audit & No-Clone Ops** (`/github-audit`, `/github-remote`) | `11-portfolio-and-github-auditor` or `54-github-cli-remote-manager`, `14-privacy-pii-shield`, `meta-self-verification` | `gh` CLI or URLs -> Inventory/CV project dossier or zero-clone `gh api` commits/PRs/Actions |
| **Freelance Service & Bid Radar** (`/freelance-service`, `/freelance-bid`) | `55-freelance-profile-and-service-publisher` or `56-freelance-offer-radar-and-batch-bidder`, `14-privacy-pii-shield`, `18-condition-based-browser-waiting`, `24-circuit-breaker-and-antiban`, `25-prompt-injection-defense`, `meta-self-verification` | Service brief or feed URL -> SEO gig + cover (`APPROVE PUBLISH`) or ranked bids (`APPROVE <numbers>`) |
| **Discover / Triage Jobs** | `02-discover-and-triage`, `25-prompt-injection-defense`, `26-deduplication-and-blacklist-guard`, `28-recruiter-brand-and-domain-intelligence`, `platforms/*` | CV + query/JDs -> Grounded `0–10` shortlist with URLs & verification dates |
| **Apply to Job / Daily Run** (`/apply-url`, `/daily-run`) | `00-daily-run` (batch), `03-tailor-resume-and-verify`, `04-fill-and-apply`, `05-outreach-and-interview-prep`, `06-log-and-insights`, `meta-self-verification` | CV + JD + answers (5 gates for `/daily-run`) -> `cdp fill-many` + Read-Back -> `APPROVE` -> ledger |
| **Interview / Offer / Contract** | `05-outreach-and-interview-prep`, `22-technical-assessment-architect`, `09-offer-negotiator`, `23-contract-and-nda-auditor` | JD/offer/NDA text -> `interview-dossier.md`, comp rationale, or red-flag audit (`DRAFT_ONLY`) |
| **Tracking, Inbox & Analytics** (`/weekly-report`) | `06-log-and-insights`, `08-follow-up-radar`, `12-recruiter-inbox-triage`, `16-rejection-pattern-analyzer`, `17-score-calibration` | `logs/applications-log.json` -> `MIN_N = 5` analytics, follow-ups, inbox triage & gated Notion sync |

## Core, Career-Ops & Meta Skills (`42` Playbooks)

| ID | Skill | Scope | File |
|---|---|---|---|
| `00` | `daily-run` | `/daily-run` & `/apply-url` orchestrator | `skills/00-daily-run.md` |
| `00` | `interrogate-and-onboard` | `/setup` 5-gate readiness check | `skills/00-interrogate-and-onboard.md` |
| `01` | `resume-ingestion` | CV import, parsing & fact extraction | `skills/01-resume-ingestion.md` |
| `02` | `discover-and-triage` | Multi-feed discovery, ghost filter & `0–10` scoring | `skills/02-discover-and-triage.md` |
| `03` | `tailor-resume-and-verify` | `/tailor-cv`, `/quick-tailor`, anti-slop & A4 PDF | `skills/03-tailor-resume-and-verify.md` |
| `04` | `fill-and-apply` | Upload-first ATS fill, Read-Back & `APPROVE` gate | `skills/04-fill-and-apply.md` |
| `05` | `outreach-and-interview-prep` | `interview-dossier.md` & `<= 75`-word drafts | `skills/05-outreach-and-interview-prep.md` |
| `06` | `log-and-insights` | Locked v2 ledger, `MIN_N = 5` analytics & Notion sync | `skills/06-log-and-insights.md` |
| `07` | `persona-switcher` | Multi-track personas in `context/personas/` | `skills/07-persona-switcher.md` |
| `08` | `follow-up-radar` | `>= 7d` pending application follow-up drafts | `skills/08-follow-up-radar.md` |
| `09` | `offer-negotiator` | Dynamic recruiter compensation & offer counter | `skills/09-offer-negotiator.md` |
| `10` | `autonomous-scheduler-loop` | `/loop` within `active_hours` & warm-up caps | `skills/10-autonomous-scheduler-loop.md` |
| `11` | `portfolio-and-github-auditor` | `/github-audit`, `context/github-projects.md` & cleanup | `skills/11-portfolio-and-github-auditor.md` |
| `12` | `recruiter-inbox-triage` | Recruiter reply classification & ledger transition | `skills/12-recruiter-inbox-triage.md` |
| `13` | `company-due-diligence` | Employer health, churn & scam check | `skills/13-company-due-diligence.md` |
| `14` | `privacy-pii-shield` | PII/secret redaction across logs & exports | `skills/14-privacy-pii-shield.md` |
| `15` | `multilingual-adaptation` | RTL Arabic, German, French & Spanish CVs | `skills/15-multilingual-adaptation.md` |
| `16` | `rejection-pattern-analyzer` | Rejection & `>= 14d` silence diagnostics | `skills/16-rejection-pattern-analyzer.md` |
| `17` | `score-calibration` | Match score vs. interview callback calibration | `skills/17-score-calibration.md` |
| `18` | `condition-based-browser-waiting` | DOM readiness waits & locator priority | `skills/18-condition-based-browser-waiting.md` |
| `19` | `on-demand-mcp-routing` | Phase-gated MCP context hygiene | `skills/19-on-demand-mcp-routing.md` |
| `20` | `skill-authoring-standard` | Contributor TDD & frontmatter contract | `skills/20-skill-authoring-standard.md` |
| `21` | `ats-keyword-heatmap` | Before/After ATS keyword coverage matrix | `skills/21-ats-keyword-heatmap.md` |
| `22` | `technical-assessment-architect` | Take-home & system design defense blueprint | `skills/22-technical-assessment-architect.md` |
| `23` | `contract-and-nda-auditor` | Employment contract, MSA & NDA clause audit | `skills/23-contract-and-nda-auditor.md` |
| `24` | `circuit-breaker-and-antiban` | 24h platform cooldown on CAPTCHA/429 | `skills/24-circuit-breaker-and-antiban.md` |
| `25` | `prompt-injection-defense` | `UNTRUSTED_EXTERNAL_DATA` & honeypot shield | `skills/25-prompt-injection-defense.md` |
| `26` | `deduplication-and-blacklist-guard` | 60-day `company::role` dedup & blacklists | `skills/26-deduplication-and-blacklist-guard.md` |
| `27` | `universal-cv-builder` | Any-domain CV builder & surgical revisions | `skills/27-universal-cv-builder.md` |
| `28` | `recruiter-brand-and-domain-intelligence` | Senior HR JD decoder & Recruiter SEO | `skills/28-recruiter-brand-and-domain-intelligence.md` |
| `29` | `portfolio-builder-and-deployer` | `/build-portfolio` isolated builder & CLI deploy | `skills/29-portfolio-builder-and-deployer.md` |
| `30` | `portfolio-design-system-and-qa` | `/portfolio-design` WCAG tokens & 3-layer QA | `skills/30-portfolio-design-system-and-qa.md` |
| `54` | `github-cli-remote-manager` | `/github-remote` zero-clone `gh api` operations | `skills/54-github-cli-remote-manager.md` |
| `55` | `freelance-profile-and-service-publisher` | `/freelance-service` SEO gig, cover & `APPROVE PUBLISH` | `skills/55-freelance-profile-and-service-publisher.md` |
| `56` | `freelance-offer-radar-and-batch-bidder` | `/freelance-bid` `0–100%` radar & gated batch bids | `skills/56-freelance-offer-radar-and-batch-bidder.md` |
| `—` | `linkedin-growth` | `/linkedin-growth` Recruiter SEO, Feed & Services | `skills/linkedin-growth.md` |
| `—` | `profile-intelligence-engine` | `/profile-update` schema-valid cross-platform sync | `skills/profile-intelligence-engine.md` |
| `—` | `fallback-no-mcp` | Offline / web-chat manual-prep fallback | `skills/fallback-no-mcp.md` |
| `M1` | `meta-context-compaction` | Session checkpointing every 3–5 applications | `skills/meta-context-compaction.md` |
| `M2` | `meta-dom-recovery` | Stale selectors, iframes & overlay recovery | `skills/meta-dom-recovery.md` |
| `M3` | `meta-self-verification` | Post-action DOM/file receipt verification | `skills/meta-self-verification.md` |
| `M4` | `meta-structured-debugging` | Inline validation error diagnosis | `skills/meta-structured-debugging.md` |

## Platform & ATS Playbooks (`14` Playbooks)

| Type | Skill | Supported Boards / Domains | File |
|---|---|---|---|
| Board | `linkedin` | LinkedIn Jobs & Easy Apply | `skills/platforms/linkedin.md` |
| Board | `wellfound` | Wellfound startups & founder notes | `skills/platforms/wellfound.md` |
| Family | `global-boards` | `indeed`, `glassdoor`, `dice`, `ziprecruiter`, `stepstone` (DACH), `naukri` (India) | `skills/platforms/global-boards.md` |
| Family | `remote-boards` | `weworkremotely`, `remoteok`, `welcometothejungle`, `builtin`, `dailyremote` | `skills/platforms/remote-boards.md` |
| Family | `mena-boards` | `wuzzuf`, `bayt`, `gulftalent` (MENA/GCC) | `skills/platforms/mena-boards.md` |
| Family | `b2b-contract-networks` | `toptal`, `braintrust`, `lemon`, `gunio`, `contra`, `arc`, `turing` | `skills/platforms/b2b-contract-networks.md` |
| Router | `ats-engines` | Unified ATS iframe & combobox dispatcher | `skills/platforms/ats-engines.md` |
| ATS | `ashby` | `jobs.ashbyhq.com` | `skills/ats/ashby.md` |
| ATS | `breezyhr` | `<company>.breezy.hr` | `skills/ats/breezyhr.md` |
| ATS | `greenhouse` | `boards.greenhouse.io` / `job-boards.greenhouse.io` | `skills/ats/greenhouse.md` |
| ATS | `lever` | `jobs.lever.co` | `skills/ats/lever.md` |
| ATS | `smartrecruiters` | `jobs.smartrecruiters.com` | `skills/ats/smartrecruiters.md` |
| ATS | `taleo` | `taleo.net` / `oraclecloud.com` (`manual_apply`) | `skills/ats/taleo.md` |
| ATS | `workday` | `myworkdayjobs.com` (`manual_apply`) | `skills/ats/workday.md` |
