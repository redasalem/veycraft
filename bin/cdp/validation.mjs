// Auto-modularized from bin/cdp-ops.mjs (zero-dependency, strictly acyclic).
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { assertSafeCliInputPath } from '../core-ops.mjs';
import { isBlockedSsrfUrl, isObj, resolveAndValidateSsrfHost } from '../fs-safety.mjs';

export const CDP_HOST = '127.0.0.1';
export const DEFAULT_CDP_PORT = 9222;
export const DEFAULT_TIMEOUT_MS = 20000;
export const DEFAULT_MAX_CHARS = 12000;
export const DEFAULT_LOGIN_URL = 'https://www.linkedin.com/login';
export const MIN_CDP_NODE_MAJOR = 22;
export const CDP_SUBCOMMANDS = Object.freeze(['status', 'login', 'close', 'open', 'snapshot', 'eval', 'click', 'fill', 'fill-many', 'wait', 'upload', 'approve-submit', 'migrate-profile', 'help']);

export const CDP_ERROR_CODES = Object.freeze([
  'target_not_found',
  'target_closed',
  'cdp_connection_failed',
  'cdp_timeout',
  'navigation_failed',
  'session_reconnect_failed',
]);

export const UPLOAD_STATES = Object.freeze([
  'upload_pending',
  'upload_verified',
  'upload_failed',
  'upload_rejected',
  'upload_unconfirmed',
]);

export function makeCdpError(code, message, extra = {}) {
  const safeCode = CDP_ERROR_CODES.includes(code) ? code : 'cdp_connection_failed';
  const err = new Error(message);
  err.cdpErrorCode = safeCode;
  Object.assign(err, extra);
  return err;
}

export function classifyCdpError(err, fallbackCode = 'cdp_connection_failed') {
  if (err && typeof err.cdpErrorCode === 'string' && CDP_ERROR_CODES.includes(err.cdpErrorCode)) {
    return err.cdpErrorCode;
  }
  const msg = String(err?.message || err || '').toLowerCase();
  if (/no cdp page target found|target_not_found|target not found|no matching target/.test(msg)) return 'target_not_found';
  if (/target closed|target_closed|no target with given id|session closed|detached/.test(msg)) return 'target_closed';
  if (/timed out|timeout/.test(msg)) return 'cdp_timeout';
  if (/navigation.*failed|err_name_not_resolved|err_connection_refused|err_aborted/.test(msg)) return 'navigation_failed';
  if (/reconnect/.test(msg)) return 'session_reconnect_failed';
  return fallbackCode;
}

const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
]);

export function checkCdpRuntimeSupport(opts = {}) {
  const nodeVersion = Object.prototype.hasOwnProperty.call(opts, 'nodeVersion') ? opts.nodeVersion : process.versions.node;
  const WebSocketImpl = Object.prototype.hasOwnProperty.call(opts, 'WebSocketImpl') ? opts.WebSocketImpl : globalThis.WebSocket;
  const fetchImpl = Object.prototype.hasOwnProperty.call(opts, 'fetchImpl') ? opts.fetchImpl : globalThis.fetch;
  const versionStr = String(nodeVersion || '0.0.0');
  const major = Number(versionStr.split('.')[0]);
  if (!Number.isInteger(major) || major < MIN_CDP_NODE_MAJOR) {
    return {
      ok: false,
      node_version: versionStr,
      node_major: Number.isInteger(major) ? major : 0,
      error: `Veycraft native CDP requires Node.js >= ${MIN_CDP_NODE_MAJOR} with built-in WebSocket support (detected Node v${versionStr}). Upgrade Node.js to v22+ (https://nodejs.org/) or use chrome_devtools MCP.`,
    };
  }
  if (typeof WebSocketImpl !== 'function') {
    return {
      ok: false,
      node_version: versionStr,
      node_major: major,
      error: `Built-in global WebSocket is unavailable in this Node.js runtime (v${versionStr}). Upgrade to Node.js >= ${MIN_CDP_NODE_MAJOR} with WebSocket enabled.`,
    };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      node_version: versionStr,
      node_major: major,
      error: `Built-in global fetch is unavailable in this Node.js runtime (v${versionStr}). Upgrade to Node.js >= ${MIN_CDP_NODE_MAJOR}.`,
    };
  }
  return {
    ok: true,
    node_version: versionStr,
    node_major: major,
    error: null,
  };
}

export function assertCdpRuntimeSupport(opts = {}) {
  const res = checkCdpRuntimeSupport(opts);
  if (!res.ok) throw new Error(res.error);
  return res;
}

export function validateCdpPort(rawPort) {
  const str = String(rawPort ?? '').trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid CDP port "${rawPort}": must be an integer between 1 and 65535.`);
  }
  const port = Number(str);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid CDP port "${rawPort}": must be an integer between 1 and 65535.`);
  }
  return port;
}

export function validateCdpHttpUrl(rawUrl, expectedPort = null) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('CDP HTTP URL must be a non-empty string.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid CDP HTTP URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`Refusing non-http CDP endpoint protocol "${parsed.protocol}". Only http://127.0.0.1:<port> is allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing CDP URL containing embedded credentials.');
  }
  if (parsed.hostname !== CDP_HOST) {
    throw new Error(`SSRF guard: CDP HTTP connections are strictly restricted to ${CDP_HOST} (got "${parsed.hostname}").`);
  }
  const port = validateCdpPort(parsed.port || '80');
  if (expectedPort !== null && port !== validateCdpPort(expectedPort)) {
    throw new Error(`CDP HTTP URL port mismatch: expected ${expectedPort}, got ${port}.`);
  }
  return parsed.href;
}

export function buildCdpHttpUrl(port = DEFAULT_CDP_PORT, endpointPath = '/json/list') {
  const validPort = validateCdpPort(port);
  if (typeof endpointPath !== 'string' || !endpointPath.startsWith('/') || /[\r\n@]|^\/\//.test(endpointPath)) {
    throw new Error(`Invalid CDP endpoint path: "${endpointPath}"`);
  }
  return validateCdpHttpUrl(`http://${CDP_HOST}:${validPort}${endpointPath}`, validPort);
}

export function validateCdpWsUrl(rawUrl, expectedPort = null) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('CDP WebSocket URL must be a non-empty string.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid CDP WebSocket URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'ws:') {
    throw new Error(`Refusing non-ws CDP WebSocket protocol "${parsed.protocol}". Only ws://127.0.0.1:<port>/devtools/... is allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing CDP WebSocket URL containing embedded credentials.');
  }
  if (parsed.hostname !== CDP_HOST) {
    throw new Error(`SSRF guard: CDP WebSocket connections are strictly restricted to ${CDP_HOST} (got "${parsed.hostname}").`);
  }
  const port = validateCdpPort(parsed.port);
  if (expectedPort !== null && port !== validateCdpPort(expectedPort)) {
    throw new Error(`CDP WebSocket URL port mismatch: expected ${expectedPort}, got ${port}.`);
  }
  if (!parsed.pathname.startsWith('/devtools/')) {
    throw new Error(`Refusing unexpected CDP WebSocket path "${parsed.pathname}" (must start with /devtools/).`);
  }
  return parsed.href;
}

export function validateNavigationUrl(rawUrl, { cdpPort = DEFAULT_CDP_PORT, allowLoopback = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Navigation URL must be a non-empty string.');
  }
  if (/[\x00-\x1f\x7f]/.test(rawUrl)) {
    throw new Error('Refusing navigation URL containing control characters.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid navigation URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Refusing navigation URL protocol "${parsed.protocol}". Only http:// and https:// URLs are allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('SSRF guard: refusing navigation URL containing embedded credentials.');
  }
  const hostLower = parsed.hostname.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (CLOUD_METADATA_HOSTS.has(hostLower)) {
    throw new Error(`SSRF guard: refusing navigation to cloud metadata host "${parsed.hostname}".`);
  }
  const effectivePort = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  const isLoopback = hostLower === '127.0.0.1' || hostLower === 'localhost' || hostLower === '::1' || hostLower === '0.0.0.0';
  if (isLoopback && effectivePort === validateCdpPort(cdpPort)) {
    throw new Error(`SSRF guard: refusing navigation to the local CDP debugging port (${cdpPort}).`);
  }
  // Explicit local-only test mode permits strictly 127.0.0.1 on non-CDP ports (never LAN/RFC1918/metadata/::1).
  if (allowLoopback === true && hostLower === '127.0.0.1') {
    return parsed.href;
  }
  const ssrfBlock = isBlockedSsrfUrl(parsed);
  if (ssrfBlock) {
    throw new Error(`SSRF guard: refusing navigation to private/local/reserved host "${parsed.hostname}" (${ssrfBlock}).`);
  }
  return parsed.href;
}

export async function validateNavigationUrlAsync(rawUrl, {
  cdpPort = DEFAULT_CDP_PORT,
  allowLoopback = false,
  validateDns = false,
  lookupImpl,
} = {}) {
  const safeHref = validateNavigationUrl(rawUrl, { cdpPort, allowLoopback });
  const parsed = new URL(safeHref);
  const hostLower = parsed.hostname.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (allowLoopback === true && hostLower === '127.0.0.1') {
    return safeHref;
  }
  if (validateDns || typeof lookupImpl === 'function') {
    await resolveAndValidateSsrfHost(parsed, typeof lookupImpl === 'function' ? { lookupImpl } : {});
  }
  return safeHref;
}

const READ_ONLY_EVAL_SAFE_ROOTS = new Set(['document', 'window', 'location', 'navigator']);
const READ_ONLY_EVAL_SAFE_PROPS = new Set([
  'title', 'URL', 'readyState', 'domain', 'referrer', 'characterSet', 'contentType', 'visibilityState', 'hidden',
  'location', 'href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash',
  'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'scrollX', 'scrollY', 'devicePixelRatio',
  'userAgent', 'language', 'languages', 'platform',
  'body', 'documentElement', 'textContent', 'innerText', 'length', 'value', 'id', 'className', 'tagName',
  'type', 'name', 'disabled', 'checked', 'readOnly', 'required', 'placeholder', 'ariaLabel', 'role', 'src', 'alt',
]);
const READ_ONLY_EVAL_BLOCKED_TOKENS_RE = /\b(?:submit|click|dispatchEvent|fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource|eval|Function|constructor|__proto__|prototype|Reflect|Proxy|setTimeout|setInterval|requestAnimationFrame|import|open|assign|replace|reload|postMessage|write|writeln|insertAdjacentHTML|appendChild|removeChild|remove|setAttribute|removeAttribute|focus|blur|select|execCommand|cookie|localStorage|sessionStorage|indexedDB|history)\b/i;

const PURE_LITERAL_KEYWORDS = new Set(['true', 'false', 'null', 'undefined']);
const PURE_LITERAL_MULTI_OPS = Object.freeze(['===', '!==', '==', '!=', '<=', '>=', '&&', '||']);
const PURE_LITERAL_SINGLE_OPS = new Set(['+', '-', '*', '/', '%', '(', ')', '?', ':', '!', '<', '>']);

// Deterministic O(n) single-pass scanner for pure literal/arithmetic/comparison expressions (immune to ReDoS).
export function isPureLiteralOrArithmeticExpression(s) {
  if (typeof s !== 'string' || s.length === 0 || s.length > 400) return false;
  const len = s.length;
  let i = 0;
  let sawToken = false;
  while (i < len) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if ((ch === "'" && s[i + 1] === "'") || (ch === '"' && s[i + 1] === '"')) {
      sawToken = true;
      i += 2;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      sawToken = true;
      while (i < len && s[i] >= '0' && s[i] <= '9') i += 1;
      if (i < len && s[i] === '.') {
        i += 1;
        if (i >= len || s[i] < '0' || s[i] > '9') return false;
        while (i < len && s[i] >= '0' && s[i] <= '9') i += 1;
      }
      if (i < len && (s[i] === '.' || (s[i] >= 'A' && s[i] <= 'Z') || (s[i] >= 'a' && s[i] <= 'z') || s[i] === '_' || s[i] === '$')) {
        return false;
      }
      continue;
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === '$') {
      const start = i;
      i += 1;
      while (
        i < len &&
        ((s[i] >= 'A' && s[i] <= 'Z') || (s[i] >= 'a' && s[i] <= 'z') || (s[i] >= '0' && s[i] <= '9') || s[i] === '_' || s[i] === '$')
      ) {
        i += 1;
      }
      if (!PURE_LITERAL_KEYWORDS.has(s.slice(start, i))) return false;
      sawToken = true;
      continue;
    }
    let matchedMulti = false;
    for (const op of PURE_LITERAL_MULTI_OPS) {
      if (s.startsWith(op, i)) {
        sawToken = true;
        i += op.length;
        matchedMulti = true;
        break;
      }
    }
    if (matchedMulti) continue;
    if (PURE_LITERAL_SINGLE_OPS.has(ch)) {
      sawToken = true;
      i += 1;
      continue;
    }
    return false;
  }
  return sawToken;
}

// Strict fail-closed allowlist for `cdp eval` (never relies solely on a regex blacklist).
export function validateReadOnlyCdpEvalExpression(rawExpr) {
  const expr = String(rawExpr ?? '').trim();
  if (!expr) {
    return { ok: false, error: 'Evaluation expression must be non-empty.' };
  }
  if (expr.length > 400) {
    return { ok: false, error: 'Refusing `cdp eval` expression exceeding 400 characters (read-only mode).' };
  }
  if (/[\x00-\x1f\x7f]/.test(expr)) {
    return { ok: false, error: 'Refusing `cdp eval` expression containing control characters.' };
  }
  // Never permit statements, assignments, computed property access, templates, arrows, or dangerous identifiers.
  if (/[;{}\[\]`\\]/.test(expr) || /=>/.test(expr) || /(?<![=!<>])=(?!=)|\+\+|--/.test(expr) || READ_ONLY_EVAL_BLOCKED_TOKENS_RE.test(expr)) {
    return {
      ok: false,
      error: 'Refusing `cdp eval` expression: unrestricted JavaScript execution is disabled to prevent DOM/submission bypasses. Only read-only literals, arithmetic, or simple property/querySelector reads are permitted.',
    };
  }

  // 1. Pure literal / arithmetic / comparison expression (linear O(n) single-pass scanner; zero ReDoS backtracking)
  const strippedStrings = expr.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
  if (isPureLiteralOrArithmeticExpression(strippedStrings)) {
    return { ok: true, kind: 'pure_literal_or_arithmetic', expression: expr };
  }

  // 2. Safe read-only dot-chain on allowlisted global roots (e.g., document.title, window.location.href)
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(expr)) {
    const parts = expr.split('.');
    if (READ_ONLY_EVAL_SAFE_ROOTS.has(parts[0]) && parts.slice(1).every(p => READ_ONLY_EVAL_SAFE_PROPS.has(p))) {
      return { ok: true, kind: 'safe_property_read', expression: expr };
    }
  }

  // 3. Safe read-only DOM query: document.querySelector('<css>')?.<safeProp> | .getAttribute('<attr>')
  const qsPropMatch = expr.match(/^document\.querySelector\(\s*(?:'([^'\\]{1,160})'|"([^"\\]{1,160})")\s*\)\s*(\?)?\.([A-Za-z_][A-Za-z0-9_]*)$/);
  if (qsPropMatch && READ_ONLY_EVAL_SAFE_PROPS.has(qsPropMatch[4])) {
    return { ok: true, kind: 'safe_dom_query_prop', expression: expr };
  }
  const qsAttrMatch = expr.match(/^document\.querySelector\(\s*(?:'([^'\\]{1,160})'|"([^"\\]{1,160})")\s*\)\s*(\?)?\.getAttribute\(\s*(?:'([A-Za-z0-9_:-]{1,64})'|"([A-Za-z0-9_:-]{1,64})")\s*\)$/);
  if (qsAttrMatch) {
    return { ok: true, kind: 'safe_dom_query_attr', expression: expr };
  }
  const qsaLenMatch = expr.match(/^document\.querySelectorAll\(\s*(?:'([^'\\]{1,160})'|"([^"\\]{1,160})")\s*\)\.length$/);
  if (qsaLenMatch) {
    return { ok: true, kind: 'safe_dom_query_count', expression: expr };
  }

  return {
    ok: false,
    error: 'Refusing `cdp eval` expression: unrestricted JavaScript execution is disabled (read-only allowlist enforced). Use `cdp snapshot`, `cdp wait`, or a read-only property/querySelector read.',
  };
}

export function validateLocalUploadPath(rawPath, {
  root,
  source = root,
  home = os.homedir(),
  cwd = process.cwd(),
  requirePdf = false,
  expectedSha256 = null,
  maxBytes = 5 * 1024 * 1024,
} = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('Upload file path must be a non-empty local file path.');
  }
  const trimmed = rawPath.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    throw new Error(`Refusing URL as upload file path (local file required): "${rawPath}"`);
  }
  const checked = assertSafeCliInputPath(trimmed, {
    label: 'upload file path',
    allowDirectory: false,
    root: root || cwd,
    source: source || root || cwd,
    home,
    cwd,
  });
  if (!checked.exists || !checked.stat) {
    throw new Error(`Upload file not found: ${checked.resolved}`);
  }
  const ext = path.extname(checked.resolved).toLowerCase();
  if (requirePdf && ext !== '.pdf') {
    throw new Error(`upload_rejected: Resume upload requires a .pdf file (got "${path.basename(checked.resolved)}").`);
  }
  if (checked.stat.size <= 0) {
    throw new Error(`upload_rejected: Upload file is empty (0 bytes): ${checked.resolved}`);
  }
  if (checked.stat.size > maxBytes) {
    throw new Error(`upload_rejected: Upload file (${checked.stat.size} bytes) exceeds maximum allowed limit (${maxBytes} bytes).`);
  }
  const buf = fs.readFileSync(checked.resolved);
  if (ext === '.pdf') {
    if (buf.subarray(0, 5).toString('utf8') !== '%PDF-') {
      throw new Error(`upload_rejected: File "${path.basename(checked.resolved)}" does not have a valid %PDF- signature.`);
    }
    if (requirePdf) {
      const tail = buf.subarray(Math.max(0, buf.length - 2048)).toString('latin1');
      if (!/%%EOF\b/.test(tail)) {
        throw new Error(`upload_rejected: PDF "${path.basename(checked.resolved)}" is missing a %%EOF trailer.`);
      }
    }
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  if (expectedSha256 && sha256.toLowerCase() !== String(expectedSha256).trim().toLowerCase()) {
    throw new Error(`upload_rejected: PDF SHA-256 mismatch for "${path.basename(checked.resolved)}" (expected ${String(expectedSha256).slice(0, 12)}..., got ${sha256.slice(0, 12)}...).`);
  }
  return {
    resolved: checked.resolved,
    basename: path.basename(checked.resolved),
    size: checked.stat.size,
    ext,
    sha256,
  };
}

export function isFileAcceptedByAcceptAttr(acceptAttr, filename) {
  const raw = String(acceptAttr || '').trim();
  if (!raw) return true;
  const ext = path.extname(String(filename || '')).toLowerCase();
  const tokens = raw.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) return true;
  for (const token of tokens) {
    if (token === '*/*') return true;
    if (ext && token === ext) return true;
    if (ext === '.pdf' && (token === 'application/pdf' || token === 'application/*' || token === 'pdf')) return true;
    if ((ext === '.docx' || ext === '.doc') && (token === 'application/msword' || token === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || token === 'application/*')) return true;
    if (ext === '.png' && (token === 'image/png' || token === 'image/*')) return true;
    if ((ext === '.jpg' || ext === '.jpeg') && (token === 'image/jpeg' || token === 'image/jpg' || token === 'image/*')) return true;
    if (ext === '.webp' && (token === 'image/webp' || token === 'image/*')) return true;
  }
  return false;
}

export function evaluateUploadVerificationState(probe, {
  expectedName = '',
  expectedSize = null,
} = {}) {
  if (!isObj(probe)) {
    return {
      upload_state: 'upload_unconfirmed',
      verified: false,
      attached_files: [],
      read_back_size: null,
      dom_confirmed: false,
      reason: 'Upload verification probe did not return a DOM result.',
    };
  }
  if (probe.upload_rejected === true || (typeof probe.rejection_reason === 'string' && probe.rejection_reason.trim())) {
    const reason = String(probe.rejection_reason || 'ATS rejected the uploaded file.');
    const isNetworkOrServerFailure = /\b(?:upload failed|failed to upload|server error|network error|timeout)\b/i.test(reason);
    return {
      upload_state: isNetworkOrServerFailure ? 'upload_failed' : 'upload_rejected',
      verified: false,
      attached_files: Array.isArray(probe.names) ? probe.names : [],
      read_back_size: null,
      dom_confirmed: false,
      reason,
    };
  }
  if (probe.upload_failed === true || (typeof probe.failure_reason === 'string' && probe.failure_reason.trim())) {
    return {
      upload_state: 'upload_failed',
      verified: false,
      attached_files: Array.isArray(probe.names) ? probe.names : [],
      read_back_size: null,
      dom_confirmed: false,
      reason: String(probe.failure_reason || 'ATS reported an upload failure.'),
    };
  }
  if (probe.upload_pending === true) {
    return {
      upload_state: 'upload_pending',
      verified: false,
      attached_files: Array.isArray(probe.names) ? probe.names : [],
      read_back_size: null,
      dom_confirmed: false,
      reason: String(probe.pending_reason || 'ATS is still processing the uploaded file.'),
    };
  }

  const expectedBase = String(expectedName || '').trim().toLowerCase();
  const files = Array.isArray(probe.files) ? probe.files : null;
  let matchedFile = null;
  let sizeMismatch = false;
  if (files) {
    for (const f of files) {
      const fName = String(f?.name || '').trim();
      const fBase = fName.toLowerCase();
      if (!fName) continue;
      if (!expectedBase || fBase === expectedBase) {
        if (typeof expectedSize === 'number' && expectedSize > 0 && typeof f?.size === 'number') {
          if (f.size === expectedSize) {
            matchedFile = { name: fName, size: f.size };
            break;
          }
          sizeMismatch = true;
        } else {
          matchedFile = { name: fName, size: typeof f?.size === 'number' ? f.size : null };
          break;
        }
      }
    }
  } else if (Array.isArray(probe.names)) {
    const foundName = probe.names.find(n => String(n || '').trim().toLowerCase() === expectedBase || (!expectedBase && String(n || '').trim()));
    if (foundName) matchedFile = { name: String(foundName), size: null };
  }

  if (sizeMismatch && !matchedFile && !probe.dom_confirmed) {
    return {
      upload_state: 'upload_failed',
      verified: false,
      attached_files: files ? files.map(f => String(f?.name || '')).filter(Boolean) : [],
      read_back_size: typeof files?.[0]?.size === 'number' ? files[0].size : null,
      dom_confirmed: Boolean(probe.dom_confirmed),
      reason: `Attached file size mismatch in DOM for "${expectedName}" (expected ${expectedSize} bytes).`,
    };
  }

  const domConfirmed = probe.dom_confirmed === true;
  if (matchedFile || domConfirmed) {
    const verificationScope = domConfirmed
      ? 'visible_attachment_confirmed'
      : 'browser_input_selected_pending_submit';
    return {
      upload_state: 'upload_verified',
      verified: true,
      input_file_selected: Boolean(matchedFile),
      visible_attachment_confirmed: domConfirmed,
      server_receipt_verified: false,
      verification_scope: verificationScope,
      attached_files: matchedFile ? [matchedFile.name] : (Array.isArray(probe.names) && probe.names.length > 0 ? probe.names : [expectedName].filter(Boolean)),
      read_back_size: matchedFile?.size ?? (typeof expectedSize === 'number' ? expectedSize : null),
      dom_confirmed: domConfirmed,
      confirmation_text: typeof probe.confirmation_text === 'string' ? probe.confirmation_text : '',
      reason: '',
    };
  }

  return {
    upload_state: 'upload_unconfirmed',
    verified: false,
    input_file_selected: false,
    visible_attachment_confirmed: false,
    server_receipt_verified: false,
    verification_scope: 'unconfirmed',
    attached_files: [],
    read_back_size: null,
    dom_confirmed: false,
    reason: `Uploaded file "${expectedName}" was not confirmed in the file input or visible DOM.`,
  };
}


export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
