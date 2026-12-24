# Skill Registry — Compact Progressive Disclosure Index

Read `AGENTS.md`, then use `node ./bin/cli.mjs route "<request>" --json` (or this index) to load **only the active skill playbook** (`veycraft_get_skill` supports `section` for partial reads). Full metadata lives in `skills/skills-manifest.json` (`63` skills: `43` core + `4` meta + `7` platform + `9` ATS playbooks).

## Natural-Language Intent Router

| Intent | Minimal Skill Group | Readiness & Output |
|---|---|---|
| **Review / Import CV** | `01-resume-ingestion`, `14-privacy-pii-shield` | CV -> Fact Table + hygiene audit |
| **Create / Edit / Translate CV** | `27-universal-cv-builder`, `01-resume-ingestion`, `03-tailor-resume-and-verify`, `28-recruiter-brand-and-domain-intelligence` (+ `15-multilingual-adaptation`) | Facts/CV -> native PDF/DOCX (`logs/resumes/cv-<slug>/`) |
| **Tailor CV to JD** (`/quick-tailor`, `/tailor-cv`) | `01-resume-ingestion`, `03-tailor-resume-and-verify`, `21-ats-keyword-heatmap`, `28-recruiter-brand-and-domain-intelligence` | CV + JD -> Tailored PDF + Evidence Map + Gaps |
| **LinkedIn Growth** (`/linkedin-growth`) | `linkedin-growth`, `profile-intelligence-engine`, `03-tailor-resume-and-verify`, `28-recruiter-brand-and-domain-intelligence` | Profile + CV -> `0–100` SEO, Feed & Services (`APPROVE`) |
| **Profile Sync** (`/profile-update`) | `profile-intelligence-engine`, `01-resume-ingestion`, `03-tailor-resume-and-verify`, `11-portfolio-and-github-auditor`, `28-recruiter-brand-and-domain-intelligence`, `meta-self-verification` | CV + role -> `profile-update-plan` (`APPROVE`) |
| **Portfolio Build** (`/portfolio-design`, `/build-portfolio`) | `29-portfolio-builder-and-deployer`, `30-portfolio-design-system-and-qa`, `01-resume-ingestion`, `11-portfolio-and-github-auditor`, `28-recruiter-brand-and-domain-intelligence`, `meta-self-verification` | Facts -> `logs/portfolio/<slug>/` + QA + `APPROVE` deploy |
| **GitHub Ops** (`/github-audit`, `/github-remote`) | `11-portfolio-and-github-auditor` or `54-github-cli-remote-manager`, `14-privacy-pii-shield`, `meta-self-verification` | `gh` CLI -> dossier or zero-clone `gh api` ops |
| **Freelance** (`/freelance-service`, `/freelance-bid`) | `55-freelance-profile-and-service-publisher` or `56-freelance-offer-radar-and-batch-bidder`, `14-privacy-pii-shield`, `18-condition-based-browser-waiting`, `24-circuit-breaker-and-antiban`, `25-prompt-injection-defense`, `meta-self-verification` | Gig (`APPROVE PUBLISH`) or bids (`APPROVE <numbers>`) |
| **Marketing & Launch** (`/marketing-init`, `/marketing-plan`, `/marketing-seo`, `/marketing-content`, `/marketing-publish`) | `57-product-marketing-context`, `58-growth-strategy-and-launch-planner`, `59-copywriting-seo-and-geo`, `60-social-content-and-channel-playbooks`, `61-marketing-publisher-and-analytics` | `logs/marketing/<slug>/` context, plan, SEO/GEO, drafts & `APPROVE PUBLISH` |
| **Discover Jobs** | `02-discover-and-triage`, `25-prompt-injection-defense`, `26-deduplication-and-blacklist-guard`, `28-recruiter-brand-and-domain-intelligence`, `platforms/*` | CV + query -> Grounded `0–10` shortlist + URLs |
| **Apply / Daily Run** (`/apply-url`, `/daily-run`) | `00-daily-run`, `03-tailor-resume-and-verify`, `04-fill-and-apply`, `05-outreach-and-interview-prep`, `06-log-and-insights`, `meta-self-verification` | CV + JD -> `cdp fill-many` + Read-Back -> `APPROVE` |
| **Interview / Offer / NDA** | `05-outreach-and-interview-prep`, `22-technical-assessment-architect`, `09-offer-negotiator`, `23-contract-and-nda-auditor` | Dossier, comp rationale, or red-flag audit (`DRAFT_ONLY`) |
| **Tracking & Analytics** (`/weekly-report`) | `06-log-and-insights`, `08-follow-up-radar`, `12-recruiter-inbox-triage`, `16-rejection-pattern-analyzer`, `17-score-calibration` | `MIN_N = 5` analytics, follow-ups & gated Notion sync |

## Core, Career-Ops & Meta Skills (`47` Playbooks)

> Note: Skill IDs `31`–`53` are intentionally reserved/skipped (`54` follows `30` with zero deleted skills).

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
| `57` | `product-marketing-context` | `/marketing-init` 3-entity Dunford context | `skills/57-product-marketing-context.md` |
| `58` | `growth-strategy-and-launch-planner` | `/marketing-plan` AARRR & 4-week launch | `skills/58-growth-strategy-and-launch-planner.md` |
| `59` | `copywriting-seo-and-geo` | `/marketing-seo` Shapiro copy, SEO & GEO | `skills/59-copywriting-seo-and-geo.md` |
| `60` | `social-content-and-channel-playbooks` | `/marketing-content` multi-channel & First-20 | `skills/60-social-content-and-channel-playbooks.md` |
| `61` | `marketing-publisher-and-analytics` | `/marketing-publish` `APPROVE PUBLISH` & UTM | `skills/61-marketing-publisher-and-analytics.md` |
| `—` | `linkedin-growth` | `/linkedin-growth` Recruiter SEO, Feed & Services | `skills/linkedin-growth.md` |
| `—` | `profile-intelligence-engine` | `/profile-update` schema-valid cross-platform sync | `skills/profile-intelligence-engine.md` |
| `—` | `fallback-no-mcp` | Offline / web-chat manual-prep fallback | `skills/fallback-no-mcp.md` |
| `M1` | `meta-context-compaction` | Session checkpointing every 3–5 applications | `skills/meta-context-compaction.md` |
| `M2` | `meta-dom-recovery` | Stale selectors, iframes & overlay recovery | `skills/meta-dom-recovery.md` |
| `M3` | `meta-self-verification` | Post-action DOM/file receipt verification | `skills/meta-self-verification.md` |
| `M4` | `meta-structured-debugging` | Inline validation error diagnosis | `skills/meta-structured-debugging.md` |

## Platform & ATS Playbooks (`16` Playbooks)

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
| ATS | `workable` | `apply.workable.com` | `skills/ats/workable.md` |
| ATS | `keka` | `*.keka.com` (CAPTCHA handoff) | `skills/ats/keka.md` |
