// Zero-dependency Local-First PDF-Only CV Tailoring & Application Preparation Package Engine.
// Uses verified structured resume data (bin/resume-data.mjs), structured job matching
// (bin/job-matching.mjs), and PDF-only rendering/validation (bin/pdf-engine.mjs) to generate
// job-specific validated PDF resumes with fact provenance, never persists HTML resume files,
// supports user review & corrections without ever modifying the original CV, and never authorizes auto-submission.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isObj, isWithinDir, refuseSymlink, writeAtomic, readFileBoundedSync } from './fs-safety.mjs';
import {
  extractStructuredResumeData,
  validateResumeData,
} from './resume-data.mjs';
import {
  normalizeSkillName,
  findSkillMentionInText,
  loadCandidateMatchContext,
  matchCandidateToJob,
} from './job-matching.mjs';
import {
  BANNED_AI_CLICHES,
  computeCanonicalResumeFolderRel,
  isThirdPartyCvPath,
  prepareApplicationPackage,
} from './career-intelligence.mjs';
import {
  generateAndValidateResumePdfSync,
} from './pdf-engine.mjs';
import {
  invalidateSubmitApprovalsForJob,
  normalizePdfBindingPath,
  transitionApplicationState,
} from './application-state.mjs';
import {
  TAILORED_CV_DRAFT_SCHEMA_VERSION,
  analyzeJobDescription,
  buildCandidateEvidenceDossier,
  buildTailoringStrategy,
  evaluateAtsQuality,
  synthesizeGroundedSummary,
  validateAndGroundAuthoredDraft,
} from './cv-intelligence.mjs';

export const PREP_MANIFEST_SCHEMA_VERSION = 1;
export const PREP_STATES = Object.freeze([
  'in_progress',
  'needs_user_review',
  'reviewed_ready_for_apply',
  'resume_generation_failed',
  'resume_validation_failed',
  'failed',
]);

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?:\+?\d[\d\s().-]{7,}\d)/g;
const ADDRESS_LINE_RE = /\b(?:home\s+address|street\s+address|passport|ssn|national\s+id|date\s+of\s+birth)\s*:\s*[^\n]+/gi;

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

// Sanitize prose so generated artifacts never contain unresolved placeholders, banned AI clichés,
// or prose em-dashes (enforced by verifyPreparationArtifactFile in bin/career-intelligence.mjs).
function sanitizeResumeProse(text) {
  let out = String(text || '')
    .replace(/\u2014/g, ' - ')
    .replace(/\{\{[A-Za-z0-9_]+\}\}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  for (const cliche of BANNED_AI_CLICHES) {
    const escaped = cliche.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi'), 'applied');
  }
  return out;
}

export function stripPrivatePiiForReport(text) {
  return String(text || '')
    .replace(EMAIL_RE, '[redacted-email]')
    .replace(ADDRESS_LINE_RE, '[redacted-private-info]')
    .replace(PHONE_RE, (m) => {
      // Do not redact ISO date ranges such as "2020-03 - 2021-12" as phone numbers
      if (/^\d{4}-\d{2}\s*[-–—]\s*\d{4}-\d{2}$/.test(m.trim())) return m;
      return m.replace(/\D/g, '').length >= 9 ? '[redacted-phone]' : m;
    });
}

// ---------------- Load Grounded Candidate Source (Strictly Read-Only) ----------------

export function loadGroundedCandidateSource(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const resumeDataPath = path.join(resolvedRoot, 'context', 'resume-data.json');
  const cvMdPath = path.join(resolvedRoot, 'context', 'cv.md');
  const factsPath = path.join(resolvedRoot, 'context', 'resume-facts.json');

  let originalCvRef = null;
  let cvMdRaw = null;
  if (fs.existsSync(cvMdPath)) {
    refuseSymlink(cvMdPath, resolvedRoot, home);
    const buf = readFileBoundedSync(cvMdPath, 512 * 1024, 'context/cv.md');
    cvMdRaw = buf.toString('utf8');
    originalCvRef = {
      path: 'context/cv.md',
      sha256: sha256Hex(buf),
      bytes: buf.length,
    };
  }

  let resumeData = null;
  let resumeDataSource = null;
  let resumeDataSha256 = null;
  let validation = null;

  if (fs.existsSync(resumeDataPath)) {
    refuseSymlink(resumeDataPath, resolvedRoot, home);
    const buf = readFileBoundedSync(resumeDataPath, 512 * 1024, 'context/resume-data.json');
    resumeDataSha256 = sha256Hex(buf);
    const parsed = JSON.parse(buf.toString('utf8'));
    if (isObj(parsed)) {
      resumeData = parsed;
      resumeDataSource = 'context/resume-data.json';
      validation = validateResumeData(parsed);
    }
  } else if (cvMdRaw) {
    const extracted = extractStructuredResumeData(cvMdRaw, { source: 'context/cv.md' });
    resumeData = extracted.resume_data;
    resumeDataSource = 'context/cv.md (extracted in-memory)';
    validation = validateResumeData(resumeData);
  }

  let forbiddenSkills = [];
  if (fs.existsSync(factsPath)) {
    refuseSymlink(factsPath, resolvedRoot, home);
    try {
      const parsedFacts = JSON.parse(readFileBoundedSync(factsPath, 256 * 1024, 'context/resume-facts.json').toString('utf8'));
      if (Array.isArray(parsedFacts?.forbidden_skills)) {
        forbiddenSkills = parsedFacts.forbidden_skills.map(s => String(s || '').trim()).filter(Boolean);
      }
    } catch {
      // ignore malformed optional facts file
    }
  }

  if (!resumeData) {
    throw new Error('missing_candidate_resume: Neither context/resume-data.json nor context/cv.md was found. Run `veycraft onboard --cv <file>` or `veycraft resume extract <file> --write` first.');
  }

  const candidateMatchCtx = loadCandidateMatchContext(resolvedRoot, { resumeData, home });
  const ownerVerified = Boolean(resumeData.owner_verified === true || resumeData.fact_provenance?.owner_verified === true);

  return {
    resume_data: resumeData,
    resume_data_source: resumeDataSource,
    resume_data_sha256: resumeDataSha256,
    resume_data_valid: validation ? validation.valid : true,
    original_cv_ref: originalCvRef || {
      path: resumeData.fact_provenance?.source || 'context/resume-data.json',
      sha256: resumeDataSha256,
      bytes: resumeDataSha256 ? Buffer.byteLength(JSON.stringify(resumeData), 'utf8') : 0,
    },
    owner_verified: ownerVerified,
    forbidden_skills: [...new Set(forbiddenSkills)],
    candidate_match_ctx: candidateMatchCtx,
  };
}

// ---------------- Core Tailoring Logic (Zero Fabrication) ----------------

function scoreBulletRelevance(bullet, requiredSkills, preferredSkills, roleKeywords) {
  const txt = String(bullet || '');
  let score = 0;
  const matchedReqs = [];
  const matchedPrefs = [];

  for (const sk of requiredSkills) {
    if (findSkillMentionInText(txt, sk)) {
      score += 5;
      matchedReqs.push(sk);
    }
  }
  for (const sk of preferredSkills) {
    if (findSkillMentionInText(txt, sk)) {
      score += 2;
      matchedPrefs.push(sk);
    }
  }
  const lower = txt.toLowerCase();
  for (const kw of roleKeywords) {
    if (kw.length >= 4 && lower.includes(kw)) score += 1;
  }
  // Reward verified quantified impact already present in the candidate's bullet (never invents metrics)
  if (/\d+%|\$\d|\d+x\b|\d+k\b|\d+m\b/i.test(txt)) {
    score += 1;
  }
  return { score, matchedReqs, matchedPrefs };
}

function extractRoleKeywords(job = {}) {
  const stop = new Set(['senior', 'junior', 'staff', 'lead', 'engineer', 'developer', 'manager', 'with', 'from', 'that', 'this', 'your', 'will', 'have', 'years', 'experience', 'remote', 'hybrid', 'onsite', 'work', 'team', 'role']);
  const tokens = `${job.title || ''} ${job.description || ''} ${job.snippet || ''}`
    .toLowerCase()
    .replace(/[^a-z0-9+#.\s-]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 4 && !stop.has(t));
  const counts = new Map();
  for (const t of tokens) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([k]) => k);
}

export function buildTailoredCvDraft({
  candidateSource,
  job,
  matchReport,
  userCorrections = null,
  authoredDraft = null,
  root = null,
  home = os.homedir(),
}) {
  const rd = candidateSource.resume_data;
  const corr = isObj(userCorrections) ? userCorrections : {};

  // Build strict set of forbidden/unverified skills that must NEVER appear in tailored CV skills
  const forbiddenNormSet = new Set(
    (candidateSource.forbidden_skills || []).map(s => normalizeSkillName(s)).filter(Boolean),
  );
  const removedSkillsNormSet = new Set(
    (Array.isArray(corr.removed_skills) ? corr.removed_skills : []).map(s => normalizeSkillName(s)).filter(Boolean),
  );

  // 1. Collect ONLY verified skills from candidate's structured resume data
  const rawSkills = [];
  if (Array.isArray(rd.skills_order)) rawSkills.push(...rd.skills_order);
  if (isObj(rd.skills_with_years)) rawSkills.push(...Object.keys(rd.skills_with_years));

  const verifiedSkills = [];
  const seenSkillNorm = new Set();
  for (const raw of rawSkills) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const norm = normalizeSkillName(clean) || clean.toLowerCase();
    if (forbiddenNormSet.has(norm) || removedSkillsNormSet.has(norm)) continue;
    if (seenSkillNorm.has(norm)) continue;
    seenSkillNorm.add(norm);
    verifiedSkills.push({ original: clean, norm, years: isObj(rd.skills_with_years) ? rd.skills_with_years[clean] ?? null : null });
  }

  // Confirmed additional facts supplied explicitly by the user during review (still kept separate from original CV!)
  const userConfirmedFacts = Array.isArray(corr.confirmed_facts)
    ? corr.confirmed_facts.map(f => sanitizeResumeProse(stripPrivatePiiForReport(f))).filter(Boolean)
    : [];

  const requiredMatched = matchReport?.dimensions?.skills?.matched_required || [];
  const preferredMatched = matchReport?.dimensions?.skills?.matched_preferred || [];
  const missingRequired = matchReport?.missing_requirements?.required_skills || [];
  const missingPreferred = matchReport?.missing_requirements?.preferred_skills || [];
  const mandatoryFailures = matchReport?.mandatory_failures || [];
  const unknownOrUnverified = matchReport?.unknown_or_unverified || [];

  const reqNormSet = new Set(requiredMatched.map(s => normalizeSkillName(s) || s.toLowerCase()));
  const prefNormSet = new Set(preferredMatched.map(s => normalizeSkillName(s) || s.toLowerCase()));

  // Prioritize verified skills that match JD required -> JD preferred -> remaining verified skills
  const prioritizedSkills = [
    ...verifiedSkills.filter(s => reqNormSet.has(s.norm)),
    ...verifiedSkills.filter(s => !reqNormSet.has(s.norm) && prefNormSet.has(s.norm)),
    ...verifiedSkills.filter(s => !reqNormSet.has(s.norm) && !prefNormSet.has(s.norm)),
  ];

  // Track changes with explicit provenance
  const changes = [];
  const originalSkillOrder = verifiedSkills.map(s => s.original);
  const nextSkillOrder = prioritizedSkills.map(s => s.original);
  const skillsReordered = JSON.stringify(originalSkillOrder) !== JSON.stringify(nextSkillOrder);
  if (skillsReordered && requiredMatched.length > 0) {
    changes.push({
      id: 'chg_skills_order',
      section: 'Skills',
      category: 'proposed_wording',
      change_type: 'reordered_verified_skills',
      what_changed: `Prioritized ${requiredMatched.length} JD-matched verified skill(s) at the front of the Skills section.`,
      why_changed: 'Surfaces candidate-verified skills that directly satisfy the target job requirements without adding any unverified skills.',
      before: originalSkillOrder.join(', '),
      after: nextSkillOrder.join(', '),
      supporting_candidate_facts: nextSkillOrder.filter(s => reqNormSet.has(normalizeSkillName(s) || s.toLowerCase())).map(s => `Verified skill in source resume: ${s}`),
      motivating_job_requirements: requiredMatched.map(s => `Required skill in JD: ${s}`),
    });
  }

  // 1b. Deep Job Description Analysis & Evidence-Grounded Candidate Dossier
  const jobAnalysis = analyzeJobDescription(job, matchReport);
  const evidenceDossier = buildCandidateEvidenceDossier(root, candidateSource, { userCorrections: corr, home });

  // 2. Headline & Experience first so Strategy can score projects, skills, and summary with full evidence
  const originalHeadline = sanitizeResumeProse(stripPrivatePiiForReport(rd.headline || 'Software Engineer'));
  const originalSummary = sanitizeResumeProse(stripPrivatePiiForReport(rd.summary || ''));

  // 3. Work Experience: preserve EXACT employers, titles, dates; reorder bullets by JD relevance
  const roleKeywords = extractRoleKeywords(job);
  const rawExperience = Array.isArray(rd.work_history) && rd.work_history.length > 0
    ? rd.work_history
    : (Array.isArray(rd.experience) ? rd.experience : []);
  let tailoredExperience = rawExperience.map((role, rIdx) => {
    const title = sanitizeResumeProse(stripPrivatePiiForReport(role.title || 'Role'));
    const company = sanitizeResumeProse(stripPrivatePiiForReport(role.employer || role.company || 'Company'));
    const startDate = String(role.start_date || '').trim();
    const endDate = (role.current || role.is_current) ? 'Present' : String(role.end_date || '').trim();
    const dateRange = [startDate, endDate].filter(Boolean).join(' - ') || 'Dates unverified';

    const origBullets = (Array.isArray(role.bullets) ? role.bullets : [])
      .map(b => sanitizeResumeProse(stripPrivatePiiForReport(b)))
      .filter(Boolean);

    const scoredBullets = origBullets.map((text, idx) => ({
      text,
      origIdx: idx,
      ...scoreBulletRelevance(text, requiredMatched, preferredMatched, roleKeywords),
    }));

    const reordered = [...scoredBullets].sort((a, b) => b.score - a.score || a.origIdx - b.origIdx);
    const orderChanged = reordered.some((b, i) => b.origIdx !== i);
    if (orderChanged) {
      const topHit = reordered[0];
      changes.push({
        id: `chg_exp_${rIdx + 1}_bullets`,
        section: `Experience: ${title} at ${company}`,
        category: 'proposed_wording',
        change_type: 'reordered_verified_bullets',
        what_changed: `Reordered existing verified bullets in "${title} at ${company}" so the most JD-relevant achievement appears first (verbatim facts and metrics preserved).`,
        why_changed: 'Places verified experience matching the role requirements higher for quick recruiter scan.',
        before: origBullets.join(' | '),
        after: reordered.map(b => b.text).join(' | '),
        supporting_candidate_facts: [`Verbatim verified bullet from ${company} (${dateRange}): ${topHit.text}`],
        motivating_job_requirements: [
          ...topHit.matchedReqs.map(s => `Required skill: ${s}`),
          ...topHit.matchedPrefs.map(s => `Preferred skill: ${s}`),
        ],
      });
    }

    return {
      title,
      company,
      start_date: startDate || null,
      end_date: endDate || null,
      date_range: dateRange,
      bullets: reordered.map(b => b.text),
      relevance_score: reordered.reduce((acc, b) => acc + b.score, 0),
    };
  });

  // 3b. Job-Specific Tailoring Strategy & Intelligent Project Ranking
  const tailoringStrategy = buildTailoringStrategy({
    jobAnalysis,
    evidenceDossier,
    verifiedSkills: prioritizedSkills,
    tailoredExperience,
    matchReport,
  });

  const rankedProjects = tailoringStrategy.ranked_projects.map(p => ({
    title: sanitizeResumeProse(stripPrivatePiiForReport(p.title)),
    tech: sanitizeResumeProse(stripPrivatePiiForReport(p.tech || '')),
    description: sanitizeResumeProse(stripPrivatePiiForReport(p.description || '')),
    source: p.source || 'context/resume-data.json',
    code_verified: Boolean(p.code_verified),
    relevance_score: p.relevance_score,
    selection_reason: p.selection_reason,
  })).filter(p => p.title);

  if (tailoringStrategy.project_order_changed && rankedProjects.length > 1) {
    const origProjOrder = (evidenceDossier.projects_pool || []).filter(p => p.safe_for_resume !== false).map(p => p.title);
    changes.push({
      id: 'chg_projects_ranked',
      section: 'Selected Projects',
      category: 'proposed_wording',
      change_type: 'ranked_projects_for_job',
      what_changed: `Ranked ${rankedProjects.length} verified project(s) by relevance to "${jobAnalysis.title}", placing "${rankedProjects[0].title}" first.`,
      why_changed: `Top project ${rankedProjects[0].selection_reason}.`,
      before: origProjOrder.join(' -> '),
      after: rankedProjects.map(p => p.title).join(' -> '),
      supporting_candidate_facts: rankedProjects.map(p => `Verified project: ${p.title} (${p.tech || 'verified'})`),
      motivating_job_requirements: jobAnalysis.required_skills.map(s => `Required skill: ${s}`),
    });
  }

  // 3c. Professional Summary (User Override > Validated AI-Authored > Grounded Natural Synthesis)
  let tailoredHeadline = originalHeadline;
  let tailoredSummary = originalSummary;
  let summarySource = 'verified_source_summary';
  let finalProjects = rankedProjects;
  let finalSkills = nextSkillOrder;

  if (authoredDraft !== null && authoredDraft !== undefined) {
    const grounding = validateAndGroundAuthoredDraft(authoredDraft, {
      candidateSource,
      evidenceDossier,
      jobAnalysis,
    });
    if (!grounding.valid) {
      throw new Error(`anti_hallucination_violation: ${grounding.errors.join('; ')}`);
    }
    tailoredHeadline = sanitizeResumeProse(stripPrivatePiiForReport(authoredDraft.headline));
    tailoredSummary = sanitizeResumeProse(stripPrivatePiiForReport(authoredDraft.summary));
    summarySource = 'ai_authored_grounded_summary';
    if (tailoredSummary !== originalSummary) {
      changes.push({
        id: 'chg_summary_ai_authored',
        section: 'Summary',
        category: 'proposed_wording',
        change_type: 'ai_authored_grounded_summary',
        what_changed: 'Wrote an original job-specific professional summary grounded in verified candidate evidence.',
        why_changed: `Aligns verified identity, strengths, and achievements to "${jobAnalysis.title}" without keyword-list boilerplate.`,
        before: originalSummary || '(none)',
        after: tailoredSummary,
        supporting_candidate_facts: [`Verified source corpus (${evidenceDossier.sources_loaded.join(', ')})`],
        motivating_job_requirements: jobAnalysis.required_skills.map(s => `Required skill: ${s}`),
      });
    }
    if (Array.isArray(authoredDraft.experience) && authoredDraft.experience.length > 0) {
      tailoredExperience = authoredDraft.experience.map((r, rIdx) => {
        const prevRole = tailoredExperience[rIdx];
        const nextBullets = (Array.isArray(r.bullets) ? r.bullets : []).map(b => sanitizeResumeProse(stripPrivatePiiForReport(b))).filter(Boolean);
        if (prevRole && JSON.stringify(prevRole.bullets) !== JSON.stringify(nextBullets)) {
          changes.push({
            id: `chg_exp_${rIdx + 1}_rewritten`,
            section: `Experience: ${r.title} at ${r.company}`,
            category: 'proposed_wording',
            change_type: 'rewritten_verified_bullets',
            what_changed: `Rewrote verified experience bullets in "${r.title} at ${r.company}" for clarity and role impact while preserving all underlying facts and metrics.`,
            why_changed: `Highlights verified engineering contributions relevant to "${jobAnalysis.title}".`,
            before: prevRole.bullets.join(' | '),
            after: nextBullets.join(' | '),
            supporting_candidate_facts: prevRole.bullets.map(b => `Verified source bullet: ${b}`),
            motivating_job_requirements: jobAnalysis.required_skills.map(s => `Required skill: ${s}`),
          });
        }
        return {
          title: sanitizeResumeProse(stripPrivatePiiForReport(r.title)),
          company: sanitizeResumeProse(stripPrivatePiiForReport(r.company)),
          start_date: r.start_date || prevRole?.start_date || null,
          end_date: r.end_date || prevRole?.end_date || null,
          date_range: String(r.date_range || prevRole?.date_range || 'Dates unverified').trim(),
          bullets: nextBullets,
          relevance_score: prevRole?.relevance_score ?? 0,
        };
      });
    }
    if (Array.isArray(authoredDraft.projects) && authoredDraft.projects.length > 0) {
      finalProjects = authoredDraft.projects.map(p => ({
        title: sanitizeResumeProse(stripPrivatePiiForReport(p.title)),
        tech: sanitizeResumeProse(stripPrivatePiiForReport(p.tech || '')),
        description: sanitizeResumeProse(stripPrivatePiiForReport(p.description || '')),
        source: p.source || 'ai_authored_grounded',
        code_verified: Boolean(p.code_verified),
        relevance_score: Number(p.relevance_score ?? 0),
        selection_reason: p.selection_reason || 'Selected and framed for target role',
      })).filter(p => p.title);
    }
    if (Array.isArray(authoredDraft.skills) && authoredDraft.skills.length > 0) {
      finalSkills = authoredDraft.skills.map(s => sanitizeResumeProse(s)).filter(Boolean);
    }
  } else if (typeof corr.summary_override === 'string' && corr.summary_override.trim()) {
    tailoredSummary = sanitizeResumeProse(stripPrivatePiiForReport(corr.summary_override));
    summarySource = 'user_corrected_summary';
    changes.push({
      id: 'chg_summary_user',
      section: 'Summary',
      category: 'proposed_wording',
      change_type: 'user_edited_summary',
      what_changed: 'Applied user-supplied summary wording for this application.',
      why_changed: 'Explicit user correction provided during preparation review.',
      before: originalSummary || '(none)',
      after: tailoredSummary,
      supporting_candidate_facts: ['User-confirmed edit in preparation review'],
      motivating_job_requirements: [`Target role: ${job.title || 'Target Role'}`],
    });
  } else {
    const synthesized = synthesizeGroundedSummary({
      originalHeadline,
      originalSummary,
      strategy: tailoringStrategy,
      jobAnalysis,
    });
    tailoredSummary = sanitizeResumeProse(synthesized.summary);
    if (synthesized.changed) {
      summarySource = 'proposed_grounded_summary';
      changes.push({
        id: 'chg_summary_focus',
        section: 'Summary',
        category: 'proposed_wording',
        change_type: 'focused_summary',
        what_changed: 'Aligned opening summary to the target role using verified candidate identity and evidence.',
        why_changed: synthesized.reason,
        before: originalSummary || '(none)',
        after: tailoredSummary,
        supporting_candidate_facts: [
          `Source headline: ${originalHeadline}`,
          ...tailoringStrategy.skills_grouped.strongly_evidenced_core.slice(0, 4).map(s => `Strongly evidenced skill: ${s}`),
        ],
        motivating_job_requirements: jobAnalysis.required_skills.map(s => `Required skill: ${s}`),
      });
    }
  }

  // 4. Education (preserved verbatim)
  const tailoredEducation = (Array.isArray(rd.education) ? rd.education : []).map((ed) => ({
    degree: sanitizeResumeProse(stripPrivatePiiForReport(ed.degree || '')),
    institution: sanitizeResumeProse(stripPrivatePiiForReport(ed.institution || '')),
    end_date: String(ed.end_date || '').trim() || null,
  })).filter(ed => ed.degree || ed.institution);

  // 5. Verified public links only (never private PII)
  const verifiedLinks = [];
  if (typeof rd.github_url === 'string' && /^https:\/\/github\.com\//i.test(rd.github_url)) {
    verifiedLinks.push({ label: 'GitHub', url: rd.github_url.trim() });
  }
  if (typeof rd.portfolio_url === 'string' && /^https:\/\//i.test(rd.portfolio_url)) {
    verifiedLinks.push({ label: 'Portfolio', url: rd.portfolio_url.trim() });
  }
  if (typeof rd.linkedin_url === 'string' && /^https:\/\/(?:www\.)?linkedin\.com\//i.test(rd.linkedin_url)) {
    verifiedLinks.push({ label: 'LinkedIn', url: rd.linkedin_url.trim() });
  }

  // 6. Explicit 4-Category Provenance Breakdown
  const verifiedFactsList = [
    ...(Array.isArray(rd.fact_provenance?.verified_facts)
      ? rd.fact_provenance.verified_facts.map(f => (typeof f === 'string' ? f : (f?.claim ? `${f.claim}${f.source ? ` [${f.source}]` : ''}` : ''))).filter(Boolean)
      : []),
    `Verified skills (${prioritizedSkills.length}): ${prioritizedSkills.map(s => s.original).join(', ') || 'none'}`,
    ...tailoredExperience.map(e => `Role: ${e.title} at ${e.company} (${e.date_range})`),
    ...tailoredEducation.map(ed => `Education: ${[ed.degree, ed.institution, ed.end_date].filter(Boolean).join(', ')}`),
  ].map(s => stripPrivatePiiForReport(s));

  const inferredInfoList = [
    ...(Array.isArray(rd.fact_provenance?.inferred_facts) ? rd.fact_provenance.inferred_facts : []),
    ...(matchReport?.dimensions?.experience?.experience_provenance === 'inferred'
      ? [`Experience duration (${matchReport.dimensions.experience.candidate_relevant_years ?? 'unknown'}y) is inferred, NOT owner-verified.`]
      : []),
  ].map(s => stripPrivatePiiForReport(s));

  const missingInfoItems = [];
  if (!candidateSource.owner_verified) {
    missingInfoItems.push({
      id: 'miss_owner_verify_source',
      severity: 'high',
      category: 'source_verification',
      item: 'Structured source resume data has owner_verified=false; confirm extracted dates, titles, and skills before relying on them.',
      action: 'Confirm accuracy or edit via user corrections (original CV stays untouched).',
    });
  }
  for (const m of (Array.isArray(rd.fact_provenance?.missing_info) ? rd.fact_provenance.missing_info : [])) {
    missingInfoItems.push({
      id: `miss_cv_${missingInfoItems.length + 1}`,
      severity: 'medium',
      category: 'resume_gap',
      item: stripPrivatePiiForReport(String(m)),
      action: 'Confirm missing resume detail if relevant to this role.',
    });
  }
  for (const reqSkill of missingRequired) {
    missingInfoItems.push({
      id: `miss_req_${normalizeSkillName(reqSkill) || missingInfoItems.length + 1}`,
      severity: 'high',
      category: 'unmet_required_skill',
      item: `Required job skill "${reqSkill}" is NOT present in verified candidate facts (deliberately omitted from tailored CV).`,
      action: 'Do not claim unless you actually have verifiable experience; confirm if you have an unlisted project using it.',
    });
  }
  for (const prefSkill of missingPreferred) {
    missingInfoItems.push({
      id: `miss_pref_${normalizeSkillName(prefSkill) || missingInfoItems.length + 1}`,
      severity: 'low',
      category: 'unmet_preferred_skill',
      item: `Preferred job skill "${prefSkill}" is not in verified candidate facts (omitted from tailored CV).`,
      action: 'Optional: confirm if you have verifiable experience, otherwise leave omitted.',
    });
  }
  for (const mf of mandatoryFailures) {
    missingInfoItems.push({
      id: `miss_mandatory_${missingInfoItems.length + 1}`,
      severity: 'high',
      category: 'mandatory_failure',
      item: `Mandatory requirement check failed: ${mf}`,
      action: 'Review carefully before deciding whether to proceed with this application.',
    });
  }
  for (const unk of unknownOrUnverified) {
    missingInfoItems.push({
      id: `miss_unk_${missingInfoItems.length + 1}`,
      severity: 'medium',
      category: 'unknown_or_unverified',
      item: stripPrivatePiiForReport(String(unk)),
      action: 'Verify against the live job posting before submitting.',
    });
  }

  const unmetRequirements = {
    required_skills: [...missingRequired],
    preferred_skills: [...missingPreferred],
    mandatory_failures: [...mandatoryFailures],
    deal_breakers: [...(matchReport?.deal_breakers || [])],
  };

  // Safety self-check: verify no forbidden or missing required skill leaked into tailoredSkills
  const missingReqNormSet = new Set(missingRequired.map(s => normalizeSkillName(s) || s.toLowerCase()));
  const leakedForbidden = prioritizedSkills.filter(s => forbiddenNormSet.has(s.norm) || missingReqNormSet.has(s.norm));
  if (leakedForbidden.length > 0) {
    throw new Error(`anti_hallucination_violation: Refusing tailored draft containing unverified/forbidden skills: ${leakedForbidden.map(s => s.original).join(', ')}`);
  }

  // Verified applicant contact block for the PDF deliverable ONLY (never written to privacy-safe JSON/MD reports)
  const rawContact = isObj(rd.contact) ? rd.contact : {};
  const draftContact = {
    name: String(rawContact.name || rd.full_name || rd.name || '').trim() || null,
    email: String(rawContact.email || rd.email || '').trim() || null,
    phone: String(rawContact.phone || rd.phone || '').trim() || null,
    location: String(rawContact.location || rd.location || '').trim() || null,
  };

  const draftMode = authoredDraft ? 'ai_authored_grounded' : 'deterministic_fallback';
  const draftObj = {
    schema_version: TAILORED_CV_DRAFT_SCHEMA_VERSION,
    draft_mode: draftMode,
    target_company: sanitizeResumeProse(job.company || 'Target Company'),
    target_role: sanitizeResumeProse(job.title || 'Target Role'),
    contact: draftContact,
    headline: tailoredHeadline,
    summary: tailoredSummary,
    summary_source: summarySource,
    skills: finalSkills,
    skills_grouped: tailoringStrategy.skills_grouped,
    experience: tailoredExperience,
    projects: finalProjects,
    certifications: Array.isArray(rd.certifications) ? rd.certifications.map(c => (
      typeof c === 'string'
        ? sanitizeResumeProse(stripPrivatePiiForReport(c))
        : {
            name: sanitizeResumeProse(stripPrivatePiiForReport(c?.name || c?.title || '')),
            issuer: sanitizeResumeProse(stripPrivatePiiForReport(c?.issuer || '')),
            date: sanitizeResumeProse(stripPrivatePiiForReport(c?.date || '')),
          }
    )).filter(c => (typeof c === 'string' ? Boolean(c) : Boolean(c.name))) : [],
    education: tailoredEducation,
    languages: Array.isArray(rd.languages) ? rd.languages.map(l => sanitizeResumeProse(stripPrivatePiiForReport(l))).filter(Boolean) : [],
    verified_links: verifiedLinks,
    user_confirmed_additions: userConfirmedFacts,
  };

  const atsQualityPreview = evaluateAtsQuality({
    draft: draftObj,
    jobAnalysis,
    strategy: tailoringStrategy,
    pdfValidation: null,
  });

  return {
    draft: draftObj,
    job_analysis: jobAnalysis,
    tailoring_strategy: tailoringStrategy,
    evidence_summary: {
      sources_loaded: evidenceDossier.sources_loaded,
      owner_verified_count: evidenceDossier.classified_facts.owner_verified.length,
      user_confirmed_count: evidenceDossier.classified_facts.user_confirmed_additions.length,
      inferred_count: evidenceDossier.classified_facts.inferred_or_unverified.length,
      missing_count: evidenceDossier.classified_facts.missing_information.length,
    },
    ats_quality: atsQualityPreview,
    provenance_categories: {
      verified_facts: [...new Set(verifiedFactsList)],
      inferred_information: [...new Set(inferredInfoList)],
      proposed_wording: changes,
      missing_information: missingInfoItems,
    },
    change_report: {
      draft_mode: draftMode,
      target_company: job.company || 'Target Company',
      target_role: job.title || 'Target Role',
      job_family: jobAnalysis.job_family,
      seniority: jobAnalysis.seniority,
      section_emphasis: tailoringStrategy.section_emphasis,
      source_owner_verified: candidateSource.owner_verified,
      draft_owner_verified: false,
      changes_count: changes.length,
      changes,
      project_ranking: finalProjects.map((p, idx) => ({
        rank: idx + 1,
        title: p.title,
        relevance_score: p.relevance_score,
        code_verified: p.code_verified,
        selection_reason: p.selection_reason,
      })),
      skills_grouped: tailoringStrategy.skills_grouped,
      requirements_evidence: tailoringStrategy.requirements_evidence,
      inferred_information: [...new Set(inferredInfoList)],
      unmet_requirements: unmetRequirements,
      missing_information_count: missingInfoItems.length,
      ats_quality: atsQualityPreview,
      factual_integrity_guarantees: {
        original_cv_modified: false,
        fabricated_skills_added: 0,
        inferred_upgraded_to_verified: false,
        unmet_requirements_claimed_satisfied: false,
        submission_authorized: false,
      },
      privacy_safe: true,
    },
    missing_info_checklist: {
      target_company: job.company || 'Target Company',
      target_role: job.title || 'Target Role',
      source_owner_verified: candidateSource.owner_verified,
      requires_user_confirmation: missingInfoItems.length > 0 || !candidateSource.owner_verified,
      items: missingInfoItems,
      privacy_safe: true,
    },
  };
}

// ---------------- Artifact Renderers (Markdown Reports; PDF Rendered Directly via Native Engine) ----------------

export function renderTailoredCvMarkdown(draft) {
  const lines = [
    `# ${draft.headline}`,
    '',
  ];
  if (draft.verified_links.length > 0) {
    lines.push(draft.verified_links.map(l => `${l.label}: ${l.url}`).join(' | '));
    lines.push('');
  }
  if (draft.summary) {
    lines.push('## Summary');
    lines.push(draft.summary);
    lines.push('');
  }
  lines.push('## Core Skills');
  lines.push(draft.skills.length > 0 ? draft.skills.join(', ') : 'None verified');
  lines.push('');

  lines.push('## Experience');
  for (const role of draft.experience) {
    lines.push(`### ${role.title} | ${role.company} (${role.date_range})`);
    for (const b of role.bullets) {
      lines.push(`- ${b}`);
    }
    lines.push('');
  }

  if (draft.user_confirmed_additions && draft.user_confirmed_additions.length > 0) {
    lines.push('## Additional User-Confirmed Highlights');
    for (const item of draft.user_confirmed_additions) {
      lines.push(`- ${item}`);
    }
    lines.push('');
  }

  if (draft.education.length > 0) {
    lines.push('## Education');
    for (const ed of draft.education) {
      const parts = [ed.degree, ed.institution, ed.end_date].filter(Boolean);
      lines.push(`- ${parts.join(', ')}`);
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}

function renderChangeReportMarkdown(changeReport, provenanceCategories) {
  const lines = [
    `# CV Change Report: ${sanitizeResumeProse(changeReport.target_company)} - ${sanitizeResumeProse(changeReport.target_role)}`,
    '',
    `- Draft Mode: ${changeReport.draft_mode || 'deterministic_fallback'} (${changeReport.draft_mode === 'ai_authored_grounded' ? 'AI-authored & deterministically grounded' : 'deterministic CLI fallback - not AI-rewritten'})`,
    `- Job Family / Seniority: ${changeReport.job_family || 'general_software'} / ${changeReport.seniority || 'unspecified'}`,
    `- CV Structure Strategy: ${sanitizeResumeProse(changeReport.section_emphasis || 'Experience-forward')}`,
    `- Source Resume Owner Verified: ${changeReport.source_owner_verified ? 'Yes' : 'No (requires confirmation)'}`,
    `- Draft Owner Reviewed: ${changeReport.draft_owner_verified ? 'Yes' : 'Pending User Review'}`,
    `- Original CV Modified: No`,
    `- Fabricated Skills Added: 0`,
    `- Submission Authorized: No (explicit per-application human approval is always required)`,
    '',
    '## 1. Proposed Wording, Structure & Before/After Changes',
  ];
  if (changeReport.changes.length === 0) {
    lines.push('- No structural reordering was required; verified source resume content already matched JD priority.');
  } else {
    for (const c of changeReport.changes) {
      lines.push(`### ${c.section} (${c.change_type})`);
      lines.push(`- What changed: ${sanitizeResumeProse(c.what_changed)}`);
      lines.push(`- Why changed: ${sanitizeResumeProse(c.why_changed)}`);
      if (c.before !== undefined) lines.push(`- Before: ${sanitizeResumeProse(c.before)}`);
      if (c.after !== undefined) lines.push(`- After: ${sanitizeResumeProse(c.after)}`);
      lines.push(`- Supporting candidate facts: ${c.supporting_candidate_facts.map(sanitizeResumeProse).join('; ') || 'none'}`);
      lines.push(`- Motivating job requirements: ${c.motivating_job_requirements.map(sanitizeResumeProse).join('; ') || 'none'}`);
      lines.push('');
    }
  }

  if (Array.isArray(changeReport.project_ranking) && changeReport.project_ranking.length > 0) {
    lines.push('## 2. Project Selection & Ranking');
    for (const pr of changeReport.project_ranking) {
      lines.push(`- #${pr.rank} **${sanitizeResumeProse(pr.title)}** (score: ${pr.relevance_score}, ${pr.code_verified ? 'code-verified' : 'unverified/README'}) - ${sanitizeResumeProse(pr.selection_reason)}`);
    }
    lines.push('');
  }

  if (changeReport.skills_grouped) {
    const sg = changeReport.skills_grouped;
    lines.push('## 3. Skills Organization');
    lines.push(`- Strongly Evidenced Core: ${(sg.strongly_evidenced_core || []).join(', ') || 'None'}`);
    lines.push(`- Relevant Supporting: ${(sg.relevant_supporting || []).join(', ') || 'None'}`);
    lines.push(`- Additional Technologies: ${(sg.additional_technologies || []).join(', ') || 'None'}`);
    lines.push(`- Requires Confirmation (omitted from CV): ${(sg.requires_confirmation || []).join(', ') || 'None'}`);
    lines.push('');
  }

  if (changeReport.requirements_evidence) {
    const re = changeReport.requirements_evidence;
    lines.push('## 4. Requirements Evidence Breakdown');
    lines.push(`- Strongly Evidenced Required Skills: ${(re.strongly_evidenced || []).join(', ') || 'None'}`);
    lines.push(`- Partially Evidenced Required Skills: ${(re.partially_evidenced || []).join(', ') || 'None'}`);
    lines.push(`- Unmet Required Skills (omitted): ${(re.unmet_required || []).join(', ') || 'None'}`);
    lines.push(`- Unmet Preferred Skills (omitted): ${(re.unmet_preferred || []).join(', ') || 'None'}`);
    lines.push('');
  }

  lines.push('## 5. Verified Candidate Facts Used');
  for (const f of provenanceCategories.verified_facts) {
    lines.push(`- ${sanitizeResumeProse(f)}`);
  }
  lines.push('');

  lines.push('## 6. Inferred Information (Not Upgraded to Verified)');
  if (provenanceCategories.inferred_information.length === 0) {
    lines.push('- None');
  } else {
    for (const inf of provenanceCategories.inferred_information) {
      lines.push(`- [INFERRED] ${sanitizeResumeProse(inf)}`);
    }
  }
  lines.push('');

  lines.push('## 7. Unmet Job Requirements (Not Claimed in Tailored CV)');
  const unmet = changeReport.unmet_requirements;
  lines.push(`- Missing required skills: ${unmet.required_skills.join(', ') || 'None'}`);
  lines.push(`- Missing preferred skills: ${unmet.preferred_skills.join(', ') || 'None'}`);
  if (unmet.mandatory_failures.length > 0) {
    lines.push(`- Mandatory failures: ${unmet.mandatory_failures.map(sanitizeResumeProse).join('; ')}`);
  }
  lines.push('');

  if (changeReport.ats_quality?.dimensions) {
    const d = changeReport.ats_quality.dimensions;
    lines.push('## 8. 5-Dimension ATS Quality Assessment');
    lines.push(`- 1. Job Keyword Coverage: required ${d.job_keyword_coverage.required_matched}/${d.job_keyword_coverage.required_total} (${d.job_keyword_coverage.required_pct}%), preferred ${d.job_keyword_coverage.preferred_matched}/${d.job_keyword_coverage.preferred_total} (${d.job_keyword_coverage.preferred_pct}%) | Formula: ${d.job_keyword_coverage.formula}`);
    lines.push(`- 2. Evidence Coverage: ${d.evidence_coverage.strongly_evidenced_required} strong, ${d.evidence_coverage.partially_evidenced_required} partial, ${d.evidence_coverage.unmet_required} unmet (${d.evidence_coverage.evidence_weighted_pct}%) | Formula: ${d.evidence_coverage.formula}`);
    lines.push(`- 3. Readability & Structure: ${d.resume_readability_and_structure.passed ? 'PASS' : 'NEEDS REVIEW'} (single-column, boilerplate-free summary=${d.resume_readability_and_structure.boilerplate_free_summary})`);
    lines.push(`- 4. PDF Extraction & Reading Order: ${d.pdf_extraction_and_reading_order.checked ? (d.pdf_extraction_and_reading_order.passed ? 'PASS' : 'FAIL') : 'Validated on PDF build'}`);
    lines.push(`- 5. Factual Integrity: ${d.factual_integrity.passed ? 'PASS' : 'FAIL'} (original CV untouched, 0 fabricated skills, submission_authorized=false)`);
    lines.push('- Note: Keyword coverage alone NEVER guarantees ATS compatibility.');
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}

function renderMissingInfoChecklistMarkdown(checklist) {
  const lines = [
    `# Missing Information & Confirmation Checklist: ${sanitizeResumeProse(checklist.target_company)} - ${sanitizeResumeProse(checklist.target_role)}`,
    '',
    `- Source Owner Verified: ${checklist.source_owner_verified ? 'Yes' : 'No'}`,
    `- Requires User Confirmation: ${checklist.requires_user_confirmation ? 'Yes' : 'No'}`,
    '',
  ];
  if (checklist.items.length === 0) {
    lines.push('- No missing information or unverified items detected.');
  } else {
    for (const item of checklist.items) {
      lines.push(`- [ ] [${String(item.severity || 'medium').toUpperCase()} / ${item.category}] ${sanitizeResumeProse(item.item)} -> ${sanitizeResumeProse(item.action)}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function renderJobDescriptionSnapshotMarkdown(job) {
  const lines = [
    `# Job Description Snapshot: ${sanitizeResumeProse(job.company || 'Unknown Employer')} - ${sanitizeResumeProse(job.title || 'Target Role')}`,
    '',
    `- Company: ${sanitizeResumeProse(job.company || 'Unknown Employer')}`,
    `- Role: ${sanitizeResumeProse(job.title || 'Target Role')}`,
    `- Source URL: ${job.url || 'Not provided'}`,
    `- Location: ${sanitizeResumeProse(job.location || 'Unspecified')}`,
    `- Work Mode: ${sanitizeResumeProse(job.work_mode || 'Unspecified')}`,
    `- Salary / Budget: ${sanitizeResumeProse(job.budget || 'Not stated')}`,
    '',
    '## Description',
    sanitizeResumeProse(job.description || job.snippet || 'No full description captured in feed.'),
    '',
  ];
  return lines.join('\n');
}

function renderTailoringNotesMarkdown({ draft, matchReport, changeReport, originalCvRef }) {
  const matchedReq = matchReport?.dimensions?.skills?.matched_required || [];
  const missingReq = matchReport?.missing_requirements?.required_skills || [];
  const totalReq = matchedReq.length + missingReq.length;
  const coveragePct = totalReq > 0 ? Math.round((matchedReq.length / totalReq) * 100) : 100;
  return [
    `# Tailoring Notes: ${draft.target_company} - ${draft.target_role}`,
    '',
    `- Original CV Reference: ${originalCvRef.path} (sha256: ${originalCvRef.sha256 ? originalCvRef.sha256.slice(0, 16) : 'n/a'}, untouched)`,
    `- Match Score: ${matchReport?.score ?? 0}/100 (${matchReport?.score_10 ?? 0}/10, confidence: ${matchReport?.confidence ?? 0}% ${matchReport?.confidence_level || 'low'})`,
    `- Verified Required Skill Coverage: ${matchedReq.length}/${totalReq} (${coveragePct}%)`,
    `- Changes Applied: ${changeReport.changes_count} (facts preserved verbatim, zero invented skills or metrics)`,
    `- Unmet Required Skills (kept out of CV): ${missingReq.join(', ') || 'None'}`,
    `- Review Gate: Pending user review. Reviewing or approving a tailored CV NEVER authorizes final application submission.`,
    '',
  ].join('\n');
}

// ---------------- Mandatory PDF-Only Generation & Validation ----------------

function buildPdfValidationExpectations(tailored, candidateSource) {
  return {
    email: tailored.draft?.contact?.email || null,
    phone: tailored.draft?.contact?.phone || null,
    name: tailored.draft?.contact?.name || null,
    experience: tailored.draft?.experience || [],
    projects: tailored.draft?.projects || [],
    links: tailored.draft?.verified_links || [],
    forbiddenSkills: [
      ...(candidateSource.forbidden_skills || []),
      ...(tailored.change_report?.unmet_requirements?.required_skills || []),
      ...(tailored.change_report?.unmet_requirements?.preferred_skills || []),
    ],
  };
}

// ---------------- Isolated Preparation Package Generation & Safe Retry ----------------

export function generateApplicationPreparationPackage(root, {
  job,
  linkedJobId,
  linkedApplicationId = null,
  triageId = null,
  folderRel = null,
  userCorrections = null,
  authoredDraft = null,
  markReviewed = false,
  nowIso = new Date().toISOString(),
  home = os.homedir(),
  renderPdfImpl = null,
  _failAfterArtifact = null, // test hook to simulate mid-preparation interruption
} = {}) {
  if (!isObj(job)) throw new Error('generateApplicationPreparationPackage requires a job object.');
  if (!linkedJobId || typeof linkedJobId !== 'string') throw new Error('generateApplicationPreparationPackage requires linkedJobId.');

  const resolvedRoot = path.resolve(root);
  const candidateSource = loadGroundedCandidateSource(resolvedRoot, { home });
  const targetFolderRel = folderRel || computeCanonicalResumeFolderRel(job.company || 'company', job.title || 'role', linkedJobId);
  if (isThirdPartyCvPath(targetFolderRel)) {
    throw new Error(`third_party_blocked: Refusing third-party path "${targetFolderRel}".`);
  }
  const folderAbs = path.resolve(resolvedRoot, targetFolderRel);
  if (!isWithinDir(folderAbs, resolvedRoot)) {
    throw new Error(`unsafe_folder: Refusing preparation folder outside workspace: "${targetFolderRel}".`);
  }
  fs.mkdirSync(folderAbs, { recursive: true });
  refuseSymlink(folderAbs, resolvedRoot, home);

  const manifestPath = path.join(folderAbs, 'preparation-manifest.json');
  const correctionsPath = path.join(folderAbs, 'user-corrections.json');

  // Inspect existing manifest for idempotent reuse & safe resume after interruption
  let prevManifest = null;
  let resumedFromInterruption = false;
  if (fs.existsSync(manifestPath)) {
    try {
      refuseSymlink(manifestPath, resolvedRoot, home);
      prevManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (prevManifest?.preparation_state === 'in_progress' || prevManifest?.preparation_state === 'failed') {
        resumedFromInterruption = true;
      }
    } catch {
      resumedFromInterruption = true;
    }
  }

  // Load any previously saved user corrections so retries/re-runs never discard them
  let savedCorrections = {};
  if (fs.existsSync(correctionsPath)) {
    try {
      refuseSymlink(correctionsPath, resolvedRoot, home);
      const parsedCorr = JSON.parse(fs.readFileSync(correctionsPath, 'utf8'));
      if (isObj(parsedCorr)) savedCorrections = parsedCorr;
    } catch { /* ignore */ }
  }
  const mergedCorrections = {
    ...savedCorrections,
    ...(isObj(userCorrections) ? userCorrections : {}),
    confirmed_facts: [
      ...new Set([
        ...(Array.isArray(savedCorrections.confirmed_facts) ? savedCorrections.confirmed_facts : []),
        ...(Array.isArray(userCorrections?.confirmed_facts) ? userCorrections.confirmed_facts : []),
      ]),
    ],
    removed_skills: [
      ...new Set([
        ...(Array.isArray(savedCorrections.removed_skills) ? savedCorrections.removed_skills : []),
        ...(Array.isArray(userCorrections?.removed_skills) ? userCorrections.removed_skills : []),
      ]),
    ],
  };

  const attemptCount = (Number(prevManifest?.attempt_count) || 0) + 1;

  // Write initial `in_progress` checkpoint so interruptions are detectable and cleanly resumable
  const writeManifest = (stateObj) => {
    writeAtomic(manifestPath, JSON.stringify(stateObj, null, 2) + '\n', {
      mode: 0o600,
      boundary: resolvedRoot,
      home,
    });
  };

  const completedArtifacts = [];
  const baseManifest = {
    schema_version: PREP_MANIFEST_SCHEMA_VERSION,
    triage_id: triageId || prevManifest?.triage_id || null,
    job_id: linkedJobId,
    application_id: linkedApplicationId || prevManifest?.application_id || null,
    target_company: job.company || 'Unknown Employer',
    target_role: job.title || 'Target Role',
    job_url: job.url || null,
    folder_rel: targetFolderRel,
    original_cv_ref: candidateSource.original_cv_ref,
    resume_data_source: candidateSource.resume_data_source,
    source_owner_verified: candidateSource.owner_verified,
    draft_owner_verified: false,
    cv_review_status: 'pending_user_review',
    preparation_state: 'in_progress',
    attempt_count: attemptCount,
    resumed_from_interruption: resumedFromInterruption,
    created_at: prevManifest?.created_at || nowIso,
    updated_at: nowIso,
    completed_artifacts: completedArtifacts,
    last_error: null,
    submission_authorized: false,
    auto_submit: false,
    privacy_safe: true,
  };
  writeManifest(baseManifest);
  invalidateSubmitApprovalsForJob(resolvedRoot, { jobId: linkedJobId, reason: 'resume_package_regenerated' }, { home, nowIso });
  transitionApplicationState(resolvedRoot, targetFolderRel, {
    toState: 'resume_preparing',
    reason: 'Generating and validating tailored PDF resume package.',
    metadata: {
      triage_id: triageId || prevManifest?.triage_id || null,
      job_id: linkedJobId,
      application_id: linkedApplicationId || prevManifest?.application_id || null,
      company: job.company || 'Unknown Employer',
      role_title: job.title || 'Target Role',
      job_url: job.url || null,
      pdf_validated: false,
      pdf_sha256: null,
      pdf_path: null,
    },
  }, { home, nowIso });

  try {
    // Run fresh deterministic structured match report (zero PII)
    const matchReport = matchCandidateToJob(candidateSource.candidate_match_ctx, job, { nowIso });
    const tailored = buildTailoredCvDraft({
      candidateSource,
      job,
      matchReport,
      userCorrections: mergedCorrections,
      authoredDraft,
      root: resolvedRoot,
      home,
    });

    const resumePreviewText = renderTailoredCvMarkdown(tailored.draft);
    const changeReportMd = renderChangeReportMarkdown(tailored.change_report, tailored.provenance_categories);
    const checklistMd = renderMissingInfoChecklistMarkdown(tailored.missing_info_checklist);
    const jdSnapshotMd = renderJobDescriptionSnapshotMarkdown(job);
    const tailoringNotesMd = renderTailoringNotesMarkdown({
      draft: tailored.draft,
      matchReport,
      changeReport: tailored.change_report,
      originalCvRef: candidateSource.original_cv_ref,
    });

    const writePkgFile = (name, content) => {
      const target = path.join(folderAbs, name);
      writeAtomic(target, content, { mode: 0o600, boundary: resolvedRoot, home });
      completedArtifacts.push(name);
      if (_failAfterArtifact && _failAfterArtifact === name) {
        throw new Error(`simulated_interruption_after_${name}`);
      }
    };

    // Strict PDF-Only Contract: remove legacy HTML/MD resume files ONLY if a prior Veycraft manifest
    // explicitly recorded them as Veycraft-generated inside logs/resumes/; never delete user-created files.
    const resumesRootAbs = path.join(resolvedRoot, 'logs', 'resumes');
    if (isWithinDir(folderAbs, resumesRootAbs) && isObj(prevManifest)) {
      const priorCompleted = Array.isArray(prevManifest.completed_artifacts) ? prevManifest.completed_artifacts : [];
      for (const legacyName of ['resume.html', 'resume.md']) {
        const ownedByPrevManifest =
          prevManifest.artifacts?.resume_html === `${targetFolderRel}/${legacyName}` ||
          prevManifest.artifacts?.resume_md === `${targetFolderRel}/${legacyName}` ||
          priorCompleted.includes(legacyName);
        if (!ownedByPrevManifest) continue;
        const legacyPath = path.join(folderAbs, legacyName);
        if (fs.existsSync(legacyPath)) {
          refuseSymlink(legacyPath, resolvedRoot, home);
          try { fs.unlinkSync(legacyPath); } catch { /* ignore */ }
        }
      }
    }

    writePkgFile('tailoring-notes.md', tailoringNotesMd);
    writePkgFile('job-description.md', jdSnapshotMd);
    writePkgFile('match-report.json', JSON.stringify({ ...matchReport, privacy_safe: true }, null, 2) + '\n');
    writePkgFile('change-report.json', JSON.stringify(tailored.change_report, null, 2) + '\n');
    writePkgFile('change-report.md', changeReportMd);
    writePkgFile('missing-info-checklist.json', JSON.stringify(tailored.missing_info_checklist, null, 2) + '\n');
    writePkgFile('missing-info-checklist.md', checklistMd);

    if (
      mergedCorrections.summary_override ||
      mergedCorrections.confirmed_facts.length > 0 ||
      mergedCorrections.removed_skills.length > 0 ||
      mergedCorrections.review_note
    ) {
      writePkgFile('user-corrections.json', JSON.stringify({
        updated_at: nowIso,
        ...mergedCorrections,
      }, null, 2) + '\n');
    }

    const pdfPathAbs = path.join(folderAbs, 'resume.pdf');
    const pdfOutcome = generateAndValidateResumePdfSync({
      draft: tailored.draft,
      pdfPath: pdfPathAbs,
      boundary: resolvedRoot,
      home,
      expected: buildPdfValidationExpectations(tailored, candidateSource),
      renderPdfImpl,
    });

    if (!pdfOutcome.ok) {
      const failState = pdfOutcome.state === 'resume_validation_failed'
        ? 'resume_validation_failed'
        : 'resume_generation_failed';
      const errMsg = `${failState}: ${pdfOutcome.error || 'PDF generation/validation failed.'}`;
      writeManifest({
        ...baseManifest,
        updated_at: nowIso,
        preparation_state: failState,
        completed_artifacts: completedArtifacts,
        pdf: {
          generated: false,
          bytes: 0,
          sha256: null,
          page_count: 0,
          engine: pdfOutcome.engine || null,
          validation_errors: pdfOutcome.validation?.errors || [pdfOutcome.error],
          reason: pdfOutcome.error,
        },
        last_error: errMsg,
      });
      transitionApplicationState(resolvedRoot, targetFolderRel, {
        toState: 'manual_handoff',
        reason: errMsg,
        metadata: {
          pdf_validated: false,
          pdf_sha256: null,
          pdf_path: null,
        },
      }, { home, nowIso });
      throw new Error(errMsg);
    }

    completedArtifacts.push('resume.pdf');
    if (_failAfterArtifact && _failAfterArtifact === 'resume.pdf') {
      throw new Error('simulated_interruption_after_resume.pdf');
    }

    const isUserReviewed = Boolean(markReviewed);
    const finalPrepState = isUserReviewed ? 'reviewed_ready_for_apply' : 'needs_user_review';
    const finalManifest = {
      ...baseManifest,
      updated_at: nowIso,
      preparation_state: finalPrepState,
      cv_review_status: isUserReviewed ? 'reviewed_by_user' : 'pending_user_review',
      // Never silently mark generated draft as owner_verified; only explicit user review marks draft reviewed,
      // and even then source_owner_verified stays faithful to original resume-data.json.
      draft_mode: tailored.draft.draft_mode,
      draft_owner_verified: isUserReviewed,
      reviewed_at: isUserReviewed ? nowIso : (prevManifest?.reviewed_at || null),
      user_corrections_count:
        (mergedCorrections.summary_override ? 1 : 0) +
        mergedCorrections.confirmed_facts.length +
        mergedCorrections.removed_skills.length,
      artifacts: {
        resume_pdf: `${targetFolderRel}/resume.pdf`,
        tailoring_notes_md: `${targetFolderRel}/tailoring-notes.md`,
        job_description_md: `${targetFolderRel}/job-description.md`,
        match_report_json: `${targetFolderRel}/match-report.json`,
        change_report_json: `${targetFolderRel}/change-report.json`,
        change_report_md: `${targetFolderRel}/change-report.md`,
        missing_info_checklist_json: `${targetFolderRel}/missing-info-checklist.json`,
        missing_info_checklist_md: `${targetFolderRel}/missing-info-checklist.md`,
        manifest_json: `${targetFolderRel}/preparation-manifest.json`,
      },
      pdf: {
        generated: true,
        validated: true,
        engine: pdfOutcome.engine,
        bytes: pdfOutcome.bytes,
        sha256: pdfOutcome.sha256,
        page_count: pdfOutcome.page_count,
        page_dimensions: pdfOutcome.page_dimensions,
        link_annotations: pdfOutcome.link_annotations,
        extracted_chars: pdfOutcome.extracted_chars,
        extracted_words: pdfOutcome.extracted_words,
        reason: null,
      },
      provenance_summary: {
        verified_facts_count: tailored.provenance_categories.verified_facts.length,
        inferred_info_count: tailored.provenance_categories.inferred_information.length,
        proposed_wording_count: tailored.provenance_categories.proposed_wording.length,
        missing_info_count: tailored.provenance_categories.missing_information.length,
      },
      completed_artifacts: [...completedArtifacts, 'preparation-manifest.json'],
      last_error: null,
      // CV approval is NEVER application submission approval
      submission_authorized: false,
      auto_submit: false,
      privacy_safe: true,
    };
    writeManifest(finalManifest);
    transitionApplicationState(resolvedRoot, targetFolderRel, {
      toState: 'resume_ready',
      reason: 'Tailored PDF resume generated and validated.',
      ctx: {
        pdf_validated: true,
        pdf_sha256: pdfOutcome.sha256,
      },
      metadata: {
        triage_id: finalManifest.triage_id,
        job_id: finalManifest.job_id,
        application_id: finalManifest.application_id,
        company: finalManifest.target_company,
        role_title: finalManifest.target_role,
        job_url: finalManifest.job_url,
        pdf_validated: true,
        pdf_sha256: pdfOutcome.sha256,
        pdf_path: normalizePdfBindingPath(`${targetFolderRel}/resume.pdf`, resolvedRoot),
        pdf_bytes: pdfOutcome.bytes,
        preparation_state: finalPrepState,
      },
    }, { home, nowIso });

    const finalAtsQuality = evaluateAtsQuality({
      draft: tailored.draft,
      jobAnalysis: tailored.job_analysis,
      strategy: tailored.tailoring_strategy,
      pdfValidation: pdfOutcome.validation,
    });
    tailored.change_report.ats_quality = finalAtsQuality;

    return {
      ok: true,
      draft_mode: tailored.draft.draft_mode,
      folder_rel: targetFolderRel,
      manifest: finalManifest,
      draft: tailored.draft,
      job_analysis: tailored.job_analysis,
      tailoring_strategy: tailored.tailoring_strategy,
      ats_quality: finalAtsQuality,
      resume_preview_text: resumePreviewText,
      extracted_pdf_text: pdfOutcome.validation?.extracted_text || '',
      provenance_categories: tailored.provenance_categories,
      change_report: tailored.change_report,
      missing_info_checklist: tailored.missing_info_checklist,
      match_report: matchReport,
      pdf: finalManifest.pdf,
      resumed_from_interruption: resumedFromInterruption,
      submission_authorized: false,
      auto_submit: false,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const failState = errMsg.startsWith('resume_validation_failed:')
      ? 'resume_validation_failed'
      : (errMsg.startsWith('resume_generation_failed:') ? 'resume_generation_failed' : 'failed');
    if (failState === 'failed') {
      writeManifest({
        ...baseManifest,
        updated_at: nowIso,
        preparation_state: 'failed',
        completed_artifacts: completedArtifacts,
        last_error: errMsg,
      });
    }
    throw err;
  }
}

// ---------------- Read-Only Package Inspection & User Corrections ----------------

export function readPreparationPackage(root, folderRel, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  if (!folderRel || typeof folderRel !== 'string') {
    throw new Error('preparation_package_not_found: Missing preparation folder path.');
  }
  if (isThirdPartyCvPath(folderRel)) {
    throw new Error(`third_party_blocked: Refusing to read third-party folder "${folderRel}".`);
  }
  const folderAbs = path.resolve(resolvedRoot, folderRel);
  if (!isWithinDir(folderAbs, resolvedRoot)) {
    throw new Error(`unsafe_folder: Refusing folder outside workspace: "${folderRel}".`);
  }
  const manifestPath = path.join(folderAbs, 'preparation-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      exists: false,
      folder_rel: folderRel,
      manifest: null,
    };
  }
  refuseSymlink(manifestPath, resolvedRoot, home);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const readOptJson = (name) => {
    const p = path.join(folderAbs, name);
    if (!fs.existsSync(p)) return null;
    refuseSymlink(p, resolvedRoot, home);
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
  };
  const readOptText = (name) => {
    const p = path.join(folderAbs, name);
    if (!fs.existsSync(p)) return null;
    refuseSymlink(p, resolvedRoot, home);
    return fs.readFileSync(p, 'utf8');
  };

  // Verify original CV integrity against stored hash (read-only)
  let originalCvIntact = null;
  if (manifest.original_cv_ref?.path && manifest.original_cv_ref?.sha256) {
    const origAbs = path.resolve(resolvedRoot, manifest.original_cv_ref.path);
    if (isWithinDir(origAbs, resolvedRoot) && fs.existsSync(origAbs)) {
      try {
        refuseSymlink(origAbs, resolvedRoot, home);
        const curSha = sha256Hex(fs.readFileSync(origAbs));
        originalCvIntact = curSha === manifest.original_cv_ref.sha256;
      } catch {
        originalCvIntact = null;
      }
    }
  }

  return {
    ok: true,
    exists: true,
    folder_rel: folderRel,
    manifest,
    original_cv_intact: originalCvIntact,
    resume_pdf: manifest.artifacts?.resume_pdf || null,
    change_report: readOptJson('change-report.json'),
    missing_info_checklist: readOptJson('missing-info-checklist.json'),
    match_report: readOptJson('match-report.json'),
    user_corrections: readOptJson('user-corrections.json'),
    submission_authorized: false,
    auto_submit: false,
    privacy_safe: true,
  };
}

export function applyUserReviewAndCorrections(root, {
  job,
  linkedJobId,
  linkedApplicationId = null,
  triageId = null,
  folderRel,
  corrections = {},
  markReviewed = false,
  syncCareerPrepare = false,
  nowIso = new Date().toISOString(),
  home = os.homedir(),
  renderPdfImpl = null,
} = {}) {
  const pkg = generateApplicationPreparationPackage(root, {
    job,
    linkedJobId,
    linkedApplicationId,
    triageId,
    folderRel,
    userCorrections: corrections,
    markReviewed,
    nowIso,
    home,
    renderPdfImpl,
  });

  // Only when the user explicitly marks the tailored CV as reviewed AND requests ledger sync
  // do we run `prepareApplicationPackage` to verify artifacts and mark the ledger record `prepared`.
  // Even then, `submission_authorized` remains strictly `false`.
  let ledgerPrepareResult = null;
  if (markReviewed && syncCareerPrepare) {
    ledgerPrepareResult = prepareApplicationPackage(root, {
      job_id: linkedJobId,
      folder_rel: pkg.folder_rel,
      require_ready: true,
    }, { home, nowIso });
  }

  return {
    ...pkg,
    ledger_prepared: Boolean(ledgerPrepareResult?.prepared),
    ledger_status: ledgerPrepareResult?.status || null,
    submission_authorized: false,
    auto_submit: false,
  };
}
