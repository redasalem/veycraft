// Auto-modularized from bin/career-intelligence.mjs (zero-dependency, strictly acyclic).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { isObj, refuseSymlink, writeAtomic } from '../fs-safety.mjs';


export const MIN_SAMPLE_SIZE = 5;

export const CANONICAL_STATUSES = Object.freeze([
  'discovered',
  'prepared',
  'dry_run',
  'skipped',
  'needs_review',
  'failed',
  'aborted',
  'applied',
  'interview',
  'assessment',
  'offer',
  'rejected',
  'withdrawn',
]);

export const SUBMITTED_STATUSES = Object.freeze([
  'applied',
  'interview',
  'assessment',
  'offer',
  'rejected',
  'withdrawn',
]);

export const LEGACY_STATUS_MAP = Object.freeze({
  new: 'discovered',
  scanned: 'discovered',
  ready: 'prepared',
  tailored: 'prepared',
  'dry-run': 'dry_run',
  filtered: 'skipped',
  ghost: 'skipped',
  blacklisted: 'skipped',
  pending_review: 'needs_review',
  manual_apply: 'needs_review',
  error: 'failed',
  stopped: 'aborted',
  submitted: 'applied',
  interviewing: 'interview',
  screen: 'interview',
  responded: 'interview',
  phone_screen: 'interview',
  take_home: 'assessment',
  challenge: 'assessment',
  coding_test: 'assessment',
  hired: 'offer',
  accepted: 'offer',
  offer_received: 'offer',
  declined: 'rejected',
  closed: 'rejected',
  withdraw: 'withdrawn',
});

const CANONICAL_STATUS_SET = new Set(CANONICAL_STATUSES);
export const SUBMITTED_STATUS_SET = new Set(SUBMITTED_STATUSES);
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const APP_ID_RE = /^app_[a-f0-9]{12}$/;
export const RUN_ID_RE = /^\d{4}-\d{2}-\d{2}$/;
// Matches documented skills/meta-self-verification.md receipt quote format only:
// `receipt: "<quoted text>"` at start of notes or after a `|` delimiter.
export const VERIFIED_RECEIPT_RE = /(?:^|\|\s*)receipt:\s*"[^"\r\n]{3,}"/i;
const INSIGHTS_INTELLIGENCE_KEYS = new Set([
  'deterministic_facts', 'sample_sufficiency', 'ai_interpretations', 'hypotheses', 'recommended_actions',
]);
const SAMPLE_SUFFICIENCY_KEYS = new Set(['submitted_n', 'decided_n', 'min_threshold', 'sufficient']);
const AI_STATEMENT_KEYS = new Set(['claim', 'evidence_refs', 'confidence']);
const AI_CONFIDENCE_VALUES = new Set(['low', 'medium', 'high']);

export const SOURCE_CHANNELS = new Set([
  'job_board', 'direct_ats', 'b2b_network', 'referral',
  'company_site', 'recruiter_inbound', 'email_direct', 'other',
]);
export const WORK_MODES = new Set(['remote', 'hybrid', 'onsite', 'unknown']);
export const EMPLOYMENT_TYPES = new Set(['full_time', 'contract', 'b2b', 'part_time', 'internship', 'unknown']);
export const APPLY_TYPES = new Set(['easy_apply', 'external', 'manual_apply']);
export const STAGE_EVENT_SOURCES = new Set([
  'discovery', 'preparation', 'ats_submission_receipt', 'owner_manual_update',
  'recruiter_inbox_triage', 'follow_up_radar', 'email_intelligence_approved', 'migration_backfill',
]);
export const INTERVIEW_STAGES = new Set([
  'recruiter_screen', 'hiring_manager', 'technical_screen', 'system_design',
  'live_coding', 'panel', 'culture_bar_raiser', 'executive', 'final', 'other',
]);
export const INTERVIEW_STATUSES = new Set(['invited', 'scheduled', 'completed', 'rescheduled', 'cancelled', 'no_show']);
export const INTERVIEW_OUTCOMES = new Set(['pending', 'passed', 'failed', 'withdrew', 'unknown']);
export const ASSESSMENT_TYPES = new Set([
  'take_home', 'coding_challenge', 'system_design_doc', 'case_study',
  'live_pair', 'questionnaire', 'other',
]);
export const ASSESSMENT_STATUSES = new Set(['assigned', 'in_progress', 'submitted', 'expired', 'declined']);
export const ASSESSMENT_OUTCOMES = new Set(['pending', 'passed', 'failed', 'no_feedback', 'unknown']);
export const FOLLOW_UP_STATUSES = new Set(['not_needed', 'pending', 'overdue', 'drafted', 'sent', 'closed']);
const NOTION_SYNC_STATES = new Set([
  'ineligible_not_submitted', 'pending_sync', 'blocked_privacy', 'previewed',
  'in_flight', 'synced', 'failed_retryable', 'conflict_duplicate_remote', 'receipt_uncertain',
]);

const CV_TAILORING_KEYS = new Set([
  'is_tailored', 'base_cv_version_id', 'ats_keyword_before_pct',
  'ats_keyword_after_pct', 'tailored_folder_rel', 'tailoring_notes_rel',
]);
const STAGE_EVENT_KEYS = new Set(['event_id', 'from_status', 'to_status', 'at', 'source', 'verified', 'notes']);
const INTERVIEW_KEYS = new Set([
  'interview_id', 'round', 'stage', 'scheduled_at', 'timezone',
  'status', 'outcome', 'dossier_rel', 'notes',
]);
const ASSESSMENT_KEYS = new Set([
  'assessment_id', 'type', 'received_at', 'due_at', 'submitted_at',
  'status', 'outcome', 'blueprint_rel', 'notes',
]);
const FOLLOW_UP_KEYS = new Set(['next_due_at', 'last_followed_up_at', 'follow_up_count', 'status', 'draft_rel']);
const PROVENANCE_KEYS = new Set([
  'created_by', 'created_at', 'last_updated_by', 'receipt_verified',
  'third_party_subject', 'email_message_id',
]);
const NOTION_SYNC_KEYS = new Set(['state', 'page_id', 'last_synced_at', 'last_synced_hash', 'retry_count', 'last_error']);
const CV_REGISTRY_KEYS = new Set(['schema_version', 'updated_at', 'versions']);
const CV_VERSION_KEYS = new Set([
  'cv_version_id', 'version_number', 'label', 'kind', 'owner_scope',
  'base_cv_version_id', 'content_sha256', 'persona_id', 'language',
  'created_at', 'updated_at', 'local_ref_rel', 'tailoring_metadata',
  'ats_metrics', 'application_ids',
]);
const CV_TAILORING_META_KEYS = new Set(['target_job_id', 'target_role', 'emphasized_skills', 'true_gaps_excluded']);
const CV_ATS_METRICS_KEYS = new Set(['keyword_match_before_pct', 'keyword_match_after_pct', 'hygiene_score', 'page_count']);

export function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isNullableString(v) {
  return v === undefined || v === null || typeof v === 'string';
}

export function isValidIsoDateTime(v) {
  return typeof v === 'string' && ISO_DATETIME_RE.test(v) && !Number.isNaN(Date.parse(v));
}

export function slugifySegment(v) {
  return String(v || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function checkAllowedKeys(obj, allowed, prefix, errors) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      errors.push(`${prefix}: unexpected property "${k}".`);
    }
  }
}

export function isUsableJobId(jobId) {
  return typeof jobId === 'string' && jobId.trim().length > 0;
}

export function normalizeJobIdKey(jobId) {
  if (!isUsableJobId(jobId)) {
    throw new Error('Cannot normalize unusable or missing job_id.');
  }
  return jobId.trim().toLowerCase();
}

export function computeApplicationId(jobId) {
  const normalized = normalizeJobIdKey(jobId);
  const digest = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
  return `app_${digest}`;
}

// Strictly a secondary deduplication signal — NEVER a primary identity or merge key.
export function computeCanonicalFingerprint(company, title) {
  const c = slugifySegment(company);
  const t = slugifySegment(title);
  if (!c || !t) return null;
  return `${c}::${t}`;
}

export function normalizeStatus(rawStatus) {
  if (!isNonEmptyString(rawStatus)) {
    return { canonical: null, legacyStatus: null, valid: false };
  }
  const trimmed = rawStatus.trim();
  const lower = trimmed.toLowerCase();
  if (CANONICAL_STATUS_SET.has(lower)) {
    return {
      canonical: lower,
      legacyStatus: trimmed !== lower ? trimmed : null,
      valid: true,
    };
  }
  if (Object.prototype.hasOwnProperty.call(LEGACY_STATUS_MAP, lower)) {
    return {
      canonical: LEGACY_STATUS_MAP[lower],
      legacyStatus: trimmed,
      valid: true,
    };
  }
  return { canonical: null, legacyStatus: trimmed, valid: false };
}

export function checkUniqueUsableJobIds(records) {
  const errors = [];
  if (!Array.isArray(records)) {
    return { valid: false, errors: ['Application ledger root must be a JSON array.'] };
  }
  const seen = new Map();
  records.forEach((rec, idx) => {
    if (!isObj(rec)) {
      errors.push(`records[${idx}]: entry must be a JSON object.`);
      return;
    }
    if (!isUsableJobId(rec.job_id)) {
      errors.push(`records[${idx}]: missing or empty job_id; aborting rather than guessing or fabricating an ID.`);
      return;
    }
    const key = normalizeJobIdKey(rec.job_id);
    if (seen.has(key)) {
      errors.push(
        `records[${idx}]: duplicate job_id "${rec.job_id}" (collides with records[${seen.get(key)}]); aborting rather than silently merging.`,
      );
      return;
    }
    seen.set(key, idx);
  });
  return { valid: errors.length === 0, errors };
}

export function normalizeApplicationRecord(raw) {
  if (!isObj(raw)) {
    throw new Error('Application record must be a JSON object.');
  }
  if (!isUsableJobId(raw.job_id)) {
    throw new Error('Application record is missing a usable job_id.');
  }
  const statusInfo = normalizeStatus(raw.status);
  if (!statusInfo.valid) {
    throw new Error(`Application "${raw.job_id}" has unrecognized status "${raw.status}".`);
  }

  // M1: Refuse to silently overwrite malformed legacy fields
  for (const arrField of ['stage_history', 'interviews', 'assessments']) {
    if (raw[arrField] !== undefined && !Array.isArray(raw[arrField])) {
      throw new Error(`Application "${raw.job_id}" has malformed non-array "${arrField}"; refusing to silently overwrite.`);
    }
  }
  for (const objField of ['provenance', 'notion_sync']) {
    if (raw[objField] !== undefined && !isObj(raw[objField])) {
      throw new Error(`Application "${raw.job_id}" has malformed non-object "${objField}"; refusing to silently overwrite.`);
    }
  }
  for (const optObjField of ['cv_tailoring', 'follow_up']) {
    if (raw[optObjField] !== undefined && raw[optObjField] !== null && !isObj(raw[optObjField])) {
      throw new Error(`Application "${raw.job_id}" has malformed "${optObjField}"; expected object or null.`);
    }
  }

  // H3: Reject invalid or backward timestamps before backfilling history
  for (const dtKey of ['discovered_at', 'applied_at', 'updated_at']) {
    if (raw[dtKey] !== undefined && raw[dtKey] !== null && !isValidIsoDateTime(raw[dtKey])) {
      throw new Error(`Application "${raw.job_id}" has invalid ${dtKey} timestamp "${raw[dtKey]}"; expected ISO-8601 date-time or null.`);
    }
  }
  const hasAppliedAt = isValidIsoDateTime(raw.applied_at);
  const hasUpdatedAt = isValidIsoDateTime(raw.updated_at);
  if (hasAppliedAt && hasUpdatedAt && Date.parse(raw.updated_at) < Date.parse(raw.applied_at)) {
    throw new Error(`Application "${raw.job_id}" has backward timestamps: updated_at (${raw.updated_at}) precedes applied_at (${raw.applied_at}).`);
  }

  const canonicalStatus = statusInfo.canonical;
  const applicationId = computeApplicationId(raw.job_id);
  const titleText = typeof raw.title === 'string' && raw.title.trim() ? raw.title : (typeof raw.role === 'string' ? raw.role : '');
  const fingerprint = raw.canonical_fingerprint !== undefined
    ? raw.canonical_fingerprint
    : computeCanonicalFingerprint(raw.company, titleText);

  const notesStr = typeof raw.notes === 'string' ? raw.notes : '';
  const isSubmittedEligible = SUBMITTED_STATUS_SET.has(canonicalStatus) && raw.submission_uncertain !== true;
  // H2: Only treat receipt as verified when status is submitted-eligible AND notes match documented meta-self-verification quote format
  const hasVerifiedReceipt = isSubmittedEligible && VERIFIED_RECEIPT_RE.test(notesStr);

  let stageHistory;
  if (raw.stage_history !== undefined) {
    stageHistory = raw.stage_history;
  } else {
    stageHistory = [];
    // H2: Only backfill applied event for submitted-eligible records (never dry_run/prepared/needs_review/submission_uncertain)
    if (isSubmittedEligible && hasAppliedAt) {
      stageHistory.push({
        event_id: 'evt_mig_applied',
        from_status: null,
        to_status: 'applied',
        at: raw.applied_at,
        source: 'migration_backfill',
        verified: hasVerifiedReceipt,
        notes: '',
      });
    }
    // H3: Backfill post-apply status transition ONLY if strictly later than applied_at (skip identical timestamps); never fabricate predecessor
    if (
      canonicalStatus !== 'applied' &&
      isSubmittedEligible &&
      hasUpdatedAt &&
      (!hasAppliedAt || Date.parse(raw.updated_at) > Date.parse(raw.applied_at))
    ) {
      stageHistory.push({
        event_id: 'evt_mig_status',
        from_status: null,
        to_status: canonicalStatus,
        at: raw.updated_at,
        source: 'migration_backfill',
        verified: false,
        notes: '',
      });
    }
  }

  const provenance = raw.provenance !== undefined
    ? raw.provenance
    : {
      created_by: 'legacy_migration',
      created_at: isValidIsoDateTime(raw.discovered_at)
        ? raw.discovered_at
        : (hasAppliedAt ? raw.applied_at : null),
      last_updated_by: null,
      receipt_verified: hasVerifiedReceipt,
      third_party_subject: false,
    };

  let notionSync;
  if (raw.notion_sync !== undefined) {
    notionSync = raw.notion_sync;
  } else {
    const existingPageId = isNonEmptyString(raw.notion_page_id) ? raw.notion_page_id.trim() : null;
    let initialState = 'ineligible_not_submitted';
    if (isSubmittedEligible && provenance.third_party_subject !== true) {
      initialState = (raw.notion_synced === true && existingPageId) ? 'synced' : 'pending_sync';
    }
    notionSync = {
      state: initialState,
      page_id: existingPageId,
      last_synced_at: null,
      last_synced_hash: null,
      retry_count: 0,
      last_error: null,
    };
  }

  // L1: Preserve existing non-empty legacy_status; if null/undefined, capture newly remapped legacy alias
  const legacyStatus = isNonEmptyString(raw.legacy_status)
    ? raw.legacy_status
    : statusInfo.legacyStatus;

  const enriched = {
    ...raw,
    schema_version: '2.0',
    application_id: applicationId,
    canonical_fingerprint: fingerprint,
    status: canonicalStatus,
    legacy_status: legacyStatus,
    cv_version_id: raw.cv_version_id !== undefined ? raw.cv_version_id : null,
    cv_tailoring: raw.cv_tailoring !== undefined ? raw.cv_tailoring : null,
    stage_history: stageHistory,
    interviews: raw.interviews !== undefined ? raw.interviews : [],
    assessments: raw.assessments !== undefined ? raw.assessments : [],
    follow_up: raw.follow_up !== undefined ? raw.follow_up : null,
    provenance,
    notion_page_id: raw.notion_page_id !== undefined ? raw.notion_page_id : (notionSync.page_id ?? null),
    notion_sync: notionSync,
  };

  return enriched;
}

export function validateApplicationLedger(records) {
  const errors = [];
  const warnings = [];

  const idCheck = checkUniqueUsableJobIds(records);
  if (!idCheck.valid) {
    return { valid: false, errors: idCheck.errors, warnings };
  }

  const seenAppIds = new Map();

  records.forEach((rec, idx) => {
    const label = `records[${idx}] (${rec.job_id})`;

    if (rec.schema_version !== undefined && rec.schema_version !== '2.0') {
      errors.push(`${label}: schema_version must be "2.0" when provided.`);
    }

    if (rec.schema_version === '2.0' && rec.application_id === undefined) {
      errors.push(`${label}: schema_version "2.0" requires application_id.`);
    }

    if (rec.application_id !== undefined) {
      if (typeof rec.application_id !== 'string' || !APP_ID_RE.test(rec.application_id)) {
        errors.push(`${label}: application_id must match ^app_[a-f0-9]{12}$.`);
      } else {
        const expected = computeApplicationId(rec.job_id);
        if (rec.application_id !== expected) {
          errors.push(`${label}: application_id "${rec.application_id}" does not match deterministic ID "${expected}" for job_id.`);
        }
        if (seenAppIds.has(rec.application_id)) {
          errors.push(`${label}: duplicate application_id "${rec.application_id}".`);
        }
        seenAppIds.set(rec.application_id, idx);
      }
    }

    for (const strKey of [
      'canonical_fingerprint', 'title', 'role', 'company', 'platform', 'url',
      'location', 'verified_at', 'date', 'run_id', 'legacy_status', 'persona_id',
      'cv_version_id', 'screenshot', 'notes', 'notion_page_id',
    ]) {
      if (!isNullableString(rec[strKey])) {
        errors.push(`${label}: ${strKey} must be a string or null.`);
      }
    }

    const isThirdPartyRec = rec.provenance?.third_party_subject === true;
    if (typeof rec.screenshot === 'string') {
      const scCheck = validateSafeWorkspaceRelativePath(rec.screenshot, {
        allowThirdParty: isThirdPartyRec,
        label: `${label}.screenshot`,
      });
      if (!scCheck.valid) errors.push(scCheck.error);
    }

    const statusInfo = normalizeStatus(rec.status);
    if (!statusInfo.valid) {
      errors.push(`${label}: unrecognized status "${rec.status}".`);
    } else if (rec.schema_version === '2.0' && !CANONICAL_STATUS_SET.has(rec.status)) {
      errors.push(`${label}: schema_version "2.0" requires canonical lowercase status (got "${rec.status}").`);
    }

    if (rec.source_channel !== undefined && rec.source_channel !== null && !SOURCE_CHANNELS.has(rec.source_channel)) {
      errors.push(`${label}: invalid source_channel "${rec.source_channel}".`);
    }
    if (rec.work_mode !== undefined && rec.work_mode !== null && !WORK_MODES.has(rec.work_mode)) {
      errors.push(`${label}: invalid work_mode "${rec.work_mode}".`);
    }
    if (rec.employment_type !== undefined && rec.employment_type !== null && !EMPLOYMENT_TYPES.has(rec.employment_type)) {
      errors.push(`${label}: invalid employment_type "${rec.employment_type}".`);
    }
    if (rec.apply_type !== undefined && rec.apply_type !== null && !APPLY_TYPES.has(rec.apply_type)) {
      errors.push(`${label}: invalid apply_type "${rec.apply_type}".`);
    }

    for (const dtKey of ['discovered_at', 'applied_at', 'updated_at']) {
      if (rec[dtKey] !== undefined && rec[dtKey] !== null && !isValidIsoDateTime(rec[dtKey])) {
        errors.push(`${label}: ${dtKey} must be a valid ISO-8601 date-time or null.`);
      }
    }
    if (isValidIsoDateTime(rec.applied_at) && isValidIsoDateTime(rec.updated_at) && Date.parse(rec.updated_at) < Date.parse(rec.applied_at)) {
      errors.push(`${label}: updated_at (${rec.updated_at}) precedes applied_at (${rec.applied_at}).`);
    }

    if (rec.match_score !== undefined && rec.match_score !== null) {
      if (typeof rec.match_score !== 'number' || !Number.isFinite(rec.match_score) || rec.match_score < 0 || rec.match_score > 10) {
        errors.push(`${label}: match_score must be a number between 0 and 10 (or null).`);
      }
    }

    for (const arrKey of ['matched_skills', 'missing_skills']) {
      if (rec[arrKey] !== undefined && (!Array.isArray(rec[arrKey]) || rec[arrKey].some(s => typeof s !== 'string'))) {
        errors.push(`${label}: ${arrKey} must be an array of strings.`);
      }
    }
    if (rec.open_questions !== undefined) {
      if (!Array.isArray(rec.open_questions) || rec.open_questions.some(q => typeof q !== 'string' && !(isObj(q) && isNonEmptyString(q.question)))) {
        errors.push(`${label}: open_questions must be an array of strings or { question } objects.`);
      }
    }

    if (rec.submission_uncertain !== undefined && typeof rec.submission_uncertain !== 'boolean') {
      errors.push(`${label}: submission_uncertain must be a boolean.`);
    }
    if (rec.notion_synced !== undefined && typeof rec.notion_synced !== 'boolean') {
      errors.push(`${label}: notion_synced must be a boolean.`);
    }

    if (rec.cv_tailoring !== undefined && rec.cv_tailoring !== null) {
      if (!isObj(rec.cv_tailoring)) {
        errors.push(`${label}: cv_tailoring must be an object or null.`);
      } else {
        checkAllowedKeys(rec.cv_tailoring, CV_TAILORING_KEYS, `${label}.cv_tailoring`, errors);
        if (typeof rec.cv_tailoring.is_tailored !== 'boolean') {
          errors.push(`${label}.cv_tailoring.is_tailored must be a boolean.`);
        }
        for (const sKey of ['base_cv_version_id', 'tailored_folder_rel', 'tailoring_notes_rel']) {
          if (!isNullableString(rec.cv_tailoring[sKey])) {
            errors.push(`${label}.cv_tailoring.${sKey} must be a string or null.`);
          }
        }
        for (const relKey of ['tailored_folder_rel', 'tailoring_notes_rel']) {
          if (typeof rec.cv_tailoring[relKey] === 'string') {
            const pCheck = validateSafeWorkspaceRelativePath(rec.cv_tailoring[relKey], {
              allowThirdParty: isThirdPartyRec,
              label: `${label}.cv_tailoring.${relKey}`,
            });
            if (!pCheck.valid) errors.push(pCheck.error);
          }
        }
        for (const pctKey of ['ats_keyword_before_pct', 'ats_keyword_after_pct']) {
          const val = rec.cv_tailoring[pctKey];
          if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 100)) {
            errors.push(`${label}.cv_tailoring.${pctKey} must be 0..100 or null.`);
          }
        }
      }
    }

    if (rec.stage_history !== undefined) {
      if (!Array.isArray(rec.stage_history)) {
        errors.push(`${label}: stage_history must be an array.`);
      } else {
        rec.stage_history.forEach((ev, eIdx) => {
          const evLabel = `${label}.stage_history[${eIdx}]`;
          if (!isObj(ev)) {
            errors.push(`${evLabel} must be an object.`);
            return;
          }
          checkAllowedKeys(ev, STAGE_EVENT_KEYS, evLabel, errors);
          if (!isNonEmptyString(ev.event_id)) errors.push(`${evLabel}.event_id must be a non-empty string.`);
          if (ev.from_status !== null && !CANONICAL_STATUS_SET.has(ev.from_status)) {
            errors.push(`${evLabel}.from_status must be a canonical status or null.`);
          }
          if (!CANONICAL_STATUS_SET.has(ev.to_status)) {
            errors.push(`${evLabel}.to_status must be a canonical status.`);
          }
          if (!isValidIsoDateTime(ev.at)) errors.push(`${evLabel}.at must be a valid ISO-8601 date-time.`);
          if (!STAGE_EVENT_SOURCES.has(ev.source)) errors.push(`${evLabel}.source "${ev.source}" is invalid.`);
          if (typeof ev.verified !== 'boolean') errors.push(`${evLabel}.verified must be a boolean.`);
          if (ev.notes !== undefined && typeof ev.notes !== 'string') errors.push(`${evLabel}.notes must be a string.`);
        });
      }
    }

    if (rec.interviews !== undefined) {
      if (!Array.isArray(rec.interviews)) {
        errors.push(`${label}: interviews must be an array.`);
      } else {
        rec.interviews.forEach((iv, iIdx) => {
          const ivLabel = `${label}.interviews[${iIdx}]`;
          if (!isObj(iv)) {
            errors.push(`${ivLabel} must be an object.`);
            return;
          }
          checkAllowedKeys(iv, INTERVIEW_KEYS, ivLabel, errors);
          if (!isNonEmptyString(iv.interview_id)) errors.push(`${ivLabel}.interview_id must be a non-empty string.`);
          if (!Number.isInteger(iv.round) || iv.round < 1) errors.push(`${ivLabel}.round must be an integer >= 1.`);
          if (!INTERVIEW_STAGES.has(iv.stage)) errors.push(`${ivLabel}.stage "${iv.stage}" is invalid.`);
          if (iv.scheduled_at !== undefined && iv.scheduled_at !== null && !isValidIsoDateTime(iv.scheduled_at)) {
            errors.push(`${ivLabel}.scheduled_at must be a valid ISO-8601 date-time or null.`);
          }
          if (!isNullableString(iv.timezone)) errors.push(`${ivLabel}.timezone must be a string or null.`);
          if (!isNullableString(iv.dossier_rel)) {
            errors.push(`${ivLabel}.dossier_rel must be a string or null.`);
          } else if (typeof iv.dossier_rel === 'string') {
            const dCheck = validateSafeWorkspaceRelativePath(iv.dossier_rel, {
              allowThirdParty: isThirdPartyRec,
              label: `${ivLabel}.dossier_rel`,
            });
            if (!dCheck.valid) errors.push(dCheck.error);
          }
          if (iv.notes !== undefined && typeof iv.notes !== 'string') errors.push(`${ivLabel}.notes must be a string.`);
          if (!INTERVIEW_STATUSES.has(iv.status)) errors.push(`${ivLabel}.status "${iv.status}" is invalid.`);
          if (!INTERVIEW_OUTCOMES.has(iv.outcome)) errors.push(`${ivLabel}.outcome "${iv.outcome}" is invalid.`);
        });
      }
    }

    if (rec.assessments !== undefined) {
      if (!Array.isArray(rec.assessments)) {
        errors.push(`${label}: assessments must be an array.`);
      } else {
        rec.assessments.forEach((asmt, aIdx) => {
          const aLabel = `${label}.assessments[${aIdx}]`;
          if (!isObj(asmt)) {
            errors.push(`${aLabel} must be an object.`);
            return;
          }
          checkAllowedKeys(asmt, ASSESSMENT_KEYS, aLabel, errors);
          if (!isNonEmptyString(asmt.assessment_id)) errors.push(`${aLabel}.assessment_id must be a non-empty string.`);
          if (!ASSESSMENT_TYPES.has(asmt.type)) errors.push(`${aLabel}.type "${asmt.type}" is invalid.`);
          for (const dtKey of ['received_at', 'due_at', 'submitted_at']) {
            if (asmt[dtKey] !== undefined && asmt[dtKey] !== null && !isValidIsoDateTime(asmt[dtKey])) {
              errors.push(`${aLabel}.${dtKey} must be a valid ISO-8601 date-time or null.`);
            }
          }
          if (!isNullableString(asmt.blueprint_rel)) {
            errors.push(`${aLabel}.blueprint_rel must be a string or null.`);
          } else if (typeof asmt.blueprint_rel === 'string') {
            const bCheck = validateSafeWorkspaceRelativePath(asmt.blueprint_rel, {
              allowThirdParty: isThirdPartyRec,
              label: `${aLabel}.blueprint_rel`,
            });
            if (!bCheck.valid) errors.push(bCheck.error);
          }
          if (asmt.notes !== undefined && typeof asmt.notes !== 'string') errors.push(`${aLabel}.notes must be a string.`);
          if (!ASSESSMENT_STATUSES.has(asmt.status)) errors.push(`${aLabel}.status "${asmt.status}" is invalid.`);
          if (!ASSESSMENT_OUTCOMES.has(asmt.outcome)) errors.push(`${aLabel}.outcome "${asmt.outcome}" is invalid.`);
        });
      }
    }

    if (rec.follow_up !== undefined && rec.follow_up !== null) {
      if (!isObj(rec.follow_up)) {
        errors.push(`${label}: follow_up must be an object or null.`);
      } else {
        checkAllowedKeys(rec.follow_up, FOLLOW_UP_KEYS, `${label}.follow_up`, errors);
        if (!Number.isInteger(rec.follow_up.follow_up_count) || rec.follow_up.follow_up_count < 0) {
          errors.push(`${label}.follow_up.follow_up_count must be an integer >= 0.`);
        }
        if (!FOLLOW_UP_STATUSES.has(rec.follow_up.status)) {
          errors.push(`${label}.follow_up.status "${rec.follow_up.status}" is invalid.`);
        }
        for (const dtKey of ['next_due_at', 'last_followed_up_at']) {
          if (rec.follow_up[dtKey] !== undefined && rec.follow_up[dtKey] !== null && !isValidIsoDateTime(rec.follow_up[dtKey])) {
            errors.push(`${label}.follow_up.${dtKey} must be a valid ISO-8601 date-time or null.`);
          }
        }
        if (!isNullableString(rec.follow_up.draft_rel)) {
          errors.push(`${label}.follow_up.draft_rel must be a string or null.`);
        } else if (typeof rec.follow_up.draft_rel === 'string') {
          const drCheck = validateSafeWorkspaceRelativePath(rec.follow_up.draft_rel, {
            allowThirdParty: isThirdPartyRec,
            label: `${label}.follow_up.draft_rel`,
          });
          if (!drCheck.valid) errors.push(drCheck.error);
        }
      }
    }

    if (rec.provenance !== undefined) {
      if (!isObj(rec.provenance)) {
        errors.push(`${label}: provenance must be an object.`);
      } else {
        checkAllowedKeys(rec.provenance, PROVENANCE_KEYS, `${label}.provenance`, errors);
        if (!isNonEmptyString(rec.provenance.created_by)) {
          errors.push(`${label}.provenance.created_by must be a non-empty string.`);
        }
        if (typeof rec.provenance.third_party_subject !== 'boolean') {
          errors.push(`${label}.provenance.third_party_subject must be a boolean.`);
        }
        if (rec.provenance.receipt_verified !== undefined && typeof rec.provenance.receipt_verified !== 'boolean') {
          errors.push(`${label}.provenance.receipt_verified must be a boolean.`);
        }
        if (!isNullableString(rec.provenance.last_updated_by)) {
          errors.push(`${label}.provenance.last_updated_by must be a string or null.`);
        }
        if (!isNullableString(rec.provenance.email_message_id)) {
          errors.push(`${label}.provenance.email_message_id must be a string or null.`);
        }
        if (rec.provenance.created_at !== undefined && rec.provenance.created_at !== null && !isValidIsoDateTime(rec.provenance.created_at)) {
          errors.push(`${label}.provenance.created_at must be a valid ISO-8601 date-time or null.`);
        }
      }
    }

    if (rec.notion_sync !== undefined) {
      if (!isObj(rec.notion_sync)) {
        errors.push(`${label}: notion_sync must be an object.`);
      } else {
        checkAllowedKeys(rec.notion_sync, NOTION_SYNC_KEYS, `${label}.notion_sync`, errors);
        if (!NOTION_SYNC_STATES.has(rec.notion_sync.state)) {
          errors.push(`${label}.notion_sync.state "${rec.notion_sync.state}" is invalid.`);
        }
        for (const sKey of ['page_id', 'last_synced_hash', 'last_error']) {
          if (!isNullableString(rec.notion_sync[sKey])) {
            errors.push(`${label}.notion_sync.${sKey} must be a string or null.`);
          }
        }
        if (rec.notion_sync.last_synced_at !== undefined && rec.notion_sync.last_synced_at !== null && !isValidIsoDateTime(rec.notion_sync.last_synced_at)) {
          errors.push(`${label}.notion_sync.last_synced_at must be a valid ISO-8601 date-time or null.`);
        }
        if (rec.notion_sync.retry_count !== undefined && (!Number.isInteger(rec.notion_sync.retry_count) || rec.notion_sync.retry_count < 0)) {
          errors.push(`${label}.notion_sync.retry_count must be an integer >= 0.`);
        }
      }
    }
  });

  return { valid: errors.length === 0, errors, warnings };
}

export function validateCvVersionsRegistry(registry) {
  const errors = [];
  const warnings = [];

  if (!isObj(registry)) {
    return { valid: false, errors: ['CV versions registry root must be a JSON object.'], warnings };
  }
  checkAllowedKeys(registry, CV_REGISTRY_KEYS, 'cv_versions', errors);
  if (registry.schema_version !== '1.0') {
    errors.push(`cv_versions.schema_version must be "1.0" (got ${JSON.stringify(registry.schema_version)}).`);
  }
  if (registry.updated_at !== undefined && registry.updated_at !== null && !isValidIsoDateTime(registry.updated_at)) {
    errors.push('cv_versions.updated_at must be a valid ISO-8601 date-time or null.');
  }
  if (!Array.isArray(registry.versions)) {
    errors.push('cv_versions.versions must be an array.');
    return { valid: false, errors, warnings };
  }

  const seenIds = new Set();
  registry.versions.forEach((v, idx) => {
    const label = `cv_versions.versions[${idx}]`;
    if (!isObj(v)) {
      errors.push(`${label} must be an object.`);
      return;
    }
    checkAllowedKeys(v, CV_VERSION_KEYS, label, errors);
    if (!isNonEmptyString(v.cv_version_id)) {
      errors.push(`${label}.cv_version_id must be a non-empty string.`);
    } else if (seenIds.has(v.cv_version_id)) {
      errors.push(`${label}: duplicate cv_version_id "${v.cv_version_id}".`);
    } else {
      seenIds.add(v.cv_version_id);
    }
    if (!Number.isInteger(v.version_number) || v.version_number < 1) {
      errors.push(`${label}.version_number must be an integer >= 1.`);
    }
    if (!isNonEmptyString(v.label)) errors.push(`${label}.label must be a non-empty string.`);
    if (v.kind !== 'generic' && v.kind !== 'tailored') {
      errors.push(`${label}.kind must be "generic" or "tailored".`);
    }
    if (v.owner_scope !== 'owner' && v.owner_scope !== 'third_party') {
      errors.push(`${label}.owner_scope must be "owner" or "third_party".`);
    }
    if (v.content_sha256 !== undefined && v.content_sha256 !== null && (typeof v.content_sha256 !== 'string' || !SHA256_HEX_RE.test(v.content_sha256))) {
      errors.push(`${label}.content_sha256 must be a 64-char lowercase hex SHA-256 or null.`);
    }
    for (const sKey of ['base_cv_version_id', 'persona_id', 'local_ref_rel']) {
      if (!isNullableString(v[sKey])) {
        errors.push(`${label}.${sKey} must be a string or null.`);
      }
    }
    if (typeof v.local_ref_rel === 'string' && v.local_ref_rel.length > 0) {
      const refCheck = validateSafeWorkspaceRelativePath(v.local_ref_rel, {
        allowThirdParty: true,
        label: `${label}.local_ref_rel`,
      });
      if (!refCheck.valid) {
        errors.push(refCheck.error);
      }
    }
    if (v.language !== undefined && (typeof v.language !== 'string' || v.language.length < 2 || v.language.length > 12)) {
      errors.push(`${label}.language must be a string of length 2..12.`);
    }
    if (!isValidIsoDateTime(v.created_at)) {
      errors.push(`${label}.created_at must be a valid ISO-8601 date-time.`);
    }
    if (v.updated_at !== undefined && v.updated_at !== null && !isValidIsoDateTime(v.updated_at)) {
      errors.push(`${label}.updated_at must be a valid ISO-8601 date-time or null.`);
    }
    if (!Array.isArray(v.application_ids) || v.application_ids.some(id => !isNonEmptyString(id))) {
      errors.push(`${label}.application_ids must be an array of non-empty strings.`);
    }
    if (v.tailoring_metadata !== undefined && v.tailoring_metadata !== null) {
      if (!isObj(v.tailoring_metadata)) {
        errors.push(`${label}.tailoring_metadata must be an object or null.`);
      } else {
        checkAllowedKeys(v.tailoring_metadata, CV_TAILORING_META_KEYS, `${label}.tailoring_metadata`, errors);
        if (!isNullableString(v.tailoring_metadata.target_job_id)) {
          errors.push(`${label}.tailoring_metadata.target_job_id must be a string or null.`);
        }
        if (!isNonEmptyString(v.tailoring_metadata.target_role)) {
          errors.push(`${label}.tailoring_metadata.target_role must be a non-empty string.`);
        }
        for (const arrK of ['emphasized_skills', 'true_gaps_excluded']) {
          const val = v.tailoring_metadata[arrK];
          if (val !== undefined && (!Array.isArray(val) || val.some(s => !isNonEmptyString(s)))) {
            errors.push(`${label}.tailoring_metadata.${arrK} must be an array of non-empty strings.`);
          }
        }
      }
    }
    if (v.ats_metrics !== undefined && v.ats_metrics !== null) {
      if (!isObj(v.ats_metrics)) {
        errors.push(`${label}.ats_metrics must be an object or null.`);
      } else {
        checkAllowedKeys(v.ats_metrics, CV_ATS_METRICS_KEYS, `${label}.ats_metrics`, errors);
        for (const k of ['keyword_match_before_pct', 'keyword_match_after_pct', 'hygiene_score']) {
          const val = v.ats_metrics[k];
          if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 100)) {
            errors.push(`${label}.ats_metrics.${k} must be 0..100 or null.`);
          }
        }
        if (v.ats_metrics.page_count !== undefined && v.ats_metrics.page_count !== null && (!Number.isInteger(v.ats_metrics.page_count) || v.ats_metrics.page_count < 1 || v.ats_metrics.page_count > 10)) {
          errors.push(`${label}.ats_metrics.page_count must be an integer 1..10 or null.`);
        }
      }
    }
  });

  return { valid: errors.length === 0, errors, warnings };
}

export function isThirdPartyCvPath(relPath) {
  if (typeof relPath !== 'string') return false;
  const trimmed = relPath.trim();
  if (!trimmed) return false;
  const slashNorm = trimmed.replace(/\\/g, '/').toLowerCase();
  const posixNorm = path.posix.normalize(slashNorm);
  return /(?:^|\/)logs\/resumes\/cv-[^/]+/.test(slashNorm) || /(?:^|\/)logs\/resumes\/cv-[^/]+/.test(posixNorm);
}

export function validateSafeWorkspaceRelativePath(relPath, {
  allowThirdParty = true,
  label = 'relative path',
} = {}) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return { valid: false, normalized: null, error: `${label} must be a non-empty relative path string.` };
  }
  if (/[\x00-\x1f\x7f"<>|?*]/.test(relPath)) {
    return { valid: false, normalized: null, error: `${label} contains forbidden control, quote, or wildcard characters.` };
  }
  const trimmed = relPath.trim();
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    return { valid: false, normalized: null, error: `${label} must be a workspace-relative path (absolute, drive-letter, or UNC paths are forbidden): "${relPath}".` };
  }
  if (trimmed.includes(':')) {
    return { valid: false, normalized: null, error: `${label} must be a clean workspace-relative path (colon/alternate data stream syntax is forbidden): "${relPath}".` };
  }
  const slashNorm = trimmed.replace(/\\/g, '/');
  if (slashNorm.startsWith('/') || slashNorm.includes('//')) {
    return { valid: false, normalized: null, error: `${label} contains invalid leading or empty path segments: "${relPath}".` };
  }
  const withoutTrailingSlash = slashNorm.length > 1 && slashNorm.endsWith('/') ? slashNorm.slice(0, -1) : slashNorm;
  const segments = withoutTrailingSlash.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return { valid: false, normalized: null, error: `${label} must not contain "." or ".." traversal segments: "${relPath}".` };
    }
  }
  const normalized = segments.join('/');
  if (!allowThirdParty && isThirdPartyCvPath(normalized)) {
    return { valid: false, normalized: null, error: `${label} references third-party CV path "${normalized}", which is isolated from owner records.` };
  }
  return { valid: true, normalized, error: null };
}

export function isSafeWorkspaceRelativePath(relPath, options = {}) {
  return validateSafeWorkspaceRelativePath(relPath, options).valid;
}

export function classifyCvRegistryEntryOwnership(entry, byId) {
  if (!isObj(entry) || !isNonEmptyString(entry.cv_version_id)) {
    return { isOwner: false, reason: 'malformed_cv_entry' };
  }
  const visited = new Set();
  let current = entry;

  while (current !== null) {
    if (!isObj(current) || !isNonEmptyString(current.cv_version_id)) {
      return { isOwner: false, reason: 'malformed_cv_entry' };
    }
    const id = current.cv_version_id.trim();
    if (visited.has(id)) {
      return { isOwner: false, reason: 'cyclic_cv_ancestry' };
    }
    visited.add(id);

    if (current.owner_scope !== 'owner') {
      return { isOwner: false, reason: 'third_party_owner_scope' };
    }
    if (current.local_ref_rel !== undefined && current.local_ref_rel !== null) {
      if (typeof current.local_ref_rel !== 'string') {
        return { isOwner: false, reason: 'third_party_cv_path' };
      }
      if (current.local_ref_rel.length > 0) {
        if (
          isThirdPartyCvPath(current.local_ref_rel) ||
          !validateSafeWorkspaceRelativePath(current.local_ref_rel, { allowThirdParty: false }).valid
        ) {
          return { isOwner: false, reason: 'third_party_cv_path' };
        }
      }
    }

    if (current.base_cv_version_id === undefined || current.base_cv_version_id === null || current.base_cv_version_id === '') {
      break;
    }
    if (typeof current.base_cv_version_id !== 'string' || current.base_cv_version_id.trim().length === 0) {
      return { isOwner: false, reason: 'malformed_base_cv_version_id' };
    }
    const nextId = current.base_cv_version_id.trim();
    const parent = byId instanceof Map ? byId.get(nextId) : null;
    if (!parent) {
      return { isOwner: false, reason: 'missing_base_cv_version_entry' };
    }
    current = parent;
  }

  return { isOwner: true, reason: null };
}

export function classifyApplicationOwnership(raw, cvVersionsRegistry = null) {
  if (cvVersionsRegistry !== null && cvVersionsRegistry !== undefined) {
    const regCheck = validateCvVersionsRegistry(cvVersionsRegistry);
    if (!regCheck.valid) {
      throw new Error(`Invalid CV versions registry: ${regCheck.errors.join('; ')}`);
    }
  }

  if (!isObj(raw)) {
    return { isOwner: false, isThirdPartyOrAmbiguous: false, reason: 'not_an_object' };
  }

  if (raw.provenance !== undefined && raw.provenance !== null) {
    if (!isObj(raw.provenance)) {
      return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'malformed_provenance' };
    }
    if (raw.provenance.third_party_subject === true) {
      return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'third_party_provenance_flag' };
    }
    if (raw.provenance.third_party_subject !== undefined && raw.provenance.third_party_subject !== false) {
      return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'ambiguous_provenance_flag' };
    }
  }

  const isUnsafeOrThirdPartyRel = val => {
    if (typeof val !== 'string') return true;
    if (val.length === 0) return false;
    if (val.trim().length === 0) return true;
    return isThirdPartyCvPath(val) || !validateSafeWorkspaceRelativePath(val, { allowThirdParty: false }).valid;
  };

  if (raw.cv_tailoring !== undefined && raw.cv_tailoring !== null) {
    if (!isObj(raw.cv_tailoring)) {
      return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'malformed_cv_tailoring' };
    }
    for (const relField of ['tailored_folder_rel', 'tailoring_notes_rel']) {
      const relVal = raw.cv_tailoring[relField];
      if (relVal !== undefined && relVal !== null) {
        if (isUnsafeOrThirdPartyRel(relVal)) {
          return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: `third_party_or_malformed_${relField}` };
        }
      }
    }
  }

  if (raw.screenshot !== undefined && raw.screenshot !== null) {
    if (isUnsafeOrThirdPartyRel(raw.screenshot)) {
      return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'third_party_or_malformed_screenshot' };
    }
  }
  if (isObj(raw.follow_up) && raw.follow_up.draft_rel !== undefined && raw.follow_up.draft_rel !== null) {
    if (isUnsafeOrThirdPartyRel(raw.follow_up.draft_rel)) {
      return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'third_party_or_malformed_draft_rel' };
    }
  }
  if (Array.isArray(raw.interviews)) {
    for (const iv of raw.interviews) {
      if (isObj(iv) && iv.dossier_rel !== undefined && iv.dossier_rel !== null) {
        if (isUnsafeOrThirdPartyRel(iv.dossier_rel)) {
          return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'third_party_or_malformed_dossier_rel' };
        }
      }
    }
  }
  if (Array.isArray(raw.assessments)) {
    for (const asmt of raw.assessments) {
      if (isObj(asmt) && asmt.blueprint_rel !== undefined && asmt.blueprint_rel !== null) {
        if (isUnsafeOrThirdPartyRel(asmt.blueprint_rel)) {
          return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'third_party_or_malformed_blueprint_rel' };
        }
      }
    }
  }

  let cvId = null;
  if (raw.cv_version_id !== undefined && raw.cv_version_id !== null) {
    if (typeof raw.cv_version_id !== 'string' || (raw.cv_version_id.length > 0 && raw.cv_version_id.trim().length === 0)) {
      return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'malformed_cv_version_id' };
    }
    if (raw.cv_version_id.trim().length > 0) {
      cvId = raw.cv_version_id.trim();
      if (isThirdPartyCvPath(cvId)) {
        return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'third_party_cv_version_id' };
      }
    }
  }

  let baseCvId = null;
  if (isObj(raw.cv_tailoring) && raw.cv_tailoring.base_cv_version_id !== undefined && raw.cv_tailoring.base_cv_version_id !== null) {
    const rawBase = raw.cv_tailoring.base_cv_version_id;
    if (typeof rawBase !== 'string' || (rawBase.length > 0 && rawBase.trim().length === 0)) {
      return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'malformed_base_cv_version_id' };
    }
    if (rawBase.trim().length > 0) {
      baseCvId = rawBase.trim();
      if (isThirdPartyCvPath(baseCvId)) {
        return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'third_party_base_cv_version_id' };
      }
    }
  }

  if (cvVersionsRegistry === null || cvVersionsRegistry === undefined) {
    if (cvId !== null || baseCvId !== null) {
      return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'missing_cv_versions_registry' };
    }
    return { isOwner: true, isThirdPartyOrAmbiguous: false, reason: null };
  }

  if (cvVersionsRegistry !== null && cvVersionsRegistry !== undefined) {
    const byId = new Map();
    for (const v of cvVersionsRegistry.versions) {
      if (isObj(v) && isNonEmptyString(v.cv_version_id)) {
        byId.set(v.cv_version_id.trim(), v);
      }
    }

    const appId = isUsableJobId(raw.job_id)
      ? computeApplicationId(raw.job_id)
      : (isNonEmptyString(raw.application_id) ? raw.application_id.trim() : null);
    const jobKey = isUsableJobId(raw.job_id) ? normalizeJobIdKey(raw.job_id) : null;
    for (const v of cvVersionsRegistry.versions) {
      if (!classifyCvRegistryEntryOwnership(v, byId).isOwner) {
        if (
          (appId && Array.isArray(v.application_ids) && v.application_ids.includes(appId)) ||
          (jobKey && isUsableJobId(v.tailoring_metadata?.target_job_id) && normalizeJobIdKey(v.tailoring_metadata.target_job_id) === jobKey)
        ) {
          return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'linked_from_third_party_cv_registry_entry' };
        }
      }
    }

    if (cvId !== null) {
      const primary = byId.get(cvId);
      if (!primary) {
        return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'missing_cv_version_in_registry' };
      }
      const ownCheck = classifyCvRegistryEntryOwnership(primary, byId);
      if (!ownCheck.isOwner) {
        return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: ownCheck.reason };
      }
      if (isObj(raw.cv_tailoring) && typeof raw.cv_tailoring.is_tailored === 'boolean') {
        const expectedKind = raw.cv_tailoring.is_tailored ? 'tailored' : 'generic';
        if (primary.kind !== expectedKind) {
          return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'conflicting_cv_kind' };
        }
      }
    }

    if (baseCvId !== null) {
      const baseEntry = byId.get(baseCvId);
      if (!baseEntry) {
        return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'missing_base_cv_version_in_registry' };
      }
      const baseCheck = classifyCvRegistryEntryOwnership(baseEntry, byId);
      if (!baseCheck.isOwner) {
        return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: baseCheck.reason };
      }
      if (cvId !== null) {
        const primary = byId.get(cvId);
        const regBase = isNonEmptyString(primary?.base_cv_version_id) ? primary.base_cv_version_id.trim() : null;
        if ((regBase !== null && regBase !== baseCvId) || (regBase === null && baseCvId !== primary.cv_version_id.trim())) {
          return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'contradicting_base_cv_version_id' };
        }
      }
    }
  }

  return { isOwner: true, isThirdPartyOrAmbiguous: false, reason: null };
}

export function isOwnerApplicationRecord(raw, cvVersionsRegistry = null) {
  return classifyApplicationOwnership(raw, cvVersionsRegistry).isOwner;
}

export function registerCvVersion(registry, entry) {
  const base = isObj(registry) && Array.isArray(registry.versions)
    ? { schema_version: '1.0', updated_at: registry.updated_at ?? null, versions: [...registry.versions] }
    : { schema_version: '1.0', updated_at: null, versions: [] };

  if (!isObj(entry)) {
    throw new Error('CV version entry must be an object.');
  }
  if (entry.owner_scope === 'third_party' || isThirdPartyCvPath(entry.local_ref_rel)) {
    throw new Error('Refusing to register third-party CV into owner CV version registry (third-party isolation enforced).');
  }
  if (entry.local_ref_rel !== undefined && entry.local_ref_rel !== null && entry.local_ref_rel !== '') {
    const refCheck = validateSafeWorkspaceRelativePath(entry.local_ref_rel, {
      allowThirdParty: false,
      label: 'CV local_ref_rel',
    });
    if (!refCheck.valid) {
      throw new Error(`Refusing unsafe CV local_ref_rel: ${refCheck.error}`);
    }
  }

  const existingIdx = base.versions.findIndex(v => v.cv_version_id === entry.cv_version_id);
  const existing = existingIdx >= 0 ? base.versions[existingIdx] : null;
  const nowIso = new Date().toISOString();

  // M5: Preserve existing created_at when updating an existing CV version
  const candidate = {
    cv_version_id: entry.cv_version_id,
    version_number: entry.version_number ?? existing?.version_number ?? 1,
    label: entry.label ?? existing?.label,
    kind: entry.kind ?? existing?.kind,
    owner_scope: 'owner',
    base_cv_version_id: entry.base_cv_version_id !== undefined ? entry.base_cv_version_id : (existing?.base_cv_version_id ?? null),
    content_sha256: entry.content_sha256 !== undefined ? entry.content_sha256 : (existing?.content_sha256 ?? null),
    persona_id: entry.persona_id !== undefined ? entry.persona_id : (existing?.persona_id ?? null),
    language: entry.language ?? existing?.language ?? 'en',
    created_at: entry.created_at ?? existing?.created_at ?? nowIso,
    updated_at: entry.updated_at ?? nowIso,
    local_ref_rel: entry.local_ref_rel !== undefined ? entry.local_ref_rel : (existing?.local_ref_rel ?? null),
    tailoring_metadata: entry.tailoring_metadata !== undefined ? entry.tailoring_metadata : (existing?.tailoring_metadata ?? null),
    ats_metrics: entry.ats_metrics !== undefined ? entry.ats_metrics : (existing?.ats_metrics ?? null),
    application_ids: Array.isArray(entry.application_ids) ? [...new Set(entry.application_ids)] : [],
  };

  if (existingIdx >= 0) {
    const mergedApps = [...new Set([...(existing.application_ids || []), ...candidate.application_ids])];
    base.versions[existingIdx] = { ...candidate, application_ids: mergedApps };
  } else {
    base.versions.push(candidate);
  }
  base.updated_at = nowIso;

  const check = validateCvVersionsRegistry(base);
  if (!check.valid) {
    throw new Error(`Invalid CV version registry after update: ${check.errors.join('; ')}`);
  }
  return base;
}

export function validateCareerInsights(doc) {
  const errors = [];
  const warnings = [];
  if (!isObj(doc)) {
    return { valid: false, errors: ['Career insights document must be a JSON object.'], warnings };
  }
  if (doc.schema_version !== undefined && doc.schema_version !== '2.0') {
    errors.push(`insights.schema_version must be "2.0" when provided.`);
  }
  const allowedTypes = new Set(['weekly', 'monthly', 'calibration', 'rejection_audit', 'all']);
  if (!allowedTypes.has(doc.type)) {
    errors.push(`insights.type "${doc.type}" is invalid.`);
  }
  if (!isNonEmptyString(doc.period)) errors.push('insights.period must be a non-empty string.');
  if (!isValidIsoDateTime(doc.generated_at)) errors.push('insights.generated_at must be a valid ISO-8601 date-time.');
  for (const k of ['scanned', 'applied']) {
    if (!Number.isInteger(doc[k]) || doc[k] < 0) errors.push(`insights.${k} must be an integer >= 0.`);
  }
  if (doc.prepared !== undefined && (!Number.isInteger(doc.prepared) || doc.prepared < 0)) {
    errors.push('insights.prepared must be an integer >= 0.');
  }
  if (doc.match_rate !== undefined && doc.match_rate !== null && (typeof doc.match_rate !== 'number' || !Number.isFinite(doc.match_rate) || doc.match_rate < 0 || doc.match_rate > 1)) {
    errors.push('insights.match_rate must be a number in 0..1 or null.');
  }
  if (doc.avg_match_score !== undefined && doc.avg_match_score !== null && (typeof doc.avg_match_score !== 'number' || !Number.isFinite(doc.avg_match_score) || doc.avg_match_score < 0 || doc.avg_match_score > 10)) {
    errors.push('insights.avg_match_score must be a number in 0..10 or null.');
  }
  for (const skKey of ['top_skills', 'skill_gaps']) {
    if (doc[skKey] !== undefined) {
      if (!Array.isArray(doc[skKey])) {
        errors.push(`insights.${skKey} must be an array.`);
      } else {
        doc[skKey].forEach((item, idx) => {
          if (!isObj(item) || !isNonEmptyString(item.skill) || !Number.isInteger(item.count) || item.count < 0 || Object.keys(item).some(k => k !== 'skill' && k !== 'count')) {
            errors.push(`insights.${skKey}[${idx}] must be { skill: non-empty string, count: int >= 0 }.`);
          }
        });
      }
    }
  }
  if (doc.recommendations !== undefined && (!Array.isArray(doc.recommendations) || doc.recommendations.some(r => typeof r !== 'string'))) {
    errors.push('insights.recommendations must be an array of strings.');
  }
  if (doc.notion_synced !== undefined && typeof doc.notion_synced !== 'boolean') {
    errors.push('insights.notion_synced must be a boolean.');
  }
  if (doc.intelligence !== undefined) {
    if (!isObj(doc.intelligence)) {
      errors.push('insights.intelligence must be an object.');
    } else {
      checkAllowedKeys(doc.intelligence, INSIGHTS_INTELLIGENCE_KEYS, 'insights.intelligence', errors);
      if (!isObj(doc.intelligence.deterministic_facts)) {
        errors.push('insights.intelligence.deterministic_facts must be an object.');
      }
      const suf = doc.intelligence.sample_sufficiency;
      if (!isObj(suf)) {
        errors.push('insights.intelligence.sample_sufficiency must be an object.');
      } else {
        checkAllowedKeys(suf, SAMPLE_SUFFICIENCY_KEYS, 'insights.intelligence.sample_sufficiency', errors);
        if (!Number.isInteger(suf.submitted_n) || suf.submitted_n < 0 || !Number.isInteger(suf.decided_n) || suf.decided_n < 0 || !Number.isInteger(suf.min_threshold) || suf.min_threshold < 1 || typeof suf.sufficient !== 'boolean') {
          errors.push('insights.intelligence.sample_sufficiency must contain submitted_n >= 0, decided_n >= 0, min_threshold >= 1, and boolean sufficient.');
        }
      }
      for (const aiKey of ['ai_interpretations', 'hypotheses', 'recommended_actions']) {
        if (doc.intelligence[aiKey] !== undefined) {
          if (!Array.isArray(doc.intelligence[aiKey])) {
            errors.push(`insights.intelligence.${aiKey} must be an array.`);
          } else {
            doc.intelligence[aiKey].forEach((st, idx) => {
              const sLabel = `insights.intelligence.${aiKey}[${idx}]`;
              if (!isObj(st)) {
                errors.push(`${sLabel} must be an object.`);
                return;
              }
              checkAllowedKeys(st, AI_STATEMENT_KEYS, sLabel, errors);
              if (!isNonEmptyString(st.claim)) errors.push(`${sLabel}.claim must be a non-empty string.`);
              if (!Array.isArray(st.evidence_refs) || st.evidence_refs.some(e => !isNonEmptyString(e))) {
                errors.push(`${sLabel}.evidence_refs must be an array of non-empty strings.`);
              }
              if (st.confidence !== undefined && !AI_CONFIDENCE_VALUES.has(st.confidence)) {
                errors.push(`${sLabel}.confidence "${st.confidence}" is invalid.`);
              }
            });
          }
        }
      }
    }
  }
  return { valid: errors.length === 0, errors, warnings };
}

export function validateDailyRun(doc) {
  const errors = [];
  const warnings = [];
  if (!isObj(doc)) {
    return { valid: false, errors: ['Daily run document must be a JSON object.'], warnings };
  }
  if (typeof doc.run_id !== 'string' || !RUN_ID_RE.test(doc.run_id)) {
    errors.push('daily_run.run_id must match YYYY-MM-DD.');
  }
  if (!isValidIsoDateTime(doc.started_at)) errors.push('daily_run.started_at must be a valid ISO-8601 date-time.');
  if (doc.finished_at !== undefined && doc.finished_at !== null && !isValidIsoDateTime(doc.finished_at)) {
    errors.push('daily_run.finished_at must be a valid ISO-8601 date-time or null.');
  }
  if (typeof doc.dry_run !== 'boolean') errors.push('daily_run.dry_run must be a boolean.');
  if (!new Set(['running', 'completed', 'aborted']).has(doc.status)) {
    errors.push(`daily_run.status "${doc.status}" is invalid.`);
  }
  if (!isObj(doc.counts)) {
    errors.push('daily_run.counts must be an object.');
  } else {
    for (const k of ['scanned', 'applied', 'dry_run', 'needs_review', 'skipped', 'failed']) {
      if (!Number.isInteger(doc.counts[k]) || doc.counts[k] < 0) {
        errors.push(`daily_run.counts.${k} must be an integer >= 0.`);
      }
    }
    if (doc.counts.prepared !== undefined && (!Number.isInteger(doc.counts.prepared) || doc.counts.prepared < 0)) {
      errors.push('daily_run.counts.prepared must be an integer >= 0.');
    }
  }
  for (const arrK of ['platforms', 'errors']) {
    if (doc[arrK] !== undefined && (!Array.isArray(doc[arrK]) || doc[arrK].some(s => typeof s !== 'string'))) {
      errors.push(`daily_run.${arrK} must be an array of strings.`);
    }
  }
  if (doc.steps !== undefined) {
    if (!Array.isArray(doc.steps)) {
      errors.push('daily_run.steps must be an array.');
    } else {
      doc.steps.forEach((step, idx) => {
        if (!isObj(step) || !isValidIsoDateTime(step.at) || !isNonEmptyString(step.step) || (step.detail !== undefined && typeof step.detail !== 'string')) {
          errors.push(`daily_run.steps[${idx}] must have valid ISO at, non-empty step, and optional string detail.`);
        }
      });
    }
  }
  if (doc.notes !== undefined && typeof doc.notes !== 'string') {
    errors.push('daily_run.notes must be a string.');
  }
  return { valid: errors.length === 0, errors, warnings };
}

export function validateSessionCheckpoint(doc) {
  const errors = [];
  const warnings = [];
  if (!isObj(doc)) {
    return { valid: false, errors: ['Session checkpoint document must be a JSON object.'], warnings };
  }
  checkAllowedKeys(doc, SESSION_CHECKPOINT_KEYS, 'session_checkpoint', errors);

  if (doc.kind !== 'session_checkpoint') {
    errors.push('session_checkpoint.kind must be "session_checkpoint".');
  }
  if (doc.version !== 1) {
    errors.push('session_checkpoint.version must be 1.');
  }
  if (typeof doc.run_id !== 'string' || !RUN_ID_RE.test(doc.run_id)) {
    errors.push('session_checkpoint.run_id must match YYYY-MM-DD.');
  }
  if (!isValidIsoDateTime(doc.updated_at)) {
    errors.push('session_checkpoint.updated_at must be a valid ISO-8601 date-time.');
  }
  if (!RUN_PHASE_SET.has(doc.phase)) {
    errors.push(`session_checkpoint.phase "${doc.phase}" is invalid. Expected one of: ${RUN_PHASES.join(', ')}.`);
  }
  if (!WORKFLOW_MODE_SET.has(doc.workflow_mode)) {
    errors.push(`session_checkpoint.workflow_mode "${doc.workflow_mode}" is invalid. Expected one of: ${WORKFLOW_MODES.join(', ')}.`);
  }
  if (typeof doc.dry_run !== 'boolean') {
    errors.push('session_checkpoint.dry_run must be a boolean.');
  }
  if (doc.approval_mode !== 'approve_before_submit') {
    errors.push('session_checkpoint.approval_mode must be "approve_before_submit".');
  }
  if (doc.submission_authorized !== undefined && doc.submission_authorized !== false) {
    errors.push('session_checkpoint.submission_authorized must always be false; checkpoints never authorize submission.');
  }
  if (doc.approval_expired_on_resume !== undefined && typeof doc.approval_expired_on_resume !== 'boolean') {
    errors.push('session_checkpoint.approval_expired_on_resume must be a boolean when provided.');
  }

  if (!isObj(doc.caps)) {
    errors.push('session_checkpoint.caps must be an object.');
  } else {
    checkAllowedKeys(doc.caps, SESSION_CHECKPOINT_CAPS_KEYS, 'session_checkpoint.caps', errors);
    for (const k of ['effective_daily_cap', 'applied_today', 'reserved_unresolved']) {
      if (!Number.isInteger(doc.caps[k]) || doc.caps[k] < 0) {
        errors.push(`session_checkpoint.caps.${k} must be an integer >= 0.`);
      }
    }
    if (!isObj(doc.caps.per_platform_applied)) {
      errors.push('session_checkpoint.caps.per_platform_applied must be an object.');
    } else {
      for (const [plat, cnt] of Object.entries(doc.caps.per_platform_applied)) {
        if (!isNonEmptyString(plat) || !Number.isInteger(cnt) || cnt < 0) {
          errors.push(`session_checkpoint.caps.per_platform_applied["${plat}"] must be an integer >= 0.`);
        }
      }
    }
  }

  const processedKeys = new Set();
  if (!Array.isArray(doc.processed_job_ids)) {
    errors.push('session_checkpoint.processed_job_ids must be an array.');
  } else {
    doc.processed_job_ids.forEach((id, idx) => {
      if (!isUsableJobId(id)) {
        errors.push(`session_checkpoint.processed_job_ids[${idx}] must be a non-empty job_id string.`);
        return;
      }
      const key = normalizeJobIdKey(id);
      if (processedKeys.has(key)) {
        errors.push(`session_checkpoint.processed_job_ids[${idx}] is a duplicate of "${id}".`);
      }
      processedKeys.add(key);
    });
  }

  const queueKeys = new Set();
  if (!Array.isArray(doc.queue)) {
    errors.push('session_checkpoint.queue must be an array.');
  } else {
    if ((doc.phase === 'finished' || doc.phase === 'aborted') && doc.queue.length > 0) {
      errors.push(`session_checkpoint.queue must be empty when phase is "${doc.phase}".`);
    }
    doc.queue.forEach((id, idx) => {
      if (!isUsableJobId(id)) {
        errors.push(`session_checkpoint.queue[${idx}] must be a non-empty job_id string.`);
        return;
      }
      const key = normalizeJobIdKey(id);
      if (queueKeys.has(key)) {
        errors.push(`session_checkpoint.queue[${idx}] is a duplicate of "${id}".`);
      }
      if (processedKeys.has(key)) {
        errors.push(`session_checkpoint.queue[${idx}] ("${id}") cannot also appear in processed_job_ids.`);
      }
      queueKeys.add(key);
    });
  }

  if (!Array.isArray(doc.awaiting_owner)) {
    errors.push('session_checkpoint.awaiting_owner must be an array.');
  } else {
    doc.awaiting_owner.forEach((item, idx) => {
      const label = `session_checkpoint.awaiting_owner[${idx}]`;
      if (!isObj(item)) {
        errors.push(`${label} must be an object.`);
        return;
      }
      checkAllowedKeys(item, AWAITING_OWNER_ITEM_KEYS, label, errors);
      if (!isUsableJobId(item.job_id)) {
        errors.push(`${label}.job_id must be a non-empty job_id string.`);
      }
      if (!isNonEmptyString(item.question)) {
        errors.push(`${label}.question must be a non-empty string.`);
      } else if (CHECKPOINT_SECRET_TOKEN_RE.test(item.question)) {
        errors.push(`${label}.question contains a prohibited credential or token pattern.`);
      }
    });
  }

  if (!isNullableString(doc.batch_selection)) {
    errors.push('session_checkpoint.batch_selection must be a string or null.');
  } else if (typeof doc.batch_selection === 'string' && CHECKPOINT_SECRET_TOKEN_RE.test(doc.batch_selection)) {
    errors.push('session_checkpoint.batch_selection contains a prohibited credential or token pattern.');
  }

  if (!Number.isInteger(doc.consecutive_errors) || doc.consecutive_errors < 0) {
    errors.push('session_checkpoint.consecutive_errors must be an integer >= 0.');
  }
  if (typeof doc.next_action !== 'string') {
    errors.push('session_checkpoint.next_action must be a string.');
  } else if (CHECKPOINT_SECRET_TOKEN_RE.test(doc.next_action)) {
    errors.push('session_checkpoint.next_action contains a prohibited credential or token pattern.');
  }
  if (typeof doc.notes !== 'string') {
    errors.push('session_checkpoint.notes must be a string.');
  } else if (CHECKPOINT_SECRET_TOKEN_RE.test(doc.notes)) {
    errors.push('session_checkpoint.notes contains a prohibited credential or token pattern.');
  }

  return { valid: errors.length === 0, errors, warnings };
}

function createVerifiedBackup(root, logPath, sourceBytes, home) {
  const backupsParent = path.join(root, 'logs', 'backups');
  refuseSymlink(backupsParent, root, home);
  fs.mkdirSync(backupsParent, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(4).toString('hex');
  const destDir = path.join(backupsParent, `backup-migrate-${stamp}-${suffix}`);
  refuseSymlink(destDir, root, home);
  fs.mkdirSync(destDir, { recursive: false });

  const backupWarnings = [];
  try {
    const backupLogPath = path.join(destDir, 'logs', 'applications-log.json');
    writeAtomic(backupLogPath, sourceBytes, { mode: 0o600, boundary: root, home });

    // Snapshot sibling core log files non-destructively (warn if an unrelated sibling log is corrupt)
    for (const rel of ['logs/skipped-jobs.json', 'logs/circuit-breaker.json', 'logs/cv-versions.json', 'logs/sync-state.json']) {
      const src = path.join(root, rel);
      if (!fs.existsSync(src)) continue;
      refuseSymlink(src, root, home);
      const bytes = fs.readFileSync(src);
      try {
        JSON.parse(bytes.toString('utf8'));
      } catch (e) {
        backupWarnings.push(`Skipped corrupt sibling log ${rel} during backup (${e.message}).`);
        continue;
      }
      writeAtomic(path.join(destDir, rel), bytes, { mode: 0o600, boundary: root, home });
    }

    // Re-read & cryptographically verify backed-up applications-log.json before allowing migration writes
    if (!fs.existsSync(backupLogPath)) {
      throw new Error(`Backup verification failed: ${backupLogPath} was not written.`);
    }
    const verifyBytes = fs.readFileSync(backupLogPath);
    const srcHash = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    const bakHash = crypto.createHash('sha256').update(verifyBytes).digest('hex');
    if (srcHash !== bakHash) {
      throw new Error('Backup verification failed: SHA-256 mismatch between live ledger and backup copy.');
    }
    JSON.parse(verifyBytes.toString('utf8'));
    return { backupDir: destDir, backupLogPath, sha256: bakHash, backupWarnings };
  } catch (err) {
    // Clean up incomplete backup directory if backup creation/verification fails
    try {
      fs.rmSync(destDir, { recursive: true, force: true });
    } catch { /* preserve primary backup error */ }
    throw err;
  }
}

export function migrateApplicationsLedger(root, { apply = false, home = os.homedir(), _beforeWriteHook = null, _afterWriteHook = null } = {}) {
  const logPath = path.join(root, 'logs', 'applications-log.json');
  refuseSymlink(logPath, root, home);

  if (!fs.existsSync(logPath)) {
    throw new Error(`Application ledger not found: ${logPath}`);
  }

  const sourceBytes = fs.readFileSync(logPath);
  const sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
  let parsed;
  try {
    parsed = JSON.parse(sourceBytes.toString('utf8'));
  } catch (err) {
    throw new Error(`Corrupt JSON in ${logPath}: ${err.message}. Restore from logs/backups/ before migrating.`);
  }

  // Strict pre-migration job_id usability & uniqueness gate (abort on missing/duplicate IDs)
  const idCheck = checkUniqueUsableJobIds(parsed);
  if (!idCheck.valid) {
    throw new Error(`Migration aborted (job_id integrity check failed):\n- ${idCheck.errors.join('\n- ')}`);
  }

  const migrated = [];
  let changedCount = 0;
  let alreadyV2Count = 0;
  const statusRemaps = [];

  for (const raw of parsed) {
    const next = normalizeApplicationRecord(raw);
    const same = JSON.stringify(raw) === JSON.stringify(next);
    if (same) {
      alreadyV2Count++;
    } else {
      changedCount++;
      if (raw.status !== next.status) {
        statusRemaps.push({ job_id: raw.job_id, from: raw.status, to: next.status });
      }
    }
    migrated.push(next);
  }

  const postValidation = validateApplicationLedger(migrated);
  if (!postValidation.valid) {
    throw new Error(`Migration aborted (post-normalization validation failed):\n- ${postValidation.errors.join('\n- ')}`);
  }

  // Dry-run default: strictly zero disk writes
  if (!apply) {
    return {
      mode: 'dry_run',
      applied: false,
      idempotent_no_op: changedCount === 0,
      ledger_path: logPath,
      total_records: parsed.length,
      to_enrich: changedCount,
      already_v2: alreadyV2Count,
      status_remaps: statusRemaps,
      backup_dir: null,
      backup_log_path: null,
      backup_warnings: [],
    };
  }

  // Idempotent no-op when all records are already normalized at v2.0
  if (changedCount === 0) {
    return {
      mode: 'apply',
      applied: false,
      idempotent_no_op: true,
      ledger_path: logPath,
      total_records: parsed.length,
      to_enrich: 0,
      already_v2: alreadyV2Count,
      status_remaps: [],
      backup_dir: null,
      backup_log_path: null,
      backup_warnings: [],
    };
  }

  // Backup-first with SHA-256 verification before touching live file
  const backup = createVerifiedBackup(root, logPath, sourceBytes, home);
  const nextText = JSON.stringify(migrated, null, 2) + '\n';

  if (typeof _beforeWriteHook === 'function') {
    _beforeWriteHook({ logPath, backup });
  }

  // M2: Protect against concurrent source changes (TOCTOU) before replacing live ledger
  const liveBytesNow = fs.readFileSync(logPath);
  const liveShaNow = crypto.createHash('sha256').update(liveBytesNow).digest('hex');
  if (liveShaNow !== sourceSha256) {
    throw new Error(
      `Concurrent modification detected in ${logPath} during migration; aborting without overwriting (pre-migration backup preserved at ${backup.backupLogPath}).`,
    );
  }

  writeAtomic(logPath, nextText, { mode: 0o600, boundary: root, home });

  if (typeof _afterWriteHook === 'function') {
    _afterWriteHook({ logPath, backup });
  }

  // Re-read written file to verify post-write integrity; perform SHA-256-verified atomic restore if invalid
  let verifyWritten;
  try {
    const reread = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    verifyWritten = validateApplicationLedger(reread);
  } catch (readErr) {
    verifyWritten = { valid: false, errors: [readErr.message] };
  }
  if (!verifyWritten.valid) {
    const validationDetail = verifyWritten.errors.join('; ');
    let restoreVerified = false;
    let restoreFailureReason = null;
    try {
      if (!fs.existsSync(backup.backupLogPath)) {
        throw new Error('backup file is missing');
      }
      const backupBytes = fs.readFileSync(backup.backupLogPath);
      const currentBackupSha = crypto.createHash('sha256').update(backupBytes).digest('hex');
      if (currentBackupSha !== backup.sha256 || currentBackupSha !== sourceSha256) {
        throw new Error(`backup SHA-256 verification failed (expected ${backup.sha256}, got ${currentBackupSha})`);
      }
      JSON.parse(backupBytes.toString('utf8'));
      writeAtomic(logPath, backupBytes, { mode: 0o600, boundary: root, home });
      const restoredBytes = fs.readFileSync(logPath);
      const restoredSha = crypto.createHash('sha256').update(restoredBytes).digest('hex');
      if (restoredSha !== sourceSha256) {
        throw new Error(`post-restore live ledger SHA-256 mismatch (expected ${sourceSha256}, got ${restoredSha})`);
      }
      restoreVerified = true;
    } catch (restoreErr) {
      restoreFailureReason = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
    }

    if (restoreVerified) {
      throw new Error(
        `Post-write ledger verification failed (auto-restored and SHA-256 verified from backup ${backup.backupLogPath}): ${validationDetail}`,
      );
    }
    throw new Error(
      `Post-write ledger verification failed (${validationDetail}). AUTO-RESTORE FAILED — live ledger may be invalid; manual recovery required from ${backup.backupLogPath} (restore error: ${restoreFailureReason}).`,
    );
  }

  return {
    mode: 'apply',
    applied: true,
    idempotent_no_op: false,
    ledger_path: logPath,
    total_records: migrated.length,
    to_enrich: changedCount,
    already_v2: alreadyV2Count,
    status_remaps: statusRemaps,
    backup_dir: backup.backupDir,
    backup_log_path: backup.backupLogPath,
    backup_sha256: backup.sha256,
    backup_warnings: backup.backupWarnings,
  };
}

export function listOwnerCvVersions(root, { home = os.homedir() } = {}) {
  const regPath = path.join(root, 'logs', 'cv-versions.json');
  const logPath = path.join(root, 'logs', 'applications-log.json');

  let registry = { schema_version: '1.0', updated_at: null, versions: [] };
  let registryExists = false;
  if (fs.existsSync(regPath)) {
    refuseSymlink(regPath, root, home);
    registryExists = true;
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    const check = validateCvVersionsRegistry(parsed);
    if (!check.valid) {
      throw new Error(`Invalid logs/cv-versions.json: ${check.errors.join('; ')}`);
    }
    registry = parsed;
  }

  const byId = new Map();
  for (const v of registry.versions) {
    if (isObj(v) && isNonEmptyString(v.cv_version_id)) {
      byId.set(v.cv_version_id.trim(), v);
    }
  }

  const linkedCounts = new Map();
  if (fs.existsSync(logPath)) {
    refuseSymlink(logPath, root, home);
    const rawApps = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    const apps = Array.isArray(rawApps) ? rawApps : (isObj(rawApps) && Array.isArray(rawApps.applications) ? rawApps.applications : []);
    for (const app of apps) {
      if (!isOwnerApplicationRecord(app, registryExists ? registry : null)) continue;
      if (isNonEmptyString(app.cv_version_id)) {
        linkedCounts.set(app.cv_version_id.trim(), (linkedCounts.get(app.cv_version_id.trim()) || 0) + 1);
      }
    }
  }

  const ownerVersions = [];
  let thirdPartyExcluded = 0;
  for (const v of registry.versions) {
    if (!classifyCvRegistryEntryOwnership(v, byId).isOwner) {
      thirdPartyExcluded++;
      continue;
    }
    const ledgerCount = linkedCounts.get(v.cv_version_id) || 0;
    const explicitCount = Array.isArray(v.application_ids) ? v.application_ids.length : 0;
    ownerVersions.push({
      cv_version_id: v.cv_version_id,
      version_number: v.version_number,
      label: v.label,
      kind: v.kind,
      base_cv_version_id: v.base_cv_version_id ?? null,
      persona_id: v.persona_id ?? null,
      language: v.language ?? 'en',
      created_at: v.created_at,
      updated_at: v.updated_at ?? null,
      ats_metrics: v.ats_metrics ?? null,
      linked_applications_count: Math.max(ledgerCount, explicitCount),
    });
  }

  return {
    registry_exists: registryExists,
    total_owner_versions: ownerVersions.length,
    third_party_excluded: thirdPartyExcluded,
    versions: ownerVersions,
  };
}


export const RUN_PHASES = Object.freeze([
  'readiness',
  'discovery',
  'triage',
  'awaiting_owner',
  'applying',
  'logging',
  'reporting',
  'finished',
  'aborted',
]);
export const RUN_PHASE_SET = new Set(RUN_PHASES);

export const WORKFLOW_MODES = Object.freeze([
  'batch_review_first',
  'direct_auto',
]);
export const WORKFLOW_MODE_SET = new Set(WORKFLOW_MODES);

const SESSION_CHECKPOINT_KEYS = new Set([
  'kind',
  'version',
  'run_id',
  'updated_at',
  'phase',
  'workflow_mode',
  'dry_run',
  'approval_mode',
  'submission_authorized',
  'approval_expired_on_resume',
  'caps',
  'processed_job_ids',
  'queue',
  'awaiting_owner',
  'batch_selection',
  'consecutive_errors',
  'next_action',
  'notes',
]);
const SESSION_CHECKPOINT_CAPS_KEYS = new Set([
  'effective_daily_cap',
  'applied_today',
  'reserved_unresolved',
  'per_platform_applied',
]);
const AWAITING_OWNER_ITEM_KEYS = new Set(['job_id', 'question']);
const CHECKPOINT_SECRET_TOKEN_RE = /\b(?:ntn_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}|li_at=|session_cookie=)\b/i;
