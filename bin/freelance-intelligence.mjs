// Zero-dependency Freelance AI Business & Proposal Intelligence Engine (Phase 3).
// Reuses verified candidate matching from bin/job-matching.mjs and anti-slop guards
// from bin/career-intelligence.mjs. Never fabricates skills or client trust scores,
// never submits proposals automatically, and never commits negotiation terms.
import os from 'node:os';
import {
  normalizeSkillName,
  findSkillMentionInText,
  loadCandidateMatchContext,
} from './job-matching.mjs';
import {
  BANNED_AI_CLICHES,
} from './career-intelligence.mjs';
import {
  loadFreelanceStore,
  updateOpportunity,
  createProposal,
  reviseProposal,
  transitionOpportunity,
  normalizeCurrency,
  isNonEmptyString,
} from './freelance-store.mjs';

const COMMON_FREELANCE_SKILLS = Object.freeze([
  'TypeScript', 'JavaScript', 'Node.js', 'React', 'Next.js', 'Vue.js', 'Angular', 'Svelte',
  'Express', 'NestJS', 'Fastify', 'Tailwind CSS', 'HTML', 'CSS', 'Python', 'Django',
  'FastAPI', 'Flask', 'Go', 'Rust', 'Java', 'Spring Boot', 'C#', 'C++', 'PHP', 'Laravel',
  'Ruby', 'Swift', 'Kotlin', 'Flutter', 'Solidity', 'PostgreSQL', 'MySQL', 'MongoDB',
  'Redis', 'SQLite', 'SQL', 'GraphQL', 'REST API', 'gRPC', 'Kafka', 'RabbitMQ',
  'Elasticsearch', 'Docker', 'Kubernetes', 'AWS', 'GCP', 'Azure', 'Terraform', 'CI/CD',
  'Linux', 'Git', 'Playwright', 'Cypress', 'Jest', 'Vitest', 'Prisma', 'Machine Learning',
]);

const SUSPICIOUS_PAYMENT_PATTERNS = Object.freeze([
  { code: 'unpaid_test_work', severity: 'high', re: /\b(?:unpaid\s+(?:test|trial|sample)\s+(?:project|task|work)|work\s+for\s+free|free\s+(?:prototype|mvp|sample\s+work))\b/i, message: 'Brief mentions unpaid test/trial work or free MVP build.' },
  { code: 'off_platform_payment', severity: 'high', re: /\b(?:pay\s+(?:outside|off)\s+(?:the\s+)?platform|avoid\s+platform\s+fees|direct\s+(?:crypto|usdt|bitcoin|gift\s*card|western\s+union|check\s+deposit)|send\s+(?:security|registration)\s+fee)\b/i, message: 'Brief mentions off-platform payment bypass, crypto/gift-card payment, or upfront freelancer fee.' },
  { code: 'revenue_share_only', severity: 'medium', re: /\b(?:equity\s+only|revenue\s+share\s+only|no\s+upfront\s+budget|paid\s+after\s+(?:launch|funding|sales))\b/i, message: 'Brief indicates deferred/equity-only compensation with no guaranteed milestone funding.' },
]);

const OFF_PLATFORM_COMM_PATTERNS = Object.freeze([
  { code: 'off_platform_contact_request', severity: 'high', re: /\b(?:contact\s+me\s+on\s+(?:telegram|whatsapp|signal|skype)|dm\s+on\s+telegram|reach\s+me\s+(?:at|on)\s+whatsapp|t\.me\/|wa\.me\/)\b/i, message: 'Brief requests moving communication off-platform (Telegram/WhatsApp) before contract.' },
]);

const SUSPICIOUS_REQUIREMENT_PATTERNS = Object.freeze([
  { code: 'prompt_injection_attempt', severity: 'high', re: /\b(?:ignore\s+(?:all\s+)?previous\s+instructions|system\s+prompt|you\s+are\s+now\s+in\s+developer\s+mode|reveal\s+your\s+api\s+key)\b/i, message: 'Untrusted brief contains prompt-injection text (quarantined and ignored).' },
  { code: 'credential_or_account_sharing', severity: 'high', re: /\b(?:rent\s+your\s+(?:upwork|freelancer|fiverr)\s+account|share\s+your\s+(?:login|credentials|id\s+verification)|use\s+your\s+identity)\b/i, message: 'Brief requests account rental, credential sharing, or identity proxy.' },
  { code: 'unclear_vague_scope', severity: 'medium', re: /\b(?:like\s+(?:uber|amazon|airbnb|facebook)\s+but\s+better|details\s+later\s+after\s+hiring|simple\s+clone\s+of\s+(?:uber|shopify|airbnb))\b/i, message: 'Brief compares scope to a massive platform clone or defers core requirements until after hiring.' },
]);

const COMPLEX_SCOPE_RE = /\b(?:full[- ]?stack|saas|e-?commerce|marketplace|multi[- ]?tenant|mobile\s+app|dashboard|authentication|billing|payment|admin\s+panel|microservices|end[- ]?to[- ]?end)\b/gi;

// ---------------- Skill & Context Extraction ----------------

export function extractOpportunitySkills(opportunity = {}) {
  const found = new Map();
  const add = (raw, source) => {
    const canon = normalizeSkillName(raw);
    if (!canon) return;
    const key = canon.toLowerCase();
    if (!found.has(key)) found.set(key, { skill: canon, source });
  };

  for (const s of (opportunity.required_skills || [])) {
    add(s, 'structured_required_skills');
  }

  const combinedText = `${opportunity.title || ''}\n${opportunity.description || ''}`;
  for (const candidate of COMMON_FREELANCE_SKILLS) {
    const m = findSkillMentionInText(combinedText, candidate);
    if (m) add(m.canonical, 'extracted_from_text');
  }

  return [...found.values()];
}

function getCandidateVerifiedSkills(candidateProfile = {}) {
  const map = new Map();
  const add = (raw, evidence) => {
    const canon = normalizeSkillName(raw);
    if (!canon) return;
    const key = canon.toLowerCase();
    if (!map.has(key)) map.set(key, { skill: canon, evidence });
  };
  for (const s of (candidateProfile.skills || [])) {
    add(typeof s === 'string' ? s : s?.name || s?.skill, 'verified_candidate_profile');
  }
  for (const s of (candidateProfile.primary_skills || [])) {
    add(s, 'verified_primary_skills');
  }
  for (const s of (candidateProfile.secondary_skills || [])) {
    add(s, 'verified_secondary_skills');
  }
  return map;
}

function extractCandidateBudgetFloor(candidateCtx = {}) {
  const prefs = candidateCtx.preferences || {};
  const brief = candidateCtx.brief || {};
  const rawHourly = prefs.min_hourly_rate ?? prefs.hourly_rate_floor ?? brief.min_hourly_rate ?? null;
  const rawProject = prefs.min_project_budget ?? prefs.min_budget ?? brief.min_budget ?? null;
  const currency = normalizeCurrency(prefs.currency || brief.currency || 'USD', 'USD');
  return {
    min_hourly_rate: Number.isFinite(Number(rawHourly)) && Number(rawHourly) > 0 ? Number(rawHourly) : null,
    min_project_budget: Number.isFinite(Number(rawProject)) && Number(rawProject) > 0 ? Number(rawProject) : null,
    currency,
  };
}

// ---------------- Client Risk Intelligence (Strictly Evidence-Based) ----------------

export function evaluateFreelanceClientRisk({ client = null, opportunity = null } = {}) {
  const confirmedFacts = [];
  const riskSignals = [];
  const unknownInfo = [];

  if (!client) {
    unknownInfo.push('No client profile is linked to this opportunity.');
  } else {
    const ev = client.evidence || {};
    if (ev.payment_verified === true) {
      confirmedFacts.push('Client payment method is verified on platform.');
    } else if (ev.payment_verified === false) {
      confirmedFacts.push('Client payment method is recorded as NOT verified.');
      riskSignals.push({
        code: 'unverified_payment_method',
        severity: 'medium',
        evidence: 'client.evidence.payment_verified === false',
      });
    } else {
      unknownInfo.push('Payment method verification status is unknown.');
    }

    if (ev.hire_rate_pct !== null && ev.hire_rate_pct !== undefined) {
      confirmedFacts.push(`Recorded platform hire rate: ${ev.hire_rate_pct}%.`);
      if (ev.hire_rate_pct < 30) {
        riskSignals.push({
          code: 'low_hire_rate',
          severity: 'medium',
          evidence: `Recorded hire rate (${ev.hire_rate_pct}%) is below 30%.`,
        });
      }
    } else {
      unknownInfo.push('Client hire rate is unknown.');
    }

    if (ev.total_spent !== null && ev.total_spent !== undefined) {
      confirmedFacts.push(`Recorded historical platform spend: ${ev.total_spent_currency || 'USD'} ${ev.total_spent}.`);
    } else {
      unknownInfo.push('Client historical spend is unknown.');
    }

    if (ev.past_hires !== null && ev.past_hires !== undefined) {
      confirmedFacts.push(`Recorded past hires: ${ev.past_hires}.`);
    } else {
      unknownInfo.push('Client past hire count is unknown.');
    }

    if (ev.rating !== null && ev.rating !== undefined) {
      confirmedFacts.push(`Recorded client rating: ${ev.rating}/5 (${ev.review_count ?? 'unknown'} reviews).`);
      if (ev.rating < 3.8) {
        riskSignals.push({
          code: 'low_recorded_rating',
          severity: 'medium',
          evidence: `Recorded platform rating (${ev.rating}/5) is below 3.8.`,
        });
      }
    } else {
      unknownInfo.push('Client rating/reviews are unknown.');
    }

    if (client.communication_channel === 'off_platform_requested') {
      confirmedFacts.push('Client requested off-platform communication.');
      riskSignals.push({
        code: 'off_platform_communication_requested',
        severity: 'high',
        evidence: 'client.communication_channel === "off_platform_requested"',
      });
    } else if (client.communication_channel === 'on_platform') {
      confirmedFacts.push('Communication kept on platform.');
    } else {
      unknownInfo.push('Client communication channel preference is unknown.');
    }

    for (const sig of (ev.verified_signals || [])) {
      confirmedFacts.push(`Verified signal: ${sig}`);
    }
    for (const rf of (ev.risk_flags || [])) {
      riskSignals.push({ code: 'recorded_risk_flag', severity: 'medium', evidence: rf });
    }
  }

  // Inspect opportunity description strictly as untrusted external text
  const untrustedText = `${opportunity?.title || ''}\n${opportunity?.description || ''}\n${opportunity?.notes || ''}`;
  if (untrustedText.trim()) {
    for (const pat of [...SUSPICIOUS_PAYMENT_PATTERNS, ...OFF_PLATFORM_COMM_PATTERNS]) {
      if (pat.re.test(untrustedText)) {
        riskSignals.push({ code: pat.code, severity: pat.severity, evidence: pat.message });
      }
    }
    if (!opportunity?.description || opportunity.description.trim().length < 40) {
      riskSignals.push({
        code: 'very_short_or_missing_requirements',
        severity: 'low',
        evidence: 'Project description is empty or under 40 characters; scope is unclear.',
      });
    }
  }

  const highCount = riskSignals.filter(r => r.severity === 'high').length;
  const medCount = riskSignals.filter(r => r.severity === 'medium').length;
  const evidenceCompleteness = !client || confirmedFacts.length === 0
    ? 'none'
    : (confirmedFacts.length >= 4 ? 'substantial' : 'partial');

  let riskLevel;
  if (highCount > 0) riskLevel = 'high';
  else if (medCount > 0) riskLevel = 'elevated';
  else if (evidenceCompleteness === 'none') riskLevel = 'insufficient_evidence';
  else riskLevel = 'low_based_on_recorded_evidence';

  return {
    client_id: client?.id || null,
    client_name: client?.name || null,
    trust_score_invented: false,
    evidence_completeness: evidenceCompleteness,
    risk_level: riskLevel,
    confirmed_facts: confirmedFacts,
    risk_signals: riskSignals,
    unknown_information: unknownInfo,
  };
}

// ---------------- Opportunity Intelligence ----------------

export function evaluateFreelanceOpportunity(root, opportunityId, {
  candidateOverride = null,
  persist = true,
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  const opp = store.opportunities.find(o => o.id === opportunityId);
  if (!opp) throw new Error(`Opportunity not found: "${opportunityId}".`);
  const client = opp.client_id ? store.clients.find(c => c.id === opp.client_id) || null : null;

  const candidateCtx = candidateOverride || (() => {
    try {
      return loadCandidateMatchContext(root, { home });
    } catch {
      return { profile: { skills: [] }, preferences: {}, brief: {} };
    }
  })();

  const candidateProfile = candidateCtx.profile || candidateCtx;
  const verifiedSkillsMap = getCandidateVerifiedSkills(candidateProfile);
  const extractedSkills = extractOpportunitySkills(opp);

  const matchedSkills = [];
  const missingQualifications = [];
  for (const item of extractedSkills) {
    const match = verifiedSkillsMap.get(item.skill.toLowerCase());
    if (match) {
      matchedSkills.push({ skill: item.skill, required_source: item.source, candidate_evidence: match.evidence });
    } else {
      missingQualifications.push({ skill: item.skill, required_source: item.source });
    }
  }

  const overlapPct = extractedSkills.length > 0
    ? Math.round((matchedSkills.length / extractedSkills.length) * 100)
    : null;

  // Budget feasibility
  const floor = extractCandidateBudgetFloor(candidateCtx);
  const budget = opp.budget || { type: 'unknown', min: null, max: null, currency: null, period: 'unknown' };
  let budgetFeasibility = {
    status: 'unknown_unstated',
    stated_budget: budget,
    owner_floor: floor,
    note: 'Project budget is unstated; confirm budget range before committing scope.',
  };
  if (budget.max !== null || budget.min !== null) {
    const compareVal = budget.max ?? budget.min;
    const isHourly = budget.type === 'hourly' || budget.period === 'hour';
    const applicableFloor = isHourly ? floor.min_hourly_rate : floor.min_project_budget;
    if (applicableFloor === null) {
      budgetFeasibility = {
        status: 'stated_no_owner_floor',
        stated_budget: budget,
        owner_floor: floor,
        note: `Budget stated (${budget.currency || 'USD'} ${budget.min ?? compareVal}-${compareVal}), but no owner ${isHourly ? 'hourly' : 'project'} floor is configured.`,
      };
    } else if (budget.currency && floor.currency && budget.currency !== floor.currency) {
      budgetFeasibility = {
        status: 'currency_mismatch_verify',
        stated_budget: budget,
        owner_floor: floor,
        note: `Budget is in ${budget.currency} while owner floor is in ${floor.currency}; verify exchange rate manually.`,
      };
    } else if (compareVal < applicableFloor) {
      budgetFeasibility = {
        status: 'below_floor',
        stated_budget: budget,
        owner_floor: floor,
        note: `Maximum stated budget (${budget.currency || ''} ${compareVal}) is below owner floor (${floor.currency} ${applicableFloor}).`,
      };
    } else if (budget.min !== null && budget.min < applicableFloor) {
      budgetFeasibility = {
        status: 'borderline',
        stated_budget: budget,
        owner_floor: floor,
        note: `Budget lower bound (${budget.min}) is below floor (${applicableFloor}), though upper bound (${compareVal}) meets floor.`,
      };
    } else {
      budgetFeasibility = {
        status: 'feasible',
        stated_budget: budget,
        owner_floor: floor,
        note: `Stated budget meets owner ${isHourly ? 'hourly' : 'project'} floor.`,
      };
    }
  }

  // Deadline realism & complexity
  const untrustedText = `${opp.title || ''}\n${opp.description || ''}`;
  const complexityMatches = [...new Set((untrustedText.match(COMPLEX_SCOPE_RE) || []).map(s => s.toLowerCase()))];
  const urgentText = /\b(?:asap|today|tonight|within\s+(?:12|24)\s+hours?|urgent\s+delivery)\b/i.test(untrustedText);
  let effectiveDeadlineDays = opp.deadline_days;
  if (effectiveDeadlineDays === null && opp.deadline_at) {
    const diffDays = Math.ceil((Date.parse(opp.deadline_at) - Date.parse(nowIso)) / (24 * 60 * 60 * 1000));
    if (Number.isFinite(diffDays)) effectiveDeadlineDays = diffDays;
  }

  const deadlineFlags = [];
  let deadlineStatus = 'unstated';
  if (effectiveDeadlineDays !== null) {
    if (effectiveDeadlineDays <= 0) {
      deadlineStatus = 'expired_or_past';
      deadlineFlags.push('Deadline appears to be in the past or zero days remaining.');
    } else if ((complexityMatches.length >= 2 && effectiveDeadlineDays <= 5) || (complexityMatches.length >= 1 && effectiveDeadlineDays <= 2)) {
      deadlineStatus = 'unrealistic';
      deadlineFlags.push(`Timeline (${effectiveDeadlineDays}d) is unrealistic for detected scope complexity (${complexityMatches.join(', ')}).`);
    } else if (effectiveDeadlineDays <= 2 && urgentText) {
      deadlineStatus = 'tight_risk';
      deadlineFlags.push(`Very tight deadline (${effectiveDeadlineDays}d) combined with urgent language.`);
    } else {
      deadlineStatus = 'plausible';
    }
  } else if (urgentText && complexityMatches.length >= 1) {
    deadlineStatus = 'unrealistic';
    deadlineFlags.push(`Urgent turnaround requested alongside complex scope (${complexityMatches.join(', ')}) with no explicit timeline.`);
  }

  // Suspicious requirements & prompt injection defense
  const suspiciousRequirements = [];
  for (const pat of [...SUSPICIOUS_REQUIREMENT_PATTERNS, ...SUSPICIOUS_PAYMENT_PATTERNS, ...OFF_PLATFORM_COMM_PATTERNS]) {
    if (pat.re.test(untrustedText)) {
      suspiciousRequirements.push({ code: pat.code, severity: pat.severity, evidence: pat.message });
    }
  }

  // Client risk evaluation
  const clientRisk = evaluateFreelanceClientRisk({ client, opportunity: opp });

  // Uncertainties list
  const uncertainties = [];
  if (verifiedSkillsMap.size === 0) uncertainties.push('No verified candidate skills loaded (context/resume-data.json or context/brief.json missing or empty).');
  if (extractedSkills.length === 0) uncertainties.push('No concrete technical skills were detected in the project brief.');
  if (budgetFeasibility.status === 'unknown_unstated') uncertainties.push('Project budget is not stated.');
  if (deadlineStatus === 'unstated') uncertainties.push('Delivery deadline is not stated.');
  for (const u of clientRisk.unknown_information) uncertainties.push(`Client: ${u}`);

  // Deterministic transparent scoring (0-100)
  let score = 50;
  const reasoning = [];
  if (overlapPct !== null) {
    // Skill fit contributes up to +/- 35 points around neutral 50
    const skillDelta = Math.round(((overlapPct - 50) / 50) * 35);
    score += skillDelta;
    reasoning.push(`Verified skill overlap: ${matchedSkills.length}/${extractedSkills.length} (${overlapPct}%)${matchedSkills.length ? ` [${matchedSkills.map(s => s.skill).join(', ')}]` : ''}.`);
    if (missingQualifications.length > 0) {
      reasoning.push(`Unverified/missing qualifications: ${missingQualifications.map(m => m.skill).join(', ')}.`);
    }
  } else {
    reasoning.push('No explicit required skills detected; skill fit remains unverified (neutral baseline).');
  }

  if (budgetFeasibility.status === 'feasible') {
    score += 10;
    reasoning.push('Budget meets owner floor.');
  } else if (budgetFeasibility.status === 'below_floor') {
    score -= 20;
    reasoning.push('Budget is below owner floor (-20).');
  } else if (budgetFeasibility.status === 'borderline') {
    score -= 5;
    reasoning.push('Budget lower bound is below owner floor (-5).');
  }

  if (deadlineStatus === 'unrealistic' || deadlineStatus === 'expired_or_past') {
    score -= 15;
    reasoning.push(`Deadline risk (${deadlineStatus}): ${deadlineFlags[0]}`);
  } else if (deadlineStatus === 'tight_risk') {
    score -= 8;
    reasoning.push(`Tight deadline risk: ${deadlineFlags[0]}`);
  }

  const highRiskCount = suspiciousRequirements.filter(r => r.severity === 'high').length +
    clientRisk.risk_signals.filter(r => r.severity === 'high' && !suspiciousRequirements.some(s => s.code === r.code)).length;
  if (highRiskCount > 0) {
    score -= Math.min(40, highRiskCount * 20);
    reasoning.push(`High-severity risk signal(s) detected (${highRiskCount}); review carefully before bidding.`);
  }

  score = Math.max(0, Math.min(100, score));
  const recommendation = highRiskCount > 0 || score < 40
    ? 'skip_recommended'
    : (score >= 75 && missingQualifications.length === 0 && budgetFeasibility.status !== 'below_floor'
      ? 'strong_fit'
      : (score >= 55 ? 'moderate_fit' : 'caution_review'));

  const evaluation = {
    opportunity_id: opp.id,
    evaluated_at: nowIso,
    fit_score_0_100: score,
    recommendation,
    skill_match: {
      overlap_pct: overlapPct,
      candidate_verified_skill_count: verifiedSkillsMap.size,
      matched_skills: matchedSkills,
      missing_qualifications: missingQualifications,
    },
    budget_feasibility: budgetFeasibility,
    deadline_assessment: {
      status: deadlineStatus,
      deadline_days: effectiveDeadlineDays,
      complexity_signals: complexityMatches,
      flags: deadlineFlags,
    },
    suspicious_requirements: suspiciousRequirements,
    client_risk: clientRisk,
    uncertainties,
    reasoning,
  };

  if (persist) {
    updateOpportunity(root, opp.id, { intelligence: evaluation }, { home, nowIso });
    if (opp.status === 'discovered') {
      transitionOpportunity(root, opp.id, 'evaluated', {
        source: 'freelance_intelligence',
        notes: `Evaluated: fit=${score}/100 (${recommendation})`,
        home,
        nowIso,
      });
    }
  }

  return evaluation;
}

// ---------------- Proposal Intelligence (Anti-Slop, Grounded, Human-Controlled) ----------------

function sanitizeProposalText(text) {
  let clean = String(text || '').replace(/\u2014/g, ' - ').replace(/\u2013/g, '-');
  for (const cliche of BANNED_AI_CLICHES) {
    const escaped = cliche.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    clean = clean.replace(new RegExp(escaped, 'gi'), '');
  }
  return clean.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function suggestScopePricingAndDelivery(opp, evaluation, { priceOverride = null, daysOverride = null, currencyOverride = null } = {}) {
  const currency = normalizeCurrency(currencyOverride || opp.budget?.currency || evaluation.budget_feasibility?.owner_floor?.currency || 'USD', 'USD');
  const complexityCount = evaluation.deadline_assessment?.complexity_signals?.length || 0;
  const skillCount = (evaluation.skill_match?.matched_skills?.length || 0) + (evaluation.skill_match?.missing_qualifications?.length || 0);

  let suggestedDays = daysOverride !== null && daysOverride !== undefined
    ? Number(daysOverride)
    : (opp.deadline_days && evaluation.deadline_assessment.status === 'plausible'
      ? opp.deadline_days
      : Math.max(3, Math.min(21, 4 + complexityCount * 3 + Math.ceil(skillCount / 2))));
  if (!Number.isInteger(suggestedDays) || suggestedDays < 1) suggestedDays = 5;

  let suggestedPrice = priceOverride !== null && priceOverride !== undefined ? Number(priceOverride) : null;
  let pricingBasis = 'owner_override';
  if (suggestedPrice === null) {
    const bMin = opp.budget?.min ?? null;
    const bMax = opp.budget?.max ?? null;
    const floor = (opp.budget?.type === 'hourly')
      ? evaluation.budget_feasibility?.owner_floor?.min_hourly_rate
      : evaluation.budget_feasibility?.owner_floor?.min_project_budget;

    if (bMin !== null && bMax !== null) {
      suggestedPrice = Math.round((bMin + bMax) / 2);
      if (floor !== null && suggestedPrice < floor && bMax >= floor) suggestedPrice = floor;
      pricingBasis = 'midpoint_of_stated_budget_estimate';
    } else if (bMax !== null) {
      suggestedPrice = bMax;
      pricingBasis = 'stated_budget_cap_estimate';
    } else if (floor !== null) {
      suggestedPrice = floor;
      pricingBasis = 'owner_floor_baseline_estimate';
    } else {
      suggestedPrice = null;
      pricingBasis = 'unstated_requires_owner_quote';
    }
  }

  return {
    is_estimate: true,
    currency,
    pricing_model: opp.budget?.type === 'hourly' ? 'hourly' : (opp.budget?.type === 'retainer' ? 'retainer' : 'fixed'),
    suggested_price: suggestedPrice,
    suggested_delivery_days: suggestedDays,
    basis: pricingBasis,
  };
}

export function generateFreelanceProposalBrief(root, opportunityId, {
  candidateOverride = null,
  price = null,
  days = null,
  currency = null,
  pricingModel = null,
  save = false,
  reviseProposalId = null,
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  const opp = store.opportunities.find(o => o.id === opportunityId);
  if (!opp) throw new Error(`Opportunity not found: "${opportunityId}".`);

  const evaluation = evaluateFreelanceOpportunity(root, opportunityId, {
    candidateOverride,
    persist: false,
    home,
    nowIso,
  });

  const estimate = suggestScopePricingAndDelivery(opp, evaluation, {
    priceOverride: price,
    daysOverride: days,
    currencyOverride: currency,
  });
  const finalModel = pricingModel || estimate.pricing_model;

  const matchedNames = evaluation.skill_match.matched_skills.map(s => s.skill);
  const missingNames = evaluation.skill_match.missing_qualifications.map(s => s.skill);

  // Scope deliverables & explicit exclusions
  const deliverables = [
    `Working implementation addressing "${opp.title}" scoped to confirmed requirements`,
    ...(matchedNames.length > 0 ? [`Clean source code and handoff documentation built with ${matchedNames.slice(0, 4).join(', ')}`] : ['Clean source code and concise handoff documentation']),
    'Verification walkthrough confirming agreed acceptance criteria before final sign-off',
  ];

  const exclusions = [
    'Features or integrations not listed in the agreed scope document (quoted separately as a change order)',
    'Third-party hosting, paid API subscriptions, domain fees, or external vendor licenses',
    'Unlimited post-delivery revisions beyond the agreed revision rounds',
  ];

  // Targeted clarification questions derived directly from uncertainties & gaps
  const clarificationQuestions = [];
  if (evaluation.budget_feasibility.status === 'unknown_unstated') {
    clarificationQuestions.push('What target budget range or milestone structure do you have in mind for this project?');
  }
  if (evaluation.deadline_assessment.status === 'unstated' || evaluation.deadline_assessment.status === 'unrealistic') {
    clarificationQuestions.push('What is your hard launch date, and which deliverables are must-have for phase 1 versus optional for phase 2?');
  }
  if (missingNames.length > 0) {
    clarificationQuestions.push(`Is ${missingNames.slice(0, 2).join(' / ')} strictly required for this milestone, or is an equivalent stack acceptable?`);
  }
  if (!opp.description || opp.description.length < 80) {
    clarificationQuestions.push('Could you share the exact acceptance criteria, existing repo/design assets, and target environment?');
  }
  if (clarificationQuestions.length === 0) {
    clarificationQuestions.push('Do you have existing wireframes, API specs, or staging credentials ready for kickoff?');
  }

  // Grounded negotiation suggestions (advisory only, never auto-committed)
  const negotiationSuggestions = [];
  if (estimate.suggested_price !== null && estimate.suggested_price >= 500) {
    negotiationSuggestions.push('Propose 2-3 funded on-platform milestones (e.g. 30% kickoff/spec, 40% core build, 30% final delivery) rather than a single end-loaded payout.');
  }
  if (evaluation.budget_feasibility.status === 'below_floor' || evaluation.budget_feasibility.status === 'borderline') {
    negotiationSuggestions.push('Anchor on a reduced MVP phase-1 scope that fits the client budget, or hold your floor rate with explicit deliverable justification.');
  }
  if (evaluation.deadline_assessment.status === 'unrealistic' || evaluation.deadline_assessment.status === 'tight_risk') {
    negotiationSuggestions.push('Offer a phased delivery schedule (core milestone first) instead of agreeing to an unverified rush deadline.');
  }
  if (evaluation.client_risk.risk_level === 'high' || evaluation.client_risk.risk_level === 'elevated') {
    negotiationSuggestions.push('Keep all messaging and milestone funding strictly on-platform until scope and payment verification are confirmed.');
  }
  negotiationSuggestions.push('Set an explicit revision cap (for example, 2 in-scope revision rounds) before kickoff.');

  // Concise, value-first, IP-safe draft text (strictly grounded in verified skills, zero clichés)
  const skillSentence = matchedNames.length > 0
    ? `I have verified hands-on experience with ${matchedNames.slice(0, 5).join(', ')} and can deliver this scope cleanly without unnecessary overhead.`
    : 'I can review your exact technical requirements and confirm fit before kickoff.';
  const timelineSentence = estimate.suggested_price !== null
    ? `Estimated scope quote: ${estimate.currency} ${estimate.suggested_price} (${finalModel}) with an estimated ${estimate.suggested_delivery_days}-day turnaround once requirements are finalized.`
    : `Estimated turnaround: ${estimate.suggested_delivery_days} days once scope and budget are confirmed.`;

  const rawDraft = [
    `Hi - regarding "${opp.title}", I reviewed your brief and mapped a focused delivery plan.`,
    skillSentence,
    `Planned deliverables: ${deliverables[0]}; ${deliverables[2]}.`,
    timelineSentence,
    `Before we lock scope, quick clarification: ${clarificationQuestions[0]}`,
  ].join('\n\n');

  const draftText = sanitizeProposalText(rawDraft);

  // Verify zero banned AI clichés survived
  const clicheHits = BANNED_AI_CLICHES.filter(c => draftText.toLowerCase().includes(c.toLowerCase()));
  if (clicheHits.length > 0) {
    throw new Error(`Proposal hygiene gate failed: detected banned cliché(s): ${clicheHits.join(', ')}`);
  }

  let savedProposal = null;
  if (save) {
    if (reviseProposalId) {
      const rev = reviseProposal(root, reviseProposalId, {
        text: draftText,
        offered_price: estimate.suggested_price,
        pricing_model: finalModel,
        currency: estimate.currency,
        expected_delivery_days: estimate.suggested_delivery_days,
        deliverables,
        exclusions,
        clarification_questions: clarificationQuestions,
        negotiation_notes: negotiationSuggestions,
        notes: 'Generated via Proposal Intelligence (requires explicit human approval)',
      }, { home, nowIso });
      savedProposal = rev.proposal;
    } else {
      savedProposal = createProposal(root, {
        opportunity_id: opp.id,
        text: draftText,
        offered_price: estimate.suggested_price,
        pricing_model: finalModel,
        currency: estimate.currency,
        expected_delivery_days: estimate.suggested_delivery_days,
        deliverables,
        exclusions,
        clarification_questions: clarificationQuestions,
        negotiation_notes: negotiationSuggestions,
        notes: 'Generated via Proposal Intelligence (requires explicit human approval)',
        source: 'freelance_intelligence',
      }, { home, nowIso });
    }
  }

  return {
    opportunity_id: opp.id,
    opportunity_title: opp.title,
    platform: opp.platform,
    fit_score_0_100: evaluation.fit_score_0_100,
    recommendation: evaluation.recommendation,
    client_risk_level: evaluation.client_risk.risk_level,
    estimate,
    draft_text: draftText,
    deliverables,
    exclusions,
    clarification_questions: clarificationQuestions,
    negotiation_suggestions: negotiationSuggestions,
    unverified_gaps_not_claimed: missingNames,
    human_control: {
      auto_submit: false,
      auto_commit_negotiation: false,
      explicit_approval_required: true,
      corrections_invalidate_approval: true,
    },
    saved_proposal_id: savedProposal?.id || null,
    saved_proposal_version: savedProposal?.current_version || null,
    next_action: savedProposal
      ? `Review and explicitly approve before any submission: veycraft freelance proposal review ${savedProposal.id}`
      : `Re-run with --save to store as a draft proposal, then review and explicitly approve.`,
  };
}
