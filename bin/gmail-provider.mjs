// Zero-dependency Gmail Provider Adapter, Dynamic gwscli Validator & Stage 1 CLI (Phase 4, Stage 1).
// Strict boundaries:
// - Read-only 4-operation allowlist: gmail list_labels, search_threads, get_message, get_thread.
// - Never uses global `gwscli auth login --bundle=readonly` (over-broad multi-service scopes).
// - Never logs out, resets, revokes, copies, or overwrites existing gwscli credentials.
// - Fails closed on missing gwscli, schema drift, scope escalation, pre-existing write scopes,
//   unverified isolated profiles, or unexpected content fields.
// - Never prints raw email content to stdout/stderr or writes body/HTML/snippet/excerpt files.
// - Gmail MCP interface is reserved only; execution and external-AI exposure are deferred in Stage 1.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as nodeExecFile } from 'node:child_process';
import { isObj, refuseSymlink, writeAtomic } from './fs-safety.mjs';
import {
  ALLOWED_FILTER_MODES,
  DEFAULT_LOOKBACK_DAYS,
  GMAIL_DISCLOSURE_LINES,
  assertMailboxAccessReady,
  configureMailboxFilters,
  grantMailboxConsent,
  loadGmailPolicy,
  revokeLocalPolicyConsent,
  saveGmailPolicy,
} from './gmail-policy.mjs';
import {
  redactSensitiveTokens,
  sanitizeAttachmentMetadata,
  sanitizeTransientEmailContent,
} from './gmail-sanitizer.mjs';

export const ALLOWED_GWSCLI_GMAIL_COMMANDS = Object.freeze([
  'list_labels',
  'search_threads',
  'get_message',
  'get_thread',
]);

export const ALLOWED_GMAIL_MCP_TOOLS = Object.freeze([
  'list_labels',
  'search_threads',
  'get_message',
  'get_thread',
]);

export const ALLOWED_GMAIL_READONLY_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.metadata',
  'https://www.googleapis.com/auth/gmail.messages.readonly',
  'https://www.googleapis.com/auth/gmail.labels.readonly',
]);

/**
 * Per-operation OAuth scope capability matrix (fail-closed, verified against gwscli v1.0.6.1026726559).
 * IMPORTANT:
 * - `gmail.metadata` does NOT provide message bodies (PLAIN_TEXT / FULL_CONTENT).
 * - Gmail API search query parameter `q` (`search_threads` with query/label filters) CANNOT be used with `gmail.metadata`.
 * - `gwscli` recommends `gmail.messages.readonly` for search/get operations and `gmail.labels.readonly` for `list_labels`.
 * - Therefore, `gmail.metadata` alone cannot support the complete filtered job-discovery workflow.
 */
export const GMAIL_OPERATION_SCOPE_MATRIX = Object.freeze({
  list_labels: Object.freeze({
    allowed_scopes: Object.freeze([
      'https://www.googleapis.com/auth/gmail.labels.readonly',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.metadata',
    ]),
    supports_query_param_q: false,
    supports_body: false,
  }),
  search_threads: Object.freeze({
    allowed_scopes: Object.freeze([
      'https://www.googleapis.com/auth/gmail.messages.readonly',
      'https://www.googleapis.com/auth/gmail.readonly',
    ]),
    supports_query_param_q: true,
    supports_body: false,
    metadata_limitation: 'Gmail API search query parameter `q` is not supported by gmail.metadata; gmail.messages.readonly or gmail.readonly is required.',
  }),
  get_message_metadata: Object.freeze({
    allowed_scopes: Object.freeze([
      'https://www.googleapis.com/auth/gmail.messages.readonly',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.metadata',
    ]),
    supports_query_param_q: false,
    supports_body: false,
  }),
  get_message_plain_text: Object.freeze({
    allowed_scopes: Object.freeze([
      'https://www.googleapis.com/auth/gmail.messages.readonly',
      'https://www.googleapis.com/auth/gmail.readonly',
    ]),
    supports_query_param_q: false,
    supports_body: true,
    metadata_limitation: 'gmail.metadata does not return message bodies; gmail.messages.readonly or gmail.readonly is required for PLAIN_TEXT.',
  }),
  get_thread_metadata: Object.freeze({
    allowed_scopes: Object.freeze([
      'https://www.googleapis.com/auth/gmail.messages.readonly',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.metadata',
    ]),
    supports_query_param_q: false,
    supports_body: false,
  }),
});

export function assertScopeSupportsOperation(grantedScopes, operationKey) {
  const spec = GMAIL_OPERATION_SCOPE_MATRIX[operationKey];
  if (!spec) {
    throw new Error(`UNKNOWN_GMAIL_OPERATION_CAPABILITY: "${String(operationKey)}" is not in GMAIL_OPERATION_SCOPE_MATRIX.`);
  }
  const scopeCheck = validateGrantedScopes(grantedScopes);
  if (!scopeCheck.ok) {
    throw new Error(`${scopeCheck.code}: ${scopeCheck.reason}`);
  }
  const hasRequired = scopeCheck.allowed_scopes.some(s => spec.allowed_scopes.includes(s));
  if (!hasRequired) {
    const detail = spec.metadata_limitation || `Operation "${operationKey}" requires one of: ${spec.allowed_scopes.join(', ')}.`;
    throw new Error(`INSUFFICIENT_GMAIL_SCOPE (${operationKey}): ${detail}`);
  }
  return true;
}

const ALLOWED_SCOPE_SET = new Set(ALLOWED_GMAIL_READONLY_SCOPES);

const FORBIDDEN_SCOPE_PATTERNS = Object.freeze([
  /https?:\/\/mail\.google\.com\/?/i,
  /gmail\.(?:modify|compose|send|insert|settings|addons)/i,
  /gmail\.(?:labels|messages)(?!\.readonly\b)/i,
  /\/auth\/(?:drive|calendar|documents|spreadsheets|presentations|chat|tasks|contacts|admin|cloud-platform)/i,
]);

const UNEXPECTED_CONTENT_FIELD_NAMES = new Set([
  'body', 'raw', 'html', 'htmlbody', 'html_body', 'textbody', 'text_body',
  'plaintext', 'plain_text', 'plaintextbody', 'snippet', 'parts', 'content',
]);

const REQUIRED_SCHEMA_CONTRACT = Object.freeze({
  list_labels: {
    requiredFlags: [],
    requiredOutputKeys: ['labels'],
  },
  search_threads: {
    requiredFlags: ['--query', '--view', '--pageSize', '--pageToken'],
    requiredOutputKeys: ['threads', 'nextPageToken'],
  },
  get_message: {
    requiredFlags: ['--messageId', '--messageFormat'],
    requiredOutputKeys: ['id', 'threadId'],
  },
  get_thread: {
    requiredFlags: ['--threadId', '--messageFormat'],
    requiredOutputKeys: ['id', 'messages'],
  },
});

export function createEmptyCapabilities(providerId, providerVersion = null) {
  return {
    provider_id: String(providerId || 'unknown'),
    provider_version: providerVersion ? String(providerVersion) : null,
    supports_message_body: false,
    supports_plain_text_view: false,
    supports_raw_mime: false,
    supports_rfc_message_id: false,
    supports_in_reply_to: false,
    supports_references: false,
    supports_history_cursor: false,
    supports_label_search_by_name: false,
    supports_metadata_only: false,
  };
}

export function isAllowedReadOnlyCommand(command) {
  return typeof command === 'string' && ALLOWED_GWSCLI_GMAIL_COMMANDS.includes(command);
}

export function assertAllowedReadOnlyCommand(command) {
  if (!isAllowedReadOnlyCommand(command)) {
    throw new Error(`FORBIDDEN_GMAIL_OPERATION: Operation "${String(command)}" is not in the strict read-only allowlist (${ALLOWED_GWSCLI_GMAIL_COMMANDS.join(', ')}).`);
  }
}

export function validateGrantedScopes(scopes) {
  const list = Array.isArray(scopes)
    ? [...new Set(scopes.map(s => String(s || '').trim()).filter(Boolean))]
    : [];
  const allowed = [];
  const forbidden = [];

  for (const scope of list) {
    if (ALLOWED_SCOPE_SET.has(scope)) {
      allowed.push(scope);
      continue;
    }
    if (FORBIDDEN_SCOPE_PATTERNS.some(re => re.test(scope))) {
      forbidden.push(scope);
    } else {
      // Fail closed on any unknown or non-allowlisted scope
      forbidden.push(scope);
    }
  }

  if (forbidden.length > 0) {
    return {
      ok: false,
      code: 'PREEXISTING_FORBIDDEN_SCOPES',
      allowed_scopes: allowed,
      forbidden_scopes: forbidden,
      reason: `Refusing to proceed: gwscli credentials include forbidden or over-broad scopes (${forbidden.join(', ')}). Authentication is incremental and Veycraft will NOT log out, reset, or overwrite existing gwscli credentials.`,
    };
  }
  if (allowed.length === 0) {
    return {
      ok: false,
      code: 'NO_GMAIL_READONLY_SCOPE',
      allowed_scopes: [],
      forbidden_scopes: [],
      reason: 'No authorized read-only Gmail scope (gmail.readonly or gmail.metadata) found in gwscli auth status.',
    };
  }
  return {
    ok: true,
    code: 'OK',
    allowed_scopes: allowed,
    forbidden_scopes: [],
    reason: 'Granted scopes are strictly Gmail read-only.',
  };
}

/**
 * Escapes a verified Gmail label display name for documented `label:"..."` search syntax.
 * Never pass opaque label IDs (e.g., Label_12345) into `label:`.
 */
export function formatGmailLabelQueryToken(labelName) {
  if (typeof labelName !== 'string' || !labelName.trim()) {
    throw new Error('INVALID_LABEL_NAME: Label display name must be a non-empty string.');
  }
  const normalized = labelName.replace(/[\r\n]/g, ' ').trim();
  const escaped = normalized.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `label:"${escaped}"`;
}

/**
 * Resolves user-selected label_ids against verified list_labels output and builds
 * a documented Gmail search query combining label names, sender domains, bounded lookback,
 * and spam/trash/category exclusions.
 */
export function buildGmailFilterQuery(filters, availableLabels = []) {
  if (!isObj(filters) || !filters.configured) {
    throw new Error('FILTERS_NOT_CONFIGURED: Cannot build Gmail query without configured opt-in filters.');
  }
  if (!ALLOWED_FILTER_MODES.includes(filters.mode)) {
    throw new Error(`INVALID_FILTER_MODE: Unsupported mode "${filters.mode}".`);
  }

  const labelMap = new Map();
  for (const lbl of (Array.isArray(availableLabels) ? availableLabels : [])) {
    if (isObj(lbl) && typeof lbl.id === 'string' && lbl.id.trim() && typeof lbl.name === 'string' && lbl.name.trim()) {
      labelMap.set(lbl.id.trim(), lbl.name.trim());
    }
  }

  const terms = [];
  const resolvedLabels = [];

  if (filters.mode === 'label_scoped' || filters.mode === 'combined') {
    const ids = Array.isArray(filters.label_ids) ? filters.label_ids : [];
    if (ids.length === 0) {
      throw new Error('LABEL_FILTER_EMPTY: At least one label ID is required.');
    }
    const labelTerms = [];
    for (const id of ids) {
      const resolvedName = labelMap.get(String(id).trim());
      if (!resolvedName) {
        throw new Error(`UNRESOLVED_LABEL_ID: Selected label ID "${id}" could not be resolved to a verified display name via list_labels.`);
      }
      resolvedLabels.push({ id: String(id).trim(), name: resolvedName });
      labelTerms.push(formatGmailLabelQueryToken(resolvedName));
    }
    terms.push(labelTerms.length === 1 ? labelTerms[0] : `(${labelTerms.join(' OR ')})`);
  }

  if (filters.mode === 'sender_domain_scoped' || filters.mode === 'combined') {
    const domains = Array.isArray(filters.allowed_sender_domains) ? filters.allowed_sender_domains : [];
    if (domains.length === 0) {
      throw new Error('DOMAIN_FILTER_EMPTY: At least one allowed sender domain is required.');
    }
    const domainTerms = domains.map(d => `from:@${String(d).trim().toLowerCase()}`);
    terms.push(domainTerms.length === 1 ? domainTerms[0] : `(${domainTerms.join(' OR ')})`);
  }

  for (const ex of (Array.isArray(filters.excluded_sender_domains) ? filters.excluded_sender_domains : [])) {
    terms.push(`-from:@${String(ex).trim().toLowerCase()}`);
  }

  const lookback = Number.isInteger(filters.initial_lookback_days) ? filters.initial_lookback_days : DEFAULT_LOOKBACK_DAYS;
  terms.push(`newer_than:${lookback}d`);

  if (filters.exclude_spam_trash_promos !== false) {
    terms.push('-in:spam', '-in:trash', '-category:promotions', '-category:social', '-category:forums');
  }

  return {
    query: terms.join(' '),
    resolved_labels: resolvedLabels,
  };
}

/**
 * Fail-closed guard: ensures metadata-only responses do NOT unexpectedly expose raw email body,
 * HTML, snippet, or MIME part payloads.
 */
export function assertNoUnexpectedContentFields(payload, { context = 'metadata_only' } = {}) {
  const unexpectedPaths = [];

  function walk(node, prefix, depth) {
    if (depth > 10 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${prefix}[${i}]`, depth + 1);
      }
      return;
    }
    if (typeof node !== 'object') return;
    for (const [key, val] of Object.entries(node)) {
      const kl = key.toLowerCase();
      const nextPath = prefix ? `${prefix}.${key}` : key;
      if (UNEXPECTED_CONTENT_FIELD_NAMES.has(kl)) {
        const hasValue = typeof val === 'string' ? val.trim().length > 0 : (Array.isArray(val) ? val.length > 0 : isObj(val) && Object.keys(val).length > 0);
        if (hasValue) unexpectedPaths.push(nextPath);
        continue;
      }
      if (kl === 'data' && prefix.toLowerCase().includes('body') && typeof val === 'string' && val.trim().length > 0) {
        unexpectedPaths.push(nextPath);
        continue;
      }
      walk(val, nextPath, depth + 1);
    }
  }

  walk(payload, '', 0);
  if (unexpectedPaths.length > 0) {
    throw new Error(`UNEXPECTED_CONTENT_FIELD_EXPOSED (${context}): Provider returned unexpected content fields [${unexpectedPaths.join(', ')}]. Failing closed and discarding payload.`);
  }
}

function defaultExecFile(bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    nodeExecFile(bin, args, {
      timeout: options.timeoutMs ?? 15000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * Extracts ONLY the "Recommended Minimal Scopes:" section from `gwscli gmail <cmd> --show-scopes`.
 * Ignores "All Supported Scopes:" (which lists broader scopes like mail.google.com and gmail.modify).
 * Fails closed (returns empty array) if the Recommended Minimal Scopes section is missing.
 */
export function extractRecommendedMinimalScopes(text) {
  if (typeof text !== 'string') return [];
  const marker = /Recommended Minimal Scopes\s*:/i;
  const match = marker.exec(text);
  if (!match) return [];
  const after = text.slice(match.index + match[0].length);
  const sectionLines = [];
  for (const line of after.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (sectionLines.length > 0) break;
      continue;
    }
    if (/^[A-Za-z][^:]*:$/.test(trimmed)) break;
    sectionLines.push(trimmed);
  }
  const matches = sectionLines.join('\n').match(/https:\/\/(?:www\.googleapis\.com\/auth\/[A-Za-z0-9._-]+|mail\.google\.com\/?)/g) || [];
  return [...new Set(matches)];
}

function extractSenderDomainOnly(rawSender) {
  if (typeof rawSender !== 'string' || !rawSender.trim()) return null;
  const m = rawSender.toLowerCase().match(/@([a-z0-9.-]+\.[a-z]{2,63})\b/);
  return m ? m[1] : null;
}

function normalizeGwscliMessageRecord(data, { includeContent = false } = {}) {
  if (!isObj(data)) return {};
  const senderDomain = data.sender_domain || extractSenderDomainOnly(data.sender || '');
  const base = {
    id: data.id || null,
    thread_id: data.threadId || data.thread_id || null,
    sender_domain: senderDomain,
    received_at: data.date || data.received_at || null,
    internal_date: data.internalDate || null,
    history_id: data.historyId || null,
    label_ids: Array.isArray(data.labelIds) ? data.labelIds : (Array.isArray(data.label_ids) ? data.label_ids : []),
    view_url: data.viewUrl || null,
    attachments_metadata: sanitizeAttachmentMetadata(data.attachments || data.attachments_metadata || []),
  };
  if (includeContent) {
    base.subject = data.subject || '';
    base.plain_text = data.plaintextBody ?? data.plain_text ?? '';
    base.html_body = data.htmlBody ?? data.html_body ?? '';
  }
  return base;
}

function parseJsonStrict(raw, label) {
  try {
    return JSON.parse(String(raw || '').trim());
  } catch {
    throw new Error(`GWSCLI_SCHEMA_DRIFT: ${label} did not return valid JSON.`);
  }
}

function inspectSchemaCapabilities(schemasByCmd, helpByCmd, version = null) {
  const caps = createEmptyCapabilities('gwscli', version);
  const searchSchema = schemasByCmd.search_threads || {};
  const msgSchema = schemasByCmd.get_message || {};
  const labelSchema = schemasByCmd.list_labels || {};

  const msgProps = isObj(msgSchema.properties) ? msgSchema.properties : {};
  const labelProps = isObj(labelSchema.properties) ? labelSchema.properties : {};
  const searchHelp = String(helpByCmd.search_threads || '');
  const msgHelp = String(helpByCmd.get_message || '');

  caps.supports_label_search_by_name = Boolean(labelProps.labels && /--query\b/.test(searchHelp));
  caps.supports_metadata_only = Boolean(/--messageFormat\b/.test(msgHelp) && /METADATA_ONLY/.test(msgHelp));
  caps.supports_plain_text_view = Boolean(msgProps.plaintextBody && /PLAIN_TEXT/.test(msgHelp));
  caps.supports_message_body = Boolean(msgProps.plaintextBody || msgProps.htmlBody || caps.supports_plain_text_view);
  caps.supports_raw_mime = Boolean(msgProps.raw && /\bRAW\b/.test(msgHelp));
  caps.supports_rfc_message_id = Boolean(msgProps.rfcMessageId || msgProps.rfc_message_id);
  caps.supports_in_reply_to = Boolean(msgProps.inReplyTo || msgProps.rfc_in_reply_to);
  caps.supports_references = Boolean(msgProps.references || msgProps.rfc_references);
  caps.supports_history_cursor = Boolean(msgProps.historyId || searchSchema.properties?.historyId);
  return caps;
}

/**
 * Runtime contract validator for gwscli (aligned with gwscli v1.0.6.1026726559):
 * - Verifies gwscli presence (`gwscli --help`) and version (`gwscli version`)
 * - Checks documented isolated profile support (`gwscli auth --help`)
 * - Inspects `gwscli auth status --json` without modifying or copying credentials
 * - Validates `--help --show-scopes` (Recommended Minimal Scopes + required camelCase flags)
 *   and `--schema` (standard JSON Schema `properties`) for all 4 allowlisted read-only commands
 * - Fails closed on ENOENT, scope escalation, pre-existing write scopes, or schema drift.
 */
export async function validateGwscliRuntime({
  bin = 'gwscli',
  profileName = null,
  execFileImpl = defaultExecFile,
} = {}) {
  const exec = execFileImpl;
  const diagnostics = [];

  // 1. Check CLI availability
  try {
    await exec(bin, ['--help']);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        ok: false,
        code: 'GWSCLI_NOT_INSTALLED',
        reason: 'gwscli binary was not found on PATH. Veycraft does not auto-install gwscli; install it manually when ready.',
        capabilities: createEmptyCapabilities('gwscli', null),
        granted_scopes: [],
        isolated_profile_supported: false,
        diagnostics,
      };
    }
    return {
      ok: false,
      code: 'GWSCLI_EXEC_FAILED',
      reason: redactSensitiveTokens(`Failed to run "${bin} --help": ${err?.message || String(err)}`),
      capabilities: createEmptyCapabilities('gwscli', null),
      granted_scopes: [],
      isolated_profile_supported: false,
      diagnostics,
    };
  }

  // Retrieve version via `gwscli version`
  let gwscliVersion = null;
  try {
    const verOut = await exec(bin, ['version']);
    const verMatch = String(`${verOut.stdout}\n${verOut.stderr}`).match(/\b([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9A-Za-z-]+)?)\b/);
    if (verMatch) gwscliVersion = verMatch[1];
  } catch {
    gwscliVersion = null;
  }

  // 2. Check whether gwscli documents an isolated credential profile
  let isolatedProfileSupported = false;
  let profileFlag = null;
  try {
    const authHelp = await exec(bin, ['auth', '--help']);
    const authHelpText = `${authHelp.stdout}\n${authHelp.stderr}`;
    if (/--profile\b/.test(authHelpText)) {
      isolatedProfileSupported = true;
      profileFlag = '--profile';
    } else if (/--config-dir\b/.test(authHelpText)) {
      isolatedProfileSupported = true;
      profileFlag = '--config-dir';
    }
  } catch {
    isolatedProfileSupported = false;
  }

  if (profileName && !isolatedProfileSupported) {
    return {
      ok: false,
      code: 'ISOLATED_PROFILE_UNVERIFIED',
      reason: 'An isolated gwscli credential profile was requested, but the installed gwscli does not document --profile or --config-dir support. Failing closed without modifying existing credentials.',
      capabilities: createEmptyCapabilities('gwscli', gwscliVersion),
      granted_scopes: [],
      isolated_profile_supported: false,
      diagnostics,
    };
  }

  const profileArgs = (profileName && profileFlag) ? [profileFlag, String(profileName)] : [];

  // 3. Inspect auth status (strictly read-only; never copies tokens, never logs out or resets)
  let authStatus;
  try {
    const statusRes = await exec(bin, [...profileArgs, 'auth', 'status', '--json']);
    authStatus = parseJsonStrict(statusRes.stdout, 'gwscli auth status --json');
  } catch (err) {
    return {
      ok: false,
      code: 'GWSCLI_AUTH_STATUS_FAILED',
      reason: redactSensitiveTokens(err?.message || 'Unable to inspect gwscli auth status.'),
      capabilities: createEmptyCapabilities('gwscli', gwscliVersion),
      granted_scopes: [],
      isolated_profile_supported: isolatedProfileSupported,
      diagnostics,
    };
  }

  if (!isObj(authStatus) || authStatus.authenticated !== true) {
    return {
      ok: false,
      code: 'GWSCLI_NOT_AUTHENTICATED',
      reason: 'gwscli is not authenticated. Authenticate manually with Gmail-specific read-only scopes (never global --bundle=readonly) when ready.',
      capabilities: createEmptyCapabilities('gwscli', gwscliVersion),
      granted_scopes: [],
      isolated_profile_supported: isolatedProfileSupported,
      diagnostics,
    };
  }

  const scopeCheck = validateGrantedScopes(authStatus.scopes);
  if (!scopeCheck.ok) {
    const isolationHint = isolatedProfileSupported
      ? `Configure a dedicated isolated profile (${profileFlag} <name>) rather than modifying existing credentials.`
      : 'No isolated gwscli credential profile is verified in this gwscli build; failing closed without modifying existing credentials.';
    return {
      ok: false,
      code: scopeCheck.code,
      reason: `${scopeCheck.reason} ${isolationHint}`,
      capabilities: createEmptyCapabilities('gwscli', gwscliVersion),
      granted_scopes: [...scopeCheck.allowed_scopes, ...scopeCheck.forbidden_scopes],
      forbidden_scopes: scopeCheck.forbidden_scopes,
      isolated_profile_supported: isolatedProfileSupported,
      diagnostics,
    };
  }

  // 4. Validate each allowlisted read-only command via --show-scopes (help + Recommended Minimal Scopes) and --schema
  const schemasByCmd = {};
  const helpByCmd = {};
  for (const cmd of ALLOWED_GWSCLI_GMAIL_COMMANDS) {
    let scopeOut;
    try {
      scopeOut = await exec(bin, ['gmail', cmd, '--show-scopes']);
    } catch (err) {
      return {
        ok: false,
        code: 'GWSCLI_SCHEMA_DRIFT',
        reason: redactSensitiveTokens(`Required read-only command "gwscli gmail ${cmd}" failed --show-scopes: ${err?.message || String(err)}`),
        capabilities: createEmptyCapabilities('gwscli', gwscliVersion),
        granted_scopes: scopeCheck.allowed_scopes,
        isolated_profile_supported: isolatedProfileSupported,
        diagnostics,
      };
    }

    const helpText = `${scopeOut.stdout}\n${scopeOut.stderr}`;
    helpByCmd[cmd] = helpText;

    const cmdScopes = extractRecommendedMinimalScopes(helpText);
    const cmdScopeCheck = validateGrantedScopes(cmdScopes);
    if (!cmdScopeCheck.ok) {
      return {
        ok: false,
        code: 'GWSCLI_SCOPE_MISMATCH',
        reason: `Command "gwscli gmail ${cmd}" Recommended Minimal Scopes are missing or non-read-only (${cmdScopeCheck.forbidden_scopes.join(', ') || 'none'}). Failing closed.`,
        capabilities: createEmptyCapabilities('gwscli', gwscliVersion),
        granted_scopes: scopeCheck.allowed_scopes,
        isolated_profile_supported: isolatedProfileSupported,
        diagnostics,
      };
    }

    const contract = REQUIRED_SCHEMA_CONTRACT[cmd];
    for (const reqFlag of (contract.requiredFlags || [])) {
      const flagRe = new RegExp(`(?:^|\\s)${reqFlag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
      if (!flagRe.test(helpText)) {
        return {
          ok: false,
          code: 'GWSCLI_SCHEMA_DRIFT',
          reason: `Schema/flag drift detected in "gwscli gmail ${cmd}": missing expected flag "${reqFlag}" in --help output. Failing closed.`,
          capabilities: createEmptyCapabilities('gwscli', gwscliVersion),
          granted_scopes: scopeCheck.allowed_scopes,
          isolated_profile_supported: isolatedProfileSupported,
          diagnostics,
        };
      }
    }

    let schemaJson;
    try {
      const schemaOut = await exec(bin, ['gmail', cmd, '--schema']);
      schemaJson = parseJsonStrict(schemaOut.stdout, `gwscli gmail ${cmd} --schema`);
    } catch (err) {
      return {
        ok: false,
        code: 'GWSCLI_SCHEMA_DRIFT',
        reason: redactSensitiveTokens(`Command "gwscli gmail ${cmd} --schema" failed validation: ${err?.message || String(err)}`),
        capabilities: createEmptyCapabilities('gwscli', gwscliVersion),
        granted_scopes: scopeCheck.allowed_scopes,
        isolated_profile_supported: isolatedProfileSupported,
        diagnostics,
      };
    }

    const outProps = isObj(schemaJson?.properties) ? schemaJson.properties : null;
    if (!outProps || schemaJson.type !== 'object') {
      return {
        ok: false,
        code: 'GWSCLI_SCHEMA_DRIFT',
        reason: `Schema drift detected in "gwscli gmail ${cmd}": --schema did not return an object JSON Schema with properties. Failing closed.`,
        capabilities: createEmptyCapabilities('gwscli', gwscliVersion),
        granted_scopes: scopeCheck.allowed_scopes,
        isolated_profile_supported: isolatedProfileSupported,
        diagnostics,
      };
    }

    for (const reqOut of (contract.requiredOutputKeys || [])) {
      if (!Object.prototype.hasOwnProperty.call(outProps, reqOut)) {
        return {
          ok: false,
          code: 'GWSCLI_SCHEMA_DRIFT',
          reason: `Schema drift detected in "gwscli gmail ${cmd}": missing expected output property "${reqOut}". Failing closed.`,
          capabilities: createEmptyCapabilities('gwscli', gwscliVersion),
          granted_scopes: scopeCheck.allowed_scopes,
          isolated_profile_supported: isolatedProfileSupported,
          diagnostics,
        };
      }
    }
    schemasByCmd[cmd] = schemaJson;
    diagnostics.push({ command: cmd, minimal_scopes: cmdScopes, schema_ok: true });
  }

  const capabilities = inspectSchemaCapabilities(schemasByCmd, helpByCmd, gwscliVersion);
  const emailHash = typeof authStatus.account_email === 'string' && authStatus.account_email.trim()
    ? `sha256:${crypto.createHash('sha256').update(authStatus.account_email.trim().toLowerCase(), 'utf8').digest('hex').slice(0, 16)}`
    : null;

  return {
    ok: true,
    code: 'OK',
    reason: 'gwscli runtime contract, read-only Gmail scopes, and schemas verified.',
    gwscli_version: gwscliVersion,
    account_email_hash: emailHash,
    granted_scopes: scopeCheck.allowed_scopes,
    isolated_profile_supported: isolatedProfileSupported,
    profile_flag: profileFlag,
    capabilities,
    diagnostics,
  };
}

/**
 * Local gwscli Provider Adapter (aligned with gwscli v1.0.6.1026726559).
 * Always validates runtime contract before executing any of the 4 read-only commands.
 */
export function createGwscliProvider({
  bin = 'gwscli',
  profileName = null,
  execFileImpl = defaultExecFile,
} = {}) {
  let verifiedRuntime = null;

  async function ensureVerified() {
    if (!verifiedRuntime) {
      verifiedRuntime = await validateGwscliRuntime({ bin, profileName, execFileImpl });
    }
    if (!verifiedRuntime.ok) {
      throw new Error(`${verifiedRuntime.code}: ${verifiedRuntime.reason}`);
    }
    return verifiedRuntime;
  }

  async function runAllowedCommand(command, extraArgs = []) {
    assertAllowedReadOnlyCommand(command);
    const rt = await ensureVerified();
    const profileArgs = (profileName && rt.profile_flag) ? [rt.profile_flag, String(profileName)] : [];
    // gwscli outputs JSON by default on Gmail commands; do NOT pass --json.
    const { stdout } = await execFileImpl(bin, [...profileArgs, 'gmail', command, ...extraArgs]);
    return parseJsonStrict(stdout, `gwscli gmail ${command}`);
  }

  async function searchThreadsPage({ query, view = 'THREAD_VIEW_METADATA_ONLY', pageSize = 20, maxResults = null, pageToken = null } = {}) {
    if (!['THREAD_VIEW_METADATA_ONLY', 'THREAD_VIEW_IDS_ONLY'].includes(view)) {
      throw new Error('INVALID_THREAD_VIEW: Only THREAD_VIEW_METADATA_ONLY or THREAD_VIEW_IDS_ONLY are permitted for thread discovery.');
    }
    const rawSize = Number(maxResults ?? pageSize ?? 20);
    const clampedSize = Math.max(1, Math.min(50, Number.isFinite(rawSize) ? Math.trunc(rawSize) : 20));
    const args = ['--query', String(query || ''), '--view', view, '--pageSize', String(clampedSize)];
    if (pageToken) args.push('--pageToken', String(pageToken));
    const data = await runAllowedCommand('search_threads', args);
    assertNoUnexpectedContentFields(data, { context: `search_threads:${view}` });
    if (!isObj(data)) {
      throw new Error('GWSCLI_SCHEMA_DRIFT: search_threads response must be a JSON object.');
    }
    // Empty JSON object `{}` represents zero matching items, not an error.
    const rawThreads = Array.isArray(data.threads) ? data.threads : [];
    return {
      threads: rawThreads.map((t) => ({
        id: t.id,
        message_count: Number.isInteger(t.messageCount) ? t.messageCount : (Array.isArray(t.messages) ? t.messages.length : 0),
        view_url: t.viewUrl || null,
        messages: Array.isArray(t.messages) ? t.messages.map(m => normalizeGwscliMessageRecord(m, { includeContent: false })) : [],
      })),
      next_page_token: typeof data.nextPageToken === 'string' && data.nextPageToken.trim() ? data.nextPageToken.trim() : null,
      result_count_estimate: data.resultCountEstimate ?? null,
      omitted_content: isObj(data.omittedContent) ? data.omittedContent : null,
    };
  }

  return {
    provider_id: 'gwscli',
    async validate() {
      verifiedRuntime = await validateGwscliRuntime({ bin, profileName, execFileImpl });
      return verifiedRuntime;
    },
    async getCapabilities() {
      const rt = await ensureVerified();
      return rt.capabilities;
    },
    async listLabels() {
      const data = await runAllowedCommand('list_labels');
      if (!isObj(data)) {
        throw new Error('GWSCLI_SCHEMA_DRIFT: list_labels response must be a JSON object.');
      }
      // Empty JSON object `{}` represents zero matching items, not an error.
      const rawLabels = Array.isArray(data.labels) ? data.labels : [];
      return rawLabels
        .filter(l => isObj(l) && typeof (l.labelId ?? l.id) === 'string' && typeof l.name === 'string')
        .map(l => ({ id: l.labelId ?? l.id, name: l.name, type: l.type || 'user' }));
    },
    async searchThreads(opts = {}) {
      return searchThreadsPage(opts);
    },
    async searchThreadsPaginated({ query, view = 'THREAD_VIEW_METADATA_ONLY', pageSize = 20, maxPages = 10, maxThreads = 100 } = {}) {
      const allThreads = [];
      const omittedPages = [];
      let pageToken = null;
      let pagesFetched = 0;

      while (pagesFetched < maxPages && allThreads.length < maxThreads) {
        const page = await searchThreadsPage({ query, view, pageSize, pageToken });
        pagesFetched += 1;
        for (const t of page.threads) {
          if (allThreads.length < maxThreads) allThreads.push(t);
        }
        if (page.omitted_content) omittedPages.push(page.omitted_content);
        // Continue paginating even if page.threads is empty when next_page_token is present
        if (!page.next_page_token) break;
        pageToken = page.next_page_token;
      }

      return {
        threads: allThreads,
        pages_fetched: pagesFetched,
        has_more: Boolean(pageToken && allThreads.length >= maxThreads),
        omitted_content_pages: omittedPages,
      };
    },
    async getMessageMetadata(messageId) {
      const data = await runAllowedCommand('get_message', ['--messageId', String(messageId), '--messageFormat', 'METADATA_ONLY']);
      assertNoUnexpectedContentFields(data, { context: 'get_message:METADATA_ONLY' });
      return normalizeGwscliMessageRecord(data, { includeContent: false });
    },
    async getMessagePlainText(messageId) {
      const rt = await ensureVerified();
      if (!rt.capabilities.supports_plain_text_view && !rt.capabilities.supports_message_body) {
        throw new Error('CAPABILITY_UNSUPPORTED: Active provider does not declare PLAIN_TEXT / body retrieval support.');
      }
      const data = await runAllowedCommand('get_message', ['--messageId', String(messageId), '--messageFormat', 'PLAIN_TEXT']);
      return normalizeGwscliMessageRecord(data, { includeContent: true });
    },
    async getThreadMetadata(threadId) {
      const data = await runAllowedCommand('get_thread', ['--threadId', String(threadId), '--messageFormat', 'METADATA_ONLY']);
      assertNoUnexpectedContentFields(data, { context: 'get_thread:METADATA_ONLY' });
      return {
        id: data.id || String(threadId),
        message_count: Number.isInteger(data.messageCount) ? data.messageCount : (Array.isArray(data.messages) ? data.messages.length : 0),
        view_url: data.viewUrl || null,
        messages: Array.isArray(data.messages) ? data.messages.map(m => normalizeGwscliMessageRecord(m, { includeContent: false })) : [],
      };
    },
    async invokeRawOperation(command) {
      assertAllowedReadOnlyCommand(command);
      throw new Error('Use typed read-only provider methods only.');
    },
  };
}

/**
 * Reserved Gmail MCP Provider Interface (Stage 1).
 * Intentionally refuses execution and external-AI exposure until a later separately reviewed stage.
 */
export function createReservedGmailMcpProvider() {
  const err = () => new Error('STAGE1_GMAIL_MCP_DEFERRED: Gmail MCP provider interface is reserved in Stage 1 and must not be executed or exposed to external AI agents.');
  return {
    provider_id: 'gmail_mcp',
    expose_to_external_ai: false,
    allowed_tools: ALLOWED_GMAIL_MCP_TOOLS,
    async validate() {
      return {
        ok: false,
        code: 'STAGE1_GMAIL_MCP_DEFERRED',
        reason: 'Gmail MCP execution and external-AI exposure are deferred to a later separately reviewed stage.',
        capabilities: createEmptyCapabilities('gmail_mcp', null),
        granted_scopes: [],
      };
    },
    async getCapabilities() { throw err(); },
    async listLabels() { throw err(); },
    async searchThreads() { throw err(); },
    async getMessageMetadata() { throw err(); },
    async getMessagePlainText() { throw err(); },
    async getThreadMetadata() { throw err(); },
  };
}

/**
 * Deterministic Mock Provider for Stage 1 security & contract tests.
 */
export function createMockGmailProvider({
  labels = [],
  threads = [],
  messagesById = {},
  grantedScopes = ['https://www.googleapis.com/auth/gmail.readonly'],
  capabilities = null,
  injectUnexpectedMetadataFields = false,
} = {}) {
  const caps = {
    ...createEmptyCapabilities('mock', '1.0.0-mock'),
    supports_message_body: true,
    supports_plain_text_view: true,
    supports_label_search_by_name: true,
    supports_metadata_only: true,
    ...(capabilities || {}),
  };

  return {
    provider_id: 'mock',
    async validate() {
      const scopeCheck = validateGrantedScopes(grantedScopes);
      return {
        ok: scopeCheck.ok,
        code: scopeCheck.code,
        reason: scopeCheck.reason,
        gwscli_version: null,
        account_email_hash: 'sha256:mock000000000000',
        granted_scopes: grantedScopes,
        capabilities: caps,
      };
    },
    async getCapabilities() {
      return caps;
    },
    async listLabels() {
      return labels.map(l => ({ id: String(l.id), name: String(l.name), type: l.type || 'user' }));
    },
    async searchThreads({ query = '', view = 'THREAD_VIEW_METADATA_ONLY', maxResults = 25 } = {}) {
      if (!['THREAD_VIEW_METADATA_ONLY', 'THREAD_VIEW_IDS_ONLY'].includes(view)) {
        throw new Error('INVALID_THREAD_VIEW: Only THREAD_VIEW_METADATA_ONLY or THREAD_VIEW_IDS_ONLY are permitted.');
      }
      const result = {
        query_echo: query,
        threads: threads.slice(0, maxResults).map((t) => {
          const base = view === 'THREAD_VIEW_IDS_ONLY'
            ? { id: t.id }
            : { id: t.id, message_ids: t.message_ids || [], sender_domain: t.sender_domain || null, received_at: t.received_at || null };
          if (injectUnexpectedMetadataFields) {
            base.body = 'UNEXPECTED_LEAKED_BODY_PAYLOAD';
          }
          return base;
        }),
      };
      assertNoUnexpectedContentFields(result, { context: `mock:search_threads:${view}` });
      return result;
    },
    async getMessageMetadata(messageId) {
      const msg = messagesById[messageId];
      if (!msg) throw new Error(`MOCK_MESSAGE_NOT_FOUND: ${messageId}`);
      const meta = {
        id: msg.id,
        thread_id: msg.thread_id,
        sender_domain: msg.sender_domain || null,
        received_at: msg.received_at || null,
        label_ids: msg.label_ids || [],
        attachments_metadata: sanitizeAttachmentMetadata(msg.attachments || []),
        ...(caps.supports_rfc_message_id && msg.rfc_message_id ? { rfc_message_id: msg.rfc_message_id } : {}),
        ...(caps.supports_in_reply_to && msg.rfc_in_reply_to ? { rfc_in_reply_to: msg.rfc_in_reply_to } : {}),
      };
      if (injectUnexpectedMetadataFields) {
        meta.html_body = '<p>UNEXPECTED_HTML</p>';
      }
      assertNoUnexpectedContentFields(meta, { context: 'mock:get_message:METADATA_ONLY' });
      return meta;
    },
    async getMessagePlainText(messageId) {
      if (!caps.supports_plain_text_view && !caps.supports_message_body) {
        throw new Error('CAPABILITY_UNSUPPORTED: Mock provider does not support PLAIN_TEXT / message body.');
      }
      const msg = messagesById[messageId];
      if (!msg) throw new Error(`MOCK_MESSAGE_NOT_FOUND: ${messageId}`);
      return {
        id: msg.id,
        thread_id: msg.thread_id,
        sender_domain: msg.sender_domain || null,
        received_at: msg.received_at || null,
        subject: msg.subject || '',
        plain_text: msg.plain_text || '',
        html_body: msg.html_body || '',
        attachments: msg.attachments || [],
      };
    },
    async getThreadMetadata(threadId) {
      const th = threads.find(t => t.id === threadId);
      if (!th) throw new Error(`MOCK_THREAD_NOT_FOUND: ${threadId}`);
      const res = { id: th.id, message_ids: th.message_ids || [] };
      assertNoUnexpectedContentFields(res, { context: 'mock:get_thread:METADATA_ONLY' });
      return res;
    },
    async invokeRawOperation(command) {
      assertAllowedReadOnlyCommand(command);
      throw new Error('Use typed read-only provider methods only.');
    },
  };
}

/**
 * Local-only transient message processor (Stage 1):
 * - Enforces consent + filter policy gate BEFORE calling provider.
 * - Sanitizes subject/body transiently in local Node.js process.
 * - Discards raw body/subject/snippets immediately; returns ONLY minimal safe metadata.
 * - Never prints raw content to stdout/stderr or writes body/excerpt files.
 */
export async function processMessageTransientLocally({ provider, policy, messageId } = {}) {
  const gate = assertMailboxAccessReady(policy);
  if (!gate.allowed) {
    throw new Error(`${gate.code}: ${gate.reasons.join(' ')}`);
  }
  const caps = await provider.getCapabilities();
  const meta = await provider.getMessageMetadata(messageId);
  let full = null;
  let sanitized = {
    ok: true,
    quarantined: false,
    quarantine_reasons: [],
    security_flags: [],
    attachments_metadata: meta.attachments_metadata || [],
  };

  if (caps.supports_plain_text_view || caps.supports_message_body) {
    full = await provider.getMessagePlainText(messageId);
    sanitized = sanitizeTransientEmailContent({
      subject: full.subject || '',
      textBody: full.plain_text || '',
      htmlBody: full.html_body || '',
      attachments: full.attachments || meta.attachments_metadata || [],
    });
    // Explicitly release transient references before returning minimal metadata
    full = null;
  }

  return {
    gmail_message_id: String(meta.id || messageId),
    gmail_thread_id: meta.thread_id ? String(meta.thread_id) : null,
    sender_domain: meta.sender_domain || null,
    received_at: meta.received_at || null,
    quarantined: sanitized.quarantined,
    quarantine_reasons: sanitized.quarantine_reasons,
    security_flags: sanitized.security_flags,
    attachments_metadata: sanitized.attachments_metadata,
    rfc_correlation_available: Boolean(caps.supports_rfc_message_id && (caps.supports_in_reply_to || caps.supports_references)),
    capabilities_provider: caps.provider_id,
    raw_content_persisted: false,
  };
}

export function saveTempSyncState(root, syncState, { home = os.homedir() } = {}) {
  const target = path.join(path.resolve(root), 'logs', 'gmail', 'sync-state.json');
  refuseSymlink(target, path.resolve(root), home);
  writeAtomic(target, JSON.stringify(syncState, null, 2) + '\n', {
    mode: 0o600,
    boundary: path.resolve(root),
    home,
  });
  return target;
}

export function loadTempSyncState(root, { home = os.homedir() } = {}) {
  const target = path.join(path.resolve(root), 'logs', 'gmail', 'sync-state.json');
  if (!fs.existsSync(target)) return null;
  refuseSymlink(target, path.resolve(root), home);
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

function parseGmailCliFlags(args) {
  const flags = {
    json: false,
    ackDisclosure: false,
    grantMailboxRead: false,
    ackMailboxWide: false,
    mode: null,
    labels: [],
    domains: [],
    excludeDomains: [],
    lookbackDays: null,
    provider: null,
    profileName: null,
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--json') flags.json = true;
    else if (a === '--ack-disclosure') flags.ackDisclosure = true;
    else if (a === '--grant-mailbox-read') flags.grantMailboxRead = true;
    else if (a === '--ack-mailbox-wide') flags.ackMailboxWide = true;
    else if (a === '--mode' && args[i + 1]) flags.mode = args[++i];
    else if (a.startsWith('--mode=')) flags.mode = a.slice(7);
    else if (a === '--labels' && args[i + 1]) flags.labels = args[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a.startsWith('--labels=')) flags.labels = a.slice(9).split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--domains' && args[i + 1]) flags.domains = args[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a.startsWith('--domains=')) flags.domains = a.slice(10).split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--exclude-domains' && args[i + 1]) flags.excludeDomains = args[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a.startsWith('--exclude-domains=')) flags.excludeDomains = a.slice(18).split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--lookback-days' && args[i + 1]) flags.lookbackDays = Number(args[++i]);
    else if (a.startsWith('--lookback-days=')) flags.lookbackDays = Number(a.slice(16));
    else if (a === '--provider' && args[i + 1]) flags.provider = args[++i];
    else if (a.startsWith('--provider=')) flags.provider = a.slice(11);
    else if (a === '--profile' && args[i + 1]) flags.profileName = args[++i];
    else if (a.startsWith('--profile=')) flags.profileName = a.slice(10);
  }
  return flags;
}

/**
 * Stage 1 CLI entry for `veycraft gmail <subcommand>`.
 * Supports: status | disclosure | policy | consent | filters | check | revoke-local-consent.
 * Never executes `gwscli auth login`, never auto-installs gwscli, never scans a real mailbox.
 */
export async function runGmailCli(root, rawArgs = [], {
  home = os.homedir(),
  policyPath = null,
  execFileImpl = defaultExecFile,
} = {}) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  const sub = (args[0] && !args[0].startsWith('-')) ? args[0] : 'status';
  const rest = (args[0] && !args[0].startsWith('-')) ? args.slice(1) : args;
  const flags = parseGmailCliFlags(rest);

  if (sub === 'disclosure') {
    return {
      exitCode: 0,
      json: flags.json,
      data: { disclosure: [...GMAIL_DISCLOSURE_LINES] },
      lines: ['Gmail Career Intelligence Disclosure (Stage 1):', ...GMAIL_DISCLOSURE_LINES],
    };
  }

  if (sub === 'policy' || sub === 'status') {
    const loaded = loadGmailPolicy({ home, policyPath });
    const readiness = assertMailboxAccessReady(loaded.policy);
    const syncState = loadTempSyncState(root, { home });
    const data = {
      policy_exists: loaded.exists,
      policy_path: loaded.path,
      provider: loaded.policy.provider,
      external_ai_processing_enabled: loaded.policy.external_ai_processing_opt_in.enabled,
      consent_granted: loaded.policy.mailbox_access_consent.granted,
      filters_configured: loaded.policy.filters.configured,
      filter_mode: loaded.policy.filters.mode,
      mailbox_access_ready: readiness.allowed,
      readiness_code: readiness.code,
      readiness_reasons: readiness.reasons,
      retention_mode: loaded.policy.retention.mode,
      privacy_review_status: loaded.policy.retention.privacy_review_status,
      sync_state: syncState,
    };
    const lines = [
      `Gmail Stage 1 Status (${loaded.policy.provider}): ${readiness.allowed ? 'POLICY_READY' : readiness.code}`,
      `Policy file: ${loaded.path} (${loaded.exists ? 'saved' : 'default/unsaved'})`,
      `Consent granted: ${loaded.policy.mailbox_access_consent.granted} | Filters configured: ${loaded.policy.filters.configured} (${loaded.policy.filters.mode})`,
      `External AI processing: ${loaded.policy.external_ai_processing_opt_in.enabled ? 'ENABLED (blocked in Stage 1)' : 'DISABLED (local-only default)'}`,
      ...readiness.reasons.map(r => `  - ${r}`),
    ];
    return { exitCode: 0, json: flags.json, data, lines };
  }

  if (sub === 'consent') {
    const loaded = loadGmailPolicy({ home, policyPath });
    try {
      const updated = grantMailboxConsent(loaded.policy, {
        acknowledgeDisclosure: flags.ackDisclosure,
        grantMailboxRead: flags.grantMailboxRead,
        acknowledgeMailboxWideScope: flags.ackMailboxWide,
      });
      const saved = saveGmailPolicy(updated, { home, policyPath });
      return {
        exitCode: 0,
        json: flags.json,
        data: { ok: true, path: saved.path, mailbox_access_consent: updated.mailbox_access_consent },
        lines: [`Saved explicit Gmail mailbox consent to ${saved.path}.`],
      };
    } catch (err) {
      return {
        exitCode: 1,
        json: flags.json,
        data: { ok: false, error: err.message, disclosure: [...GMAIL_DISCLOSURE_LINES] },
        lines: [err.message, 'Run `veycraft gmail disclosure` to review disclosures first.'],
      };
    }
  }

  if (sub === 'revoke-local-consent') {
    const loaded = loadGmailPolicy({ home, policyPath });
    const updated = revokeLocalPolicyConsent(loaded.policy);
    const saved = saveGmailPolicy(updated, { home, policyPath });
    return {
      exitCode: 0,
      json: flags.json,
      data: { ok: true, path: saved.path, consent_granted: false },
      lines: [`Revoked local Veycraft Gmail consent in ${saved.path}. Existing gwscli credentials were NOT modified.`],
    };
  }

  if (sub === 'filters') {
    const loaded = loadGmailPolicy({ home, policyPath });
    try {
      const updated = configureMailboxFilters(loaded.policy, {
        mode: flags.mode || loaded.policy.filters.mode,
        labelIds: flags.labels.length > 0 ? flags.labels : loaded.policy.filters.label_ids,
        allowedSenderDomains: flags.domains.length > 0 ? flags.domains : loaded.policy.filters.allowed_sender_domains,
        excludedSenderDomains: flags.excludeDomains.length > 0 ? flags.excludeDomains : loaded.policy.filters.excluded_sender_domains,
        initialLookbackDays: flags.lookbackDays ?? loaded.policy.filters.initial_lookback_days,
      });
      const saved = saveGmailPolicy(updated, { home, policyPath });
      return {
        exitCode: 0,
        json: flags.json,
        data: { ok: true, path: saved.path, filters: updated.filters },
        lines: [`Saved opt-in Gmail mailbox filters (${updated.filters.mode}, lookback ${updated.filters.initial_lookback_days}d) to ${saved.path}.`],
      };
    } catch (err) {
      return {
        exitCode: 1,
        json: flags.json,
        data: { ok: false, error: err.message },
        lines: [err.message],
      };
    }
  }

  if (sub === 'check') {
    const loaded = loadGmailPolicy({ home, policyPath });
    const providerName = flags.provider || loaded.policy.provider;
    const readiness = assertMailboxAccessReady(loaded.policy);
    let providerCheck;
    if (providerName === 'gmail_mcp') {
      providerCheck = await createReservedGmailMcpProvider().validate();
    } else if (providerName === 'mock') {
      providerCheck = await createMockGmailProvider().validate();
    } else {
      providerCheck = await validateGwscliRuntime({
        profileName: flags.profileName || loaded.policy.gwscli_profile.profile_name,
        execFileImpl,
      });
    }
    const ok = readiness.allowed && providerCheck.ok;
    const data = {
      ok,
      provider: providerName,
      policy_ready: readiness.allowed,
      policy_code: readiness.code,
      policy_reasons: readiness.reasons,
      provider_check: providerCheck,
    };
    const lines = [
      `Gmail Contract Check (${providerName}): ${ok ? 'PASS' : 'BLOCKED'}`,
      `Policy gate: ${readiness.code}${readiness.reasons.length ? ` (${readiness.reasons.join('; ')})` : ''}`,
      `Provider check: ${providerCheck.code} — ${providerCheck.reason}`,
    ];
    return { exitCode: ok ? 0 : 1, json: flags.json, data, lines };
  }

  if (['events', 'inspect', 'ambiguous', 'confirm', 'dismiss'].includes(sub)) {
    const { runGmailLifecycleCli } = await import('./gmail-lifecycle.mjs');
    return runGmailLifecycleCli(sub, rest);
  }

  return {
    exitCode: 1,
    json: flags.json,
    data: { ok: false, error: `Unknown gmail subcommand "${sub}". Supported subcommands: status, disclosure, policy, consent, filters, check, revoke-local-consent, events, inspect, ambiguous, confirm, dismiss.` },
    lines: [`Unknown gmail subcommand "${sub}". Supported subcommands: status, disclosure, policy, consent, filters, check, revoke-local-consent, events, inspect, ambiguous, confirm, dismiss.`],
  };
}
