// Zero-dependency Freelance Mission Control CRM Core Store, Schema Validator,
// Single-Writer Lock, Backup/Recovery & Legacy Markdown Migration Engine.
// Uses Node.js built-in modules only. Local-first private storage under logs/freelance/.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  isObj,
  isWithinDir,
  refuseSymlink,
  writeAtomic,
  sleepSync,
} from './fs-safety.mjs';

export const FREELANCE_SCHEMA_VERSION = '1.0';
export const FREELANCE_STORE_REL = 'logs/freelance/mission-control.json';
export const FREELANCE_LOCK_REL = 'logs/freelance/.mission-control.lock';
export const FREELANCE_BACKUP_DIR_REL = 'logs/freelance/backups';
export const FREELANCE_ANALYTICS_DIR_REL = 'logs/freelance/analytics';
export const LEGACY_TRACKER_REL = 'tracker/freelance-proposals.md';

const DEFAULT_LOCK_STALE_MS = 10 * 60 * 1000;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

export const OPPORTUNITY_STATUSES = Object.freeze([
  'discovered',
  'evaluated',
  'shortlisted',
  'proposal_drafted',
  'proposal_submitted',
  'negotiating',
  'won',
  'lost',
  'rejected',
  'skipped',
  'archived',
]);

export const PROPOSAL_STATUSES = Object.freeze([
  'draft',
  'ready_for_approval',
  'approved',
  'submitted',
  'shortlisted',
  'negotiating',
  'accepted',
  'rejected',
  'withdrawn',
  'expired',
]);

export const PROJECT_STATUSES = Object.freeze([
  'onboarding',
  'active',
  'in_review',
  'revision_requested',
  'delivered',
  'completed',
  'on_hold',
  'cancelled',
  'disputed',
]);

export const PAYMENT_STATUSES = Object.freeze([
  'scheduled',
  'invoiced',
  'partial',
  'paid',
  'overdue',
  'cancelled',
]);

export const BUDGET_TYPES = Object.freeze(['fixed', 'hourly', 'retainer', 'unknown']);
export const BUDGET_PERIODS = Object.freeze(['project', 'hour', 'month', 'unknown']);
export const PRICING_MODELS = Object.freeze(['fixed', 'hourly', 'milestone', 'retainer', 'unknown']);
export const CLIENT_COMM_CHANNELS = Object.freeze(['on_platform', 'off_platform_requested', 'unknown']);
export const CONVERSATION_DIRECTIONS = Object.freeze(['inbound', 'outbound_draft', 'outbound_sent', 'note']);
export const RESPONSE_TYPES = Object.freeze([
  'question',
  'shortlist',
  'counter_offer',
  'acceptance',
  'rejection',
  'ghosted',
  'follow_up',
  'other',
]);
export const FOLLOWUP_STATUSES = Object.freeze(['none', 'scheduled', 'overdue', 'completed', 'cancelled']);
export const PROPOSAL_VERSION_DECISIONS = Object.freeze([
  'draft',
  'revised',
  'approved',
  'submitted',
  'superseded',
  'withdrawn',
]);
export const MILESTONE_STATUSES = Object.freeze(['pending', 'in_progress', 'submitted', 'approved', 'paid']);
export const TASK_STATUSES = Object.freeze(['todo', 'in_progress', 'done', 'blocked']);
export const REVISION_SCOPE_IMPACTS = Object.freeze(['in_scope', 'out_of_scope', 'unknown']);
export const REVISION_STATUSES = Object.freeze(['open', 'addressed', 'approved']);
export const EVIDENCE_TYPES = Object.freeze([
  'deliverable_file',
  'repository_commit',
  'staging_url',
  'client_signoff',
  'handoff_note',
  'other',
]);

export const OPPORTUNITY_TRANSITIONS = Object.freeze({
  discovered: Object.freeze(['evaluated', 'shortlisted', 'proposal_drafted', 'skipped', 'rejected', 'archived']),
  evaluated: Object.freeze(['shortlisted', 'proposal_drafted', 'skipped', 'rejected', 'archived']),
  shortlisted: Object.freeze(['evaluated', 'proposal_drafted', 'skipped', 'rejected', 'archived']),
  proposal_drafted: Object.freeze(['shortlisted', 'proposal_submitted', 'skipped', 'rejected', 'archived']),
  proposal_submitted: Object.freeze(['negotiating', 'won', 'lost', 'rejected', 'archived']),
  negotiating: Object.freeze(['won', 'lost', 'rejected', 'archived']),
  won: Object.freeze(['archived']),
  lost: Object.freeze(['archived']),
  rejected: Object.freeze(['archived']),
  skipped: Object.freeze(['evaluated', 'shortlisted', 'archived']),
  archived: Object.freeze([]),
});

export const PROPOSAL_TRANSITIONS = Object.freeze({
  draft: Object.freeze(['ready_for_approval', 'withdrawn']),
  ready_for_approval: Object.freeze(['draft', 'approved', 'withdrawn']),
  approved: Object.freeze(['draft', 'ready_for_approval', 'submitted', 'withdrawn']),
  submitted: Object.freeze(['shortlisted', 'negotiating', 'accepted', 'rejected', 'withdrawn', 'expired']),
  shortlisted: Object.freeze(['negotiating', 'accepted', 'rejected', 'withdrawn', 'expired']),
  negotiating: Object.freeze(['accepted', 'rejected', 'withdrawn', 'expired']),
  accepted: Object.freeze([]),
  rejected: Object.freeze([]),
  withdrawn: Object.freeze([]),
  expired: Object.freeze([]),
});

export const PROJECT_TRANSITIONS = Object.freeze({
  onboarding: Object.freeze(['active', 'on_hold', 'cancelled']),
  active: Object.freeze(['in_review', 'delivered', 'on_hold', 'disputed', 'cancelled']),
  in_review: Object.freeze(['revision_requested', 'delivered', 'completed', 'disputed', 'on_hold']),
  revision_requested: Object.freeze(['active', 'in_review', 'delivered', 'disputed', 'cancelled']),
  delivered: Object.freeze(['revision_requested', 'completed', 'disputed']),
  on_hold: Object.freeze(['onboarding', 'active', 'in_review', 'cancelled']),
  disputed: Object.freeze(['active', 'delivered', 'completed', 'cancelled']),
  completed: Object.freeze([]),
  cancelled: Object.freeze([]),
});

const OPPORTUNITY_STATUS_SET = new Set(OPPORTUNITY_STATUSES);
const PROPOSAL_STATUS_SET = new Set(PROPOSAL_STATUSES);
const PROJECT_STATUS_SET = new Set(PROJECT_STATUSES);
const PAYMENT_STATUS_SET = new Set(PAYMENT_STATUSES);

// ---------------- Basic helpers ----------------

export function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

export function isValidIsoDateTime(v) {
  return typeof v === 'string' && ISO_DATETIME_RE.test(v) && !Number.isNaN(Date.parse(v));
}

export function normalizeIsoTimestamp(raw, { field = 'timestamp', allowNull = true } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (allowNull) return null;
    throw new Error(`${field} is required and must be a valid ISO date/datetime.`);
  }
  const s = String(raw).trim();
  if (ISO_DATE_RE.test(s)) {
    const dt = `${s}T00:00:00.000Z`;
    if (Number.isNaN(Date.parse(dt))) throw new Error(`Invalid ${field}: "${raw}".`);
    return dt;
  }
  if (!isValidIsoDateTime(s)) {
    throw new Error(`Invalid ${field}: "${raw}". Expected ISO-8601 date (YYYY-MM-DD) or datetime.`);
  }
  return new Date(s).toISOString();
}

export function normalizeCurrency(raw, fallback = 'USD') {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const s = String(raw).trim().toUpperCase();
  const symbolMap = { $: 'USD', 'US$': 'USD', '€': 'EUR', '£': 'GBP', 'EGP': 'EGP', 'SAR': 'SAR', 'AED': 'AED' };
  const mapped = symbolMap[s] || s;
  if (!CURRENCY_RE.test(mapped)) {
    throw new Error(`Invalid currency code "${raw}". Expected 3-letter ISO code (e.g. USD, EUR, EGP).`);
  }
  return mapped;
}

export function slugify(v) {
  return String(v || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06FF]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item';
}

export function normalizeOpportunityUrl(rawUrl) {
  if (!isNonEmptyString(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  try {
    const u = new URL(trimmed);
    if (!/^https?:$/i.test(u.protocol)) {
      throw new Error(`Unsupported URL protocol "${u.protocol}". Only http/https URLs are allowed.`);
    }
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    // Strip common tracking query params while preserving meaningful IDs
    const keepParams = new URLSearchParams();
    for (const [k, val] of u.searchParams.entries()) {
      if (/^(?:utm_|ref$|fbclid$|gclid$)/i.test(k)) continue;
      keepParams.append(k, val);
    }
    keepParams.sort();
    const qs = keepParams.toString();
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathname}${qs ? `?${qs}` : ''}`;
  } catch (err) {
    if (err.message.includes('Unsupported URL protocol')) throw err;
    throw new Error(`Invalid opportunity URL "${rawUrl}".`);
  }
}

export function computeEntityId(prefix, seed) {
  const hash = crypto.createHash('sha256').update(String(seed), 'utf8').digest('hex').slice(0, 12);
  return `${prefix}_${hash}`;
}

export function computeOpportunitySourceKey({ url = null, platform = 'unknown', title = '', clientName = '' } = {}) {
  const normUrl = url ? normalizeOpportunityUrl(url) : null;
  if (normUrl) return `url::${normUrl.toLowerCase()}`;
  const p = slugify(platform || 'unknown');
  const t = slugify(title || 'untitled');
  const c = slugify(clientName || 'unknown');
  return `meta::${p}::${t}::${c}`;
}

export function computeOpportunityFingerprint(platform, title) {
  return `${slugify(platform || 'unknown')}::${slugify(title || 'untitled')}`;
}

export function computeClientId(platform, name, profileUrl = null) {
  const seed = profileUrl
    ? `url::${normalizeOpportunityUrl(profileUrl).toLowerCase()}`
    : `client::${slugify(platform || 'unknown')}::${slugify(name || 'unknown')}`;
  return computeEntityId('fcli', seed);
}

export function makeStatusEvent(fromStatus, toStatus, { at = new Date().toISOString(), source = 'cli', notes = '' } = {}) {
  const ts = normalizeIsoTimestamp(at, { field: 'event.at', allowNull: false });
  const seed = `${fromStatus || 'null'}->${toStatus}@${ts}:${crypto.randomBytes(4).toString('hex')}`;
  return {
    event_id: computeEntityId('fevt', seed),
    from_status: fromStatus ?? null,
    to_status: toStatus,
    at: ts,
    source: String(source || 'cli').trim(),
    notes: String(notes || '').trim(),
  };
}

export function createEmptyFreelanceStore(nowIso = new Date().toISOString()) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  return {
    schema_version: FREELANCE_SCHEMA_VERSION,
    owner_scope: 'owner',
    created_at: ts,
    updated_at: ts,
    opportunities: [],
    clients: [],
    proposals: [],
    conversations: [],
    projects: [],
    payments: [],
  };
}

// ---------------- Guardrails safety reader ----------------

export function readGuardrailsSafety(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const basePath = path.join(resolvedRoot, 'config', 'guardrails.yaml');
  const localPath = path.join(resolvedRoot, 'config', 'guardrails.local.yaml');

  let dryRun = true;
  let approvalMode = 'approve_before_submit';
  let maxApplicationsPerDay = 10;

  const applyFile = p => {
    if (!fs.existsSync(p)) return;
    refuseSymlink(p, resolvedRoot, home);
    const txt = fs.readFileSync(p, 'utf8');
    const dryM = txt.match(/^\s*dry_run:\s*(true|false)\b/mi);
    if (dryM) dryRun = dryM[1].toLowerCase() === 'true';
    const appM = txt.match(/^\s*approval_mode:\s*([a-z0-9_-]+)/mi);
    if (appM) approvalMode = appM[1].trim();
    const capM = txt.match(/^\s*max_applications_per_day:\s*(\d+)/mi);
    if (capM) maxApplicationsPerDay = Number(capM[1]);
  };

  applyFile(basePath);
  applyFile(localPath);
  return {
    dry_run: dryRun,
    approval_mode: approvalMode,
    max_applications_per_day: maxApplicationsPerDay,
  };
}

// ---------------- Paths & Locking ----------------

export function getFreelanceStorePath(root) {
  return path.join(path.resolve(root), FREELANCE_STORE_REL);
}

export function getFreelanceLockPath(root) {
  return path.join(path.resolve(root), FREELANCE_LOCK_REL);
}

export function getFreelanceBackupDir(root) {
  return path.join(path.resolve(root), FREELANCE_BACKUP_DIR_REL);
}

export function getFreelanceAnalyticsDir(root) {
  return path.join(path.resolve(root), FREELANCE_ANALYTICS_DIR_REL);
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function inspectFreelanceLock(root, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  staleLockAgeMs = DEFAULT_LOCK_STALE_MS,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const lockPath = getFreelanceLockPath(resolvedRoot);
  refuseSymlink(lockPath, resolvedRoot, home);
  if (!fs.existsSync(lockPath)) {
    return { locked: false, path: lockPath, corrupt: false, stale: false, owner_alive: null, lock: null, error: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (err) {
    return { locked: true, path: lockPath, corrupt: true, stale: false, owner_alive: null, lock: null, error: err.message };
  }
  const valid = isObj(parsed) &&
    Number.isSafeInteger(parsed.pid) && parsed.pid > 0 &&
    isValidIsoDateTime(parsed.acquired_at) &&
    isNonEmptyString(parsed.nonce);
  if (!valid) {
    return { locked: true, path: lockPath, corrupt: true, stale: false, owner_alive: null, lock: null, error: 'Malformed freelance lockfile.' };
  }
  const ageMs = Date.parse(nowIso) - Date.parse(parsed.acquired_at);
  return {
    locked: true,
    path: lockPath,
    corrupt: false,
    stale: ageMs >= staleLockAgeMs,
    owner_alive: isPidAlive(parsed.pid),
    lock: parsed,
    error: null,
  };
}

export function releaseStaleFreelanceLock(root, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  staleLockAgeMs = DEFAULT_LOCK_STALE_MS,
  force = false,
} = {}) {
  const status = inspectFreelanceLock(root, { home, nowIso, staleLockAgeMs });
  if (!status.locked) return { released: false, reason: 'not_locked', status };
  if (status.owner_alive && !force) {
    throw new Error(`Refusing to release active freelance store lock owned by live PID ${status.lock.pid}.`);
  }
  if (!status.corrupt && !status.stale && status.owner_alive !== false && !force) {
    throw new Error('Freelance store lock is neither stale nor dead.');
  }
  fs.unlinkSync(status.path);
  return { released: true, reason: status.corrupt ? 'corrupt' : (status.owner_alive === false ? 'dead_pid' : 'stale'), status };
}

function acquireFreelanceLock(root, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const resolvedRoot = path.resolve(root);
  const lockPath = getFreelanceLockPath(resolvedRoot);
  refuseSymlink(lockPath, resolvedRoot, home);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    acquired_at: normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false }),
    nonce,
  });

  const retryDelays = [25, 75, 150, 300];
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { lockPath, nonce };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const st = inspectFreelanceLock(resolvedRoot, { home, nowIso });
      if (st.locked && !st.corrupt && st.owner_alive === false) {
        try { fs.unlinkSync(lockPath); } catch { /* raced */ }
        continue;
      }
      if (attempt < retryDelays.length) {
        sleepSync(retryDelays[attempt]);
        continue;
      }
      throw new Error(
        `Freelance store lock contention at ${FREELANCE_LOCK_REL}` +
        (st.corrupt ? ' (corrupt lockfile; run `veycraft freelance recover`).' : ` (held by PID ${st.lock?.pid || 'unknown'}).`),
      );
    }
  }
  throw new Error(`Could not acquire freelance store lock at ${FREELANCE_LOCK_REL}.`);
}

function releaseOwnFreelanceLock(handle, { root, home = os.homedir() } = {}) {
  if (!handle) return;
  const resolvedRoot = path.resolve(root);
  refuseSymlink(handle.lockPath, resolvedRoot, home);
  if (!fs.existsSync(handle.lockPath)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(handle.lockPath, 'utf8'));
    if (isObj(parsed) && parsed.nonce === handle.nonce) {
      fs.unlinkSync(handle.lockPath);
    }
  } catch {
    // Never unlink a lock we cannot verify is ours
  }
}

export function withFreelanceLock(root, { home = os.homedir(), nowIso = new Date().toISOString() } = {}, fn) {
  const handle = acquireFreelanceLock(root, { home, nowIso });
  try {
    return fn(handle);
  } finally {
    releaseOwnFreelanceLock(handle, { root, home });
  }
}

// ---------------- Schema Validation ----------------

export function validateFreelanceStore(store) {
  const errors = [];
  if (!isObj(store)) {
    return { valid: false, errors: ['Freelance store root must be a JSON object.'] };
  }
  if (store.schema_version !== FREELANCE_SCHEMA_VERSION) {
    errors.push(`schema_version must be "${FREELANCE_SCHEMA_VERSION}".`);
  }
  if (store.owner_scope !== 'owner') {
    errors.push('owner_scope must be "owner".');
  }
  if (!isValidIsoDateTime(store.created_at)) errors.push('created_at must be a valid ISO-8601 datetime.');
  if (!isValidIsoDateTime(store.updated_at)) errors.push('updated_at must be a valid ISO-8601 datetime.');

  for (const key of ['opportunities', 'clients', 'proposals', 'conversations', 'projects', 'payments']) {
    if (!Array.isArray(store[key])) {
      errors.push(`${key} must be an array.`);
    }
  }
  if (errors.length > 0) return { valid: false, errors };

  const clientIds = new Set();
  store.clients.forEach((c, i) => {
    const p = `clients[${i}]`;
    if (!isObj(c)) { errors.push(`${p}: must be an object.`); return; }
    if (!/^fcli_[a-f0-9]{12}$/.test(String(c.id || ''))) errors.push(`${p}.id: invalid client id.`);
    if (clientIds.has(c.id)) errors.push(`${p}.id: duplicate client id "${c.id}".`);
    clientIds.add(c.id);
    if (!isNonEmptyString(c.name)) errors.push(`${p}.name: required.`);
    if (!isNonEmptyString(c.platform)) errors.push(`${p}.platform: required.`);
    if (!CLIENT_COMM_CHANNELS.includes(c.communication_channel)) errors.push(`${p}.communication_channel: invalid.`);
    if (!isObj(c.evidence)) errors.push(`${p}.evidence: required object.`);
    else {
      if (c.evidence.payment_verified !== null && typeof c.evidence.payment_verified !== 'boolean') {
        errors.push(`${p}.evidence.payment_verified: must be boolean or null.`);
      }
      if (c.evidence.hire_rate_pct !== null && (typeof c.evidence.hire_rate_pct !== 'number' || c.evidence.hire_rate_pct < 0 || c.evidence.hire_rate_pct > 100)) {
        errors.push(`${p}.evidence.hire_rate_pct: must be 0..100 or null.`);
      }
      if (c.evidence.total_spent !== null && (typeof c.evidence.total_spent !== 'number' || c.evidence.total_spent < 0)) {
        errors.push(`${p}.evidence.total_spent: must be >= 0 or null.`);
      }
      if (!Array.isArray(c.evidence.verified_signals)) errors.push(`${p}.evidence.verified_signals: must be array.`);
      if (!Array.isArray(c.evidence.risk_flags)) errors.push(`${p}.evidence.risk_flags: must be array.`);
    }
  });

  const oppIds = new Set();
  const sourceKeys = new Set();
  store.opportunities.forEach((o, i) => {
    const p = `opportunities[${i}]`;
    if (!isObj(o)) { errors.push(`${p}: must be an object.`); return; }
    if (!/^fopp_[a-f0-9]{12}$/.test(String(o.id || ''))) errors.push(`${p}.id: invalid opportunity id.`);
    if (oppIds.has(o.id)) errors.push(`${p}.id: duplicate opportunity id "${o.id}".`);
    oppIds.add(o.id);
    if (!isNonEmptyString(o.source_key)) errors.push(`${p}.source_key: required.`);
    else if (sourceKeys.has(o.source_key)) errors.push(`${p}.source_key: duplicate source_key "${o.source_key}".`);
    sourceKeys.add(o.source_key);
    if (!isNonEmptyString(o.title)) errors.push(`${p}.title: required.`);
    if (!isNonEmptyString(o.platform)) errors.push(`${p}.platform: required.`);
    if (!OPPORTUNITY_STATUS_SET.has(o.status)) errors.push(`${p}.status: invalid "${o.status}".`);
    if (!Array.isArray(o.required_skills)) errors.push(`${p}.required_skills: must be array.`);
    if (!isObj(o.budget)) errors.push(`${p}.budget: required object.`);
    else {
      if (!BUDGET_TYPES.includes(o.budget.type)) errors.push(`${p}.budget.type: invalid.`);
      if (o.budget.min !== null && (typeof o.budget.min !== 'number' || o.budget.min < 0)) errors.push(`${p}.budget.min: invalid.`);
      if (o.budget.max !== null && (typeof o.budget.max !== 'number' || o.budget.max < 0)) errors.push(`${p}.budget.max: invalid.`);
      if (o.budget.min !== null && o.budget.max !== null && o.budget.min > o.budget.max) errors.push(`${p}.budget: min > max.`);
      if (o.budget.currency !== null && !CURRENCY_RE.test(String(o.budget.currency))) errors.push(`${p}.budget.currency: invalid.`);
    }
    if (o.client_id !== null && o.client_id !== undefined && !clientIds.has(o.client_id)) {
      errors.push(`${p}.client_id: unknown client "${o.client_id}".`);
    }
    if (!Array.isArray(o.status_history)) errors.push(`${p}.status_history: must be array.`);
  });

  const propIds = new Set();
  store.proposals.forEach((pr, i) => {
    const p = `proposals[${i}]`;
    if (!isObj(pr)) { errors.push(`${p}: must be an object.`); return; }
    if (!/^fprp_[a-f0-9]{12}$/.test(String(pr.id || ''))) errors.push(`${p}.id: invalid proposal id.`);
    if (propIds.has(pr.id)) errors.push(`${p}.id: duplicate proposal id "${pr.id}".`);
    propIds.add(pr.id);
    if (!oppIds.has(pr.opportunity_id)) errors.push(`${p}.opportunity_id: unknown opportunity "${pr.opportunity_id}".`);
    if (pr.client_id && !clientIds.has(pr.client_id)) errors.push(`${p}.client_id: unknown client "${pr.client_id}".`);
    if (!PROPOSAL_STATUS_SET.has(pr.status)) errors.push(`${p}.status: invalid "${pr.status}".`);
    if (!CURRENCY_RE.test(String(pr.currency || ''))) errors.push(`${p}.currency: invalid "${pr.currency}".`);
    if (!Array.isArray(pr.versions) || pr.versions.length === 0) errors.push(`${p}.versions: must have at least 1 version.`);
    if (!isObj(pr.approval) || pr.approval.required !== true) errors.push(`${p}.approval.required: must be true.`);
    if (pr.approval?.approved === true && !SHA256_RE.test(String(pr.approval.approval_payload_sha256 || ''))) {
      errors.push(`${p}.approval.approval_payload_sha256: required SHA-256 when approved.`);
    }
  });

  store.conversations.forEach((cv, i) => {
    const p = `conversations[${i}]`;
    if (!isObj(cv)) { errors.push(`${p}: must be an object.`); return; }
    if (!/^fmsg_[a-f0-9]{12}$/.test(String(cv.id || ''))) errors.push(`${p}.id: invalid conversation id.`);
    if (!oppIds.has(cv.opportunity_id)) errors.push(`${p}.opportunity_id: unknown opportunity "${cv.opportunity_id}".`);
    if (cv.proposal_id && !propIds.has(cv.proposal_id)) errors.push(`${p}.proposal_id: unknown proposal "${cv.proposal_id}".`);
    if (!CONVERSATION_DIRECTIONS.includes(cv.direction)) errors.push(`${p}.direction: invalid.`);
    if (!RESPONSE_TYPES.includes(cv.response_type)) errors.push(`${p}.response_type: invalid.`);
    if (!isObj(cv.follow_up) || !FOLLOWUP_STATUSES.includes(cv.follow_up.status)) errors.push(`${p}.follow_up.status: invalid.`);
  });

  const projIds = new Set();
  store.projects.forEach((pj, i) => {
    const p = `projects[${i}]`;
    if (!isObj(pj)) { errors.push(`${p}: must be an object.`); return; }
    if (!/^fproj_[a-f0-9]{12}$/.test(String(pj.id || ''))) errors.push(`${p}.id: invalid project id.`);
    if (projIds.has(pj.id)) errors.push(`${p}.id: duplicate project id "${pj.id}".`);
    projIds.add(pj.id);
    if (!oppIds.has(pj.opportunity_id)) errors.push(`${p}.opportunity_id: unknown opportunity "${pj.opportunity_id}".`);
    if (!propIds.has(pj.proposal_id)) errors.push(`${p}.proposal_id: unknown proposal "${pj.proposal_id}".`);
    if (!PROJECT_STATUS_SET.has(pj.status)) errors.push(`${p}.status: invalid "${pj.status}".`);
    if (!isObj(pj.agreement) || !isNonEmptyString(pj.agreement.scope_summary)) errors.push(`${p}.agreement.scope_summary: required.`);
    if (!Array.isArray(pj.milestones)) errors.push(`${p}.milestones: must be array.`);
    if (!Array.isArray(pj.tasks)) errors.push(`${p}.tasks: must be array.`);
    if (!Array.isArray(pj.revisions)) errors.push(`${p}.revisions: must be array.`);
    if (!Array.isArray(pj.completion_evidence)) errors.push(`${p}.completion_evidence: must be array.`);
  });

  const payIds = new Set();
  store.payments.forEach((py, i) => {
    const p = `payments[${i}]`;
    if (!isObj(py)) { errors.push(`${p}: must be an object.`); return; }
    if (!/^fpay_[a-f0-9]{12}$/.test(String(py.id || ''))) errors.push(`${p}.id: invalid payment id.`);
    if (payIds.has(py.id)) errors.push(`${p}.id: duplicate payment id "${py.id}".`);
    payIds.add(py.id);
    if (!projIds.has(py.project_id)) errors.push(`${p}.project_id: unknown project "${py.project_id}".`);
    if (typeof py.amount !== 'number' || !Number.isFinite(py.amount) || py.amount <= 0) errors.push(`${p}.amount: must be > 0.`);
    if (typeof py.amount_paid !== 'number' || !Number.isFinite(py.amount_paid) || py.amount_paid < 0 || py.amount_paid > py.amount) {
      errors.push(`${p}.amount_paid: must be 0..amount.`);
    }
    if (!CURRENCY_RE.test(String(py.currency || ''))) errors.push(`${p}.currency: invalid.`);
    if (!PAYMENT_STATUS_SET.has(py.status)) errors.push(`${p}.status: invalid.`);
    if (py.bookkeeping_only !== true) errors.push(`${p}.bookkeeping_only: must be true.`);
  });

  return { valid: errors.length === 0, errors };
}

// ---------------- Load, Save, Backup, Recover ----------------

export function loadFreelanceStore(root, { home = os.homedir(), allowEmpty = true } = {}) {
  const resolvedRoot = path.resolve(root);
  const storePath = getFreelanceStorePath(resolvedRoot);
  refuseSymlink(storePath, resolvedRoot, home);
  if (!fs.existsSync(storePath)) {
    if (!allowEmpty) throw new Error(`Freelance store not found at ${FREELANCE_STORE_REL}.`);
    return { exists: false, path: storePath, store: createEmptyFreelanceStore() };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  } catch (err) {
    throw new Error(`Corrupt JSON in ${FREELANCE_STORE_REL}: ${err.message}. Run \`veycraft freelance recover\` to quarantine and restore.`);
  }
  const check = validateFreelanceStore(parsed);
  if (!check.valid) {
    throw new Error(`Invalid Freelance Mission Control store (${FREELANCE_STORE_REL}): ${check.errors.slice(0, 5).join('; ')}. Run \`veycraft freelance recover\` to inspect/restore.`);
  }
  return { exists: true, path: storePath, store: parsed };
}

export function backupFreelanceStore(root, { home = os.homedir(), label = 'snapshot', nowIso = new Date().toISOString() } = {}) {
  const resolvedRoot = path.resolve(root);
  const storePath = getFreelanceStorePath(resolvedRoot);
  refuseSymlink(storePath, resolvedRoot, home);
  if (!fs.existsSync(storePath)) return null;
  const backupDir = getFreelanceBackupDir(resolvedRoot);
  refuseSymlink(backupDir, resolvedRoot, home);
  const stamp = nowIso.replace(/[:.]/g, '-');
  const safeLabel = slugify(label);
  const backupPath = path.join(backupDir, `mission-control-${safeLabel}-${stamp}.json`);
  const raw = fs.readFileSync(storePath, 'utf8');
  writeAtomic(backupPath, raw, { boundary: resolvedRoot, home });
  return backupPath;
}

export function saveFreelanceStore(root, store, { home = os.homedir(), nowIso = new Date().toISOString(), backup = false } = {}) {
  const resolvedRoot = path.resolve(root);
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  store.updated_at = ts;
  const check = validateFreelanceStore(store);
  if (!check.valid) {
    throw new Error(`Refusing to persist invalid freelance store: ${check.errors.slice(0, 5).join('; ')}`);
  }
  let backupPath = null;
  if (backup) {
    backupPath = backupFreelanceStore(resolvedRoot, { home, label: 'pre-write', nowIso: ts });
  }
  const storePath = getFreelanceStorePath(resolvedRoot);
  writeAtomic(storePath, `${JSON.stringify(store, null, 2)}\n`, { boundary: resolvedRoot, home });
  return { path: storePath, backup_path: backupPath };
}

export function mutateFreelanceStore(root, { home = os.homedir(), nowIso = new Date().toISOString(), backup = false } = {}, mutator) {
  return withFreelanceLock(root, { home, nowIso }, () => {
    const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
    const result = mutator(store);
    const saved = saveFreelanceStore(root, store, { home, nowIso, backup });
    return { result, store, saved };
  });
}

export function recoverFreelanceStore(root, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const resolvedRoot = path.resolve(root);
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const actions = [];

  // 1. Clean stale/corrupt lock if present
  const lockStatus = inspectFreelanceLock(resolvedRoot, { home, nowIso: ts });
  if (lockStatus.locked) {
    if (lockStatus.owner_alive) {
      throw new Error(`Cannot recover while active process PID ${lockStatus.lock.pid} holds ${FREELANCE_LOCK_REL}.`);
    }
    releaseStaleFreelanceLock(resolvedRoot, { home, nowIso: ts, force: true });
    actions.push(`Released stale/corrupt lock (${lockStatus.corrupt ? 'corrupt' : 'dead_pid'}).`);
  }

  return withFreelanceLock(resolvedRoot, { home, nowIso: ts }, () => {
    const storePath = getFreelanceStorePath(resolvedRoot);
    refuseSymlink(storePath, resolvedRoot, home);

    // If current store is valid, nothing destructive needed
    if (fs.existsSync(storePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        const check = validateFreelanceStore(parsed);
        if (check.valid) {
          return { recovered: false, status: 'healthy', store_path: storePath, actions };
        }
      } catch {
        // Proceed to quarantine & restore
      }

      const quarantinePath = backupFreelanceStore(resolvedRoot, { home, label: 'corrupt-quarantine', nowIso: ts });
      actions.push(`Quarantined corrupt store to ${path.relative(resolvedRoot, quarantinePath).replace(/\\/g, '/')}.`);
    }

    // Find latest valid backup
    const backupDir = getFreelanceBackupDir(resolvedRoot);
    let restoredStore = null;
    let restoredFrom = null;
    if (fs.existsSync(backupDir)) {
      const candidates = fs.readdirSync(backupDir)
        .filter(f => f.endsWith('.json') && !f.includes('corrupt-quarantine'))
        .sort()
        .reverse();
      for (const file of candidates) {
        const abs = path.join(backupDir, file);
        try {
          const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
          if (validateFreelanceStore(parsed).valid) {
            restoredStore = parsed;
            restoredFrom = abs;
            break;
          }
        } catch {
          // Skip unreadable backup
        }
      }
    }

    if (restoredStore) {
      saveFreelanceStore(resolvedRoot, restoredStore, { home, nowIso: ts, backup: false });
      actions.push(`Restored latest valid backup from ${path.relative(resolvedRoot, restoredFrom).replace(/\\/g, '/')}.`);
      return { recovered: true, status: 'restored_from_backup', restored_from: restoredFrom, store_path: storePath, actions };
    }

    const fresh = createEmptyFreelanceStore(ts);
    saveFreelanceStore(resolvedRoot, fresh, { home, nowIso: ts, backup: false });
    actions.push('Initialized clean empty Freelance Mission Control store (no prior valid backup found).');
    return { recovered: true, status: 'reinitialized_empty', restored_from: null, store_path: storePath, actions };
  });
}

// ---------------- Clients CRUD ----------------

export function registerClient(root, input = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!isNonEmptyString(input.name)) throw new Error('Client name is required.');
  const platform = String(input.platform || 'unknown').trim();
  const profileUrl = input.profile_url ? normalizeOpportunityUrl(input.profile_url) : null;
  const id = input.id && /^fcli_[a-f0-9]{12}$/.test(input.id) ? input.id : computeClientId(platform, input.name, profileUrl);

  const channel = input.communication_channel || 'unknown';
  if (!CLIENT_COMM_CHANNELS.includes(channel)) {
    throw new Error(`Invalid communication_channel "${channel}". Allowed: ${CLIENT_COMM_CHANNELS.join(', ')}.`);
  }

  const parseOptNum = (val, field, { min = 0, max = Infinity, integer = false } = {}) => {
    if (val === undefined || val === null || val === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
      throw new Error(`Invalid ${field}: "${val}".`);
    }
    return n;
  };

  const evidenceIn = isObj(input.evidence) ? input.evidence : input;
  const paymentVerified = evidenceIn.payment_verified === undefined || evidenceIn.payment_verified === null
    ? null
    : Boolean(evidenceIn.payment_verified);
  const hireRatePct = parseOptNum(evidenceIn.hire_rate_pct, 'hire_rate_pct', { min: 0, max: 100 });
  const totalSpent = parseOptNum(evidenceIn.total_spent, 'total_spent', { min: 0 });
  const totalSpentCurrency = totalSpent !== null
    ? normalizeCurrency(evidenceIn.total_spent_currency, 'USD')
    : (evidenceIn.total_spent_currency ? normalizeCurrency(evidenceIn.total_spent_currency, 'USD') : null);
  const pastHires = parseOptNum(evidenceIn.past_hires, 'past_hires', { min: 0, integer: true });
  const rating = parseOptNum(evidenceIn.rating, 'rating', { min: 0, max: 5 });
  const reviewCount = parseOptNum(evidenceIn.review_count, 'review_count', { min: 0, integer: true });
  const verifiedSignals = Array.isArray(evidenceIn.verified_signals)
    ? [...new Set(evidenceIn.verified_signals.map(s => String(s).trim()).filter(Boolean))]
    : [];
  const riskFlags = Array.isArray(evidenceIn.risk_flags)
    ? [...new Set(evidenceIn.risk_flags.map(s => String(s).trim()).filter(Boolean))]
    : [];

  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const existing = store.clients.find(c => c.id === id);
    if (existing) {
      // Idempotent upsert merge: preserve recorded facts, update newly supplied values
      if (profileUrl) existing.profile_url = profileUrl;
      if (input.country) existing.country = String(input.country).trim();
      if (input.communication_channel) existing.communication_channel = channel;
      if (evidenceIn.payment_verified !== undefined) existing.evidence.payment_verified = paymentVerified;
      if (evidenceIn.hire_rate_pct !== undefined) existing.evidence.hire_rate_pct = hireRatePct;
      if (evidenceIn.total_spent !== undefined) existing.evidence.total_spent = totalSpent;
      if (totalSpentCurrency !== null) existing.evidence.total_spent_currency = totalSpentCurrency;
      if (evidenceIn.past_hires !== undefined) existing.evidence.past_hires = pastHires;
      if (evidenceIn.rating !== undefined) existing.evidence.rating = rating;
      if (evidenceIn.review_count !== undefined) existing.evidence.review_count = reviewCount;
      if (verifiedSignals.length) existing.evidence.verified_signals = [...new Set([...existing.evidence.verified_signals, ...verifiedSignals])];
      if (riskFlags.length) existing.evidence.risk_flags = [...new Set([...existing.evidence.risk_flags, ...riskFlags])];
      if (input.notes !== undefined) existing.notes = String(input.notes).trim();
      existing.updated_at = ts;
      return { action: 'updated', client: existing };
    }

    const client = {
      id,
      name: input.name.trim(),
      platform,
      profile_url: profileUrl,
      country: isNonEmptyString(input.country) ? input.country.trim() : null,
      communication_channel: channel,
      evidence: {
        payment_verified: paymentVerified,
        hire_rate_pct: hireRatePct,
        total_spent: totalSpent,
        total_spent_currency: totalSpentCurrency,
        past_hires: pastHires,
        rating,
        review_count: reviewCount,
        account_created_at: isNonEmptyString(evidenceIn.account_created_at) ? evidenceIn.account_created_at.trim() : null,
        verified_signals: verifiedSignals,
        risk_flags: riskFlags,
      },
      notes: String(input.notes || '').trim(),
      created_at: ts,
      updated_at: ts,
    };
    store.clients.push(client);
    return { action: 'created', client };
  });

  return result;
}

export function listClients(root, { platform = null, home = os.homedir() } = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  let items = store.clients;
  if (platform) {
    const p = platform.trim().toLowerCase();
    items = items.filter(c => c.platform.toLowerCase() === p);
  }
  return items;
}

export function getClientDetail(root, clientId, { home = os.homedir() } = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  const client = store.clients.find(c => c.id === clientId);
  if (!client) throw new Error(`Client not found: "${clientId}".`);
  return {
    client,
    opportunities: store.opportunities.filter(o => o.client_id === clientId),
    proposals: store.proposals.filter(p => p.client_id === clientId),
    projects: store.projects.filter(pj => pj.client_id === clientId),
  };
}

// ---------------- Opportunities CRUD & Deduplication ----------------

function parseBudgetInput(input = {}) {
  const b = isObj(input.budget) ? input.budget : input;
  const type = String(b.budget_type || b.type || (b.min !== undefined || b.max !== undefined || b.budget_min !== undefined || b.budget_max !== undefined ? 'fixed' : 'unknown')).toLowerCase();
  if (!BUDGET_TYPES.includes(type)) {
    throw new Error(`Invalid budget type "${type}". Allowed: ${BUDGET_TYPES.join(', ')}.`);
  }
  const rawMin = b.budget_min ?? b.min ?? null;
  const rawMax = b.budget_max ?? b.max ?? null;
  const min = rawMin !== null && rawMin !== '' ? Number(rawMin) : null;
  const max = rawMax !== null && rawMax !== '' ? Number(rawMax) : null;
  if (min !== null && (!Number.isFinite(min) || min < 0)) throw new Error(`Invalid budget min "${rawMin}".`);
  if (max !== null && (!Number.isFinite(max) || max < 0)) throw new Error(`Invalid budget max "${rawMax}".`);
  const normMin = min;
  const normMax = max !== null ? max : min;
  if (normMin !== null && normMax !== null && normMin > normMax) {
    throw new Error(`Budget min (${normMin}) cannot exceed max (${normMax}).`);
  }
  const currencyRaw = b.currency ?? b.budget_currency ?? null;
  const currency = currencyRaw ? normalizeCurrency(currencyRaw) : (normMin !== null || normMax !== null ? 'USD' : null);
  const period = b.period || (type === 'hourly' ? 'hour' : type === 'retainer' ? 'month' : type === 'fixed' ? 'project' : 'unknown');
  if (!BUDGET_PERIODS.includes(period)) throw new Error(`Invalid budget period "${period}".`);
  return { type, min: normMin, max: normMax, currency, period };
}

export function registerOpportunity(root, input = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!isNonEmptyString(input.title)) throw new Error('Opportunity title is required.');
  const platform = String(input.platform || 'other').trim();
  const title = input.title.trim();
  const url = input.url ? normalizeOpportunityUrl(input.url) : null;
  const category = slugify(input.category || 'general').replace(/-/g, '_');
  const budget = parseBudgetInput(input);
  const skills = Array.isArray(input.required_skills)
    ? [...new Set(input.required_skills.map(s => String(s).trim()).filter(Boolean))]
    : (isNonEmptyString(input.skills) ? [...new Set(String(input.skills).split(',').map(s => s.trim()).filter(Boolean))] : []);

  let deadlineDays = null;
  if (input.deadline_days !== undefined && input.deadline_days !== null && input.deadline_days !== '') {
    deadlineDays = Number(input.deadline_days);
    if (!Number.isInteger(deadlineDays) || deadlineDays < 1) {
      throw new Error(`Invalid deadline_days "${input.deadline_days}". Must be an integer >= 1.`);
    }
  }
  const deadlineAt = normalizeIsoTimestamp(input.deadline_at, { field: 'deadline_at', allowNull: true });
  const sourceKey = computeOpportunitySourceKey({ url, platform, title, clientName: input.client_name || '' });
  const fingerprint = computeOpportunityFingerprint(platform, title);
  const id = computeEntityId('fopp', sourceKey);

  // If client_name supplied without client_id, upsert client cleanly inside same transaction
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    let clientId = input.client_id || null;
    if (clientId && !store.clients.some(c => c.id === clientId)) {
      throw new Error(`Unknown client_id "${clientId}". Register the client first.`);
    }
    if (!clientId && isNonEmptyString(input.client_name)) {
      const cid = computeClientId(platform, input.client_name, input.client_url || null);
      let existingClient = store.clients.find(c => c.id === cid);
      if (!existingClient) {
        existingClient = {
          id: cid,
          name: input.client_name.trim(),
          platform,
          profile_url: input.client_url ? normalizeOpportunityUrl(input.client_url) : null,
          country: null,
          communication_channel: 'unknown',
          evidence: {
            payment_verified: null,
            hire_rate_pct: null,
            total_spent: null,
            total_spent_currency: null,
            past_hires: null,
            rating: null,
            review_count: null,
            account_created_at: null,
            verified_signals: [],
            risk_flags: [],
          },
          notes: '',
          created_at: ts,
          updated_at: ts,
        };
        store.clients.push(existingClient);
      }
      clientId = existingClient.id;
    }

    // Deduplication check: exact source_key OR matching normalized URL OR cross-source same title+budget+client fingerprint
    const exactMatch = store.opportunities.find(o => o.source_key === sourceKey || (url && o.url && o.url.toLowerCase() === url.toLowerCase()));
    if (exactMatch) {
      if (input.update_if_exists) {
        if (input.description !== undefined) exactMatch.description = String(input.description).trim();
        if (skills.length) exactMatch.required_skills = [...new Set([...exactMatch.required_skills, ...skills])];
        if (budget.type !== 'unknown') exactMatch.budget = budget;
        if (deadlineDays !== null) exactMatch.deadline_days = deadlineDays;
        if (deadlineAt !== null) exactMatch.deadline_at = deadlineAt;
        if (clientId) exactMatch.client_id = clientId;
        if (input.notes !== undefined) exactMatch.notes = String(input.notes).trim();
        exactMatch.provenance.updated_at = ts;
        return { action: 'updated_existing', deduplicated: true, opportunity: exactMatch, duplicate_warnings: [] };
      }
      return { action: 'duplicate_skipped', deduplicated: true, opportunity: exactMatch, duplicate_warnings: [`Matched existing opportunity ${exactMatch.id} (${exactMatch.source_key}).`] };
    }

    // Secondary cross-source duplicate detection (same normalized title across platforms or same fingerprint)
    const normalizedTitleSlug = slugify(title);
    const similar = store.opportunities.filter(o =>
      o.fingerprint === fingerprint ||
      (slugify(o.title) === normalizedTitleSlug && o.status !== 'archived'),
    );
    const duplicateWarnings = similar.map(o =>
      `Possible cross-source duplicate of ${o.id} (${o.platform}: "${o.title}", status=${o.status}).`,
    );
    if (similar.length > 0 && input.reject_similar) {
      return { action: 'duplicate_skipped', deduplicated: true, opportunity: similar[0], duplicate_warnings: duplicateWarnings };
    }

    const initialStatus = input.status && OPPORTUNITY_STATUS_SET.has(input.status) ? input.status : 'discovered';
    const opportunity = {
      id,
      source_key: sourceKey,
      fingerprint,
      title,
      platform,
      url,
      category,
      description: String(input.description || '').trim(),
      required_skills: skills,
      budget,
      deadline_days: deadlineDays,
      deadline_at: deadlineAt,
      client_id: clientId,
      status: initialStatus,
      rejection_reason: isNonEmptyString(input.rejection_reason) ? input.rejection_reason.trim() : null,
      lost_reason: isNonEmptyString(input.lost_reason) ? input.lost_reason.trim() : null,
      intelligence: null,
      status_history: [makeStatusEvent(null, initialStatus, { at: ts, source: input.source || 'cli', notes: 'Opportunity registered' })],
      provenance: {
        created_at: ts,
        updated_at: ts,
        source: String(input.source || 'cli').trim(),
        migrated_from_legacy: Boolean(input.migrated_from_legacy),
      },
      notes: String(input.notes || '').trim(),
    };
    store.opportunities.push(opportunity);
    return { action: 'created', deduplicated: false, opportunity, duplicate_warnings: duplicateWarnings };
  });

  return result;
}

export function updateOpportunity(root, opportunityId, patch = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const opp = store.opportunities.find(o => o.id === opportunityId);
    if (!opp) throw new Error(`Opportunity not found: "${opportunityId}".`);
    if (patch.title !== undefined) {
      if (!isNonEmptyString(patch.title)) throw new Error('title cannot be empty.');
      opp.title = patch.title.trim();
      opp.fingerprint = computeOpportunityFingerprint(opp.platform, opp.title);
    }
    if (patch.category !== undefined && isNonEmptyString(patch.category)) {
      opp.category = slugify(patch.category).replace(/-/g, '_');
    }
    if (patch.description !== undefined) opp.description = String(patch.description).trim();
    if (patch.required_skills !== undefined) {
      opp.required_skills = Array.isArray(patch.required_skills)
        ? [...new Set(patch.required_skills.map(s => String(s).trim()).filter(Boolean))]
        : String(patch.required_skills).split(',').map(s => s.trim()).filter(Boolean);
    }
    if (patch.budget !== undefined || patch.budget_min !== undefined || patch.budget_max !== undefined || patch.budget_type !== undefined || patch.currency !== undefined) {
      opp.budget = parseBudgetInput({
        type: patch.budget_type ?? patch.budget?.type ?? opp.budget.type,
        min: patch.budget_min ?? patch.budget?.min ?? opp.budget.min,
        max: patch.budget_max ?? patch.budget?.max ?? opp.budget.max,
        currency: patch.currency ?? patch.budget?.currency ?? opp.budget.currency,
        period: patch.budget?.period ?? opp.budget.period,
      });
    }
    if (patch.deadline_days !== undefined) {
      if (patch.deadline_days === null || patch.deadline_days === '') opp.deadline_days = null;
      else {
        const d = Number(patch.deadline_days);
        if (!Number.isInteger(d) || d < 1) throw new Error(`Invalid deadline_days "${patch.deadline_days}".`);
        opp.deadline_days = d;
      }
    }
    if (patch.deadline_at !== undefined) {
      opp.deadline_at = normalizeIsoTimestamp(patch.deadline_at, { field: 'deadline_at', allowNull: true });
    }
    if (patch.client_id !== undefined) {
      if (patch.client_id !== null && !store.clients.some(c => c.id === patch.client_id)) {
        throw new Error(`Unknown client_id "${patch.client_id}".`);
      }
      opp.client_id = patch.client_id;
    }
    if (patch.rejection_reason !== undefined) opp.rejection_reason = isNonEmptyString(patch.rejection_reason) ? patch.rejection_reason.trim() : null;
    if (patch.lost_reason !== undefined) opp.lost_reason = isNonEmptyString(patch.lost_reason) ? patch.lost_reason.trim() : null;
    if (patch.notes !== undefined) opp.notes = String(patch.notes).trim();
    if (patch.intelligence !== undefined) opp.intelligence = patch.intelligence;
    opp.provenance.updated_at = ts;
    return opp;
  });
  return result;
}

export function transitionOpportunity(root, opportunityId, toStatus, {
  reason = null,
  notes = '',
  source = 'cli',
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!OPPORTUNITY_STATUS_SET.has(toStatus)) {
    throw new Error(`Invalid opportunity status "${toStatus}". Allowed: ${OPPORTUNITY_STATUSES.join(', ')}.`);
  }
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const opp = store.opportunities.find(o => o.id === opportunityId);
    if (!opp) throw new Error(`Opportunity not found: "${opportunityId}".`);
    if (opp.status === toStatus) return { changed: false, opportunity: opp };
    const allowed = OPPORTUNITY_TRANSITIONS[opp.status] || [];
    if (!allowed.includes(toStatus)) {
      throw new Error(`Invalid opportunity transition "${opp.status}" -> "${toStatus}". Allowed next states: ${allowed.join(', ') || '(terminal)'}.`);
    }
    const prev = opp.status;
    opp.status = toStatus;
    if (reason) {
      if (toStatus === 'rejected' || toStatus === 'skipped') opp.rejection_reason = String(reason).trim();
      if (toStatus === 'lost') opp.lost_reason = String(reason).trim();
    }
    opp.status_history.push(makeStatusEvent(prev, toStatus, { at: ts, source, notes: notes || reason || '' }));
    opp.provenance.updated_at = ts;
    return { changed: true, from_status: prev, to_status: toStatus, opportunity: opp };
  });
  return result;
}

export function listOpportunities(root, { status = null, platform = null, category = null, home = os.homedir() } = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  let items = store.opportunities;
  if (status) {
    const s = status.trim().toLowerCase();
    items = items.filter(o => o.status === s);
  }
  if (platform) {
    const p = platform.trim().toLowerCase();
    items = items.filter(o => o.platform.toLowerCase() === p);
  }
  if (category) {
    const c = slugify(category).replace(/-/g, '_');
    items = items.filter(o => o.category === c);
  }
  return items;
}

export function getOpportunityDetail(root, opportunityId, { home = os.homedir() } = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  const opportunity = store.opportunities.find(o => o.id === opportunityId);
  if (!opportunity) throw new Error(`Opportunity not found: "${opportunityId}".`);
  const client = opportunity.client_id ? store.clients.find(c => c.id === opportunity.client_id) || null : null;
  const proposals = store.proposals.filter(p => p.opportunity_id === opportunityId);
  const conversations = store.conversations.filter(c => c.opportunity_id === opportunityId);
  const projects = store.projects.filter(pj => pj.opportunity_id === opportunityId);
  return { opportunity, client, proposals, conversations, projects };
}

// ---------------- Proposals CRUD, Versioning & Human Approval Gate ----------------

export function computeProposalApprovalPayloadSha256(proposal) {
  const latest = proposal.versions.find(v => v.version === proposal.current_version) || proposal.versions[proposal.versions.length - 1];
  const canonical = JSON.stringify({
    proposal_id: proposal.id,
    opportunity_id: proposal.opportunity_id,
    version: proposal.current_version,
    text: latest ? latest.text : '',
    offered_price: proposal.offered_price,
    pricing_model: proposal.pricing_model,
    currency: proposal.currency,
    expected_delivery_days: proposal.expected_delivery_days,
    deliverables: proposal.deliverables,
    exclusions: proposal.exclusions,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function createProposal(root, input = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!isNonEmptyString(input.opportunity_id)) throw new Error('opportunity_id is required.');
  if (!isNonEmptyString(input.text)) throw new Error('Proposal draft text is required.');

  const pricingModel = String(input.pricing_model || 'fixed').toLowerCase();
  if (!PRICING_MODELS.includes(pricingModel)) {
    throw new Error(`Invalid pricing_model "${pricingModel}". Allowed: ${PRICING_MODELS.join(', ')}.`);
  }
  const currency = normalizeCurrency(input.currency, 'USD');
  const offeredPrice = input.offered_price !== undefined && input.offered_price !== null && input.offered_price !== ''
    ? Number(input.offered_price)
    : null;
  if (offeredPrice !== null && (!Number.isFinite(offeredPrice) || offeredPrice < 0)) {
    throw new Error(`Invalid offered_price "${input.offered_price}".`);
  }
  const deliveryDays = input.expected_delivery_days !== undefined && input.expected_delivery_days !== null && input.expected_delivery_days !== ''
    ? Number(input.expected_delivery_days)
    : null;
  if (deliveryDays !== null && (!Number.isInteger(deliveryDays) || deliveryDays < 1)) {
    throw new Error(`Invalid expected_delivery_days "${input.expected_delivery_days}". Must be integer >= 1.`);
  }
  const deliveryAt = normalizeIsoTimestamp(input.expected_delivery_at, { field: 'expected_delivery_at', allowNull: true });
  const toList = v => (Array.isArray(v) ? v.map(x => String(x).trim()).filter(Boolean) : []);

  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const opp = store.opportunities.find(o => o.id === input.opportunity_id);
    if (!opp) throw new Error(`Opportunity not found: "${input.opportunity_id}".`);

    const countForOpp = store.proposals.filter(p => p.opportunity_id === opp.id).length;
    const id = computeEntityId('fprp', `${opp.id}::${countForOpp + 1}::${ts}::${crypto.randomBytes(4).toString('hex')}`);
    const text = input.text.trim();
    const versionSha = crypto.createHash('sha256').update(text, 'utf8').digest('hex');

    const proposal = {
      id,
      opportunity_id: opp.id,
      client_id: opp.client_id || null,
      status: 'draft',
      offered_price: offeredPrice,
      pricing_model: pricingModel,
      currency,
      expected_delivery_days: deliveryDays,
      expected_delivery_at: deliveryAt,
      deliverables: toList(input.deliverables),
      exclusions: toList(input.exclusions),
      clarification_questions: toList(input.clarification_questions),
      negotiation_notes: toList(input.negotiation_notes),
      versions: [{
        version: 1,
        created_at: ts,
        text,
        offered_price: offeredPrice,
        expected_delivery_days: deliveryDays,
        decision: 'draft',
        notes: String(input.notes || 'Initial draft').trim(),
        sha256: versionSha,
      }],
      current_version: 1,
      approval: {
        required: true,
        approved: false,
        approved_at: null,
        approval_payload_sha256: null,
        approved_version: null,
        invalidated_reason: null,
      },
      submitted_at: null,
      submission_receipt: null,
      status_history: [makeStatusEvent(null, 'draft', { at: ts, source: input.source || 'cli', notes: 'Proposal draft created' })],
      created_at: ts,
      updated_at: ts,
    };

    store.proposals.push(proposal);

    // Advance opportunity to proposal_drafted when applicable
    if (['discovered', 'evaluated', 'shortlisted'].includes(opp.status)) {
      const prev = opp.status;
      opp.status = 'proposal_drafted';
      opp.status_history.push(makeStatusEvent(prev, 'proposal_drafted', { at: ts, source: 'proposal_create', notes: `Proposal ${id} drafted` }));
      opp.provenance.updated_at = ts;
    }

    return proposal;
  });

  return result;
}

export function reviseProposal(root, proposalId, patch = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proposal = store.proposals.find(p => p.id === proposalId);
    if (!proposal) throw new Error(`Proposal not found: "${proposalId}".`);
    if (['submitted', 'shortlisted', 'negotiating', 'accepted', 'rejected', 'withdrawn', 'expired'].includes(proposal.status)) {
      throw new Error(`Cannot revise proposal "${proposalId}" in status "${proposal.status}".`);
    }

    const latest = proposal.versions[proposal.versions.length - 1];
    const nextText = isNonEmptyString(patch.text) ? patch.text.trim() : latest.text;
    const nextPrice = patch.offered_price !== undefined ? (patch.offered_price === null ? null : Number(patch.offered_price)) : proposal.offered_price;
    if (nextPrice !== null && (!Number.isFinite(nextPrice) || nextPrice < 0)) throw new Error(`Invalid offered_price "${patch.offered_price}".`);
    const nextDays = patch.expected_delivery_days !== undefined ? (patch.expected_delivery_days === null ? null : Number(patch.expected_delivery_days)) : proposal.expected_delivery_days;
    if (nextDays !== null && (!Number.isInteger(nextDays) || nextDays < 1)) throw new Error(`Invalid expected_delivery_days "${patch.expected_delivery_days}".`);

    if (patch.currency !== undefined) proposal.currency = normalizeCurrency(patch.currency, proposal.currency);
    if (patch.pricing_model !== undefined) {
      if (!PRICING_MODELS.includes(patch.pricing_model)) throw new Error(`Invalid pricing_model "${patch.pricing_model}".`);
      proposal.pricing_model = patch.pricing_model;
    }
    if (Array.isArray(patch.deliverables)) proposal.deliverables = patch.deliverables.map(s => String(s).trim()).filter(Boolean);
    if (Array.isArray(patch.exclusions)) proposal.exclusions = patch.exclusions.map(s => String(s).trim()).filter(Boolean);
    if (Array.isArray(patch.clarification_questions)) proposal.clarification_questions = patch.clarification_questions.map(s => String(s).trim()).filter(Boolean);
    if (Array.isArray(patch.negotiation_notes)) proposal.negotiation_notes = patch.negotiation_notes.map(s => String(s).trim()).filter(Boolean);

    latest.decision = 'superseded';
    const nextVersionNum = proposal.current_version + 1;
    proposal.versions.push({
      version: nextVersionNum,
      created_at: ts,
      text: nextText,
      offered_price: nextPrice,
      expected_delivery_days: nextDays,
      decision: 'revised',
      notes: String(patch.notes || `Revision v${nextVersionNum}`).trim(),
      sha256: crypto.createHash('sha256').update(nextText, 'utf8').digest('hex'),
    });
    proposal.current_version = nextVersionNum;
    proposal.offered_price = nextPrice;
    proposal.expected_delivery_days = nextDays;

    // CRITICAL HUMAN CONTROL: Any revision/correction ALWAYS invalidates prior approval.
    // Corrections NEVER constitute approval.
    const wasApproved = proposal.approval.approved === true;
    proposal.approval = {
      required: true,
      approved: false,
      approved_at: null,
      approval_payload_sha256: null,
      approved_version: null,
      invalidated_reason: wasApproved ? 'edited_after_approval' : proposal.approval.invalidated_reason,
    };

    if (proposal.status === 'approved') {
      proposal.status = 'ready_for_approval';
      proposal.status_history.push(makeStatusEvent('approved', 'ready_for_approval', {
        at: ts,
        source: 'proposal_revise',
        notes: `Approval invalidated by revision v${nextVersionNum}; fresh human approval required`,
      }));
    }
    proposal.updated_at = ts;
    return { proposal, approval_invalidated: wasApproved };
  });

  return result;
}

export function prepareProposalReview(root, proposalId, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const guardrails = readGuardrailsSafety(root, { home });
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proposal = store.proposals.find(p => p.id === proposalId);
    if (!proposal) throw new Error(`Proposal not found: "${proposalId}".`);
    if (proposal.status === 'draft') {
      proposal.status = 'ready_for_approval';
      proposal.status_history.push(makeStatusEvent('draft', 'ready_for_approval', { at: ts, source: 'proposal_review', notes: 'Prepared for explicit human review' }));
      proposal.updated_at = ts;
    }
    const opp = store.opportunities.find(o => o.id === proposal.opportunity_id);
    const payloadSha = computeProposalApprovalPayloadSha256(proposal);
    const latest = proposal.versions.find(v => v.version === proposal.current_version);
    return {
      proposal_id: proposal.id,
      opportunity_id: proposal.opportunity_id,
      opportunity_title: opp?.title || '',
      platform: opp?.platform || '',
      url: opp?.url || null,
      status: proposal.status,
      version: proposal.current_version,
      offered_price: proposal.offered_price,
      currency: proposal.currency,
      pricing_model: proposal.pricing_model,
      expected_delivery_days: proposal.expected_delivery_days,
      deliverables: proposal.deliverables,
      exclusions: proposal.exclusions,
      clarification_questions: proposal.clarification_questions,
      draft_text: latest?.text || '',
      approval_payload_sha256: payloadSha,
      currently_approved: proposal.approval.approved && proposal.approval.approval_payload_sha256 === payloadSha,
      dry_run: guardrails.dry_run,
      approval_mode: guardrails.approval_mode,
      approve_command: `veycraft freelance proposal approve ${proposal.id} --payload-sha ${payloadSha}`,
    };
  });
  return result;
}

export function approveProposal(root, proposalId, {
  payloadSha = null,
  explicitConfirm = false,
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!explicitConfirm && !isNonEmptyString(payloadSha)) {
    throw new Error('Explicit approval requires --payload-sha <sha256> from `veycraft freelance proposal review` (or explicitConfirm in API).');
  }
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proposal = store.proposals.find(p => p.id === proposalId);
    if (!proposal) throw new Error(`Proposal not found: "${proposalId}".`);
    if (!['draft', 'ready_for_approval', 'approved'].includes(proposal.status)) {
      throw new Error(`Cannot approve proposal "${proposalId}" in status "${proposal.status}".`);
    }
    const currentSha = computeProposalApprovalPayloadSha256(proposal);
    if (payloadSha && payloadSha.trim().toLowerCase() !== currentSha) {
      throw new Error(
        `Approval payload mismatch for ${proposalId}: expected "${currentSha}", got "${payloadSha}". Re-run \`veycraft freelance proposal review ${proposalId}\` after edits.`,
      );
    }
    const prev = proposal.status;
    if (prev === 'draft') {
      proposal.status_history.push(makeStatusEvent('draft', 'ready_for_approval', { at: ts, source: 'proposal_approve', notes: 'Auto-advanced from draft during explicit payload-bound approval' }));
    }
    proposal.status = 'approved';
    proposal.approval = {
      required: true,
      approved: true,
      approved_at: ts,
      approval_payload_sha256: currentSha,
      approved_version: proposal.current_version,
      invalidated_reason: null,
    };
    const latest = proposal.versions.find(v => v.version === proposal.current_version);
    if (latest) latest.decision = 'approved';
    if (prev !== 'approved') {
      proposal.status_history.push(makeStatusEvent(prev === 'draft' ? 'ready_for_approval' : prev, 'approved', {
        at: ts,
        source: 'explicit_owner_approval',
        notes: `Approved v${proposal.current_version} (${currentSha.slice(0, 12)})`,
      }));
    }
    proposal.updated_at = ts;
    return {
      proposal,
      approval_payload_sha256: currentSha,
      note: 'Approval recorded locally. Veycraft never submits proposals automatically.',
    };
  });
  return result;
}

export function recordProposalSubmission(root, proposalId, {
  receipt = null,
  dryRunOverride = null,
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const guardrails = readGuardrailsSafety(root, { home });
  const effectiveDryRun = dryRunOverride !== null ? Boolean(dryRunOverride) : guardrails.dry_run;

  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proposal = store.proposals.find(p => p.id === proposalId);
    if (!proposal) throw new Error(`Proposal not found: "${proposalId}".`);
    if (proposal.status === 'submitted') {
      throw new Error(`Proposal "${proposalId}" is already recorded as submitted (duplicate submission blocked).`);
    }
    if (proposal.status !== 'approved' || proposal.approval.approved !== true) {
      throw new Error(`Proposal "${proposalId}" is not approved. Run \`veycraft freelance proposal review ${proposalId}\` and explicit \`approve\` first.`);
    }
    const currentSha = computeProposalApprovalPayloadSha256(proposal);
    if (proposal.approval.approval_payload_sha256 !== currentSha || proposal.approval.approved_version !== proposal.current_version) {
      throw new Error(`Proposal "${proposalId}" changed after approval. Re-review and re-approve before recording submission.`);
    }

    if (effectiveDryRun) {
      return {
        submitted: false,
        dry_run: true,
        proposal,
        message: 'dry_run is active (config/guardrails.yaml): verified approval payload binding without recording external submission.',
      };
    }

    if (!isNonEmptyString(receipt)) {
      throw new Error('Recording a submitted proposal requires --receipt "<confirmed receipt text or URL>" proving manual/approved submission.');
    }

    proposal.status = 'submitted';
    proposal.submitted_at = ts;
    proposal.submission_receipt = receipt.trim();
    const latest = proposal.versions.find(v => v.version === proposal.current_version);
    if (latest) latest.decision = 'submitted';
    proposal.status_history.push(makeStatusEvent('approved', 'submitted', {
      at: ts,
      source: 'verified_submission_receipt',
      notes: `Receipt: ${receipt.trim().slice(0, 120)}`,
    }));
    proposal.updated_at = ts;

    const opp = store.opportunities.find(o => o.id === proposal.opportunity_id);
    if (opp && ['discovered', 'evaluated', 'shortlisted', 'proposal_drafted'].includes(opp.status)) {
      const prev = opp.status;
      opp.status = 'proposal_submitted';
      opp.status_history.push(makeStatusEvent(prev, 'proposal_submitted', {
        at: ts,
        source: 'proposal_submit',
        notes: `Proposal ${proposal.id} submitted with verified receipt`,
      }));
      opp.provenance.updated_at = ts;
    }

    return {
      submitted: true,
      dry_run: false,
      proposal,
      opportunity: opp || null,
    };
  });

  return result;
}

export function updateProposalStatus(root, proposalId, toStatus, {
  reason = null,
  notes = '',
  source = 'cli',
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!PROPOSAL_STATUS_SET.has(toStatus)) {
    throw new Error(`Invalid proposal status "${toStatus}". Allowed: ${PROPOSAL_STATUSES.join(', ')}.`);
  }
  if (toStatus === 'approved' || toStatus === 'submitted') {
    throw new Error(`Use dedicated \`proposal approve\` / \`proposal submit\` commands for "${toStatus}" so approval binding and receipts are enforced.`);
  }
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proposal = store.proposals.find(p => p.id === proposalId);
    if (!proposal) throw new Error(`Proposal not found: "${proposalId}".`);
    if (proposal.status === toStatus) return { changed: false, proposal };
    const allowed = PROPOSAL_TRANSITIONS[proposal.status] || [];
    if (!allowed.includes(toStatus)) {
      throw new Error(`Invalid proposal transition "${proposal.status}" -> "${toStatus}". Allowed: ${allowed.join(', ') || '(terminal)'}.`);
    }
    const prev = proposal.status;
    proposal.status = toStatus;
    proposal.status_history.push(makeStatusEvent(prev, toStatus, { at: ts, source, notes: notes || reason || '' }));
    proposal.updated_at = ts;

    // Sync parent opportunity status where deterministic
    const opp = store.opportunities.find(o => o.id === proposal.opportunity_id);
    if (opp) {
      const targetOpp = toStatus === 'accepted' ? 'won'
        : toStatus === 'negotiating' ? 'negotiating'
          : toStatus === 'rejected' ? 'rejected'
            : toStatus === 'expired' ? 'lost'
              : null;
      if (targetOpp && (OPPORTUNITY_TRANSITIONS[opp.status] || []).includes(targetOpp)) {
        const prevOpp = opp.status;
        opp.status = targetOpp;
        if (reason && targetOpp === 'rejected') opp.rejection_reason = String(reason).trim();
        if (reason && targetOpp === 'lost') opp.lost_reason = String(reason).trim();
        opp.status_history.push(makeStatusEvent(prevOpp, targetOpp, { at: ts, source: 'proposal_status_sync', notes: `Proposal ${proposal.id} -> ${toStatus}` }));
        opp.provenance.updated_at = ts;
      }
    }
    return { changed: true, from_status: prev, to_status: toStatus, proposal };
  });
  return result;
}

export function listProposals(root, { status = null, opportunityId = null, home = os.homedir() } = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  let items = store.proposals;
  if (status) items = items.filter(p => p.status === status.trim().toLowerCase());
  if (opportunityId) items = items.filter(p => p.opportunity_id === opportunityId);
  return items;
}

export function getProposalDetail(root, proposalId, { home = os.homedir() } = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  const proposal = store.proposals.find(p => p.id === proposalId);
  if (!proposal) throw new Error(`Proposal not found: "${proposalId}".`);
  const opportunity = store.opportunities.find(o => o.id === proposal.opportunity_id) || null;
  const client = proposal.client_id ? store.clients.find(c => c.id === proposal.client_id) || null : null;
  const conversations = store.conversations.filter(c => c.proposal_id === proposalId || c.opportunity_id === proposal.opportunity_id);
  return { proposal, opportunity, client, conversations };
}

// ---------------- Conversations, Responses & Follow-ups ----------------

export function recordConversationResponse(root, input = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!isNonEmptyString(input.opportunity_id)) throw new Error('opportunity_id is required.');
  if (!isNonEmptyString(input.summary)) throw new Error('Response summary is required.');
  const direction = input.direction || 'inbound';
  if (!CONVERSATION_DIRECTIONS.includes(direction)) {
    throw new Error(`Invalid direction "${direction}". Allowed: ${CONVERSATION_DIRECTIONS.join(', ')}.`);
  }
  const responseType = input.response_type || 'other';
  if (!RESPONSE_TYPES.includes(responseType)) {
    throw new Error(`Invalid response_type "${responseType}". Allowed: ${RESPONSE_TYPES.join(', ')}.`);
  }
  const followUpDue = normalizeIsoTimestamp(input.follow_up_due_at, { field: 'follow_up_due_at', allowNull: true });
  const followUpStatus = followUpDue ? 'scheduled' : 'none';

  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const opp = store.opportunities.find(o => o.id === input.opportunity_id);
    if (!opp) throw new Error(`Opportunity not found: "${input.opportunity_id}".`);
    let proposalId = input.proposal_id || null;
    if (proposalId && !store.proposals.some(p => p.id === proposalId)) {
      throw new Error(`Proposal not found: "${proposalId}".`);
    }
    if (!proposalId) {
      const latestProp = store.proposals.filter(p => p.opportunity_id === opp.id).slice(-1)[0];
      if (latestProp) proposalId = latestProp.id;
    }

    const id = computeEntityId('fmsg', `${opp.id}::${ts}::${crypto.randomBytes(4).toString('hex')}`);
    const conv = {
      id,
      opportunity_id: opp.id,
      proposal_id: proposalId,
      client_id: opp.client_id || null,
      direction,
      channel: String(input.channel || opp.platform || 'platform').trim(),
      summary: input.summary.trim(),
      response_type: responseType,
      recorded_at: ts,
      follow_up: {
        status: followUpStatus,
        due_at: followUpDue,
        draft_text: isNonEmptyString(input.follow_up_draft) ? input.follow_up_draft.trim() : null,
        completed_at: null,
      },
    };
    store.conversations.push(conv);

    // Sync obvious inbound response outcomes onto proposal & opportunity
    if (direction === 'inbound' && proposalId) {
      const prop = store.proposals.find(p => p.id === proposalId);
      if (prop) {
        const nextPropStatus = responseType === 'shortlist' ? 'shortlisted'
          : responseType === 'counter_offer' ? 'negotiating'
            : responseType === 'acceptance' ? 'accepted'
              : responseType === 'rejection' ? 'rejected'
                : null;
        if (nextPropStatus && (PROPOSAL_TRANSITIONS[prop.status] || []).includes(nextPropStatus)) {
          const prevP = prop.status;
          prop.status = nextPropStatus;
          prop.status_history.push(makeStatusEvent(prevP, nextPropStatus, { at: ts, source: 'response_recorded', notes: input.summary.trim().slice(0, 100) }));
          prop.updated_at = ts;
        }
      }
      const nextOppStatus = responseType === 'counter_offer' ? 'negotiating'
        : responseType === 'acceptance' ? 'won'
          : responseType === 'rejection' ? 'rejected'
            : null;
      if (nextOppStatus && (OPPORTUNITY_TRANSITIONS[opp.status] || []).includes(nextOppStatus)) {
        const prevO = opp.status;
        opp.status = nextOppStatus;
        if (nextOppStatus === 'rejected' && isNonEmptyString(input.reason)) opp.rejection_reason = input.reason.trim();
        opp.status_history.push(makeStatusEvent(prevO, nextOppStatus, { at: ts, source: 'response_recorded', notes: input.summary.trim().slice(0, 100) }));
        opp.provenance.updated_at = ts;
      }
    }

    return conv;
  });

  return result;
}

export function scheduleFollowUp(root, input = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!isNonEmptyString(input.opportunity_id)) throw new Error('opportunity_id is required.');
  const dueAt = normalizeIsoTimestamp(input.due_at, { field: 'due_at', allowNull: false });
  return recordConversationResponse(root, {
    opportunity_id: input.opportunity_id,
    proposal_id: input.proposal_id || null,
    direction: 'outbound_draft',
    channel: input.channel || 'platform',
    summary: input.summary || `Scheduled follow-up for ${dueAt.slice(0, 10)}`,
    response_type: 'follow_up',
    follow_up_due_at: dueAt,
    follow_up_draft: input.draft_text || null,
  }, { home, nowIso: ts });
}

export function completeFollowUp(root, conversationId, {
  status = 'completed',
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!['completed', 'cancelled'].includes(status)) {
    throw new Error('Follow-up completion status must be "completed" or "cancelled".');
  }
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const conv = store.conversations.find(c => c.id === conversationId);
    if (!conv) throw new Error(`Conversation/follow-up not found: "${conversationId}".`);
    if (conv.follow_up.status === 'none') {
      throw new Error(`Conversation "${conversationId}" has no scheduled follow-up.`);
    }
    conv.follow_up.status = status;
    conv.follow_up.completed_at = ts;
    return conv;
  });
  return result;
}

export function listPendingFollowUps(root, { nowIso = new Date().toISOString(), home = os.homedir() } = {}) {
  const nowMs = Date.parse(normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false }));
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  const pending = [];
  for (const conv of store.conversations) {
    if (!['scheduled', 'overdue'].includes(conv.follow_up.status)) continue;
    const dueMs = conv.follow_up.due_at ? Date.parse(conv.follow_up.due_at) : null;
    const isOverdue = dueMs !== null && dueMs < nowMs;
    const opp = store.opportunities.find(o => o.id === conv.opportunity_id);
    pending.push({
      conversation_id: conv.id,
      opportunity_id: conv.opportunity_id,
      opportunity_title: opp?.title || '',
      platform: opp?.platform || conv.channel,
      proposal_id: conv.proposal_id,
      due_at: conv.follow_up.due_at,
      overdue: isOverdue,
      status: isOverdue ? 'overdue' : 'scheduled',
      summary: conv.summary,
      draft_text: conv.follow_up.draft_text,
    });
  }
  pending.sort((a, b) => (a.due_at || '').localeCompare(b.due_at || ''));
  return pending;
}

export function listConversations(root, { opportunityId = null, home = os.homedir() } = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  return opportunityId ? store.conversations.filter(c => c.opportunity_id === opportunityId) : store.conversations;
}

// ---------------- Legacy Markdown Tracker Migration (tracker/freelance-proposals.md) ----------------

function parseLegacyAmount(raw) {
  if (!isNonEmptyString(raw)) return { amount: null, currency: 'USD' };
  const s = raw.trim();
  let currency = 'USD';
  if (/€|\bEUR\b/i.test(s)) currency = 'EUR';
  else if (/£|\bGBP\b/i.test(s)) currency = 'GBP';
  else if (/\bEGP\b/i.test(s)) currency = 'EGP';
  else if (/\bSAR\b/i.test(s)) currency = 'SAR';
  else if (/\bAED\b/i.test(s)) currency = 'AED';
  const m = s.match(/(\d[\d,]*(?:\.\d+)?)/);
  if (!m) return { amount: null, currency };
  const amount = Number(m[1].replace(/,/g, ''));
  return { amount: Number.isFinite(amount) ? amount : null, currency };
}

function parseLegacyDays(raw) {
  if (!isNonEmptyString(raw)) return null;
  const s = raw.trim().toLowerCase();
  const wk = s.match(/(\d+)\s*(?:week|wk)/);
  if (wk) return Number(wk[1]) * 7;
  const dy = s.match(/(\d+)\s*(?:day|d\b)/);
  if (dy) return Number(dy[1]);
  const num = s.match(/^(\d+)$/);
  return num ? Number(num[1]) : null;
}

export function parseLegacyFreelanceTrackerMarkdown(markdownText) {
  const lines = String(markdownText || '').split(/\r?\n/);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('|') || !line.endsWith('|')) continue;
    if (/^\|\s*:?-{2,}:?\s*\|/.test(line)) continue; // delimiter row
    const cells = line.slice(1, -1).split('|').map(c => c.trim());
    if (cells.length < 8) continue;
    if (cells[0].toLowerCase() === 'date' && cells[1].toLowerCase() === 'platform') continue; // header row
    const [dateRaw, platform, project, urlRaw, fitRaw, bidRaw, timelineRaw, statusRaw, receiptRaw = ''] = cells;
    if (!project) continue;
    const url = /^https?:\/\//i.test(urlRaw) ? urlRaw : null;
    const { amount, currency } = parseLegacyAmount(bidRaw);
    const days = parseLegacyDays(timelineRaw);
    const normStatus = String(statusRaw || '').trim().toLowerCase();
    rows.push({
      line_number: i + 1,
      date: ISO_DATE_RE.test(dateRaw) ? `${dateRaw}T00:00:00.000Z` : null,
      platform: platform || 'unknown',
      title: project,
      url,
      fit_score_raw: fitRaw || null,
      bid_amount: amount,
      currency,
      timeline_days: days,
      legacy_status: normStatus || 'unknown',
      receipt_notes: receiptRaw,
    });
  }
  return rows;
}

export function migrateLegacyFreelanceTracker(root, {
  filePath = null,
  apply = false,
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const resolvedRoot = path.resolve(root);
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const sourcePath = filePath ? path.resolve(resolvedRoot, filePath) : path.join(resolvedRoot, LEGACY_TRACKER_REL);
  refuseSymlink(sourcePath, resolvedRoot, home);

  if (!fs.existsSync(sourcePath)) {
    return {
      ok: true,
      mode: apply ? 'apply' : 'dry_run',
      source_exists: false,
      source_path: sourcePath,
      parsed_rows: 0,
      would_import: 0,
      imported: 0,
      skipped_duplicates: 0,
      backup_path: null,
      warnings: [`Legacy tracker not found at ${path.relative(resolvedRoot, sourcePath).replace(/\\/g, '/')}.`],
    };
  }

  const rawMd = fs.readFileSync(sourcePath, 'utf8');
  const rows = parseLegacyFreelanceTrackerMarkdown(rawMd);
  const { store: previewStore } = loadFreelanceStore(resolvedRoot, { home, allowEmpty: true });

  const plan = [];
  let dupCount = 0;
  const seenKeys = new Set(previewStore.opportunities.map(o => o.source_key));

  for (const row of rows) {
    let normUrl = null;
    try { normUrl = row.url ? normalizeOpportunityUrl(row.url) : null; } catch { normUrl = null; }
    const sourceKey = computeOpportunitySourceKey({ url: normUrl, platform: row.platform, title: row.title });
    if (seenKeys.has(sourceKey)) {
      dupCount += 1;
      continue;
    }
    seenKeys.add(sourceKey);
    plan.push({ row, normUrl, sourceKey });
  }

  if (!apply) {
    return {
      ok: true,
      mode: 'dry_run',
      source_exists: true,
      source_path: sourcePath,
      parsed_rows: rows.length,
      would_import: plan.length,
      imported: 0,
      skipped_duplicates: dupCount,
      backup_path: null,
      warnings: [],
    };
  }

  const { result, saved } = mutateFreelanceStore(resolvedRoot, { home, nowIso: ts, backup: true }, store => {
    let imported = 0;
    let skipped = 0;
    const existingKeys = new Set(store.opportunities.map(o => o.source_key));
    for (const { row, normUrl, sourceKey } of plan) {
      if (existingKeys.has(sourceKey)) { skipped += 1; continue; }
      const eventTs = row.date || ts;
      const oppStatus = row.legacy_status === 'submitted' ? 'proposal_submitted'
        : row.legacy_status === 'skipped' ? 'skipped'
          : row.legacy_status === 'dry_run' ? 'proposal_drafted'
            : 'evaluated';
      const oppId = computeEntityId('fopp', sourceKey);
      store.opportunities.push({
        id: oppId,
        source_key: sourceKey,
        fingerprint: computeOpportunityFingerprint(row.platform, row.title),
        title: row.title,
        platform: row.platform,
        url: normUrl,
        category: 'general',
        description: '',
        required_skills: [],
        budget: {
          type: row.bid_amount !== null ? 'fixed' : 'unknown',
          min: row.bid_amount,
          max: row.bid_amount,
          currency: row.bid_amount !== null ? row.currency : null,
          period: row.bid_amount !== null ? 'project' : 'unknown',
        },
        deadline_days: row.timeline_days,
        deadline_at: null,
        client_id: null,
        status: oppStatus,
        rejection_reason: oppStatus === 'skipped' ? (row.receipt_notes || 'Skipped in legacy tracker') : null,
        lost_reason: null,
        intelligence: null,
        status_history: [makeStatusEvent(null, oppStatus, { at: eventTs, source: 'legacy_markdown_migration', notes: `Migrated from line ${row.line_number} (legacy status: ${row.legacy_status})` })],
        provenance: {
          created_at: eventTs,
          updated_at: ts,
          source: 'legacy_markdown_migration',
          migrated_from_legacy: true,
        },
        notes: row.receipt_notes || '',
      });

      if (row.legacy_status === 'submitted' || row.legacy_status === 'dry_run') {
        const propId = computeEntityId('fprp', `legacy::${sourceKey}`);
        const draftText = `Legacy migrated proposal for "${row.title}" (${row.platform}).`;
        const propStatus = row.legacy_status === 'submitted' ? 'submitted' : 'draft';
        const propObj = {
          id: propId,
          opportunity_id: oppId,
          client_id: null,
          status: propStatus,
          offered_price: row.bid_amount,
          pricing_model: row.bid_amount !== null ? 'fixed' : 'unknown',
          currency: row.currency,
          expected_delivery_days: row.timeline_days,
          expected_delivery_at: null,
          deliverables: [],
          exclusions: [],
          clarification_questions: [],
          negotiation_notes: [],
          versions: [{
            version: 1,
            created_at: eventTs,
            text: draftText,
            offered_price: row.bid_amount,
            expected_delivery_days: row.timeline_days,
            decision: propStatus === 'submitted' ? 'submitted' : 'draft',
            notes: `Migrated from ${LEGACY_TRACKER_REL} line ${row.line_number}`,
            sha256: crypto.createHash('sha256').update(draftText, 'utf8').digest('hex'),
          }],
          current_version: 1,
          approval: {
            required: true,
            approved: false,
            approved_at: null,
            approval_payload_sha256: null,
            approved_version: null,
            invalidated_reason: propStatus === 'submitted' ? 'legacy_migrated_record' : null,
          },
          submitted_at: propStatus === 'submitted' ? eventTs : null,
          submission_receipt: propStatus === 'submitted' ? (row.receipt_notes || 'legacy_tracker_entry') : null,
          status_history: [makeStatusEvent(null, propStatus, { at: eventTs, source: 'legacy_markdown_migration', notes: 'Migrated legacy proposal row' })],
          created_at: eventTs,
          updated_at: ts,
        };
        store.proposals.push(propObj);
      }
      existingKeys.add(sourceKey);
      imported += 1;
    }
    return { imported, skipped };
  });

  return {
    ok: true,
    mode: 'apply',
    source_exists: true,
    source_path: sourcePath,
    parsed_rows: rows.length,
    would_import: plan.length,
    imported: result.imported,
    skipped_duplicates: dupCount + result.skipped,
    backup_path: saved.backup_path,
    warnings: [],
  };
}

export function summarizeFreelanceWorkspace(root, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const { exists, store } = loadFreelanceStore(root, { home, allowEmpty: true });
  const guardrails = readGuardrailsSafety(root, { home });
  const pendingFollowUps = listPendingFollowUps(root, { home, nowIso });
  const byStatus = arr => {
    const out = {};
    for (const item of arr) out[item.status] = (out[item.status] || 0) + 1;
    return out;
  };
  return {
    store_exists: exists,
    store_rel: FREELANCE_STORE_REL,
    schema_version: store.schema_version,
    updated_at: store.updated_at,
    safety: guardrails,
    counts: {
      opportunities: store.opportunities.length,
      clients: store.clients.length,
      proposals: store.proposals.length,
      conversations: store.conversations.length,
      projects: store.projects.length,
      payments: store.payments.length,
      pending_followups: pendingFollowUps.length,
      overdue_followups: pendingFollowUps.filter(f => f.overdue).length,
    },
    breakdown: {
      opportunities: byStatus(store.opportunities),
      proposals: byStatus(store.proposals),
      projects: byStatus(store.projects),
      payments: byStatus(store.payments),
    },
  };
}
