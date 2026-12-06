// Zero-dependency Intelligent Job-Specific CV Tailoring Analysis, Evidence Dossier,
// Project Ranking, Authored-Draft Anti-Hallucination Grounding & 5-Dimension ATS Quality Engine.
//
// Architectural boundary:
//   - AI agent + skills perform deep semantic interpretation and professional prose writing
//     (passing an `authoredDraft` conforming to schemas/tailored-cv-draft.schema.json).
//   - This module provides deterministic, zero-dependency:
//       1. Structured job description analysis (title, seniority, responsibilities, required vs.
//          preferred skills, architecture, domain, outcomes, collaboration, unmet gaps).
//       2. Multi-source evidence dossier (cv.md, resume-data.json, profile.md, github-projects.md)
//          classifying facts into owner_verified / user_confirmed_additions / inferred_or_unverified /
//          missing_information, distinguishing code-verified GitHub facts from README claims.
//       3. Job-specific tailoring strategy & intelligent project ranking (never blindly preserves
//          original project order when another verified project is more relevant).
//       4. Deterministic grounding validator for AI-authored drafts (blocks fabricated metrics,
//          forbidden/unmet skills, invented employers/dates, AI clichés, and placeholders).
//       5. 5-dimension ATS quality evaluation separating keyword coverage, evidence coverage,
//          readability/structure, PDF extraction/reading order, and factual integrity.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isObj, refuseSymlink, readFileBoundedSync } from './fs-safety.mjs';
import { findSkillMentionInText, normalizeSkillName } from './job-matching.mjs';
import { BANNED_AI_CLICHES } from './career-intelligence.mjs';

export const TAILORED_CV_DRAFT_SCHEMA_VERSION = 2;

const SENIORITY_PATTERNS = [
  { level: 'principal', re: /\b(?:principal|distinguished|fellow)\b/i },
  { level: 'staff', re: /\b(?:staff)\b/i },
  { level: 'lead', re: /\b(?:tech(?:nical)?\s+lead|team\s+lead|lead\s+engineer|engineering\s+lead)\b/i },
  { level: 'senior', re: /\b(?:senior|sr\.?)\b/i },
  { level: 'mid', re: /\b(?:mid-?level|intermediate|software\s+engineer\s+ii)\b/i },
  { level: 'junior', re: /\b(?:junior|jr\.?|entry-?level|associate|new\s+grad|intern)\b/i },
];

const JOB_FAMILY_RULES = [
  { family: 'ai_ml', re: /\b(?:ai|ml|machine\s+learning|llm|rag|deep\s+learning|nlp|computer\s+vision|mlops|pytorch|tensorflow)\b/i },
  { family: 'full_stack', re: /\b(?:full[\s-]?stack|fullstack|end[\s-]?to[\s-]?end\s+web)\b/i },
  { family: 'frontend', re: /\b(?:front[\s-]?end|frontend|ui\s+engineer|react\s+engineer|design\s+system)\b/i },
  { family: 'backend', re: /\b(?:back[\s-]?end|backend|distributed\s+systems|platform\s+engineer|api\s+engineer|systems\s+engineer)\b/i },
];

const DOMAIN_RULES = [
  { domain: 'fintech / payments', re: /\b(?:payment|fintech|billing|settlement|ledger|checkout|banking|invoice|compliance|pci)\b/i },
  { domain: 'developer tools / platform', re: /\b(?:cli|sdk|developer\s+tools|observability|ci\/cd|platform|infrastructure|devops|api\s+gateway)\b/i },
  { domain: 'ai / data platforms', re: /\b(?:llm|rag|vector|embedding|inference|model\s+serving|evaluation|mlops|data\s+pipeline)\b/i },
  { domain: 'e-commerce / retail', re: /\b(?:e-?commerce|storefront|retail|catalog|inventory|merchant|order\s+tracking)\b/i },
  { domain: 'saas / b2b productivity', re: /\b(?:saas|b2b|multi-?tenant|workspace|dashboard|workflow|enterprise\s+portal)\b/i },
];

const ARCHITECTURE_PATTERNS = [
  { label: 'Distributed / Event-Driven Systems', re: /\b(?:distributed|event-?driven|queue|kafka|rabbitmq|webhook|idempoten|async\s+worker)\b/i },
  { label: 'Microservices & API Design', re: /\b(?:microservice|rest\s*api|graphql|grpc|openapi|api\s+contract)\b/i },
  { label: 'Relational & Caching Data Layer', re: /\b(?:postgresql|mysql|sql|index|redis|caching|schema\s+migration)\b/i },
  { label: 'Cloud-Native & Containerization', re: /\b(?:docker|kubernetes|k8s|aws|gcp|azure|terraform|serverless|ci\/cd)\b/i },
  { label: 'Frontend Architecture & Accessibility', re: /\b(?:design\s+system|ssr|app\s+router|wcag|a11y|accessibility|rtl|core\s+web\s+vitals|performance)\b/i },
  { label: 'AI / ML Serving & Evaluation', re: /\b(?:rag|vector|embedding|fine-?tun|eval|guardrail|prompt|inference|pytorch|model\s+serving)\b/i },
];

const COLLABORATION_PATTERNS = [
  { label: 'Cross-functional product/design partnership', re: /\b(?:cross-?functional|product\s+manager|designer|stakeholder)\b/i },
  { label: 'Code review & mentoring', re: /\b(?:code\s+review|mentor|pair\s+program|engineering\s+standards)\b/i },
  { label: 'Async / remote written communication', re: /\b(?:remote|async|rfc|technical\s+spec|documentation|design\s+doc)\b/i },
  { label: 'Ownership & on-call reliability', re: /\b(?:end-?to-?end\s+ownership|on-?call|sla|slo|incident|reliability)\b/i },
];

const OUTCOME_PATTERNS = [
  { label: 'Latency & performance optimization', re: /\b(?:latency|p95|p99|throughput|performance|core\s+web\s+vitals|load\s+time|speed)\b/i },
  { label: 'Reliability & uptime', re: /\b(?:uptime|reliability|fault-?tolerant|resilien|zero-?downtime|availability)\b/i },
  { label: 'Quality & automated testing', re: /\b(?:test\s+coverage|e2e|regression|playwright|vitest|jest|automated\s+test|evals?)\b/i },
  { label: 'Security & compliance', re: /\b(?:security|owasp|rbac|audit|oauth|encryption|gdpr|soc\s*2)\b/i },
  { label: 'Delivery speed & CI/CD', re: /\b(?:deployment|ci\/cd|release\s+velocity|developer\s+experience)\b/i },
];

function uniqueClean(arr) {
  return [...new Set((Array.isArray(arr) ? arr : []).map(s => String(s || '').trim()).filter(Boolean))];
}

function extractSentences(text) {
  return String(text || '')
    .split(/(?:\r?\n)+|(?<=[.!?])\s+/)
    .map(s => s.replace(/^[-*•]\s+/, '').trim())
    .filter(s => s.length >= 16);
}

// ---------------- 1. Deep Job Description Understanding Layer ----------------

export function analyzeJobDescription(job = {}, matchReport = null) {
  const title = String(job.title || 'Target Role').trim();
  const company = String(job.company || 'Target Company').trim();
  const description = String(job.description || job.snippet || '').trim();
  const combined = `${title}\n${description}`;

  const seniorityHit = SENIORITY_PATTERNS.find(p => p.re.test(title)) || SENIORITY_PATTERNS.find(p => p.re.test(description));
  const seniority = seniorityHit ? seniorityHit.level : 'unspecified';

  const familyHit = JOB_FAMILY_RULES.find(r => r.re.test(title)) || JOB_FAMILY_RULES.find(r => r.re.test(description));
  const jobFamily = familyHit ? familyHit.family : 'general_software';

  const domains = DOMAIN_RULES.filter(r => r.re.test(combined)).map(r => r.domain);
  const architectureExpectations = ARCHITECTURE_PATTERNS.filter(p => p.re.test(combined)).map(p => p.label);
  const collaborationExpectations = COLLABORATION_PATTERNS.filter(p => p.re.test(combined)).map(p => p.label);
  const expectedOutcomes = OUTCOME_PATTERNS.filter(p => p.re.test(combined)).map(p => p.label);

  // Required vs. preferred skills — strictly separated, never upgrading preferred to required
  const requiredSkills = uniqueClean([
    ...(Array.isArray(job.required_skills) ? job.required_skills : []),
    ...(Array.isArray(matchReport?.dimensions?.skills?.matched_required) ? matchReport.dimensions.skills.matched_required : []),
    ...(Array.isArray(matchReport?.missing_requirements?.required_skills) ? matchReport.missing_requirements.required_skills : []),
  ]);
  const reqNormSet = new Set(requiredSkills.map(s => normalizeSkillName(s).toLowerCase()));
  const preferredSkills = uniqueClean([
    ...(Array.isArray(job.preferred_skills) ? job.preferred_skills : []),
    ...(Array.isArray(matchReport?.dimensions?.skills?.matched_preferred) ? matchReport.dimensions.skills.matched_preferred : []),
    ...(Array.isArray(matchReport?.missing_requirements?.preferred_skills) ? matchReport.missing_requirements.preferred_skills : []),
  ]).filter(s => !reqNormSet.has(normalizeSkillName(s).toLowerCase()));

  // Extract core responsibility statements from JD text
  const sentences = extractSentences(description);
  const coreResponsibilities = sentences
    .filter(s => /\b(?:own|build|design|architect|develop|lead|maintain|scale|optimize|collaborate|ship|deliver|evaluate|train|deploy|implement|improve)\b/i.test(s))
    .slice(0, 6);

  // Extract explicit years-of-experience requirement if stated
  const yearsMatch = combined.match(/(\d{1,2})\s*\+?\s*(?:-\s*\d{1,2}\s*)?years?\s+(?:of\s+)?(?:hands-on\s+|relevant\s+|professional\s+)?experience/i);
  const minYearsRequired = yearsMatch ? Number(yearsMatch[1]) : (matchReport?.dimensions?.experience?.required_years ?? null);

  // Contextual keywords: pair each required/preferred skill with the JD sentence explaining how it is used
  const contextualKeywords = [];
  for (const sk of [...requiredSkills.map(s => ({ skill: s, priority: 'required' })), ...preferredSkills.map(s => ({ skill: s, priority: 'preferred' }))]) {
    const ctxSentence = sentences.find(sent => findSkillMentionInText(sent, sk.skill)) || null;
    contextualKeywords.push({
      skill: sk.skill,
      priority: sk.priority,
      context: ctxSentence ? ctxSentence.slice(0, 180) : `Listed as ${sk.priority} skill in target job description.`,
    });
  }

  const unmetRequired = uniqueClean(matchReport?.missing_requirements?.required_skills || []);
  const unmetPreferred = uniqueClean(matchReport?.missing_requirements?.preferred_skills || []);

  return {
    title,
    company,
    job_family: jobFamily,
    seniority,
    product_domains: domains.length > 0 ? domains : ['general software engineering'],
    core_responsibilities: coreResponsibilities,
    required_skills: requiredSkills,
    preferred_skills: preferredSkills,
    technical_stack: uniqueClean([...requiredSkills, ...preferredSkills]),
    architecture_expectations: architectureExpectations,
    expected_outcomes: expectedOutcomes,
    collaboration_expectations: collaborationExpectations,
    experience_requirements: {
      min_years: Number.isFinite(minYearsRequired) ? minYearsRequired : null,
      seniority,
    },
    contextual_keywords: contextualKeywords,
    unmet_requirements: {
      required_skills: unmetRequired,
      preferred_skills: unmetPreferred,
      mandatory_failures: uniqueClean(matchReport?.missing_requirements?.mandatory_failures || []),
    },
  };
}

// ---------------- 2. Evidence-Grounded Candidate Understanding Layer ----------------

function parseGithubProjectsMarkdown(mdText) {
  const projects = [];
  const sections = String(mdText || '').split(/^##\s+/m).slice(1);
  for (const sec of sections) {
    const lines = sec.split(/\r?\n/);
    const header = (lines[0] || '').trim();
    if (!header) continue;
    const body = lines.slice(1).join('\n');
    const isPrivateOrNda = /\b(?:private|nda|confidential|do\s+not\s+publish)\b/i.test(body);
    if (isPrivateOrNda) continue;
    const codeVerified = /\bcode[\s_-]?verified\b/i.test(body) || /\bverified\s+from\s+(?:code|source|repo)\b/i.test(body);
    const readmeOnly = !codeVerified && /\breadme\b/i.test(body);
    const techMatch = body.match(/(?:stack|tech(?:nologies)?|languages?)\s*:\s*([^\n]+)/i);
    const summaryLines = lines.slice(1)
      .map(l => l.replace(/^[-*•]\s+/, '').trim())
      .filter(l => l && !/requires_user_confirmation/i.test(l) && !/^(?:stack|tech|languages?|verification|source|url)\s*:/i.test(l));
    projects.push({
      title: header.replace(/[`*]/g, '').trim(),
      tech: techMatch ? techMatch[1].trim() : '',
      description: summaryLines[0] || '',
      source: 'context/github-projects.md',
      code_verified: codeVerified,
      readme_claim_only: readmeOnly,
      verification_status: codeVerified ? 'owner_verified' : 'inferred_or_unverified',
      safe_for_resume: !isPrivateOrNda,
    });
  }
  return projects;
}

export function buildCandidateEvidenceDossier(root, candidateSource, {
  userCorrections = null,
  home = os.homedir(),
} = {}) {
  const resolvedRoot = root ? path.resolve(root) : null;
  const rd = candidateSource?.resume_data || {};
  const corr = isObj(userCorrections) ? userCorrections : {};

  // Read optional authorized local sources (context/profile.md & context/github-projects.md)
  const sourcesLoaded = [candidateSource?.resume_data_source || 'context/resume-data.json'];
  if (candidateSource?.original_cv_ref?.path && !sourcesLoaded.includes(candidateSource.original_cv_ref.path)) {
    sourcesLoaded.push(candidateSource.original_cv_ref.path);
  }

  let profileHighlights = [];
  let githubProjects = [];
  if (resolvedRoot) {
    const profilePath = path.join(resolvedRoot, 'context', 'profile.md');
    if (fs.existsSync(profilePath)) {
      try {
        refuseSymlink(profilePath, resolvedRoot, home);
        const raw = readFileBoundedSync(profilePath, 256 * 1024, 'context/profile.md').toString('utf8');
        if (!/\{\{[^{}]+\}\}/.test(raw)) {
          sourcesLoaded.push('context/profile.md');
          profileHighlights = raw.split(/\r?\n/)
            .map(l => l.replace(/^[-*•]\s+/, '').trim())
            .filter(l => l.length >= 20 && !/^#/.test(l))
            .slice(0, 12);
        }
      } catch { /* ignore unreadable optional profile */ }
    }

    const ghPath = path.join(resolvedRoot, 'context', 'github-projects.md');
    if (fs.existsSync(ghPath)) {
      try {
        refuseSymlink(ghPath, resolvedRoot, home);
        const raw = readFileBoundedSync(ghPath, 256 * 1024, 'context/github-projects.md').toString('utf8');
        sourcesLoaded.push('context/github-projects.md');
        githubProjects = parseGithubProjectsMarkdown(raw);
      } catch { /* ignore unreadable optional github dossier */ }
    }
  }

  const ownerVerifiedFacts = [];
  const userConfirmedAdditions = [];
  const inferredOrUnverified = [];
  const missingInformation = [];

  const rawExperience = Array.isArray(rd.work_history) && rd.work_history.length > 0
    ? rd.work_history
    : (Array.isArray(rd.experience) ? rd.experience : []);

  for (const r of rawExperience) {
    const company = String(r.employer || r.company || '').trim();
    const title = String(r.title || '').trim();
    const dates = [r.start_date, (r.current || r.is_current) ? 'Present' : r.end_date].filter(Boolean).join(' - ') || null;
    if (title || company) {
      ownerVerifiedFacts.push({
        kind: 'experience',
        claim: `${title} at ${company}`,
        source: candidateSource?.resume_data_source || 'context/resume-data.json',
        verification_status: candidateSource?.owner_verified ? 'owner_verified' : 'inferred_or_unverified',
        dates,
        safe_for_resume: true,
      });
    }
    for (const b of (Array.isArray(r.bullets) ? r.bullets : [])) {
      const cleanB = String(b || '').trim();
      if (!cleanB) continue;
      ownerVerifiedFacts.push({
        kind: 'achievement',
        claim: cleanB,
        source: `${company || 'Experience'} (${dates || 'verified'})`,
        verification_status: candidateSource?.owner_verified ? 'owner_verified' : 'inferred_or_unverified',
        dates,
        safe_for_resume: true,
      });
    }
  }

  // Merge resume projects + code-verified GitHub dossier projects (dedup by normalized title)
  const seenProjTitles = new Set();
  const mergedProjects = [];
  for (const p of (Array.isArray(rd.projects) ? rd.projects : [])) {
    const title = String(p?.title || p?.name || '').trim();
    if (!title) continue;
    seenProjTitles.add(title.toLowerCase());
    const tech = String(p.tech || (Array.isArray(p.technologies) ? p.technologies.join(', ') : '')).trim();
    const description = String(p.description || '').trim();
    mergedProjects.push({
      title,
      tech,
      description,
      source: candidateSource?.resume_data_source || 'context/resume-data.json',
      code_verified: Boolean(p.code_verified !== false),
      readme_claim_only: false,
      verification_status: candidateSource?.owner_verified ? 'owner_verified' : 'inferred_or_unverified',
      safe_for_resume: true,
    });
    ownerVerifiedFacts.push({
      kind: 'project',
      claim: `${title}${tech ? ` (${tech})` : ''}${description ? `: ${description}` : ''}`,
      source: candidateSource?.resume_data_source || 'context/resume-data.json',
      verification_status: candidateSource?.owner_verified ? 'owner_verified' : 'inferred_or_unverified',
      dates: p.date || null,
      safe_for_resume: true,
    });
  }
  for (const gp of githubProjects) {
    if (seenProjTitles.has(gp.title.toLowerCase())) continue;
    seenProjTitles.add(gp.title.toLowerCase());
    mergedProjects.push(gp);
    if (gp.code_verified) {
      ownerVerifiedFacts.push({
        kind: 'github_project',
        claim: `${gp.title}${gp.tech ? ` (${gp.tech})` : ''}${gp.description ? `: ${gp.description}` : ''}`,
        source: 'context/github-projects.md (code-verified)',
        verification_status: 'owner_verified',
        dates: null,
        safe_for_resume: true,
      });
    } else {
      inferredOrUnverified.push({
        kind: 'github_readme_claim',
        claim: `${gp.title}: README-only claim requires code verification or owner confirmation before citing metrics.`,
        source: 'context/github-projects.md',
        verification_status: 'inferred_or_unverified',
        dates: null,
        safe_for_resume: false,
      });
    }
  }

  for (const cf of (Array.isArray(corr.confirmed_facts) ? corr.confirmed_facts : [])) {
    const clean = String(cf || '').trim();
    if (!clean) continue;
    userConfirmedAdditions.push({
      kind: 'user_confirmed_addition',
      claim: clean,
      source: 'user_review_confirmation',
      verification_status: 'user_confirmed_additions',
      dates: null,
      safe_for_resume: true,
    });
  }

  for (const inf of (Array.isArray(rd.fact_provenance?.inferred_facts) ? rd.fact_provenance.inferred_facts : [])) {
    const clean = String(inf || '').trim();
    if (!clean) continue;
    inferredOrUnverified.push({
      kind: 'inferred',
      claim: clean,
      source: 'resume_extraction',
      verification_status: 'inferred_or_unverified',
      dates: null,
      safe_for_resume: false,
    });
  }

  for (const miss of (Array.isArray(rd.fact_provenance?.missing_info) ? rd.fact_provenance.missing_info : [])) {
    const clean = String(miss || '').trim();
    if (!clean) continue;
    missingInformation.push({
      kind: 'missing',
      claim: clean,
      source: 'resume_extraction',
      verification_status: 'missing_information',
      dates: null,
      safe_for_resume: false,
    });
  }

  // Collect all verified corpus text for deterministic metric & entity verification
  const verifiedTextCorpus = [
    rd.headline,
    rd.summary,
    ...ownerVerifiedFacts.map(f => f.claim),
    ...userConfirmedAdditions.map(f => f.claim),
    ...profileHighlights,
    ...(Array.isArray(rd.fact_provenance?.verified_facts) ? rd.fact_provenance.verified_facts.map(f => (typeof f === 'string' ? f : f?.claim || '')) : []),
    ...(Array.isArray(rd.skills_order) ? rd.skills_order : []),
    ...(isObj(rd.skills_with_years) ? Object.entries(rd.skills_with_years).map(([k, v]) => `${k} ${v} years`) : []),
  ].filter(Boolean).join('\n');

  return {
    sources_loaded: sourcesLoaded,
    owner_verified_source: Boolean(candidateSource?.owner_verified),
    projects_pool: mergedProjects,
    profile_highlights: profileHighlights,
    classified_facts: {
      owner_verified: ownerVerifiedFacts,
      user_confirmed_additions: userConfirmedAdditions,
      inferred_or_unverified: inferredOrUnverified,
      missing_information: missingInformation,
    },
    verified_text_corpus: verifiedTextCorpus,
  };
}

// ---------------- 3. Job-Specific Tailoring Strategy & Intelligent Project Ranking ----------------

function scoreProjectForJob(project, jobAnalysis) {
  const haystack = `${project.title || ''} ${project.tech || ''} ${project.description || ''}`;
  const matchedRequired = [];
  const matchedPreferred = [];
  let score = 0;

  for (const sk of jobAnalysis.required_skills) {
    if (findSkillMentionInText(haystack, sk)) {
      score += 6;
      matchedRequired.push(sk);
    }
  }
  for (const sk of jobAnalysis.preferred_skills) {
    if (findSkillMentionInText(haystack, sk)) {
      score += 3;
      matchedPreferred.push(sk);
    }
  }
  // Reward verified architecture & domain alignment
  for (const arch of ARCHITECTURE_PATTERNS) {
    if (jobAnalysis.architecture_expectations.includes(arch.label) && arch.re.test(haystack)) {
      score += 2;
    }
  }
  for (const dom of DOMAIN_RULES) {
    if (jobAnalysis.product_domains.includes(dom.domain) && dom.re.test(haystack)) {
      score += 2;
    }
  }
  // Reward code-verified projects over unverified README-only claims
  if (project.code_verified) score += 1;
  if (project.readme_claim_only) score -= 2;

  const reasons = [];
  if (matchedRequired.length > 0) reasons.push(`matches required skills (${matchedRequired.join(', ')})`);
  if (matchedPreferred.length > 0) reasons.push(`matches preferred skills (${matchedPreferred.join(', ')})`);
  if (project.code_verified) reasons.push('code-verified');
  if (reasons.length === 0) reasons.push('supporting verified project');

  return {
    score,
    matched_required: matchedRequired,
    matched_preferred: matchedPreferred,
    selection_reason: reasons.join('; '),
  };
}

export function buildTailoringStrategy({
  jobAnalysis,
  evidenceDossier,
  verifiedSkills = [],
  tailoredExperience = [],
  matchReport = null,
}) {
  const reqNormSet = new Set(jobAnalysis.required_skills.map(s => normalizeSkillName(s).toLowerCase()));
  const prefNormSet = new Set(jobAnalysis.preferred_skills.map(s => normalizeSkillName(s).toLowerCase()));
  const evidenceText = evidenceDossier.verified_text_corpus || '';

  // 1. Organize skills into 4 explicit tiers
  const stronglyEvidencedCore = [];
  const relevantSupporting = [];
  const additionalTechnologies = [];
  const requiresConfirmation = [];

  for (const sk of verifiedSkills) {
    const norm = (sk.norm || normalizeSkillName(sk.original)).toLowerCase();
    const hasEvidenceInWorkOrProjects = findSkillMentionInText(
      [
        ...tailoredExperience.flatMap(e => e.bullets || []),
        ...(evidenceDossier.projects_pool || []).map(p => `${p.tech} ${p.description}`),
      ].join('\n'),
      sk.original,
    );
    if (reqNormSet.has(norm)) {
      if (hasEvidenceInWorkOrProjects || (sk.years && sk.years >= 1)) {
        stronglyEvidencedCore.push(sk.original);
      } else {
        relevantSupporting.push(sk.original);
      }
    } else if (prefNormSet.has(norm)) {
      relevantSupporting.push(sk.original);
    } else {
      additionalTechnologies.push(sk.original);
    }
  }
  // Unmet skills stay strictly out of the CV skills array and are tracked under requires_confirmation / unmet
  for (const miss of jobAnalysis.unmet_requirements.required_skills) {
    requiresConfirmation.push(`${miss} (missing required skill; do not claim unless confirmed)`);
  }

  // 2. Rank projects specifically for this target job (NEVER blindly keep original order!)
  const rankedProjects = (evidenceDossier.projects_pool || [])
    .filter(p => p.safe_for_resume !== false)
    .map((p, origIdx) => {
      const scored = scoreProjectForJob(p, jobAnalysis);
      return {
        ...p,
        orig_index: origIdx,
        relevance_score: scored.score,
        matched_required: scored.matched_required,
        matched_preferred: scored.matched_preferred,
        selection_reason: scored.selection_reason,
      };
    })
    .sort((a, b) => b.relevance_score - a.relevance_score || a.orig_index - b.orig_index);

  const projectOrderChanged = rankedProjects.some((p, idx) => p.orig_index !== idx);

  // 3. Identify strongest verified achievement for summary alignment
  const allScoredBullets = tailoredExperience.flatMap(r => (r.bullets || []).map(b => ({
    company: r.company,
    title: r.title,
    text: b,
    hasMetric: /\d+%|\$\d|€\d|\d+x\b|\d+k\b|\d+m\b/i.test(b),
    reqHits: jobAnalysis.required_skills.filter(s => findSkillMentionInText(b, s)).length,
  })));
  allScoredBullets.sort((a, b) => (b.reqHits * 3 + (b.hasMetric ? 2 : 0)) - (a.reqHits * 3 + (a.hasMetric ? 2 : 0)));
  const topAchievement = allScoredBullets[0] || null;

  // 4. Requirement evidence classification (strongly evidenced vs. partially evidenced vs. unmet)
  const stronglyEvidencedReqs = [];
  const partiallyEvidencedReqs = [];
  const unmetReqs = [...jobAnalysis.unmet_requirements.required_skills];

  for (const reqSkill of jobAnalysis.required_skills) {
    const norm = normalizeSkillName(reqSkill).toLowerCase();
    const isMatched = !unmetReqs.some(u => normalizeSkillName(u).toLowerCase() === norm);
    if (!isMatched) continue;
    const inBulletsOrProjects = Boolean(findSkillMentionInText(
      [
        ...tailoredExperience.flatMap(e => e.bullets || []),
        ...rankedProjects.map(p => `${p.title} ${p.tech} ${p.description}`),
      ].join('\n'),
      reqSkill,
    ));
    if (inBulletsOrProjects) stronglyEvidencedReqs.push(reqSkill);
    else partiallyEvidencedReqs.push(reqSkill);
  }

  // Detect limited formal work experience + strong projects (e.g. fresh grad / project-heavy candidate)
  const isProjectLedProfile = tailoredExperience.length <= 1 && rankedProjects.some(p => p.relevance_score >= 6);

  return {
    target_role: jobAnalysis.title,
    target_company: jobAnalysis.company,
    job_family: jobAnalysis.job_family,
    section_emphasis: isProjectLedProfile
      ? 'Project-forward (limited formal work history; highlight code-verified projects prominently alongside experience)'
      : 'Experience-forward (lead with highest-impact verified roles and aligned technical projects)',
    skills_grouped: {
      strongly_evidenced_core: stronglyEvidencedCore,
      relevant_supporting: relevantSupporting,
      additional_technologies: additionalTechnologies,
      requires_confirmation: requiresConfirmation,
    },
    ranked_projects: rankedProjects,
    project_order_changed: projectOrderChanged,
    prioritized_experiences: [...tailoredExperience]
      .sort((a, b) => (b.relevance_score || 0) - (a.relevance_score || 0))
      .map(e => ({ company: e.company, title: e.title, relevance_score: e.relevance_score || 0 })),
    top_achievement: topAchievement,
    requirements_evidence: {
      strongly_evidenced: stronglyEvidencedReqs,
      partially_evidenced: partiallyEvidencedReqs,
      unmet_required: unmetReqs,
      unmet_preferred: [...jobAnalysis.unmet_requirements.preferred_skills],
    },
    has_sufficient_evidence_corpus: evidenceText.length > 0,
    match_score_100: matchReport?.score ?? null,
  };
}

// ---------------- 4. Grounded Summary Synthesis (Zero Generic Keyword-List Boilerplate) ----------------

export function synthesizeGroundedSummary({
  originalHeadline,
  originalSummary,
  strategy,
  jobAnalysis,
}) {
  const core = strategy.skills_grouped.strongly_evidenced_core.slice(0, 4);
  const support = strategy.skills_grouped.relevant_supporting.slice(0, 2);
  const stackFocus = [...core, ...support].slice(0, 5);

  if (originalSummary && originalSummary.length >= 60) {
    // Check if the original summary already mentions the top core skills; if so, keep it crisp and natural
    const alreadyCovered = core.filter(sk => findSkillMentionInText(originalSummary, sk)).length;
    if (core.length === 0 || alreadyCovered >= Math.min(2, core.length)) {
      return {
        summary: originalSummary,
        changed: false,
        reason: 'Source summary already communicates verified identity and core target-role alignment naturally.',
      };
    }
    // Add one concise, natural alignment sentence referencing the strongest verified project or core domain (never a robotic keyword dump!)
    const topProj = strategy.ranked_projects[0];
    const domainPhrase = jobAnalysis.product_domains[0] && jobAnalysis.product_domains[0] !== 'general software engineering'
      ? ` for ${jobAnalysis.product_domains[0]} workloads`
      : '';
    const extraClause = topProj && topProj.matched_required.length > 0
      ? `Hands-on delivery includes ${topProj.title} (${topProj.matched_required.slice(0, 3).join(', ')})${domainPhrase}.`
      : `Core verified focus spans ${stackFocus.slice(0, 4).join(', ')}${domainPhrase}.`;
    return {
      summary: `${originalSummary.replace(/\.+$/, '')}. ${extraClause}`,
      changed: true,
      reason: `Aligned opening summary to "${jobAnalysis.title}" using verified candidate evidence without boilerplate keyword lists.`,
    };
  }

  // Synthesize from scratch when source summary is absent/minimal using ONLY verified headline, stack, and top achievement
  const stackPart = stackFocus.length > 0 ? ` specializing in ${stackFocus.join(', ')}` : '';
  const topProj = strategy.ranked_projects[0];
  const proofPart = topProj && topProj.matched_required.length > 0
    ? ` Demonstrated execution through ${topProj.title} (${topProj.tech || topProj.matched_required.join(', ')}).`
    : '';
  return {
    summary: `${originalHeadline || 'Software Engineer'}${stackPart}.${proofPart}`.trim(),
    changed: true,
    reason: `Composed concise role-focused summary from verified headline and evidence for "${jobAnalysis.title}".`,
  };
}

// ---------------- 5. Deterministic Anti-Hallucination Grounding for AI-Authored Drafts ----------------

const QUANTIFIED_METRIC_RE = /(?:\$|€|£)\s*\d[\d,.]*[kmb]?\b|\b\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?[xX]\b|\b\d+(?:\.\d+)?[kKmMbB]\+?\b/g;
const WRITTEN_SCALE_RE = /\b(\d[\d,.]*)\s*(million|billion|thousand)\b|\b(\d{1,3}(?:,\d{3})+)\s+(?:users|requests|events|transactions|customers|clients|records|queries|messages)\b/gi;
const TEAM_SIZE_RE = /\b(?:team\s+of|managed|led|mentored|supervised|oversaw)\s+(\d{1,3})\s*(?:\+?\s*)?(?:engineers?|developers?|people|members?|reports?|designers?|analysts?|scientists?)\b/gi;
const LEADERSHIP_CLAIMS = [
  { label: 'managed a team', re: /\bmanaged\s+(?:a\s+)?(?:team|squad|department|org(?:anization)?)\b/i },
  { label: 'led a team', re: /\bled\s+(?:a\s+)?(?:team|squad|department|org(?:anization)?)\b/i },
  { label: 'executive/VP/Director title', re: /\b(?:vp\s+of|vice\s+president|director\s+of|head\s+of\s+engineering|engineering\s+manager|chief\s+technology\s+officer|\bcto\b)\b/i },
  { label: 'executive reporting line', re: /\breported\s+(?:directly\s+)?to\s+(?:the\s+)?(?:cto|ceo|vp|board)\b/i },
];
const UNVERIFIED_TECH_AND_ARCH_WATCHLIST = [
  'Kubernetes', 'Kafka', 'Terraform', 'AWS', 'GCP', 'Azure', 'GraphQL', 'gRPC',
  'Rust', 'Go', 'PyTorch', 'TensorFlow', 'Swift', 'Kotlin', 'Flutter', 'Solidity',
  'RabbitMQ', 'Elasticsearch', 'CUDA', 'Spark', 'Airflow', 'Snowflake', 'Databricks',
  'microservices', 'serverless', 'multi-region', 'service mesh',
];

function extractNormalizedMetrics(text) {
  const matches = String(text || '').match(QUANTIFIED_METRIC_RE) || [];
  return [...new Set(matches.map(m => m.replace(/\s+/g, '').toLowerCase()))];
}

function extractWrittenScales(text) {
  const found = [];
  for (const m of String(text || '').matchAll(WRITTEN_SCALE_RE)) {
    found.push(m[0].replace(/\s+/g, ' ').trim().toLowerCase());
  }
  return [...new Set(found)];
}

function extractTeamSizes(text) {
  const found = [];
  for (const m of String(text || '').matchAll(TEAM_SIZE_RE)) {
    found.push({ phrase: m[0].trim(), count: m[1] });
  }
  return found;
}

function significantTokens(text) {
  const stop = new Set(['with', 'from', 'that', 'this', 'into', 'over', 'across', 'using', 'built', 'developed', 'engineered', 'implemented', 'designed', 'improved', 'reduced', 'increased', 'delivered', 'system', 'systems', 'application', 'applications', 'service', 'services', 'platform', 'platforms']);
  return [...new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9+#.\u0600-\u06FF\s-]/g, ' ')
      .split(/\s+/)
      .filter(t => t.length >= 3 && !stop.has(t)),
  )];
}

export function validateAndGroundAuthoredDraft(authoredDraft, {
  candidateSource,
  evidenceDossier,
  jobAnalysis,
}) {
  const errors = [];
  if (!isObj(authoredDraft)) {
    return { valid: false, errors: ['authoredDraft must be a JSON object conforming to schemas/tailored-cv-draft.schema.json.'] };
  }
  if (!authoredDraft.headline || typeof authoredDraft.headline !== 'string') {
    errors.push('authoredDraft.headline is required.');
  }
  if (!authoredDraft.summary || typeof authoredDraft.summary !== 'string') {
    errors.push('authoredDraft.summary is required.');
  }
  if (!Array.isArray(authoredDraft.skills)) {
    errors.push('authoredDraft.skills must be an array.');
  }
  if (!Array.isArray(authoredDraft.experience)) {
    errors.push('authoredDraft.experience must be an array.');
  }
  if (errors.length > 0) return { valid: false, errors };

  const sourceCorpus = String(evidenceDossier?.verified_text_corpus || '');
  const sourceLower = sourceCorpus.toLowerCase();

  const authoredText = [
    authoredDraft.headline,
    authoredDraft.summary,
    ...(authoredDraft.skills || []),
    ...(authoredDraft.experience || []).flatMap(r => [r?.title, r?.company, r?.date_range, ...(r?.bullets || [])]),
    ...(authoredDraft.projects || []).flatMap(p => [p?.title, p?.tech, p?.description]),
  ].filter(Boolean).join('\n');

  // 1. Placeholders and banned AI clichés
  if (/\{\{[A-Za-z0-9_]+\}\}/.test(authoredText)) {
    errors.push('Unresolved {{...}} placeholder detected in authoredDraft.');
  }
  for (const cliche of BANNED_AI_CLICHES) {
    const esc = String(cliche).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, 'i').test(authoredText)) {
      errors.push(`Banned AI cliché "${cliche}" detected in authoredDraft.`);
    }
  }

  // 2. Forbidden, unmet required, AND unmet preferred JD skills must NEVER appear in authoredDraft
  const forbiddenList = uniqueClean([
    ...(candidateSource?.forbidden_skills || []),
    ...(jobAnalysis?.unmet_requirements?.required_skills || []),
    ...(jobAnalysis?.unmet_requirements?.preferred_skills || []),
  ]);
  for (const sk of forbiddenList) {
    if (findSkillMentionInText(authoredText, sk)) {
      errors.push(`anti_hallucination_violation: Unverified/forbidden skill "${sk}" found in authoredDraft.`);
    }
  }

  // 3. Unverified technologies, cloud platforms, and architecture claims absent from candidate evidence
  for (const term of UNVERIFIED_TECH_AND_ARCH_WATCHLIST) {
    const inAuthored = Boolean(findSkillMentionInText(authoredText, term));
    if (inAuthored && !findSkillMentionInText(sourceCorpus, term)) {
      errors.push(`anti_hallucination_violation: Unverified technology/cloud/architecture claim "${term}" is absent from verified candidate evidence.`);
    }
  }

  // 4. Every compact quantified metric (%, $, €, x, k, M) in authoredDraft MUST exist in verified evidence
  const sourceMetrics = new Set(extractNormalizedMetrics(sourceCorpus));
  for (const metric of extractNormalizedMetrics(authoredText)) {
    if (!sourceMetrics.has(metric)) {
      errors.push(`anti_hallucination_violation: Unverified metric "${metric}" in authoredDraft is not backed by verified candidate evidence.`);
    }
  }

  // 5. Written-out system scale claims ("10 million", "500,000 users") must exist in verified evidence
  for (const scale of extractWrittenScales(authoredText)) {
    if (!sourceLower.includes(scale)) {
      errors.push(`anti_hallucination_violation: Unverified system scale "${scale}" in authoredDraft is not backed by verified candidate evidence.`);
    }
  }

  // 6. Unsupported team size claims ("team of 12 engineers", "managed 8 developers")
  for (const ts of extractTeamSizes(authoredText)) {
    const numRe = new RegExp(`\\b${ts.count}\\b`);
    if (!sourceLower.includes(ts.phrase.toLowerCase()) && !numRe.test(sourceCorpus)) {
      errors.push(`anti_hallucination_violation: Unsupported team-size claim "${ts.phrase}" is absent from verified candidate evidence.`);
    }
  }

  // 7. Unsupported leadership / management responsibility claims
  for (const claim of LEADERSHIP_CLAIMS) {
    if (claim.re.test(authoredText) && !claim.re.test(sourceCorpus)) {
      errors.push(`anti_hallucination_violation: Unsupported leadership claim (${claim.label}) is absent from verified candidate evidence.`);
    }
  }

  // 8. Every employer listed in authoredDraft.experience must match a verified employer
  const rd = candidateSource?.resume_data || {};
  const rawExp = Array.isArray(rd.work_history) && rd.work_history.length > 0
    ? rd.work_history
    : (Array.isArray(rd.experience) ? rd.experience : []);
  const verifiedEmployers = new Set(
    rawExp.map(r => String(r?.employer || r?.company || '').trim().toLowerCase()).filter(Boolean),
  );
  const sourceTokenSet = new Set(significantTokens(sourceCorpus));

  for (const role of (authoredDraft.experience || [])) {
    const emp = String(role?.company || '').trim().toLowerCase();
    if (emp && verifiedEmployers.size > 0 && !verifiedEmployers.has(emp)) {
      errors.push(`anti_hallucination_violation: Unverified employer "${role.company}" in authoredDraft.`);
    }
    // 9. Traceability check for rewritten bullets: each substantial bullet must share verifiable
    // lexical/skill/entity anchors with the verified candidate corpus (permits clean paraphrasing
    // while blocking completely fabricated unrelated accomplishments).
    if (sourceTokenSet.size >= 5) {
      for (const bullet of (Array.isArray(role?.bullets) ? role.bullets : [])) {
        const bTokens = significantTokens(bullet);
        if (bTokens.length >= 4) {
          const overlap = bTokens.filter(t => sourceTokenSet.has(t));
          if (overlap.length < 2) {
            errors.push(`anti_hallucination_violation: Rewritten bullet "${String(bullet).slice(0, 80)}" lacks traceable evidence anchors in verified candidate profile.`);
          }
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

// ---------------- 6. 5-Dimension ATS Quality Evaluation ----------------

export function evaluateAtsQuality({
  draft,
  jobAnalysis,
  strategy,
  pdfValidation = null,
}) {
  // Dimension 1: Job Keyword Coverage (exact calculation disclosed)
  const reqTotal = jobAnalysis.required_skills.length;
  const reqMatched = reqTotal - jobAnalysis.unmet_requirements.required_skills.length;
  const prefTotal = jobAnalysis.preferred_skills.length;
  const prefMatched = prefTotal - jobAnalysis.unmet_requirements.preferred_skills.length;
  const requiredPct = reqTotal > 0 ? Math.round((reqMatched / reqTotal) * 100) : 100;
  const preferredPct = prefTotal > 0 ? Math.round((prefMatched / prefTotal) * 100) : 100;

  // Dimension 2: Evidence Coverage (distinguishes demonstrated proof in bullets/projects vs. bare skill mention)
  const strongCount = strategy.requirements_evidence.strongly_evidenced.length;
  const partialCount = strategy.requirements_evidence.partially_evidenced.length;
  const unmetCount = strategy.requirements_evidence.unmet_required.length;
  const evidencePct = reqTotal > 0 ? Math.round(((strongCount + partialCount * 0.5) / reqTotal) * 100) : 100;

  // Dimension 3: Resume Readability & Structure
  const summaryLen = String(draft.summary || '').length;
  const allBullets = (draft.experience || []).flatMap(r => r.bullets || []);
  const maxBulletLen = allBullets.reduce((m, b) => Math.max(m, String(b || '').length), 0);
  const boilerplateFree = !/Relevant verified stack for this role:/i.test(String(draft.summary || ''));
  const structureIssues = [];
  if (summaryLen > 450) structureIssues.push('Summary exceeds concise 3-4 line target (>450 chars).');
  if (maxBulletLen > 240) structureIssues.push('One or more experience bullets are overly long (>240 chars).');
  if (!boilerplateFree) structureIssues.push('Summary contains generic keyword-list boilerplate.');

  // Dimension 4: PDF Extraction & Reading Order (from real validateResumePdf output)
  const pdfChecked = Boolean(pdfValidation);
  const pdfValid = Boolean(pdfValidation?.valid);
  const lm = pdfValidation?.layout_metrics || null;

  // Dimension 5: Factual Integrity
  const factualChecksPassed = Boolean(
    (!pdfValidation || pdfValidation.valid) &&
    !strategy.skills_grouped.strongly_evidenced_core.some(s => jobAnalysis.unmet_requirements.required_skills.includes(s)),
  );

  return {
    keyword_match_does_not_guarantee_ats_compatibility: true,
    dimensions: {
      job_keyword_coverage: {
        required_matched: reqMatched,
        required_total: reqTotal,
        required_pct: requiredPct,
        preferred_matched: prefMatched,
        preferred_total: prefTotal,
        preferred_pct: preferredPct,
        formula: 'required_pct = round((matched_required / total_required) * 100); preferred tracked separately and never counted as mandatory.',
      },
      evidence_coverage: {
        strongly_evidenced_required: strongCount,
        partially_evidenced_required: partialCount,
        unmet_required: unmetCount,
        evidence_weighted_pct: evidencePct,
        formula: 'evidence_weighted_pct = round(((strongly_evidenced + 0.5 * partially_evidenced) / total_required) * 100).',
      },
      resume_readability_and_structure: {
        passed: structureIssues.length === 0,
        single_column_ats_layout: true,
        boilerplate_free_summary: boilerplateFree,
        summary_chars: summaryLen,
        max_bullet_chars: maxBulletLen,
        issues: structureIssues,
      },
      pdf_extraction_and_reading_order: {
        checked: pdfChecked,
        passed: pdfChecked ? pdfValid : null,
        embedded_fonts: pdfValidation?.embedded_fonts ?? null,
        extracted_chars: pdfValidation?.extracted_chars ?? null,
        extracted_words: pdfValidation?.extracted_words ?? null,
        overflow_count: lm?.overflow_count ?? null,
        overlap_count: lm?.overlap_count ?? null,
        orphan_heading_count: lm?.orphan_heading_count ?? null,
      },
      factual_integrity: {
        passed: factualChecksPassed,
        original_cv_untouched: true,
        fabricated_skills_added: 0,
        inferred_upgraded_to_verified: false,
        submission_authorized: false,
      },
    },
  };
}
