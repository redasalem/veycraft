// Zero-dependency Gmail Consent, Disclosure, External-AI Opt-In & Mailbox Filter Policy (Phase 4, Stage 1).
// Enforces explicit affirmative consent, mailbox-wide scope disclosure, user-controlled filters,
// strict separation of temporary Gmail-derived cache from user-maintained career records, and
// default local-only processing (external_ai_processing_opt_in = false).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isObj, refuseSymlink, writeAtomic } from './fs-safety.mjs';

export const GMAIL_POLICY_SCHEMA_VERSION = 1;
export const GMAIL_POLICY_VERSION = '2026-12-stage1';
export const MAX_LOOKBACK_DAYS = 30;
export const DEFAULT_LOOKBACK_DAYS = 14;
export const MAX_TEMP_CACHE_HOURS = 168;
export const DEFAULT_TEMP_CACHE_HOURS = 24;

export const ALLOWED_PROVIDERS_STAGE1 = Object.freeze(['gwscli', 'mock']);
export const ALL_POLICY_PROVIDERS = Object.freeze(['gwscli', 'mock', 'gmail_mcp']);
export const ALLOWED_FILTER_MODES = Object.freeze(['label_scoped', 'sender_domain_scoped', 'combined']);

export const GMAIL_DISCLOSURE_LINES = Object.freeze([
  '1. Read-only Gmail scope (gmail.readonly) grants mailbox-wide read access at the OAuth layer; Veycraft filters narrow what Veycraft queries and processes, not the OAuth grant itself.',
  '2. Veycraft lets gwscli manage its own credentials and never copies, extracts, logs out, resets, or overwrites existing gwscli credentials.',
  '3. By default (external_ai_processing_opt_in = false), email content is processed transiently inside the local Veycraft Node.js process and never forwarded to an external AI model, stdout, stderr, or disk.',
  '4. Process-memory note: JavaScript/Node.js garbage collection and OS paging/swap behavior are controlled by the runtime and OS; Veycraft discards references immediately and never writes raw bodies, HTML, snippets, or excerpts to disk.',
  '5. Temporary Gmail-derived cache records remain strictly separate from user-maintained career records (logs/applications-log.json) and remain subject to applicable Google User Data / Limited Use requirements.',
  '6. No email send, reply, forward, delete, label modification, or filter mutation capabilities are exposed.',
]);

const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function normalizeDomainEntry(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase().replace(/^@+/, '').replace(/^https?:\/\//, '').split('/')[0].trim();
  if (!cleaned || !DOMAIN_RE.test(cleaned)) return null;
  return cleaned;
}

export function getGmailPolicyPath({ home = os.homedir(), policyPath = null } = {}) {
  if (typeof policyPath === 'string' && policyPath.trim()) {
    return path.resolve(policyPath.trim());
  }
  return path.join(path.resolve(home), '.veycraft', 'gmail-policy.json');
}

export function createDefaultGmailPolicy() {
  return {
    schema_version: GMAIL_POLICY_SCHEMA_VERSION,
    provider: 'gwscli',
    gwscli_profile: {
      isolation_mode: 'unverified_fail_closed',
      profile_name: null,
    },
    disclosure_acknowledged: {
      acknowledged: false,
      policy_version: GMAIL_POLICY_VERSION,
      acknowledged_at: null,
    },
    mailbox_access_consent: {
      granted: false,
      policy_version: GMAIL_POLICY_VERSION,
      granted_at: null,
      scope_acknowledged_mailbox_wide: false,
    },
    external_ai_processing_opt_in: {
      enabled: false,
      configured_provider: null,
      configured_model: null,
      disclosed_purpose: null,
      opted_in_at: null,
    },
    filters: {
      configured: false,
      mode: 'label_scoped',
      label_ids: [],
      resolved_labels: [],
      allowed_sender_domains: [],
      excluded_sender_domains: [],
      initial_lookback_days: DEFAULT_LOOKBACK_DAYS,
      exclude_spam_trash_promos: true,
    },
    retention: {
      mode: 'temporary_cache_only',
      max_cache_hours: DEFAULT_TEMP_CACHE_HOURS,
      auto_prune_on_sync: true,
      privacy_review_status: 'pending_review',
    },
  };
}

export function validateGmailPolicy(policy) {
  const errors = [];
  const warnings = [];

  if (!isObj(policy)) {
    return { ok: false, errors: ['Policy must be a JSON object.'], warnings };
  }
  if (policy.schema_version !== GMAIL_POLICY_SCHEMA_VERSION) {
    errors.push(`Unsupported schema_version: expected ${GMAIL_POLICY_SCHEMA_VERSION}.`);
  }
  if (!ALL_POLICY_PROVIDERS.includes(policy.provider)) {
    errors.push(`Invalid provider "${policy.provider}".`);
  }
  if (policy.provider === 'gmail_mcp') {
    warnings.push('Provider "gmail_mcp" is reserved and deferred in Stage 1; execution is blocked.');
  }

  if (!isObj(policy.gwscli_profile)) {
    errors.push('Missing gwscli_profile object.');
  } else if (!['verified_isolated_profile', 'unverified_fail_closed'].includes(policy.gwscli_profile.isolation_mode)) {
    errors.push('Invalid gwscli_profile.isolation_mode.');
  }

  if (!isObj(policy.disclosure_acknowledged) || typeof policy.disclosure_acknowledged.acknowledged !== 'boolean') {
    errors.push('Missing disclosure_acknowledged boolean.');
  }
  if (!isObj(policy.mailbox_access_consent) || typeof policy.mailbox_access_consent.granted !== 'boolean') {
    errors.push('Missing mailbox_access_consent.granted boolean.');
  }
  if (!isObj(policy.external_ai_processing_opt_in) || typeof policy.external_ai_processing_opt_in.enabled !== 'boolean') {
    errors.push('Missing external_ai_processing_opt_in.enabled boolean.');
  } else if (policy.external_ai_processing_opt_in.enabled === true) {
    warnings.push('External AI email processing is deferred in Stage 1 and remains blocked by runtime gates.');
  }

  if (!isObj(policy.filters)) {
    errors.push('Missing filters object.');
  } else {
    if (!ALLOWED_FILTER_MODES.includes(policy.filters.mode)) {
      errors.push(`Invalid filters.mode "${policy.filters.mode}".`);
    }
    if (!Number.isInteger(policy.filters.initial_lookback_days) ||
      policy.filters.initial_lookback_days < 1 ||
      policy.filters.initial_lookback_days > MAX_LOOKBACK_DAYS) {
      errors.push(`filters.initial_lookback_days must be an integer between 1 and ${MAX_LOOKBACK_DAYS}.`);
    }
    if (!Array.isArray(policy.filters.label_ids)) {
      errors.push('filters.label_ids must be an array.');
    }
    if (!Array.isArray(policy.filters.allowed_sender_domains)) {
      errors.push('filters.allowed_sender_domains must be an array.');
    } else {
      for (const d of policy.filters.allowed_sender_domains) {
        if (!normalizeDomainEntry(d)) errors.push(`Invalid allowed_sender_domains entry: "${d}".`);
      }
    }
    if (!Array.isArray(policy.filters.excluded_sender_domains)) {
      errors.push('filters.excluded_sender_domains must be an array.');
    } else {
      for (const d of policy.filters.excluded_sender_domains) {
        if (!normalizeDomainEntry(d)) errors.push(`Invalid excluded_sender_domains entry: "${d}".`);
      }
    }
  }

  if (!isObj(policy.retention)) {
    errors.push('Missing retention object.');
  } else {
    if (policy.retention.mode !== 'temporary_cache_only') {
      errors.push('Stage 1 requires retention.mode === "temporary_cache_only" (permanent Gmail-derived retention is prohibited).');
    }
    if (!Number.isInteger(policy.retention.max_cache_hours) ||
      policy.retention.max_cache_hours < 1 ||
      policy.retention.max_cache_hours > MAX_TEMP_CACHE_HOURS) {
      errors.push(`retention.max_cache_hours must be an integer between 1 and ${MAX_TEMP_CACHE_HOURS}.`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function assertMailboxAccessReady(policy) {
  const schemaCheck = validateGmailPolicy(policy);
  if (!schemaCheck.ok) {
    return {
      allowed: false,
      code: 'INVALID_POLICY',
      reasons: schemaCheck.errors,
    };
  }

  const reasons = [];
  if (policy.provider === 'gmail_mcp') {
    reasons.push('STAGE1_GMAIL_MCP_DEFERRED: Gmail MCP execution is deferred to a later separately reviewed stage.');
  }
  if (policy.external_ai_processing_opt_in.enabled === true) {
    reasons.push('STAGE1_EXTERNAL_AI_DEFERRED: External AI email processing is disabled in Stage 1.');
  }
  if (!policy.disclosure_acknowledged.acknowledged) {
    reasons.push('DISCLOSURE_NOT_ACKNOWLEDGED: User must acknowledge the Gmail data disclosure before mailbox access.');
  }
  if (!policy.mailbox_access_consent.granted) {
    reasons.push('CONSENT_NOT_GRANTED: Explicit affirmative mailbox access consent is required.');
  }
  if (!policy.mailbox_access_consent.scope_acknowledged_mailbox_wide) {
    reasons.push('MAILBOX_WIDE_SCOPE_UNACKNOWLEDGED: User must acknowledge that gmail.readonly is a mailbox-wide OAuth grant narrowed only by application filters.');
  }
  if (!policy.filters.configured) {
    reasons.push('FILTERS_NOT_CONFIGURED: Opt-in mailbox filters must be configured before reading messages (full-mailbox silent scanning is prohibited).');
  } else {
    const hasLabels = Array.isArray(policy.filters.label_ids) && policy.filters.label_ids.length > 0;
    const hasDomains = Array.isArray(policy.filters.allowed_sender_domains) && policy.filters.allowed_sender_domains.length > 0;
    if (policy.filters.mode === 'label_scoped' && !hasLabels) {
      reasons.push('LABEL_FILTER_EMPTY: label_scoped mode requires at least one selected Gmail label ID.');
    } else if (policy.filters.mode === 'sender_domain_scoped' && !hasDomains) {
      reasons.push('DOMAIN_FILTER_EMPTY: sender_domain_scoped mode requires at least one allowed sender domain.');
    } else if (policy.filters.mode === 'combined' && (!hasLabels || !hasDomains)) {
      reasons.push('COMBINED_FILTER_INCOMPLETE: combined mode requires both label_ids and allowed_sender_domains.');
    }
  }

  if (reasons.length > 0) {
    const firstCode = reasons[0].split(':')[0];
    return { allowed: false, code: firstCode, reasons };
  }
  return { allowed: true, code: 'OK', reasons: [] };
}

export function loadGmailPolicy({ home = os.homedir(), policyPath = null } = {}) {
  const target = getGmailPolicyPath({ home, policyPath });
  const boundary = path.dirname(target);
  if (!fs.existsSync(target)) {
    return { exists: false, path: target, policy: createDefaultGmailPolicy() };
  }
  refuseSymlink(target, boundary, home);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    throw new Error(`Invalid JSON in Gmail policy file: ${target}`);
  }
  const check = validateGmailPolicy(parsed);
  if (!check.ok) {
    throw new Error(`Invalid Gmail policy (${target}): ${check.errors.join('; ')}`);
  }
  return { exists: true, path: target, policy: parsed };
}

export function saveGmailPolicy(policy, { home = os.homedir(), policyPath = null } = {}) {
  const check = validateGmailPolicy(policy);
  if (!check.ok) {
    throw new Error(`Refusing to save invalid Gmail policy: ${check.errors.join('; ')}`);
  }
  const target = getGmailPolicyPath({ home, policyPath });
  const boundary = path.dirname(target);
  writeAtomic(target, JSON.stringify(policy, null, 2) + '\n', {
    mode: 0o600,
    boundary,
    home,
  });
  return { path: target, policy };
}

export function grantMailboxConsent(policy, {
  acknowledgeDisclosure = false,
  grantMailboxRead = false,
  acknowledgeMailboxWideScope = false,
  nowIso = new Date().toISOString(),
} = {}) {
  if (!acknowledgeDisclosure || !grantMailboxRead || !acknowledgeMailboxWideScope) {
    throw new Error('Explicit consent requires acknowledgeDisclosure, grantMailboxRead, and acknowledgeMailboxWideScope to all be true.');
  }
  return {
    ...policy,
    disclosure_acknowledged: {
      acknowledged: true,
      policy_version: GMAIL_POLICY_VERSION,
      acknowledged_at: nowIso,
    },
    mailbox_access_consent: {
      granted: true,
      policy_version: GMAIL_POLICY_VERSION,
      granted_at: nowIso,
      scope_acknowledged_mailbox_wide: true,
    },
  };
}

export function revokeLocalPolicyConsent(policy) {
  return {
    ...policy,
    mailbox_access_consent: {
      granted: false,
      policy_version: GMAIL_POLICY_VERSION,
      granted_at: null,
      scope_acknowledged_mailbox_wide: false,
    },
    external_ai_processing_opt_in: {
      enabled: false,
      configured_provider: null,
      configured_model: null,
      disclosed_purpose: null,
      opted_in_at: null,
    },
  };
}

export function configureMailboxFilters(policy, {
  mode = 'label_scoped',
  labelIds = [],
  resolvedLabels = [],
  allowedSenderDomains = [],
  excludedSenderDomains = [],
  initialLookbackDays = DEFAULT_LOOKBACK_DAYS,
  excludeSpamTrashPromos = true,
} = {}) {
  if (!ALLOWED_FILTER_MODES.includes(mode)) {
    throw new Error(`Invalid filter mode "${mode}". Expected one of: ${ALLOWED_FILTER_MODES.join(', ')}.`);
  }
  const cleanLabelIds = [...new Set((Array.isArray(labelIds) ? labelIds : []).map(x => String(x || '').trim()).filter(Boolean))];
  const cleanResolved = (Array.isArray(resolvedLabels) ? resolvedLabels : [])
    .filter(x => isObj(x) && typeof x.id === 'string' && x.id.trim() && typeof x.name === 'string' && x.name.trim())
    .map(x => ({ id: x.id.trim(), name: x.name.trim() }));

  const cleanAllowed = [];
  for (const raw of (Array.isArray(allowedSenderDomains) ? allowedSenderDomains : [])) {
    const norm = normalizeDomainEntry(raw);
    if (!norm) throw new Error(`Invalid allowed sender domain: "${raw}".`);
    if (!cleanAllowed.includes(norm)) cleanAllowed.push(norm);
  }
  const cleanExcluded = [];
  for (const raw of (Array.isArray(excludedSenderDomains) ? excludedSenderDomains : [])) {
    const norm = normalizeDomainEntry(raw);
    if (!norm) throw new Error(`Invalid excluded sender domain: "${raw}".`);
    if (!cleanExcluded.includes(norm)) cleanExcluded.push(norm);
  }

  const lookback = Number(initialLookbackDays);
  if (!Number.isInteger(lookback) || lookback < 1 || lookback > MAX_LOOKBACK_DAYS) {
    throw new Error(`initialLookbackDays must be an integer between 1 and ${MAX_LOOKBACK_DAYS}.`);
  }

  if (mode === 'label_scoped' && cleanLabelIds.length === 0) {
    throw new Error('label_scoped mode requires at least one Gmail label ID.');
  }
  if (mode === 'sender_domain_scoped' && cleanAllowed.length === 0) {
    throw new Error('sender_domain_scoped mode requires at least one allowed sender domain.');
  }
  if (mode === 'combined' && (cleanLabelIds.length === 0 || cleanAllowed.length === 0)) {
    throw new Error('combined mode requires both labelIds and allowedSenderDomains.');
  }

  return {
    ...policy,
    filters: {
      configured: true,
      mode,
      label_ids: cleanLabelIds,
      resolved_labels: cleanResolved,
      allowed_sender_domains: cleanAllowed,
      excluded_sender_domains: cleanExcluded,
      initial_lookback_days: lookback,
      exclude_spam_trash_promos: excludeSpamTrashPromos !== false,
    },
  };
}
