// Auto-modularized from bin/career-intelligence.mjs (zero-dependency, strictly acyclic).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isObj, refuseSymlink, writeAtomic } from '../fs-safety.mjs';
import { CANONICAL_STATUSES, MIN_SAMPLE_SIZE, SUBMITTED_STATUS_SET, VERIFIED_RECEIPT_RE, classifyApplicationOwnership, classifyCvRegistryEntryOwnership, computeApplicationId, isNonEmptyString, isOwnerApplicationRecord, isUsableJobId, normalizeStatus, validateCareerInsights, validateCvVersionsRegistry } from './ledger-core.mjs';

// ---------------- Stage 2 (T4): Deterministic Career Analytics & Insights ----------------

const PERIOD_WEEK_RE = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/;
const PERIOD_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
export const DAY_MS = 86400000;

export function formatIsoWeekUtc(dateObj) {
  const d = new Date(Date.UTC(dateObj.getUTCFullYear(), dateObj.getUTCMonth(), dateObj.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / DAY_MS) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function parsePeriodSpec(period = 'all') {
  const raw = String(period ?? 'all').trim();
  if (!raw || raw.toLowerCase() === 'all') {
    return { type: 'all', period: 'all' };
  }
  if (PERIOD_WEEK_RE.test(raw)) {
    return { type: 'weekly', period: raw };
  }
  if (PERIOD_MONTH_RE.test(raw)) {
    return { type: 'monthly', period: raw };
  }
  throw new Error(`Invalid --period "${raw}". Expected "all", ISO week "YYYY-Www" (e.g., 2026-W46), or month "YYYY-MM" (e.g., 2026-11).`);
}

function recordMatchesPeriod(isoOrDateStr, periodSpec) {
  if (periodSpec.type === 'all') return true;
  if (typeof isoOrDateStr !== 'string' || !isoOrDateStr.trim()) return false;
  const ts = Date.parse(isoOrDateStr);
  if (Number.isNaN(ts)) return false;
  const d = new Date(ts);
  if (periodSpec.type === 'monthly') {
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    return ym === periodSpec.period;
  }
  if (periodSpec.type === 'weekly') {
    return formatIsoWeekUtc(d) === periodSpec.period;
  }
  return false;
}

function round1(num) {
  return Math.round(num * 10) / 10;
}

export function computeSafeRate(numerator, denominator, minN = MIN_SAMPLE_SIZE) {
  const sufficient = denominator >= minN;
  return {
    numerator,
    denominator,
    rate_pct: sufficient ? round1((numerator / denominator) * 100) : null,
    sample_sufficient: sufficient,
    reason: sufficient ? null : `insufficient_sample (n=${denominator} < ${minN})`,
  };
}

function computeQuantileSorted(sortedNums, q) {
  if (!sortedNums.length) return null;
  if (sortedNums.length === 1) return round1(sortedNums[0]);
  const pos = (sortedNums.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const val = sortedNums[base + 1] !== undefined
    ? sortedNums[base] + rest * (sortedNums[base + 1] - sortedNums[base])
    : sortedNums[base];
  return round1(val);
}

const EMPLOYER_RESPONSE_STATUS_SET = new Set(['interview', 'assessment', 'offer', 'rejected']);

function resolveEarliestResponseTs(rec, appliedTs) {
  const candidates = [];
  if (Array.isArray(rec.stage_history)) {
    for (const ev of rec.stage_history) {
      if (!isObj(ev)) continue;
      const evStatus = normalizeStatus(ev.to_status);
      if (!evStatus.valid || !EMPLOYER_RESPONSE_STATUS_SET.has(evStatus.canonical)) continue;
      const ts = Date.parse(ev.at);
      if (!Number.isNaN(ts)) candidates.push(ts);
    }
  }
  if (Array.isArray(rec.interviews)) {
    for (const iv of rec.interviews) {
      if (!isObj(iv) || !iv.scheduled_at) continue;
      const ts = Date.parse(iv.scheduled_at);
      if (!Number.isNaN(ts)) candidates.push(ts);
    }
  }
  if (Array.isArray(rec.assessments)) {
    for (const asmt of rec.assessments) {
      if (!isObj(asmt) || !asmt.received_at) continue;
      const ts = Date.parse(asmt.received_at);
      if (!Number.isNaN(ts)) candidates.push(ts);
    }
  }
  // Fallback: updated_at on employer-originated post-apply outcome (never withdrawn) when no stage/interview/assessment timestamp exists
  const canonicalSt = rec.canonical_status || normalizeStatus(rec.status).canonical;
  if (candidates.length === 0 && EMPLOYER_RESPONSE_STATUS_SET.has(canonicalSt) && rec.updated_at) {
    const ts = Date.parse(rec.updated_at);
    if (!Number.isNaN(ts)) candidates.push(ts);
  }
  if (candidates.length === 0) return { ts: null, negativeIgnored: false };
  const valid = candidates.filter(t => t >= appliedTs).sort((a, b) => a - b);
  if (valid.length === 0) return { ts: null, negativeIgnored: true };
  return { ts: valid[0], negativeIgnored: valid.length < candidates.length };
}

function classifySourceChannel(rec) {
  if (isNonEmptyString(rec.source_channel)) return rec.source_channel.trim().toLowerCase();
  const p = String(rec.platform || '').trim().toLowerCase();
  if (['greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters', 'breezyhr', 'taleo', 'workable'].includes(p)) {
    return 'direct_ats';
  }
  if (['toptal', 'braintrust', 'lemon', 'gunio', 'contra', 'arc', 'turing'].includes(p)) {
    return 'b2b_network';
  }
  if (p) return 'job_board';
  return 'other';
}

export function computeCareerAnalytics(records, cvVersionsRegistry = null, { nowIso = new Date().toISOString(), period = 'all', minSampleSize = MIN_SAMPLE_SIZE } = {}) {
  if (!Array.isArray(records)) {
    throw new Error('computeCareerAnalytics requires an array of application records.');
  }
  const nowTs = Date.parse(nowIso);
  if (Number.isNaN(nowTs)) {
    throw new Error(`Invalid nowIso timestamp: "${nowIso}".`);
  }
  const periodSpec = parsePeriodSpec(period);

  // Build owner-only CV version metadata lookup (strictly validating registry and excluding third-party CVs + third-party ancestry)
  const cvMetaMap = new Map();
  let thirdPartyCvExcluded = 0;
  if (cvVersionsRegistry !== null && cvVersionsRegistry !== undefined) {
    const regCheck = validateCvVersionsRegistry(cvVersionsRegistry);
    if (!regCheck.valid) {
      throw new Error(`Invalid CV versions registry in computeCareerAnalytics: ${regCheck.errors.join('; ')}`);
    }
    const byId = new Map();
    for (const v of cvVersionsRegistry.versions) {
      if (isObj(v) && isNonEmptyString(v.cv_version_id)) {
        byId.set(v.cv_version_id.trim(), v);
      }
    }
    for (const v of cvVersionsRegistry.versions) {
      if (!isObj(v) || !isNonEmptyString(v.cv_version_id)) continue;
      if (!classifyCvRegistryEntryOwnership(v, byId).isOwner) {
        thirdPartyCvExcluded++;
        continue;
      }
      cvMetaMap.set(v.cv_version_id.trim(), {
        cv_version_id: v.cv_version_id.trim(),
        label: v.label || v.cv_version_id.trim(),
        kind: v.kind || 'unknown',
      });
    }
  }

  const dataQualityWarnings = [];
  let thirdPartyAppsExcluded = 0;
  const scoped = [];

  for (let i = 0; i < records.length; i++) {
    const raw = records[i];
    if (!isObj(raw)) {
      dataQualityWarnings.push(`records[${i}]: skipped non-object entry.`);
      continue;
    }
    const own = classifyApplicationOwnership(raw, cvVersionsRegistry);
    if (!own.isOwner) {
      if (own.isThirdPartyOrAmbiguous) {
        thirdPartyAppsExcluded++;
        if (own.reason !== 'third_party_provenance_flag') {
          dataQualityWarnings.push(`records[${i}]: excluded non-owner or unverified CV attribution record (${own.reason}).`);
        }
      }
      continue;
    }
    const st = normalizeStatus(raw.status);
    if (!st.valid) {
      dataQualityWarnings.push(`records[${i}] (${raw.job_id || 'no-id'}): skipped unrecognized status "${raw.status}".`);
      continue;
    }
    const effectiveDate = raw.applied_at || raw.date || raw.discovered_at || raw.updated_at || null;
    if (!recordMatchesPeriod(effectiveDate, periodSpec)) continue;

    scoped.push({
      ...raw,
      canonical_status: st.canonical,
      effective_date: effectiveDate,
    });
  }

  let preparedOnlyCount = 0;
  let excludedNonSubmittedCount = 0;
  const submitted = [];
  const allMatchScores = [];
  const skillFreq = new Map();
  const gapFreq = new Map();
  const activityDaily = new Map();
  const activityWeekly = new Map();
  const activityMonthly = new Map();

  const bumpActivity = (map, key, field) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, { period: key, scanned: 0, prepared: 0, submitted: 0, callbacks: 0 });
    map.get(key)[field]++;
  };

  const parseValidMatchScore = rec => {
    const rawScore = rec.match_score !== null && rec.match_score !== undefined ? rec.match_score : rec.score;
    if (rawScore === null || rawScore === undefined || rawScore === '') return null;
    const sc = Number(rawScore);
    if (!Number.isFinite(sc) || sc <= 0 || sc > 10) {
      dataQualityWarnings.push(`${rec.job_id || 'unknown'}: ignored out-of-range or invalid match_score (${JSON.stringify(rawScore)}).`);
      return null;
    }
    return sc;
  };

  for (const r of scoped) {
    const validScore = parseValidMatchScore(r);
    if (validScore !== null) {
      allMatchScores.push(validScore);
    }
    if (Array.isArray(r.matched_skills)) {
      for (const s of r.matched_skills) {
        if (isNonEmptyString(s)) skillFreq.set(s.trim(), (skillFreq.get(s.trim()) || 0) + 1);
      }
    }
    if (Array.isArray(r.missing_skills)) {
      for (const s of r.missing_skills) {
        if (isNonEmptyString(s)) {
          const k = s.trim();
          skillFreq.set(k, (skillFreq.get(k) || 0) + 1);
          gapFreq.set(k, (gapFreq.get(k) || 0) + 1);
        }
      }
    }

    const effTs = r.effective_date ? Date.parse(r.effective_date) : Number.NaN;
    let dayKey = null;
    let weekKey = null;
    let monthKey = null;
    if (!Number.isNaN(effTs)) {
      const d = new Date(effTs);
      dayKey = d.toISOString().slice(0, 10);
      weekKey = formatIsoWeekUtc(d);
      monthKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      bumpActivity(activityDaily, dayKey, 'scanned');
      bumpActivity(activityWeekly, weekKey, 'scanned');
      bumpActivity(activityMonthly, monthKey, 'scanned');
    }

    const isSubmitted = SUBMITTED_STATUS_SET.has(r.canonical_status) && r.submission_uncertain !== true;
    if (!isSubmitted) {
      excludedNonSubmittedCount++;
      if (r.canonical_status === 'prepared') {
        preparedOnlyCount++;
        bumpActivity(activityDaily, dayKey, 'prepared');
        bumpActivity(activityWeekly, weekKey, 'prepared');
        bumpActivity(activityMonthly, monthKey, 'prepared');
      }
      continue;
    }

    submitted.push({ ...r, _dayKey: dayKey, _weekKey: weekKey, _monthKey: monthKey });
    bumpActivity(activityDaily, dayKey, 'submitted');
    bumpActivity(activityWeekly, weekKey, 'submitted');
    bumpActivity(activityMonthly, monthKey, 'submitted');
  }

  let everInterviewedCount = 0;
  let everAssessedCount = 0;
  let offerCount = 0;
  let rejectedCount = 0;
  let withdrawnCount = 0;
  let pendingActiveCount = 0;
  let silent14dCount = 0;
  let positiveCallbacksCount = 0;

  const agingBuckets = {
    fresh_0_6d: 0,
    followup_window_7_13d: 0,
    silent_14_29d: 0,
    stale_30d_plus: 0,
    unknown_applied_date: 0,
  };
  const overdueFollowUps = [];
  const responseDeltasDays = [];
  let invalidTimestampsIgnored = 0;

  const cvGroups = new Map();
  const tailoredCohort = { submitted: 0, callbacks: 0, interviews: 0, assessments: 0, offers: 0 };
  const genericCohort = { submitted: 0, callbacks: 0, interviews: 0, assessments: 0, offers: 0 };
  let unknownTailoringCount = 0;

  const platformGroups = new Map();
  const channelGroups = new Map();

  const ensureGroup = (map, key, extra = {}) => {
    if (!map.has(key)) {
      map.set(key, {
        ...extra,
        submitted: 0,
        callbacks: 0,
        interviews: 0,
        assessments: 0,
        offers: 0,
        scores: [],
        response_days: [],
      });
    }
    return map.get(key);
  };

  for (const r of submitted) {
    const historyStatuses = new Set(
      Array.isArray(r.stage_history) ? r.stage_history.map(ev => ev?.to_status).filter(Boolean) : [],
    );
    const everInterviewed = r.canonical_status === 'interview' || (Array.isArray(r.interviews) && r.interviews.length > 0) || historyStatuses.has('interview');
    const everAssessed = r.canonical_status === 'assessment' || (Array.isArray(r.assessments) && r.assessments.length > 0) || historyStatuses.has('assessment');
    const hasOffer = r.canonical_status === 'offer' || historyStatuses.has('offer');
    const isCallback = everInterviewed || everAssessed || hasOffer;

    if (everInterviewed) everInterviewedCount++;
    if (everAssessed) everAssessedCount++;
    if (hasOffer) offerCount++;
    if (isCallback) {
      positiveCallbacksCount++;
      bumpActivity(activityDaily, r._dayKey, 'callbacks');
      bumpActivity(activityWeekly, r._weekKey, 'callbacks');
      bumpActivity(activityMonthly, r._monthKey, 'callbacks');
    }

    // Never classify silent 'applied' rows as 'rejected'
    if (r.canonical_status === 'rejected') rejectedCount++;
    else if (r.canonical_status === 'withdrawn') withdrawnCount++;

    const appliedDateStr = r.applied_at || r.date || null;
    const appliedTs = appliedDateStr ? Date.parse(appliedDateStr) : Number.NaN;
    let ageDays = null;
    if (!Number.isNaN(appliedTs)) {
      ageDays = Math.floor((nowTs - appliedTs) / DAY_MS);
    }

    if (r.canonical_status === 'applied') {
      if (ageDays === null || ageDays < 0) {
        agingBuckets.unknown_applied_date++;
        pendingActiveCount++;
        if (ageDays === null) {
          dataQualityWarnings.push(`${r.job_id || 'unknown'}: applied status missing valid applied_at/date.`);
        }
      } else if (ageDays < 7) {
        agingBuckets.fresh_0_6d++;
        pendingActiveCount++;
      } else if (ageDays < 14) {
        agingBuckets.followup_window_7_13d++;
        pendingActiveCount++;
      } else if (ageDays < 30) {
        agingBuckets.silent_14_29d++;
        silent14dCount++;
      } else {
        agingBuckets.stale_30d_plus++;
        silent14dCount++;
      }

      const notesStr = typeof r.notes === 'string' ? r.notes : '';
      const alreadyFollowedUp = Boolean(r.follow_up?.last_followed_up_at) || /followup_sent:/i.test(notesStr);
      if (ageDays !== null && ageDays >= 7 && !alreadyFollowedUp) {
        overdueFollowUps.push({
          job_id: r.job_id || null,
          application_id: r.application_id || (isUsableJobId(r.job_id) ? computeApplicationId(r.job_id) : null),
          company: r.company || null,
          title: r.title || r.role || null,
          platform: r.platform || null,
          applied_at: appliedDateStr,
          days_since_applied: ageDays,
        });
      }
    }

    // Response time delta (only when both applied_at and a post-apply timestamp exist)
    let responseDelta = null;
    if (!Number.isNaN(appliedTs)) {
      const resp = resolveEarliestResponseTs(r, appliedTs);
      if (resp.negativeIgnored) invalidTimestampsIgnored++;
      if (resp.ts !== null) {
        responseDelta = (resp.ts - appliedTs) / DAY_MS;
        responseDeltasDays.push(responseDelta);
      }
    }

    // CV version attribution (never fabricate missing cv_version_id)
    const cvId = isNonEmptyString(r.cv_version_id) ? r.cv_version_id.trim() : 'unattributed_legacy';
    const cvMeta = cvMetaMap.get(cvId);
    const cvBucket = ensureGroup(cvGroups, cvId, {
      cv_version_id: cvId,
      label: cvMeta ? cvMeta.label : (cvId === 'unattributed_legacy' ? 'Unattributed (Legacy / No CV Version Logged)' : cvId),
      kind: cvMeta ? cvMeta.kind : (typeof r.cv_tailoring?.is_tailored === 'boolean' ? (r.cv_tailoring.is_tailored ? 'tailored' : 'generic') : 'unknown'),
    });
    cvBucket.submitted++;
    if (isCallback) cvBucket.callbacks++;
    if (everInterviewed) cvBucket.interviews++;
    if (everAssessed) cvBucket.assessments++;
    if (hasOffer) cvBucket.offers++;

    if (typeof r.cv_tailoring?.is_tailored === 'boolean') {
      const targetCohort = r.cv_tailoring.is_tailored ? tailoredCohort : genericCohort;
      targetCohort.submitted++;
      if (isCallback) targetCohort.callbacks++;
      if (everInterviewed) targetCohort.interviews++;
      if (everAssessed) targetCohort.assessments++;
      if (hasOffer) targetCohort.offers++;
    } else if (cvMeta && (cvMeta.kind === 'tailored' || cvMeta.kind === 'generic')) {
      const targetCohort = cvMeta.kind === 'tailored' ? tailoredCohort : genericCohort;
      targetCohort.submitted++;
      if (isCallback) targetCohort.callbacks++;
      if (everInterviewed) targetCohort.interviews++;
      if (everAssessed) targetCohort.assessments++;
      if (hasOffer) targetCohort.offers++;
    } else {
      unknownTailoringCount++;
    }

    // Platform & Source Channel groups
    const platKey = isNonEmptyString(r.platform) ? r.platform.trim().toLowerCase() : 'other';
    const chanKey = classifySourceChannel(r);
    const rawScore = r.match_score !== null && r.match_score !== undefined ? r.match_score : r.score;
    const sc = Number(rawScore);
    const validScore = rawScore !== null && rawScore !== undefined && rawScore !== '' && Number.isFinite(sc) && sc > 0 && sc <= 10 ? sc : null;

    for (const [grpMap, grpKey, idField] of [
      [platformGroups, platKey, 'platform'],
      [channelGroups, chanKey, 'source_channel'],
    ]) {
      const g = ensureGroup(grpMap, grpKey, { [idField]: grpKey });
      g.submitted++;
      if (isCallback) g.callbacks++;
      if (everInterviewed) g.interviews++;
      if (everAssessed) g.assessments++;
      if (hasOffer) g.offers++;
      if (validScore !== null) g.scores.push(validScore);
      if (responseDelta !== null) g.response_days.push(responseDelta);
    }
  }

  overdueFollowUps.sort((a, b) => (b.days_since_applied - a.days_since_applied) || String(a.job_id || '').localeCompare(String(b.job_id || '')));
  const sortedResponseDeltas = [...responseDeltasDays].sort((a, b) => a - b);

  const submittedCount = submitted.length;
  // B1: Exclude BOTH pendingActiveCount (<14d) AND silent14dCount (>=14d) so silence is never treated as decided/rejected
  const decidedCount = Math.max(0, submittedCount - pendingActiveCount - silent14dCount);
  const avgMatchScore = allMatchScores.length > 0
    ? round1(allMatchScores.reduce((a, b) => a + b, 0) / allMatchScores.length)
    : null;

  const formatCvBucket = g => ({
    cv_version_id: g.cv_version_id,
    label: g.label,
    kind: g.kind,
    submitted: g.submitted,
    callbacks: g.callbacks,
    interviews: g.interviews,
    assessments: g.assessments,
    offers: g.offers,
    callback_rate: computeSafeRate(g.callbacks, g.submitted, minSampleSize),
    interview_rate: computeSafeRate(g.interviews, g.submitted, minSampleSize),
    assessment_rate: computeSafeRate(g.assessments, g.submitted, minSampleSize),
    offer_rate: computeSafeRate(g.offers, g.submitted, minSampleSize),
  });

  const formatSourceBucket = (g, idField) => {
    const sortedDays = [...g.response_days].sort((a, b) => a - b);
    const rtSufficient = sortedDays.length >= minSampleSize;
    return {
      [idField]: g[idField],
      submitted: g.submitted,
      callbacks: g.callbacks,
      interviews: g.interviews,
      assessments: g.assessments,
      offers: g.offers,
      callback_rate: computeSafeRate(g.callbacks, g.submitted, minSampleSize),
      interview_rate: computeSafeRate(g.interviews, g.submitted, minSampleSize),
      offer_rate: computeSafeRate(g.offers, g.submitted, minSampleSize),
      avg_match_score: g.scores.length > 0 ? round1(g.scores.reduce((a, b) => a + b, 0) / g.scores.length) : null,
      median_response_days: rtSufficient ? computeQuantileSorted(sortedDays, 0.5) : null,
      response_time_sample_n: sortedDays.length,
      response_time_sample_sufficient: rtSufficient,
    };
  };

  const formatCohortSummary = c => ({
    submitted: c.submitted,
    callbacks: c.callbacks,
    interviews: c.interviews,
    assessments: c.assessments,
    offers: c.offers,
    callback_rate: computeSafeRate(c.callbacks, c.submitted, minSampleSize),
    interview_rate: computeSafeRate(c.interviews, c.submitted, minSampleSize),
    offer_rate: computeSafeRate(c.offers, c.submitted, minSampleSize),
  });

  const topSkills = [...skillFreq.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([skill, count]) => ({ skill, count }));
  const skillGaps = [...gapFreq.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([skill, count]) => ({ skill, count }));

  const sortActivity = map => [...map.values()].sort((a, b) => a.period.localeCompare(b.period));

  return {
    period_type: periodSpec.type,
    period: periodSpec.period,
    computed_at: nowIso,
    min_sample_size: minSampleSize,
    sample_sufficiency: {
      submitted_n: submittedCount,
      decided_n: decidedCount,
      min_threshold: minSampleSize,
      sufficient: submittedCount >= minSampleSize,
    },
    funnel: {
      total_tracked: scoped.length,
      prepared_only_count: preparedOnlyCount,
      excluded_non_submitted_count: excludedNonSubmittedCount,
      submitted_count: submittedCount,
      decided_count: decidedCount,
      pending_active_count: pendingActiveCount,
      silent_14d_count: silent14dCount,
      ever_interviewed_count: everInterviewedCount,
      ever_assessed_count: everAssessedCount,
      offer_count: offerCount,
      rejected_count: rejectedCount,
      withdrawn_count: withdrawnCount,
      positive_callbacks_count: positiveCallbacksCount,
      avg_match_score: avgMatchScore,
      rates: {
        callback_rate: computeSafeRate(positiveCallbacksCount, submittedCount, minSampleSize),
        decided_callback_rate: computeSafeRate(positiveCallbacksCount, decidedCount, minSampleSize),
        interview_rate: computeSafeRate(everInterviewedCount, submittedCount, minSampleSize),
        assessment_rate: computeSafeRate(everAssessedCount, submittedCount, minSampleSize),
        offer_rate: computeSafeRate(offerCount, submittedCount, minSampleSize),
        interview_to_offer_rate: computeSafeRate(offerCount, everInterviewedCount, minSampleSize),
      },
    },
    cv_performance: {
      by_cv_version: [...cvGroups.values()]
        .sort((a, b) => (b.submitted - a.submitted) || a.cv_version_id.localeCompare(b.cv_version_id))
        .map(formatCvBucket),
      tailored_vs_generic: {
        tailored: formatCohortSummary(tailoredCohort),
        generic: formatCohortSummary(genericCohort),
        unknown_count: unknownTailoringCount,
        comparable: tailoredCohort.submitted >= minSampleSize && genericCohort.submitted >= minSampleSize,
      },
      third_party_cv_excluded: thirdPartyCvExcluded,
    },
    source_performance: {
      causal_humility_note: 'Observational platform/channel differences reflect sample history only and do not establish ATS bias or causation.',
      by_platform: [...platformGroups.values()]
        .sort((a, b) => (b.submitted - a.submitted) || a.platform.localeCompare(b.platform))
        .map(g => formatSourceBucket(g, 'platform')),
      by_channel: [...channelGroups.values()]
        .sort((a, b) => (b.submitted - a.submitted) || a.source_channel.localeCompare(b.source_channel))
        .map(g => formatSourceBucket(g, 'source_channel')),
    },
    timing: {
      response_time: {
        sample_n: sortedResponseDeltas.length,
        sample_sufficient: sortedResponseDeltas.length >= minSampleSize,
        median_days: sortedResponseDeltas.length >= minSampleSize ? computeQuantileSorted(sortedResponseDeltas, 0.5) : null,
        p75_days: sortedResponseDeltas.length >= minSampleSize ? computeQuantileSorted(sortedResponseDeltas, 0.75) : null,
        invalid_timestamps_ignored: invalidTimestampsIgnored,
      },
      aging_buckets: agingBuckets,
      overdue_follow_ups: overdueFollowUps,
      activity: {
        daily: sortActivity(activityDaily),
        weekly: sortActivity(activityWeekly),
        monthly: sortActivity(activityMonthly),
      },
    },
    skills_summary: {
      top_skills: topSkills,
      skill_gaps: skillGaps,
    },
    isolation: {
      third_party_applications_excluded: thirdPartyAppsExcluded,
      third_party_cv_excluded: thirdPartyCvExcluded,
    },
    data_quality_warnings: dataQualityWarnings,
  };
}

export function buildCareerInsightArtifact(analytics) {
  const scanned = analytics.funnel.total_tracked;
  const applied = analytics.funnel.submitted_count;
  const matchRate = scanned > 0 ? Math.round((applied / scanned) * 10000) / 10000 : null;
  const artifact = {
    schema_version: '2.0',
    type: analytics.period_type,
    period: analytics.period,
    generated_at: analytics.computed_at,
    scanned,
    prepared: analytics.funnel.prepared_only_count,
    applied,
    match_rate: matchRate,
    avg_match_score: analytics.funnel.avg_match_score,
    top_skills: analytics.skills_summary.top_skills,
    skill_gaps: analytics.skills_summary.skill_gaps,
    recommendations: [],
    notion_synced: false,
    intelligence: {
      deterministic_facts: {
        funnel: analytics.funnel,
        cv_performance: analytics.cv_performance,
        source_performance: analytics.source_performance,
        timing: analytics.timing,
      },
      sample_sufficiency: analytics.sample_sufficiency,
      ai_interpretations: [],
      hypotheses: [],
      recommended_actions: [],
    },
  };
  const check = validateCareerInsights(artifact);
  if (!check.valid) {
    throw new Error(`Generated career insight artifact failed schema validation: ${check.errors.join('; ')}`);
  }
  return artifact;
}

function loadLocalLedgerAndCvVersions(root, home) {
  const logPath = path.join(root, 'logs', 'applications-log.json');
  const cvPath = path.join(root, 'logs', 'cv-versions.json');

  let records = [];
  if (fs.existsSync(logPath)) {
    refuseSymlink(logPath, root, home);
    const parsed = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    if (Array.isArray(parsed)) records = parsed;
    else if (isObj(parsed) && Array.isArray(parsed.applications)) records = parsed.applications;
    else throw new Error(`Unsupported JSON root in ${logPath}; expected an array of applications.`);
  }

  let cvRegistry = null;
  if (fs.existsSync(cvPath)) {
    refuseSymlink(cvPath, root, home);
    cvRegistry = JSON.parse(fs.readFileSync(cvPath, 'utf8'));
    const check = validateCvVersionsRegistry(cvRegistry);
    if (!check.valid) {
      throw new Error(`Invalid logs/cv-versions.json: ${check.errors.join('; ')}`);
    }
  }
  return { records, cvRegistry };
}

export function runCareerAnalyticsForWorkspace(root, { home = os.homedir(), period = 'all', write = false, nowIso = new Date().toISOString() } = {}) {
  const { records, cvRegistry } = loadLocalLedgerAndCvVersions(root, home);
  const analytics = computeCareerAnalytics(records, cvRegistry, { nowIso, period });
  const artifact = buildCareerInsightArtifact(analytics);

  let writtenPath = null;
  if (write) {
    const filename = artifact.type === 'all' ? 'all-time.json' : `${artifact.type}-${artifact.period}.json`;
    const outPath = path.join(root, 'logs', 'insights', filename);
    writeAtomic(outPath, JSON.stringify(artifact, null, 2) + '\n', { mode: 0o600, boundary: root, home });
    writtenPath = outPath;
  }

  return { analytics, artifact, written_path: writtenPath };
}

export function loadCareerSyncInputs(root, { home = os.homedir() } = {}) {
  const { records: applications, cvRegistry } = loadLocalLedgerAndCvVersions(root, home);

  const dailyRuns = [];
  const runsDir = path.join(root, 'logs', 'runs');
  if (fs.existsSync(runsDir)) {
    refuseSymlink(runsDir, root, home);
    const entries = fs.readdirSync(runsDir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    for (const name of entries) {
      const fullPath = path.join(runsDir, name);
      refuseSymlink(fullPath, root, home);
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      } catch (err) {
        throw new Error(`Invalid JSON in daily run file "${fullPath}": ${err.message}`);
      }
      dailyRuns.push(parsed);
    }
  }

  const insights = [];
  const insightsDir = path.join(root, 'logs', 'insights');
  if (fs.existsSync(insightsDir)) {
    refuseSymlink(insightsDir, root, home);
    const entries = fs.readdirSync(insightsDir).filter(f => f.endsWith('.json')).sort();
    for (const name of entries) {
      const fullPath = path.join(insightsDir, name);
      refuseSymlink(fullPath, root, home);
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      } catch {
        continue;
      }
      if (isObj(parsed) && typeof parsed.type === 'string' && typeof parsed.period === 'string' && typeof parsed.generated_at === 'string') {
        insights.push(parsed);
      }
    }
  }

  return {
    applications,
    cvRegistry,
    dailyRuns,
    insights,
  };
}

export function summarizeCareerWorkspace(root, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const { records, cvRegistry } = loadLocalLedgerAndCvVersions(root, home);
  const analytics = computeCareerAnalytics(records, cvRegistry, { nowIso, period: 'all' });

  // Stage 3 Decision A: Read logs/sync-state.json first as authoritative sync state;
  // fall back to legacy notion_sync / notion_synced fields only when absent from sync-state.json.
  let syncStateRecords = null;
  const syncStatePath = path.join(root, 'logs', 'sync-state.json');
  if (fs.existsSync(syncStatePath)) {
    refuseSymlink(syncStatePath, root, home);
    const parsedState = JSON.parse(fs.readFileSync(syncStatePath, 'utf8'));
    if (!isObj(parsedState) || parsedState.schema_version !== '1.0' || !isObj(parsedState.records)) {
      throw new Error(`Invalid logs/sync-state.json format at ${syncStatePath}.`);
    }
    syncStateRecords = parsedState.records;
  }

  let activeInterviews = 0;
  let activeAssessments = 0;
  let pendingNotionSync = 0;

  for (const r of records) {
    if (!isOwnerApplicationRecord(r, cvRegistry)) continue;
    const st = normalizeStatus(r.status);
    if (!st.valid) continue;
    if (Array.isArray(r.interviews) && r.interviews.length > 0) {
      activeInterviews += r.interviews.filter(iv => iv?.status === 'invited' || iv?.status === 'scheduled' || iv?.status === 'rescheduled').length;
    } else if (st.canonical === 'interview') {
      activeInterviews++;
    }
    if (Array.isArray(r.assessments) && r.assessments.length > 0) {
      activeAssessments += r.assessments.filter(a => a?.status === 'assigned' || a?.status === 'in_progress').length;
    } else if (st.canonical === 'assessment') {
      activeAssessments++;
    }
    const isSubmitted = SUBMITTED_STATUS_SET.has(st.canonical) && r.submission_uncertain !== true;
    if (isSubmitted) {
      const appId = isUsableJobId(r.job_id) ? computeApplicationId(r.job_id) : null;
      const stateKey = appId ? `applications::${appId}` : null;
      const syncEntry = (syncStateRecords && stateKey && Object.prototype.hasOwnProperty.call(syncStateRecords, stateKey))
        ? syncStateRecords[stateKey]
        : null;
      const isSynced = syncEntry !== null
        ? syncEntry?.state === 'synced'
        : (r.notion_sync?.state === 'synced' || (r.notion_synced === true && isNonEmptyString(r.notion_page_id)));
      if (!isSynced) pendingNotionSync++;
    }
  }

  return {
    root,
    computed_at: nowIso,
    sample_sufficiency: analytics.sample_sufficiency,
    funnel: analytics.funnel,
    active_interviews: activeInterviews,
    active_assessments: activeAssessments,
    overdue_follow_ups_count: analytics.timing.overdue_follow_ups.length,
    overdue_follow_ups: analytics.timing.overdue_follow_ups.slice(0, 10),
    aging_buckets: analytics.timing.aging_buckets,
    pending_notion_sync_count: pendingNotionSync,
    sync_state_source: syncStateRecords !== null ? 'sync_state' : 'legacy_fallback',
  };
}

export function listOwnerApplicationsForKanban(root, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const resolvedRoot = path.resolve(root);
  const logPath = path.join(resolvedRoot, 'logs', 'applications-log.json');
  const ledgerExists = fs.existsSync(logPath);
  const { records, cvRegistry } = loadLocalLedgerAndCvVersions(resolvedRoot, home);

  const columns = {
    triage: [],
    prepared: [],
    applied: [],
    interview_assessment: [],
    offer: [],
    closed: [],
  };
  const columnDefs = [
    { id: 'triage', label: 'Triage & Review', statuses: ['discovered', 'needs_review'] },
    { id: 'prepared', label: 'Prepared & Dry Run', statuses: ['prepared', 'dry_run'] },
    { id: 'applied', label: 'Applied', statuses: ['applied'] },
    { id: 'interview_assessment', label: 'Interview & Assessment', statuses: ['interview', 'assessment'] },
    { id: 'offer', label: 'Offer', statuses: ['offer'] },
    { id: 'closed', label: 'Closed & Skipped', statuses: ['rejected', 'withdrawn', 'skipped', 'failed', 'aborted'] },
  ];

  const warnings = [];
  const items = [];
  let thirdPartyExcluded = 0;

  for (let i = 0; i < records.length; i++) {
    const raw = records[i];
    if (!isObj(raw)) {
      warnings.push(`records[${i}]: skipped non-object entry.`);
      continue;
    }
    const own = classifyApplicationOwnership(raw, cvRegistry);
    if (!own.isOwner) {
      if (own.isThirdPartyOrAmbiguous) {
        thirdPartyExcluded++;
      }
      continue;
    }
    const st = normalizeStatus(raw.status);
    if (!st.valid) {
      warnings.push(`records[${i}] (${raw.job_id || 'no-id'}): skipped unrecognized status "${raw.status}".`);
      continue;
    }
    const rawScore = raw.match_score !== null && raw.match_score !== undefined ? raw.match_score : raw.score;
    const numScore = rawScore !== null && rawScore !== undefined && rawScore !== '' ? Number(rawScore) : null;
    const matchScore = numScore !== null && Number.isFinite(numScore) && numScore > 0 && numScore <= 10
      ? round1(numScore)
      : null;
    const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : '';
    const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : null;
    const appId = isNonEmptyString(raw.application_id)
      ? raw.application_id.trim()
      : (isUsableJobId(raw.job_id) ? computeApplicationId(raw.job_id) : `row_${i}`);
    const hasVerifiedReceipt = Boolean(
      raw.provenance?.receipt_verified === true ||
      (typeof raw.notes === 'string' && VERIFIED_RECEIPT_RE.test(raw.notes)),
    );

    const card = {
      application_id: appId,
      job_id: isNonEmptyString(raw.job_id) ? raw.job_id.trim() : null,
      company: isNonEmptyString(raw.company) ? raw.company.trim() : 'Unknown Employer',
      role_title: isNonEmptyString(raw.role_title)
        ? raw.role_title.trim()
        : (isNonEmptyString(raw.title) ? raw.title.trim() : (isNonEmptyString(raw.role) ? raw.role.trim() : 'Untitled Role')),
      platform: isNonEmptyString(raw.platform) ? raw.platform.trim().toLowerCase() : 'unknown',
      source_channel: classifySourceChannel(raw),
      work_mode: isNonEmptyString(raw.work_mode) ? raw.work_mode.trim().toLowerCase() : 'unknown',
      status: st.canonical,
      raw_status: isNonEmptyString(raw.status) ? raw.status.trim() : st.canonical,
      submission_uncertain: Boolean(raw.submission_uncertain),
      match_score: matchScore,
      applied_at: raw.applied_at || raw.date || null,
      discovered_at: raw.discovered_at || null,
      updated_at: raw.updated_at || null,
      cv_version_id: isNonEmptyString(raw.cv_version_id) ? raw.cv_version_id.trim() : null,
      resume_folder: isNonEmptyString(raw.resume_folder) ? raw.resume_folder.trim() : null,
      url: safeUrl,
      has_verified_receipt: hasVerifiedReceipt,
      interviews: Array.isArray(raw.interviews) ? raw.interviews : [],
      assessments: Array.isArray(raw.assessments) ? raw.assessments : [],
      follow_up: isObj(raw.follow_up) ? raw.follow_up : null,
      stage_history: Array.isArray(raw.stage_history) ? raw.stage_history : [],
      matched_skills: Array.isArray(raw.matched_skills) ? raw.matched_skills : [],
      true_gaps: Array.isArray(raw.true_gaps) ? raw.true_gaps : (Array.isArray(raw.missing_skills) ? raw.missing_skills : []),
      notes: typeof raw.notes === 'string' ? raw.notes : null,
    };

    items.push(card);
    if (st.canonical === 'discovered' || st.canonical === 'needs_review') columns.triage.push(card);
    else if (st.canonical === 'prepared' || st.canonical === 'dry_run') columns.prepared.push(card);
    else if (st.canonical === 'applied') columns.applied.push(card);
    else if (st.canonical === 'interview' || st.canonical === 'assessment') columns.interview_assessment.push(card);
    else if (st.canonical === 'offer') columns.offer.push(card);
    else columns.closed.push(card);
  }

  const sortNewestFirst = (a, b) => {
    const ta = Date.parse(a.updated_at || a.applied_at || a.discovered_at || '') || 0;
    const tb = Date.parse(b.updated_at || b.applied_at || b.discovered_at || '') || 0;
    if (tb !== ta) return tb - ta;
    return String(a.application_id).localeCompare(String(b.application_id));
  };
  items.sort(sortNewestFirst);
  for (const key of Object.keys(columns)) {
    columns[key].sort(sortNewestFirst);
  }

  return {
    root: resolvedRoot,
    computed_at: nowIso,
    ledger_exists: ledgerExists,
    total_owner_records: items.length,
    third_party_excluded: thirdPartyExcluded,
    canonical_statuses: CANONICAL_STATUSES,
    column_definitions: columnDefs,
    columns,
    items,
    warnings,
  };
}

// ================================================================================
// Stage 5 (T11): Ledger Lock, Atomic Persistence, Lifecycle Write-Engine,
// CV Registration & Linking Transaction, and Pre-Submit Integrity Gate
// ================================================================================
