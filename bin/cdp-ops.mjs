// Zero-dependency Native Chrome DevTools Protocol (CDP) CLI Engine for Veycraft.
// Uses Node.js built-in modules only (node:http, node:fs, node:path, node:os, node:child_process + built-in WebSocket on Node >= 22).
// Security invariants:
//   - Strictly binds and connects CDP only to 127.0.0.1 (SSRF-safe).
//   - Persists Chrome session in gitignored/non-packaged workspace/.chrome-profile/ (symlink-refused).
//   - Navigation restricted to http:// and https:// (blocks file://, javascript:, data:, chrome://, metadata IPs, and CDP self-loop).
//   - Never auto-submits forms or bypasses CAPTCHA/2FA/login challenges.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawn } from 'node:child_process';
import {
  assertSafeCliInputPath,
  detectHeadlessBrowser,
  inspectChromeProfileState,
  migrateLegacyChromeProfile,
} from './core-ops.mjs';
import {
  detectMachineCapabilities,
  evaluateBrowserSessionState,
  evaluateUniversalRuntime,
} from './runtime-capabilities.mjs';
import { evaluatePreSubmitGate } from './career-intelligence.mjs';
import {
  isBlockedSsrfUrl,
  isObj,
  isWithinDir,
  matchesAnyAllowedDomain,
  parseValidatedHttpUrl,
  refuseSymlink,
  resolveAndValidateSsrfHost,
  writeAtomic,
} from './fs-safety.mjs';
import {
  computeApplicationPayloadSha256,
  extractApplicationOrigin,
  findApplicationStateByJobId,
  invalidateSubmitApprovalsForJob,
  normalizePdfBindingPath,
  parseExplicitSubmitAuthorization,
  transitionApplicationState,
} from './application-state.mjs';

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

function buildPreUploadCheckExpression(selector) {
  return `(() => {
    const sel = ${JSON.stringify(String(selector || ''))};
    const findDeep = (rootNode) => {
      try {
        const direct = rootNode.querySelector(sel);
        if (direct) return direct;
      } catch { return null; }
      for (const el of Array.from(rootNode.querySelectorAll('*'))) {
        if (el.shadowRoot) {
          const nested = findDeep(el.shadowRoot);
          if (nested) return nested;
        }
        if (el.tagName === 'IFRAME') {
          try {
            if (el.contentDocument) {
              const inFrame = findDeep(el.contentDocument);
              if (inFrame) return inFrame;
            }
          } catch {}
        }
      }
      return null;
    };
    const el = sel ? findDeep(document) : null;
    if (!el) return { found: false };
    return {
      found: true,
      tag: String(el.tagName || '').toLowerCase(),
      type: String(el.type || '').toLowerCase(),
      accept: String(el.getAttribute('accept') || el.accept || ''),
      disabled: Boolean(el.disabled),
    };
  })()`;
}

function buildVerifyUploadDomExpression({ selector = null, triggerSelector = null, expectedName = '', dispatchEvents = true } = {}) {
  return `(() => {
    const sel = ${JSON.stringify(selector ? String(selector) : '')};
    const trig = ${JSON.stringify(triggerSelector ? String(triggerSelector) : '')};
    const expectedName = ${JSON.stringify(String(expectedName || ''))};
    const expectedLower = expectedName.toLowerCase();
    const collectAll = (rootNode, out = []) => {
      if (!rootNode) return out;
      for (const el of Array.from(rootNode.querySelectorAll('*'))) {
        out.push(el);
        if (el.shadowRoot) collectAll(el.shadowRoot, out);
        if (el.tagName === 'IFRAME') {
          try {
            if (el.contentDocument) collectAll(el.contentDocument, out);
          } catch {}
        }
      }
      return out;
    };
    const findDeep = (rootNode, query) => {
      if (!query) return null;
      try {
        const direct = rootNode.querySelector(query);
        if (direct) return direct;
      } catch { return null; }
      for (const el of Array.from(rootNode.querySelectorAll('*'))) {
        if (el.shadowRoot) {
          const nested = findDeep(el.shadowRoot, query);
          if (nested) return nested;
        }
        if (el.tagName === 'IFRAME') {
          try {
            if (el.contentDocument) {
              const inFrame = findDeep(el.contentDocument, query);
              if (inFrame) return inFrame;
            }
          } catch {}
        }
      }
      return null;
    };
    const allEls = collectAll(document);
    let el = sel ? findDeep(document, sel) : null;
    const trigEl = trig ? findDeep(document, trig) : null;
    if (el && el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file' && ${dispatchEvents ? 'true' : 'false'}) {
      try {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch {}
    }
    const preAnchor = el || trigEl;
    const container = preAnchor
      ? (preAnchor.closest('[data-upload], .upload, .resume-upload, .field, .form-group, fieldset') || preAnchor.parentElement || preAnchor.closest('form') || document.body)
      : document.body;
    const scopedInputs = container
      ? Array.from(container.querySelectorAll('input[type="file"]'))
      : [];
    const fileInputs = scopedInputs.length > 0
      ? scopedInputs
      : allEls.filter(n => n.tagName === 'INPUT' && String(n.type || '').toLowerCase() === 'file');
    let attached = el && el.files ? Array.from(el.files) : [];
    if (attached.length === 0) {
      for (const fi of fileInputs) {
        const list = Array.from(fi.files || []);
        if (list.length > 0) {
          if (!el) el = fi;
          attached = list;
          break;
        }
      }
    }
    const files = attached.map(f => ({ name: String(f.name || ''), size: Number(f.size || 0) }));
    const names = files.map(f => f.name).filter(Boolean);
    const isVisible = (node) => {
      if (!node || !node.getBoundingClientRect) return false;
      const st = window.getComputedStyle ? window.getComputedStyle(node) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
      const r = node.getBoundingClientRect();
      return r.width > 0 || r.height > 0 || String(node.innerText || '').trim().length > 0;
    };

    const rejectionPatterns = /\\b(?:invalid file|unsupported (?:file|format|type)|file too large|exceeds (?:max|maximum)|rejected|not allowed|cannot upload|upload failed|failed to upload|wrong file type|must be pdf|only pdf)\\b/i;
    const errorNodes = [
      ...Array.from((container || document).querySelectorAll('[role="alert"], .error, .alert-danger, .upload-error, .invalid-feedback, [data-error], [aria-invalid="true"]')),
    ].filter(isVisible);
    let rejectionReason = '';
    for (const errNode of errorNodes) {
      const txt = String(errNode.innerText || errNode.textContent || '').replace(/\\s+/g, ' ').trim();
      if (txt && txt.length <= 400 && (rejectionPatterns.test(txt) || /file|resume|cv|pdf|upload|mb|size/i.test(txt))) {
        rejectionReason = txt;
        break;
      }
    }
    if (!rejectionReason && container) {
      const cText = String(container.innerText || container.textContent || '').replace(/\\s+/g, ' ').trim();
      const m = cText.match(rejectionPatterns);
      if (m) rejectionReason = cText.slice(0, 300);
    }

    const pendingNodes = [
      ...Array.from((container || document).querySelectorAll('[aria-busy="true"], [role="progressbar"], .uploading, .upload-pending, .spinner')),
    ].filter(isVisible);
    let uploadPending = pendingNodes.length > 0;
    let pendingReason = uploadPending ? String(pendingNodes[0]?.innerText || pendingNodes[0]?.getAttribute?.('aria-label') || 'Uploading').trim() : '';
    if (!uploadPending && container) {
      const statusEls = Array.from(container.querySelectorAll('[role="status"], .upload-status, [data-upload-state]')).filter(isVisible);
      for (const sEl of statusEls) {
        const stTxt = String(sEl.innerText || sEl.getAttribute('data-upload-state') || '').replace(/\\s+/g, ' ').trim();
        if (/\\b(?:uploading|processing|scanning|pending)\\b/i.test(stTxt) && !/\\b(?:uploaded|complete|attached|ready)\\b/i.test(stTxt)) {
          uploadPending = true;
          pendingReason = stTxt.slice(0, 200);
          break;
        }
      }
    }

    let domConfirmed = false;
    let confirmationText = '';
    if (expectedLower) {
      const searchScope = container || document.body;
      const scopeText = String(searchScope?.innerText || '').replace(/\\s+/g, ' ').trim();
      if (scopeText.toLowerCase().includes(expectedLower) && !rejectionReason) {
        domConfirmed = true;
        confirmationText = scopeText.slice(0, 240);
      } else {
        const docText = String(document.body?.innerText || '').replace(/\\s+/g, ' ').trim();
        if (docText.toLowerCase().includes(expectedLower) && !rejectionReason) {
          domConfirmed = true;
          confirmationText = expectedName;
        }
      }
    }
    if (!domConfirmed && container && !rejectionReason && !uploadPending) {
      const doneNode = container.querySelector('[data-upload-state="verified"], [data-upload-state="uploaded"], .upload-success, .uploaded-file');
      if (doneNode && isVisible(doneNode)) {
        domConfirmed = true;
        confirmationText = String(doneNode.innerText || doneNode.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
      }
    }

    return {
      found: Boolean(el || files.length > 0 || domConfirmed),
      names,
      files,
      dom_confirmed: domConfirmed,
      confirmation_text: confirmationText,
      upload_pending: uploadPending,
      pending_reason: pendingReason,
      upload_rejected: Boolean(rejectionReason),
      rejection_reason: rejectionReason,
    };
  })()`;
}

export function resolveChromeProfileDir(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const profileDir = path.join(resolvedRoot, 'workspace', '.chrome-profile');
  refuseSymlink(profileDir, resolvedRoot, home);
  return profileDir;
}

export function buildCdpRequest(id, method, params = {}) {
  if (!Number.isInteger(id) || id < 1) {
    throw new Error(`CDP request id must be a positive integer (got ${id}).`);
  }
  if (typeof method !== 'string' || !method.trim()) {
    throw new Error('CDP method must be a non-empty string.');
  }
  if (params !== undefined && !isObj(params)) {
    throw new Error('CDP params must be a plain object.');
  }
  return JSON.stringify({
    id,
    method: method.trim(),
    params: params || {},
  });
}

export function parseCdpMessage(raw) {
  let text;
  if (typeof raw === 'string') {
    text = raw;
  } else if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    text = Buffer.from(raw).toString('utf8');
  } else if (raw && typeof raw.data === 'string') {
    text = raw.data;
  } else {
    throw new Error('Unsupported CDP message frame type.');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Malformed CDP JSON frame: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isObj(parsed)) {
    throw new Error('CDP message frame must be a JSON object.');
  }
  if (parsed.id !== undefined) {
    if (!Number.isInteger(parsed.id)) {
      throw new Error(`Invalid CDP response id: ${parsed.id}`);
    }
    return {
      kind: 'response',
      id: parsed.id,
      result: parsed.result ?? null,
      error: isObj(parsed.error) ? parsed.error : null,
    };
  }
  if (typeof parsed.method === 'string' && parsed.method.trim()) {
    return {
      kind: 'event',
      method: parsed.method,
      params: isObj(parsed.params) ? parsed.params : {},
    };
  }
  throw new Error('CDP message frame missing both numeric "id" and string "method".');
}

export function selectCdpTarget(targets, {
  targetId = null,
  urlMatch = null,
  strictUrlMatch = false,
  excludeTargetIds = [],
  port = DEFAULT_CDP_PORT,
} = {}) {
  if (!Array.isArray(targets)) return null;
  const excluded = new Set(Array.isArray(excludeTargetIds) ? excludeTargetIds.map(String) : []);
  const pages = targets.filter((t) => {
    if (!isObj(t) || t.type !== 'page' || typeof t.webSocketDebuggerUrl !== 'string') return false;
    if (excluded.size > 0 && t.id && excluded.has(String(t.id))) return false;
    try {
      validateCdpWsUrl(t.webSocketDebuggerUrl, port);
      return true;
    } catch {
      return false;
    }
  });
  if (pages.length === 0) return null;

  if (targetId) {
    const wanted = String(targetId).trim();
    const exact = pages.find(t => t.id === wanted);
    if (exact) return exact;
    const prefix = pages.find(t => typeof t.id === 'string' && t.id.startsWith(wanted));
    return prefix || null;
  }

  if (urlMatch) {
    const needle = String(urlMatch).trim().toLowerCase();
    const matched = pages.find(t => String(t.url || '').toLowerCase().includes(needle));
    if (matched) return matched;
    if (strictUrlMatch) return null;
  }

  const isInternalUrl = (u) => /^(?:devtools|chrome-extension|chrome|edge|brave):\/\//i.test(String(u || ''));
  const isHttpUrl = (u) => /^https?:\/\//i.test(String(u || ''));

  // Chrome's /json/list places the most recently active page first.
  const firstHttp = pages.find(t => isHttpUrl(t.url));
  if (firstHttp) return firstHttp;
  const firstNonInternal = pages.find(t => !isInternalUrl(t.url));
  if (firstNonInternal) return firstNonInternal;
  return pages[0];
}

export function detectNewCdpTarget(beforeTargets, afterTargets, {
  port = DEFAULT_CDP_PORT,
  preferUrlMatch = null,
} = {}) {
  const beforeIds = new Set(
    (Array.isArray(beforeTargets) ? beforeTargets : [])
      .map(t => (typeof t === 'string' ? t : t?.id))
      .filter(Boolean)
      .map(String),
  );
  return selectCdpTarget(afterTargets, {
    excludeTargetIds: [...beforeIds],
    urlMatch: preferUrlMatch,
    port,
  });
}

export async function waitForNewCdpTarget({
  port = DEFAULT_CDP_PORT,
  beforeTargetIds = [],
  timeoutMs = 5000,
  pollIntervalMs = 200,
  preferUrlMatch = null,
  activate = true,
  httpRequestImpl = httpRequestLocalCdp,
  sleepImpl = sleep,
} = {}) {
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 5000);
  const poll = Math.max(25, Math.min(1000, Number(pollIntervalMs) || 200));
  while (Date.now() <= deadline) {
    const targets = await fetchCdpJson(port, '/json/list', { timeoutMs: 2500, httpRequestImpl }).catch(() => []);
    const found = detectNewCdpTarget(beforeTargetIds, targets, { port, preferUrlMatch });
    if (found) {
      if (activate && found.id) {
        await httpRequestImpl({
          port,
          endpointPath: `/json/activate/${encodeURIComponent(String(found.id))}`,
          method: 'GET',
          timeoutMs: 2000,
        }).catch(() => {});
      }
      return { switched: true, target: found };
    }
    if (Date.now() + poll > deadline) break;
    await sleepImpl(poll);
  }
  return { switched: false, target: null };
}

export function computeHumanJitterMs(minMs = 3000, maxMs = 9000, { randomImpl = Math.random } = {}) {
  const lo = Math.max(0, Math.floor(Number.isFinite(Number(minMs)) ? Number(minMs) : 3000));
  const hi = Math.max(lo, Math.floor(Number.isFinite(Number(maxMs)) ? Number(maxMs) : lo));
  if (hi === lo) return lo;
  const r = Number(randomImpl());
  const clamped = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0.5;
  return lo + Math.floor(clamped * (hi - lo + 1));
}

export async function sleepHumanJitter(minMs = 3000, maxMs = 9000, {
  randomImpl = Math.random,
  sleepImpl = sleep,
} = {}) {
  const lo = Math.max(0, Math.floor(Number.isFinite(Number(minMs)) ? Number(minMs) : 3000));
  const hi = Math.max(lo, Math.floor(Number.isFinite(Number(maxMs)) ? Number(maxMs) : lo));
  const delayMs = computeHumanJitterMs(lo, hi, { randomImpl });
  if (delayMs > 0) {
    await sleepImpl(delayMs);
  }
  return { delay_ms: delayMs, min_ms: lo, max_ms: hi };
}

const STRICT_RECEIPT_PATTERNS = [
  /your application (?:was|has been) sent/i,
  /\bapplication sent\b/i,
  /\bapplication submitted\b/i,
  /\bapplication received\b/i,
  /\byou applied on\b/i,
  /\bthank you for applying\b/i,
  /\bthanks for applying\b/i,
  /\bwe(?:'ve| have) received your application\b/i,
  /\bapplication\s+(?:confirmation|reference)\s+(?:id|number|code)\b/i,
];

const OTP_OR_VERIFICATION_GATE_RE = /\b(?:enter|type|input|provide|check\s+your\s+email\s+for|we\s+sent\s+(?:a|your))\s+(?:the\s+|your\s+)?(?:verification|confirmation|security|one[- ]time)\s+(?:code|passcode|pin|otp)\b|\b(?:two[- ]factor|2fa|one[- ]time\s+passcode|verify\s+your\s+email\s+to\s+continue|email\s+verification\s+required)\b/i;

const FORM_VALIDATION_FAILURE_RE = /\b(?:please\s+fix\s+the\s+errors?|required\s+field(?:s)?\s+(?:missing|required)|invalid\s+email|this\s+field\s+is\s+required|please\s+complete\s+all\s+required|submission\s+failed|unable\s+to\s+submit|error\s+submitting)\b/i;

const RECEIPT_URL_PATTERN = /(?:confirmation|thank[-_]?you|application[-_]?submitted|submitted=true|applied=true)/i;

export function verifySubmissionReceipt(snapshotText = '', {
  modalClosed = true,
  url = '',
  submitStillVisible = false,
  validationErrors = [],
} = {}) {
  const text = String(snapshotText || '').replace(/\s+/g, ' ').trim();
  const cleanUrl = String(url || '').trim();
  const cleanValidationErrors = Array.isArray(validationErrors)
    ? validationErrors.map(e => String(e || '').trim()).filter(Boolean)
    : [];

  // 1. Never interpret an OTP / email verification screen as proof of application submission.
  if (OTP_OR_VERIFICATION_GATE_RE.test(text)) {
    return {
      confirmed: false,
      status: 'failed_unconfirmed',
      outcome_class: 'verification_gate',
      modal_closed: Boolean(modalClosed),
      submit_still_visible: Boolean(submitStillVisible),
      validation_errors: cleanValidationErrors,
      matched_signal: null,
      reason: 'Post-click page displays an email/OTP verification code prompt, not a completed application submission confirmation.',
    };
  }

  // 2. If the final Submit button remained visible & enabled, submission cannot be confirmed.
  //    Distinguish confirmed form-validation failure from uncertain outcome.
  if (submitStillVisible === true) {
    const hasValidationFailure = cleanValidationErrors.length > 0 || FORM_VALIDATION_FAILURE_RE.test(text);
    return {
      confirmed: false,
      status: hasValidationFailure ? 'submission_failed' : 'failed_unconfirmed',
      outcome_class: hasValidationFailure ? 'confirmed_failure' : 'uncertain',
      modal_closed: Boolean(modalClosed),
      submit_still_visible: true,
      validation_errors: cleanValidationErrors,
      matched_signal: null,
      reason: hasValidationFailure
        ? `Submission failed validation (${cleanValidationErrors[0] || 'form error detected'}) and Submit button remained visible.`
        : 'Submit button remained visible and enabled after clicking; submission is unconfirmed.',
    };
  }

  // 3. Explicit form validation / submission errors block confirmation even if the button changed state.
  if (cleanValidationErrors.length > 0 || FORM_VALIDATION_FAILURE_RE.test(text)) {
    return {
      confirmed: false,
      status: 'submission_failed',
      outcome_class: 'confirmed_failure',
      modal_closed: Boolean(modalClosed),
      submit_still_visible: false,
      validation_errors: cleanValidationErrors,
      matched_signal: null,
      reason: `Post-submit page reported a form/submission error (${cleanValidationErrors[0] || 'error banner detected'}).`,
    };
  }

  // 4. Require an explicit positive confirmation signal (never confirm solely because button disappeared or modal closed).
  let matchedSignal = null;
  for (const re of STRICT_RECEIPT_PATTERNS) {
    const m = text.match(re);
    if (m) {
      matchedSignal = m[0];
      break;
    }
  }
  const urlMatched = !matchedSignal && RECEIPT_URL_PATTERN.test(cleanUrl);
  if (urlMatched) matchedSignal = `url:${cleanUrl}`;

  const strongTextConfirmation = /your application (?:was|has been) sent|\bapplication sent\b|\bthank you for applying\b/i.test(text);
  const confirmed = Boolean(matchedSignal) && (Boolean(modalClosed) || strongTextConfirmation);
  return {
    confirmed,
    status: confirmed ? 'submitted' : 'failed_unconfirmed',
    outcome_class: confirmed ? 'confirmed_success' : 'uncertain',
    modal_closed: Boolean(modalClosed),
    submit_still_visible: false,
    validation_errors: cleanValidationErrors,
    matched_signal: matchedSignal,
    reason: confirmed
      ? null
      : (!matchedSignal
        ? 'No explicit confirmation signal found in post-submit DOM or URL.'
        : 'Application modal remained open without a final sent confirmation banner.'),
  };
}

export function httpRequestLocalCdp({
  port = DEFAULT_CDP_PORT,
  endpointPath = '/json/list',
  method = 'GET',
  timeoutMs = 3000,
} = {}) {
  const validPort = validateCdpPort(port);
  const fullUrl = buildCdpHttpUrl(validPort, endpointPath);
  const parsed = new URL(fullUrl);
  const reqPath = `${parsed.pathname}${parsed.search}`;

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: CDP_HOST,
        port: validPort,
        family: 4,
        path: reqPath,
        method,
        headers: {
          Host: `${CDP_HOST}:${validPort}`,
          Accept: 'application/json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        const maxBytes = 4 * 1024 * 1024;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error('CDP HTTP response exceeded 4 MB limit.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode || 0, body });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`CDP HTTP ${method} ${endpointPath} timed out after ${timeoutMs}ms.`));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function fetchCdpJson(port, endpointPath, { method = 'GET', timeoutMs = 3000, httpRequestImpl = httpRequestLocalCdp } = {}) {
  const res = await httpRequestImpl({ port, endpointPath, method, timeoutMs });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`CDP HTTP ${method} ${endpointPath} failed with status ${res.status}.`);
    err.status = res.status;
    err.body = res.body;
    throw err;
  }
  try {
    return JSON.parse(res.body);
  } catch (err) {
    throw new Error(`Invalid JSON from CDP ${endpointPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function createCdpBlankTab(port, { httpRequestImpl = httpRequestLocalCdp } = {}) {
  const endpointPath = '/json/new?about:blank';
  try {
    return await fetchCdpJson(port, endpointPath, { method: 'PUT', timeoutMs: 5000, httpRequestImpl });
  } catch (err) {
    if (err && (err.status === 405 || err.status === 400)) {
      return await fetchCdpJson(port, endpointPath, { method: 'GET', timeoutMs: 5000, httpRequestImpl });
    }
    throw err;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function readRecordedCdpPort(profileDir) {
  for (const name of ['.veycraft-cdp-port', 'DevToolsActivePort']) {
    const file = path.join(profileDir, name);
    try {
      if (!fs.existsSync(file)) continue;
      const firstLine = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim();
      if (/^\d+$/.test(firstLine)) {
        const port = validateCdpPort(firstLine);
        if (port >= 1 && port <= 65535) return port;
      }
    } catch { /* ignore */ }
  }
  return null;
}

function writeRecordedCdpPort(profileDir, port) {
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, '.veycraft-cdp-port'), `${port}\n`, 'utf8');
  } catch { /* non-fatal */ }
}

export function readRecordedCdpSession(profileDir) {
  const file = path.join(profileDir, '.veycraft-cdp-session.json');
  try {
    if (!fs.existsSync(file)) return null;
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObj(parsed) || typeof parsed.targetId !== 'string' || !parsed.targetId.trim()) return null;
    return {
      targetId: parsed.targetId.trim(),
      port: Number.isInteger(Number(parsed.port)) ? Number(parsed.port) : null,
      origin: typeof parsed.origin === 'string' && /^https?:\/\/[^/?#@]+$/i.test(parsed.origin) ? parsed.origin : null,
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : null,
    };
  } catch {
    return null;
  }
}

export function writeRecordedCdpSession(profileDir, { targetId, port, url = null } = {}) {
  if (!profileDir || !targetId) return;
  try {
    let origin = null;
    if (url && /^https?:\/\//i.test(String(url))) {
      try {
        const u = new URL(String(url));
        // Store origin only (protocol + host[:port]); never persist credentials, path, query, or fragment.
        if (u.origin && u.origin !== 'null') {
          origin = u.origin;
        }
      } catch { origin = null; }
    }
    const file = path.join(profileDir, '.veycraft-cdp-session.json');
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    refuseSymlink(file, profileDir);
    writeAtomic(
      file,
      JSON.stringify({
        targetId: String(targetId).trim(),
        port: Number.isInteger(Number(port)) ? Number(port) : null,
        origin,
        updated_at: new Date().toISOString(),
      }, null, 2) + '\n',
      { mode: 0o600, boundary: profileDir },
    );
    // On POSIX, 0o600 restricts the session file to the owner only.
    // On Windows NTFS, chmodSync() is a no-op for ACLs; the file inherits the
    // workspace/.chrome-profile directory ACL (all Authenticated Users have
    // modify rights). Protection on Windows relies on the OS user-session
    // boundary, not on file permissions. No POSIX guarantees are claimed here.
    try { fs.chmodSync(file, 0o600); } catch { /* non-fatal; no-op on Windows */ }
  } catch { /* non-fatal */ }
}

export function isLocalPortAvailable(port) {
  const validPort = validateCdpPort(port);
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(validPort, CDP_HOST);
  });
}

export function buildChromeLaunchArgs({
  port = DEFAULT_CDP_PORT,
  profileDir,
  initialUrl = 'about:blank',
} = {}) {
  const validPort = validateCdpPort(port);
  if (typeof profileDir !== 'string' || !profileDir.trim()) {
    throw new Error('profileDir must be a non-empty string.');
  }
  return [
    `--remote-debugging-port=${validPort}`,
    `--remote-debugging-address=${CDP_HOST}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    '--window-size=1280,900',
    initialUrl,
  ];
}

export function buildLoginFallbackCommand({
  binary = null,
  port = DEFAULT_CDP_PORT,
  profileDir,
  url = DEFAULT_LOGIN_URL,
  platform = process.platform,
} = {}) {
  const validPort = validateCdpPort(port);
  const safeUrl = url || DEFAULT_LOGIN_URL;
  if (!binary) {
    return `node ./bin/cli.mjs cdp login "${safeUrl}" --port ${validPort}`;
  }
  const args = [
    `--remote-debugging-port=${validPort}`,
    `--user-data-dir="${profileDir}"`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    `"${safeUrl}"`,
  ].join(' ');
  if (platform === 'win32') {
    return `& "${binary}" ${args}`;
  }
  return `"${binary}" ${args}`;
}

export async function closeCdpBrowser({
  root = null,
  port = DEFAULT_CDP_PORT,
  portExplicit = false,
  home = os.homedir(),
  timeoutMs = 3000,
  httpRequestImpl = httpRequestLocalCdp,
  WebSocketImpl = globalThis.WebSocket,
  isPortAvailableImpl = isLocalPortAvailable,
} = {}) {
  const requestedPort = validateCdpPort(port);
  const profileDir = root ? resolveChromeProfileDir(root, { home }) : null;

  const probe = async (candidatePort) => {
    try {
      const res = await httpRequestImpl({ port: candidatePort, endpointPath: '/json/version', method: 'GET', timeoutMs: 1200 });
      if (res.status >= 200 && res.status < 300) {
        const version = JSON.parse(res.body);
        if (isObj(version) && (version.Browser || version.webSocketDebuggerUrl || version['Protocol-Version'])) {
          return version;
        }
      }
      return null;
    } catch {
      return null;
    }
  };

  let activePort = requestedPort;
  let version = await probe(requestedPort);
  if (!version && !portExplicit && profileDir) {
    const recordedPort = readRecordedCdpPort(profileDir);
    if (recordedPort && recordedPort !== requestedPort) {
      const recVer = await probe(recordedPort);
      if (recVer) {
        activePort = recordedPort;
        version = recVer;
      }
    }
  }

  if (!version) {
    return {
      ok: true,
      closed: false,
      already_stopped: true,
      port: activePort,
      port_released: true,
      profile_dir: profileDir,
    };
  }

  const wsUrl = version?.webSocketDebuggerUrl;
  let closeSent = false;
  if (typeof wsUrl === 'string' && wsUrl) {
    const client = new CdpClient(wsUrl, { port: activePort, WebSocketImpl, defaultTimeoutMs: Math.min(timeoutMs, 3000) });
    await client.connect();
    try {
      await client.send('Browser.close', {}, { timeoutMs: Math.min(timeoutMs, 2500) }).catch(() => {});
      closeSent = true;
    } finally {
      await client.close();
    }
  } else {
    // Fallback: close via active page target if browser-level wsUrl is missing
    const targets = await fetchCdpJson(activePort, '/json/list', { timeoutMs: 1500, httpRequestImpl }).catch(() => []);
    const target = selectCdpTarget(targets, { port: activePort });
    if (target?.webSocketDebuggerUrl) {
      const client = new CdpClient(target.webSocketDebuggerUrl, { port: activePort, WebSocketImpl, defaultTimeoutMs: Math.min(timeoutMs, 3000) });
      await client.connect();
      try {
        await client.send('Browser.close', {}, { timeoutMs: Math.min(timeoutMs, 2500) }).catch(() => {});
        closeSent = true;
      } finally {
        await client.close();
      }
    }
  }

  // Wait up to timeoutMs (default 3s) for the debugging port to release so workspace/.chrome-profile is unlocked.
  let portReleased = false;
  const deadline = Date.now() + Math.max(250, timeoutMs);
  while (Date.now() < deadline) {
    const stillAlive = await probe(activePort);
    if (!stillAlive) {
      const free = await isPortAvailableImpl(activePort).catch(() => true);
      if (free) {
        portReleased = true;
        break;
      }
    }
    await sleep(150);
  }

  if (profileDir) {
    for (const markerName of ['.veycraft-cdp-port', '.veycraft-cdp-session.json']) {
      try {
        const marker = path.join(profileDir, markerName);
        if (fs.existsSync(marker)) fs.unlinkSync(marker);
      } catch { /* non-fatal */ }
    }
  }

  return {
    ok: true,
    closed: closeSent,
    already_stopped: false,
    port: activePort,
    port_released: portReleased,
    profile_dir: profileDir,
  };
}

export async function surfaceCdpWindow(client, targetId, {
  left = 80,
  top = 60,
  width = 1280,
  height = 900,
  timeoutMs = 4000,
} = {}) {
  let windowId = null;
  let windowState = null;
  let boundsApplied = false;
  let bringToFrontOk = false;
  if (targetId) {
    try {
      const winInfo = await client.send('Browser.getWindowForTarget', { targetId }, { timeoutMs });
      if (Number.isInteger(winInfo?.windowId)) {
        windowId = winInfo.windowId;
        windowState = typeof winInfo.bounds?.windowState === 'string' ? winInfo.bounds.windowState : 'normal';
        if (windowState !== 'normal') {
          await client.send('Browser.setWindowBounds', {
            windowId,
            bounds: { windowState: 'normal' },
          }, { timeoutMs }).catch(() => {});
        }
        await client.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'normal', left, top, width, height },
        }, { timeoutMs });
        boundsApplied = true;
        windowState = 'normal';
      }
    } catch {
      // Browser domain may be restricted on some targets; continue to Page.bringToFront
    }
  }
  try {
    await client.send('Page.bringToFront', {}, { timeoutMs });
    bringToFrontOk = true;
  } catch {
    bringToFrontOk = false;
  }
  const osWindowDetected = Boolean(Number.isInteger(windowId) && windowState !== 'minimized');
  return {
    window_id: windowId,
    window_state: windowState,
    bounds_applied: boundsApplied,
    bring_to_front_ok: bringToFrontOk,
    os_window_detected: osWindowDetected,
  };
}

export async function ensureCdpChrome({
  root,
  port = DEFAULT_CDP_PORT,
  portExplicit = false,
  initialUrl = 'about:blank',
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  launch = true,
  launchTimeoutMs = 15000,
  httpRequestImpl = httpRequestLocalCdp,
  detectBrowserImpl = detectHeadlessBrowser,
  spawnImpl = spawn,
  isPortAvailableImpl = isLocalPortAvailable,
} = {}) {
  const requestedPort = validateCdpPort(port);
  const profileDir = resolveChromeProfileDir(root, { home });

  const probePort = async (candidatePort, timeoutMs = 1200) => {
    try {
      const res = await httpRequestImpl({ port: candidatePort, endpointPath: '/json/version', method: 'GET', timeoutMs });
      if (res.status >= 200 && res.status < 300) {
        const version = JSON.parse(res.body);
        if (isObj(version) && (version.Browser || version.webSocketDebuggerUrl || version['Protocol-Version'])) {
          return { state: 'cdp', version };
        }
      }
      return { state: 'occupied', status: res.status };
    } catch (err) {
      if (err && (err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH')) {
        return { state: 'free' };
      }
      return { state: 'error', error: err };
    }
  };

  // 1. Probe requested port first (default 9222)
  const firstProbe = await probePort(requestedPort);
  if (firstProbe.state === 'cdp') {
    return {
      connected: true,
      launched: false,
      host: CDP_HOST,
      port: requestedPort,
      profile_dir: profileDir,
      binary: null,
      version: firstProbe.version,
    };
  }

  // 2. When --port was not explicitly forced, reuse an already-running workspace profile CDP port (e.g. if 9222 is held by another Chrome)
  if (!portExplicit) {
    const recordedPort = readRecordedCdpPort(profileDir);
    if (recordedPort && recordedPort !== requestedPort) {
      const recProbe = await probePort(recordedPort);
      if (recProbe.state === 'cdp') {
        return {
          connected: true,
          launched: false,
          host: CDP_HOST,
          port: recordedPort,
          profile_dir: profileDir,
          binary: null,
          version: recProbe.version,
        };
      }
    }
    // If default port 9222 is occupied by a non-CDP HTTP server (e.g. Chrome 136+ default profile returning 404), check fallback range for an existing CDP Chrome
    if (firstProbe.state === 'occupied') {
      for (let p = requestedPort + 1; p <= Math.min(requestedPort + 10, 65535); p++) {
        const pProbe = await probePort(p, 400);
        if (pProbe.state === 'cdp') {
          writeRecordedCdpPort(profileDir, p);
          return {
            connected: true,
            launched: false,
            host: CDP_HOST,
            port: p,
            profile_dir: profileDir,
            binary: null,
            version: pProbe.version,
          };
        }
      }
    }
  }

  if (!launch) {
    throw new Error(
      `Chrome CDP is not running on ${CDP_HOST}:${requestedPort} (--no-launch set). Run \`veycraft cdp status --port ${requestedPort}\` to auto-launch Chrome.`,
    );
  }

  // 3. Determine launch port (if explicit port is occupied by non-CDP service, fail fast instead of timing out)
  let launchPort = requestedPort;
  const requestedAvailable = firstProbe.state === 'occupied' ? false : await isPortAvailableImpl(requestedPort);
  if (!requestedAvailable) {
    if (portExplicit) {
      throw new Error(
        `Port ${requestedPort} on ${CDP_HOST} is already in use by another process (not a compatible CDP HTTP endpoint). Pass a free port with \`--port ${Math.min(requestedPort + 1, 65535)}\`.`,
      );
    }
    let foundFree = null;
    for (let p = requestedPort + 1; p <= Math.min(requestedPort + 20, 65535); p++) {
      if (await isPortAvailableImpl(p)) {
        foundFree = p;
        break;
      }
    }
    if (!foundFree) {
      throw new Error(`No free local CDP port found on ${CDP_HOST} in range ${requestedPort}..${Math.min(requestedPort + 20, 65535)}.`);
    }
    launchPort = foundFree;
  }

  const binary = detectBrowserImpl({ platform, env, home });
  if (!binary) {
    throw new Error(
      'Could not find Chrome, Chromium, or Microsoft Edge on this machine. Install Google Chrome or Microsoft Edge, or start Chrome manually with `--remote-debugging-port=' + launchPort + '`.',
    );
  }

  fs.mkdirSync(profileDir, { recursive: true });
  const args = buildChromeLaunchArgs({
    port: launchPort,
    profileDir,
    initialUrl,
  });

  const child = spawnImpl(binary, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  if (child && typeof child.unref === 'function') {
    child.unref();
  }

  const deadline = Date.now() + launchTimeoutMs;
  while (Date.now() < deadline) {
    await sleep(250);
    const ready = await probePort(launchPort);
    if (ready.state === 'cdp') {
      writeRecordedCdpPort(profileDir, launchPort);
      return {
        connected: true,
        launched: true,
        host: CDP_HOST,
        port: launchPort,
        profile_dir: profileDir,
        binary,
        version: ready.version,
      };
    }
  }

  const fallbackCommand = buildLoginFallbackCommand({
    binary,
    port: launchPort,
    profileDir,
    url: initialUrl,
    platform,
  });
  const err = new Error(
    `Launched browser (${binary}) with profile "${profileDir}", but CDP did not become ready on ${CDP_HOST}:${launchPort} within ${launchTimeoutMs}ms.`,
  );
  err.code = 'CDP_LAUNCH_TIMEOUT';
  err.fallbackCommand = fallbackCommand;
  err.port = launchPort;
  err.profileDir = profileDir;
  throw err;
}

export class CdpClient {
  constructor(wsUrl, {
    port = DEFAULT_CDP_PORT,
    WebSocketImpl = globalThis.WebSocket,
    connectTimeoutMs = 10000,
    defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}) {
    this.wsUrl = validateCdpWsUrl(wsUrl, port);
    this.WebSocketImpl = WebSocketImpl;
    this.connectTimeoutMs = connectTimeoutMs;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  async connect() {
    if (typeof this.WebSocketImpl !== 'function') {
      throw makeCdpError('cdp_connection_failed', `Built-in WebSocket is required (Node.js >= ${MIN_CDP_NODE_MAJOR}).`);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(makeCdpError('cdp_timeout', `Timed out connecting to CDP WebSocket ${this.wsUrl} after ${this.connectTimeoutMs}ms.`));
      }, this.connectTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this);
      };

      const onError = (ev) => {
        const msg = ev?.message || ev?.error?.message || 'WebSocket connection error';
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(makeCdpError('cdp_connection_failed', `CDP WebSocket error (${this.wsUrl}): ${msg}`));
          return;
        }
        this._rejectAllPending(makeCdpError('cdp_connection_failed', `CDP WebSocket error: ${msg}`));
      };

      const onClose = () => {
        this.closed = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(makeCdpError('target_closed', `CDP WebSocket closed before opening (${this.wsUrl}).`));
          return;
        }
        this._rejectAllPending(makeCdpError('target_closed', 'CDP WebSocket connection closed.'));
      };

      const onMessage = (ev) => {
        let msg;
        try {
          msg = parseCdpMessage(ev?.data !== undefined ? ev.data : ev);
        } catch {
          return;
        }
        if (msg.kind === 'response') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            const detail = msg.error.data ? ` (${msg.error.data})` : '';
            entry.reject(new Error(`CDP error ${msg.error.code ?? ''}: ${msg.error.message || 'Unknown error'}${detail}`.trim()));
          } else {
            entry.resolve(msg.result);
          }
        } else if (msg.kind === 'event') {
          const set = this.listeners.get(msg.method);
          if (!set) return;
          for (const fn of [...set]) {
            try { fn(msg.params); } catch { /* ignore listener errors */ }
          }
        }
      };

      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', onOpen);
        ws.addEventListener('error', onError);
        ws.addEventListener('close', onClose);
        ws.addEventListener('message', onMessage);
      } else if (typeof ws.on === 'function') {
        ws.on('open', onOpen);
        ws.on('error', onError);
        ws.on('close', onClose);
        ws.on('message', onMessage);
      } else {
        clearTimeout(timer);
        reject(new Error('Unsupported WebSocket implementation (missing addEventListener/on).'));
      }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.off(method, handler);
  }

  off(method, handler) {
    const set = this.listeners.get(method);
    if (set) set.delete(handler);
  }

  waitForEvent(method, { timeoutMs = this.defaultTimeoutMs, predicate = () => true } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(makeCdpError('cdp_timeout', `Timed out waiting for CDP event "${method}" after ${timeoutMs}ms.`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      const off = this.on(method, (params) => {
        if (!predicate(params)) return;
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  send(method, params = {}, { timeoutMs = this.defaultTimeoutMs } = {}) {
    if (!this.ws || this.closed) {
      return Promise.reject(makeCdpError('target_closed', 'CDP WebSocket is not connected.'));
    }
    const id = this.nextId++;
    const payload = buildCdpRequest(id, method, params);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(makeCdpError('cdp_timeout', `CDP call "${method}" (id=${id}) timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  async close() {
    this.closed = true;
    this._rejectAllPending(new Error('CDP client closed.'));
    this.listeners.clear();
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    try {
      if (ws.readyState !== 3) {
        await new Promise((resolve) => {
          const done = () => resolve();
          const t = setTimeout(done, 400);
          if (typeof t.unref === 'function') t.unref();
          if (typeof ws.addEventListener === 'function') {
            ws.addEventListener('close', () => { clearTimeout(t); done(); }, { once: true });
          } else if (typeof ws.once === 'function') {
            ws.once('close', () => { clearTimeout(t); done(); });
          }
          try { ws.close(); } catch { clearTimeout(t); done(); }
        });
      }
    } catch { /* ignore */ }
  }
}

async function evalInPage(client, expression, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  throwOnSideEffect = false,
  awaitPromise = true,
} = {}) {
  const params = {
    expression,
    awaitPromise: Boolean(awaitPromise),
    returnByValue: true,
    ...(throwOnSideEffect ? { throwOnSideEffect: true } : {}),
  };
  const res = await client.send('Runtime.evaluate', params, { timeoutMs });

  if (res?.exceptionDetails) {
    const desc = res.exceptionDetails.exception?.description
      || res.exceptionDetails.text
      || 'JavaScript evaluation failed';
    throw new Error(`Page eval error: ${desc}`);
  }
  if (!res || !res.result) return undefined;
  if (Object.prototype.hasOwnProperty.call(res.result, 'value')) {
    return res.result.value;
  }
  if (res.result.type === 'undefined') return undefined;
  return res.result.description ?? null;
}

function buildSnapshotExpression(maxChars, { fieldsOnly = false } = {}) {
  const safeMax = Math.max(500, Math.min(100000, Number(maxChars) || DEFAULT_MAX_CHARS));
  const onlyFieldsFlag = Boolean(fieldsOnly);
  return `(() => {
    const MAX_CHARS = ${safeMax};
    const FIELDS_ONLY = ${onlyFieldsFlag};
    const stripInvisible = (str) => {
      let out = '';
      const s = String(str || '');
      for (let i = 0; i < s.length; i++) {
        const cp = s.codePointAt(i);
        if (cp > 0xffff) i++;
        if ((cp >= 0xe0000 && cp <= 0xe007f) || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) continue;
        out += String.fromCodePoint(cp);
      }
      return out.replace(/\\s+/g, ' ').trim();
    };
    const escAttr = (v) => String(v || '').replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
    const escId = (v) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
      ? CSS.escape(String(v))
      : String(v).replace(/[^A-Za-z0-9_-]/g, '\\\\$&');

    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.hidden) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      const win = el.ownerDocument?.defaultView || window;
      const cs = win.getComputedStyle(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 || rect.height > 0 || el.getClientRects().length > 0;
    };

    const uniqueSel = (el) => {
      try {
        const rootDoc = el.getRootNode?.() || el.ownerDocument || document;
        const tag = String(el.tagName || '').toLowerCase();
        if (el.id) {
          const s = '#' + escId(el.id);
          if (rootDoc.querySelectorAll?.(s).length === 1) return s;
        }
        const testId = el.getAttribute('data-testid') || el.getAttribute('data-test');
        if (testId) {
          const attr = el.hasAttribute('data-testid') ? 'data-testid' : 'data-test';
          const s = '[' + attr + '="' + escAttr(testId) + '"]';
          if (rootDoc.querySelectorAll?.(s).length === 1) return s;
        }
        const name = el.getAttribute('name');
        if (name) {
          const s = tag + '[name="' + escAttr(name) + '"]';
          if (rootDoc.querySelectorAll?.(s).length === 1) return s;
        }
        const aria = el.getAttribute('aria-label');
        if (aria && aria.length <= 80) {
          const s = tag + '[aria-label="' + escAttr(aria) + '"]';
          if (rootDoc.querySelectorAll?.(s).length === 1) return s;
        }
        const parts = [];
        let cur = el;
        for (let depth = 0; depth < 5 && cur && cur.nodeType === 1; depth++) {
          const cTag = cur.tagName.toLowerCase();
          if (cur.id) {
            parts.unshift('#' + escId(cur.id));
            const joined = parts.join(' > ');
            if (rootDoc.querySelectorAll?.(joined).length === 1) return joined;
            break;
          }
          let idx = 1;
          let sib = cur.previousElementSibling;
          while (sib) {
            if (sib.tagName === cur.tagName) idx++;
            sib = sib.previousElementSibling;
          }
          parts.unshift(cTag + ':nth-of-type(' + idx + ')');
          const joined = parts.join(' > ');
          if (rootDoc.querySelectorAll?.(joined).length === 1) return joined;
          cur = cur.parentElement;
        }
        return parts.join(' > ') || tag;
      } catch {
        return String(el.tagName || '').toLowerCase();
      }
    };

    const resolveLabel = (el) => {
      const rootDoc = el.ownerDocument || document;
      const aria = el.getAttribute('aria-label');
      if (aria) return stripInvisible(aria).slice(0, 100);
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const txt = labelledBy.split(/\\s+/).map(id => rootDoc.getElementById?.(id)?.textContent || '').join(' ');
        if (stripInvisible(txt)) return stripInvisible(txt).slice(0, 100);
      }
      if (el.id) {
        const lbl = rootDoc.querySelector?.('label[for="' + escAttr(el.id) + '"]');
        if (lbl?.textContent) return stripInvisible(lbl.textContent).slice(0, 100);
      }
      const parentLbl = el.closest?.('label');
      if (parentLbl?.textContent) return stripInvisible(parentLbl.textContent).slice(0, 100);
      const ph = el.getAttribute('placeholder');
      if (ph) return stripInvisible(ph).slice(0, 100);
      return stripInvisible(el.getAttribute('name') || el.id || '').slice(0, 100);
    };

    const bodyTextRaw = document.body ? (document.body.innerText || document.body.textContent || '') : '';
    const cleanedLines = bodyTextRaw
      .split(/\\r?\\n/)
      .map(l => stripInvisible(l))
      .filter(Boolean);
    const fullText = cleanedLines.join('\\n');
    const text = FIELDS_ONLY ? '' : fullText.slice(0, MAX_CHARS);

    const lowerSample = fullText.slice(0, 4000).toLowerCase();
    const hasCaptchaNode = Boolean(document.querySelector('[class*="captcha" i], [id*="captcha" i], iframe[src*="turnstile" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], #challenge-form'));
    const hasPw = Boolean(document.querySelector('input[type="password"]'));
    const hasLoginTitle = /\\b(sign in|log in|login|تسجيل الدخول)\\b/i.test((document.title || '') + ' ' + lowerSample.slice(0, 600));
    const hasMfaSignal = Boolean(
      document.querySelector('input[autocomplete="one-time-code"], [name*="otp" i], [id*="otp" i], [name*="2fa" i], [id*="2fa" i], [name*="mfa" i]') ||
      /\\b(two-factor|two factor|2fa|mfa|verification code|one-time passcode|authenticator app|enter the code)\\b/i.test(lowerSample),
    );
    const isCaptchaChallenge = hasCaptchaNode || /\\b(verify you are human|just a moment|attention required|recaptcha|hcaptcha)\\b/i.test(lowerSample);
    const isLoginWall = !isCaptchaChallenge && !hasMfaSignal && hasPw && hasLoginTitle;
    const authChallenge = isCaptchaChallenge
      ? 'captcha'
      : (hasMfaSignal ? 'mfa' : (isLoginWall ? 'login' : null));
    const blockers = [];
    if (isCaptchaChallenge) blockers.push('captcha_detected');
    if (hasMfaSignal) blockers.push('mfa_required');
    if (isLoginWall) blockers.push('login_wall');

    const frames = [];
    for (const ifr of Array.from(document.querySelectorAll('iframe'))) {
      if (frames.length >= 20) break;
      const rawSrc = String(ifr.getAttribute('src') || ifr.src || '').trim();
      let resolvedSrc = rawSrc;
      if (rawSrc && !/^(?:about:|javascript:|data:)/i.test(rawSrc)) {
        try { resolvedSrc = new URL(rawSrc, window.location.href).href; } catch {}
      }
      let sameOrigin = false;
      let frameFieldsCount = null;
      try {
        const cd = ifr.contentDocument;
        if (cd) {
          sameOrigin = true;
          frameFieldsCount = cd.querySelectorAll('input:not([type="hidden"]), textarea, select, [role="combobox"]').length;
        }
      } catch {
        sameOrigin = false;
      }
      if (!resolvedSrc && !sameOrigin) continue;
      frames.push({
        src: resolvedSrc || 'about:blank',
        id: ifr.id || null,
        name: ifr.getAttribute('name') || null,
        same_origin: sameOrigin,
        fields_count: frameFieldsCount,
      });
    }

    const collectDeepAll = (selectorList) => {
      const out = [];
      const visit = (root) => {
        try {
          for (const el of Array.from(root.querySelectorAll(selectorList))) out.push(el);
          for (const node of Array.from(root.querySelectorAll('*'))) {
            if (node.shadowRoot) visit(node.shadowRoot);
            if (node.tagName === 'IFRAME') {
              try { if (node.contentDocument) visit(node.contentDocument); } catch {}
            }
          }
        } catch {}
      };
      visit(document);
      return out;
    };

    const links = [];
    if (!FIELDS_ONLY) {
      const seenHref = new Set();
      for (const a of Array.from(document.querySelectorAll('a[href]'))) {
        if (links.length >= 60) break;
        if (!isVisible(a)) continue;
        const href = String(a.href || a.getAttribute('href') || '').trim();
        if (!href || /^javascript:/i.test(href)) continue;
        const label = stripInvisible(a.innerText || a.textContent || a.getAttribute('aria-label') || '').slice(0, 120);
        if (!label) continue;
        const key = href + '::' + label;
        if (seenHref.has(key)) continue;
        seenHref.add(key);
        links.push({ text: label, href, selector: uniqueSel(a) });
      }
    }

    const HONEYPOT_RE = /honeypot|trap|bot[_-]?check|website_url_honeypot|hp[_-]?field/i;
    const fields = [];
    let honeypotsDetected = 0;
    for (const el of collectDeepAll('input, textarea, select, [contenteditable="true"], [role="combobox"]')) {
      if (fields.length >= 60) break;
      const tag = el.tagName.toLowerCase();
      const type = String(el.getAttribute('type') || (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : '')).toLowerCase();
      if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'reset' || type === 'image') continue;
      const name = String(el.getAttribute('name') || '');
      const id = String(el.id || '');
      if (HONEYPOT_RE.test(name) || HONEYPOT_RE.test(id) || !isVisible(el)) {
        if (HONEYPOT_RE.test(name) || HONEYPOT_RE.test(id)) honeypotsDetected++;
        continue;
      }
      const isCheck = type === 'checkbox' || type === 'radio';
      const isEditable = el.getAttribute('contenteditable') === 'true';
      const val = type === 'password'
        ? '[REDACTED]'
        : isEditable
          ? stripInvisible(el.textContent || '').slice(0, 120)
          : stripInvisible(el.value || '').slice(0, 120);
      const item = {
        tag,
        type: el.getAttribute('role') === 'combobox' ? 'combobox' : (isEditable ? 'contenteditable' : (type || tag)),
        label: resolveLabel(el),
        name: name || null,
        id: id || null,
        placeholder: stripInvisible(el.getAttribute('placeholder') || '').slice(0, 80) || null,
        value: val,
        required: Boolean(el.required || el.getAttribute('aria-required') === 'true'),
        invalid: el.getAttribute('aria-invalid') === 'true',
        disabled: Boolean(el.disabled),
        selector: uniqueSel(el),
      };
      if (isCheck) item.checked = Boolean(el.checked);
      if (type === 'file') {
        item.accept = stripInvisible(el.getAttribute('accept') || '').slice(0, 120) || null;
        item.files = Array.from(el.files || []).slice(0, 5).map(f => stripInvisible(f?.name || '').slice(0, 140)).filter(Boolean);
        item.file_sizes = Array.from(el.files || []).slice(0, 5).map(f => Number(f?.size || 0));
      }
      if (tag === 'select') {
        item.options = Array.from(el.options || []).slice(0, 15).map(o => ({
          value: String(o.value || ''),
          text: stripInvisible(o.text || '').slice(0, 60),
          selected: Boolean(o.selected),
        }));
      }
      fields.push(item);
    }

    const emptyRequiredFields = fields
      .filter(f => f.required && !f.disabled && (f.type === 'checkbox' || f.type === 'radio' ? !f.checked : !String(f.value || '').trim()))
      .map(f => ({ label: f.label, type: f.type, selector: f.selector }));

    const validationErrors = collectDeepAll('[role="alert"], .artdeco-inline-feedback--error, [aria-invalid="true"]')
      .filter(el => isVisible(el))
      .map(el => el.matches?.('[aria-invalid="true"]') ? ('Invalid: ' + resolveLabel(el)) : stripInvisible(el.innerText || el.textContent || '').slice(0, 160))
      .filter(Boolean)
      .slice(0, 20);

    const buttons = [];
    for (const btn of collectDeepAll('button, input[type="submit"], input[type="button"], [role="button"]')) {
      if (buttons.length >= 40) break;
      if (!isVisible(btn)) continue;
      const textLabel = stripInvisible(btn.innerText || btn.textContent || btn.value || btn.getAttribute('aria-label') || '').slice(0, 80);
      if (!textLabel) continue;
      buttons.push({
        text: textLabel,
        type: String(btn.getAttribute('type') || btn.getAttribute('role') || btn.tagName.toLowerCase()).toLowerCase(),
        disabled: Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true'),
        selector: uniqueSel(btn),
      });
    }

    if (frames.some(f => !f.same_origin)) {
      blockers.push('cross_origin_iframe');
    }
    return {
      ok: true,
      untrusted_external_data: true,
      fields_only: FIELDS_ONLY,
      url: String(window.location.href || ''),
      title: stripInvisible(document.title || ''),
      ready_state: String(document.readyState || ''),
      auth_or_challenge_detected: authChallenge,
      blockers,
      total_chars: fullText.length,
      truncated: !FIELDS_ONLY && fullText.length > MAX_CHARS,
      text,
      links_count: links.length,
      links,
      fields_count: fields.length,
      fields,
      empty_required_fields_count: emptyRequiredFields.length,
      empty_required_fields: emptyRequiredFields,
      validation_errors: validationErrors,
      buttons_count: buttons.length,
      buttons,
      frames_count: frames.length,
      frames,
      honeypots_detected: honeypotsDetected,
    };
  })()`;
}

function buildClickExpression(selector) {
  return `(() => {
    const selector = ${JSON.stringify(String(selector))};
    const findDeep = (root, sel) => {
      try {
        const direct = root.querySelector(sel);
        if (direct) return direct;
      } catch (e) {
        return { __selectorError: e.message };
      }
      for (const el of Array.from(root.querySelectorAll('*'))) {
        if (el.shadowRoot) {
          const found = findDeep(el.shadowRoot, sel);
          if (found) return found;
        }
        if (el.tagName === 'IFRAME') {
          try {
            if (el.contentDocument) {
              const nested = findDeep(el.contentDocument, sel);
              if (nested) return nested;
            }
          } catch { /* cross-origin iframe */ }
        }
      }
      return null;
    };
    const el = findDeep(document, selector);
    if (el && el.__selectorError) {
      return { ok: false, error: 'Invalid CSS selector: ' + el.__selectorError };
    }
    if (!el) {
      return { ok: false, error: 'Element not found for selector: ' + selector };
    }
    if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') {
      return { ok: false, error: 'Element is disabled: ' + selector };
    }
    const urlBefore = String(window.location.href || '');
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    }
    if (typeof el.focus === 'function') el.focus();
    for (const evtName of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      try {
        el.dispatchEvent(new MouseEvent(evtName, { bubbles: true, cancelable: true, view: window }));
      } catch { /* ignore */ }
    }
    el.click();
    return {
      ok: true,
      clicked: true,
      selector,
      tag: String(el.tagName || '').toLowerCase(),
      text: String(el.innerText || el.textContent || el.value || el.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
      url_before: urlBefore,
    };
  })()`;
}

function buildFillExpression(selector, value) {
  return `(() => {
    const selector = ${JSON.stringify(String(selector))};
    const value = ${JSON.stringify(String(value))};
    const HONEYPOT_RE = /honeypot|trap|bot[_-]?check|website_url_honeypot|hp[_-]?field/i;
    const findDeep = (root, sel) => {
      try {
        const direct = root.querySelector(sel);
        if (direct) return direct;
      } catch (e) {
        return { __selectorError: e.message };
      }
      for (const el of Array.from(root.querySelectorAll('*'))) {
        if (el.shadowRoot) {
          const found = findDeep(el.shadowRoot, sel);
          if (found) return found;
        }
      }
      return null;
    };
    const el = findDeep(document, selector);
    if (el && el.__selectorError) {
      return { ok: false, error: 'Invalid CSS selector: ' + el.__selectorError };
    }
    if (!el) {
      return { ok: false, error: 'Element not found for selector: ' + selector };
    }
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute?.('type') || (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : '')).toLowerCase();
    const name = String(el.getAttribute?.('name') || '');
    const id = String(el.id || '');
    if (tag === 'button' || type === 'submit' || type === 'button' || type === 'reset' || type === 'image') {
      return { ok: false, error: 'Refusing to fill non-editable button/submit element: ' + selector };
    }
    if (type === 'hidden' || el.hidden || HONEYPOT_RE.test(name) || HONEYPOT_RE.test(id)) {
      return { ok: false, error: 'Refusing to fill hidden or honeypot element: ' + selector };
    }
    if (type === 'file') {
      return { ok: false, error: 'Cannot set <input type="file"> via fill; use CDP DOM.setFileInputFiles or native upload.' };
    }
    if (el.disabled || el.readOnly) {
      return { ok: false, error: 'Element is disabled or read-only: ' + selector };
    }

    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    }
    if (typeof el.focus === 'function') el.focus();

    const dispatchEvents = (target, inputData) => {
      try {
        if (typeof InputEvent === 'function') {
          target.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: inputData, inputType: 'insertText' }));
        } else {
          target.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } catch {
        target.dispatchEvent(new Event('input', { bubbles: true }));
      }
      target.dispatchEvent(new Event('change', { bubbles: true }));
      target.dispatchEvent(new Event('blur', { bubbles: true }));
    };

    if (type === 'checkbox' || type === 'radio') {
      const wantChecked = /^(?:true|1|yes|on|checked)$/i.test(value.trim());
      const proto = window.HTMLInputElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'checked')?.set : null;
      const prev = Boolean(el.checked);
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        el._valueTracker.setValue(String(!wantChecked));
      }
      if (typeof setter === 'function') setter.call(el, wantChecked);
      else el.checked = wantChecked;
      if (prev !== wantChecked) {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        // Ensure final desired state if click toggled it back
        if (Boolean(el.checked) !== wantChecked) {
          if (typeof setter === 'function') setter.call(el, wantChecked);
          else el.checked = wantChecked;
        }
      }
      dispatchEvents(el, String(wantChecked));
      return {
        ok: true,
        filled: true,
        selector,
        tag,
        type,
        read_back_value: Boolean(el.checked),
      };
    }

    if (el.getAttribute?.('contenteditable') === 'true') {
      el.textContent = value;
      dispatchEvents(el, value);
      return {
        ok: true,
        filled: true,
        selector,
        tag,
        type: 'contenteditable',
        read_back_value: String(el.textContent || ''),
      };
    }

    if (tag === 'select') {
      const options = Array.from(el.options || []);
      const norm = (s) => String(s || '').trim().toLowerCase();
      const matched = options.find(o => o.value === value)
        || options.find(o => norm(o.value) === norm(value))
        || options.find(o => norm(o.text) === norm(value))
        || options.find(o => norm(o.text).includes(norm(value)));
      if (!matched) {
        return {
          ok: false,
          blocked_by: 'unsupported_control',
          error: 'No matching <option> found for value "' + value + '" in select ' + selector,
          available_options: options.slice(0, 15).map(o => ({ value: o.value, text: String(o.text || '').trim() })),
        };
      }
      const proto = window.HTMLSelectElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
      const prevVal = el.value;
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        el._valueTracker.setValue(prevVal === matched.value ? '' : prevVal);
      }
      if (typeof setter === 'function') setter.call(el, matched.value);
      else el.value = matched.value;
      dispatchEvents(el, matched.value);
      return {
        ok: true,
        filled: true,
        selector,
        tag,
        type: 'select',
        read_back_value: String(el.value || ''),
        selected_text: String(el.options[el.selectedIndex]?.text || '').trim(),
      };
    }

    const proto = tag === 'textarea' ? window.HTMLTextAreaElement?.prototype : window.HTMLInputElement?.prototype;
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
    const prevVal = el.value;
    if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
      el._valueTracker.setValue(prevVal === value ? '' : prevVal);
    }
    if (typeof setter === 'function') setter.call(el, value);
    else el.value = value;
    dispatchEvents(el, value);

    return {
      ok: true,
      filled: true,
      selector,
      tag,
      type: type || tag,
      read_back_value: type === 'password' ? '[REDACTED]' : String(el.value || ''),
    };
  })()`;
}

const SHARED_FORM_STATE_COLLECTOR_JS = `
    const collectFormState = (scope) => {
      const formParts = [];
      const uploadedFiles = [];
      const reviewAnswers = [];
      const missingRequiredFields = [];
      const seen = new Set();
      const seenMissingRadioGroups = new Set();
      const SENSITIVE_NAME_RE = /passw|secret|token|cookie|ssn|social[_-]?sec|credit[_-]?card|cvv|cvc|routing|iban|passport/i;
      const getLabelFor = (node) => {
        try {
          if (node.id) {
            const escId = String(node.id).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
            const lbl = scope.querySelector?.('label[for="' + escId + '"]') || document.querySelector('label[for="' + escId + '"]');
            if (lbl) {
              const lt = String(lbl.innerText || lbl.textContent || '').replace(/\\s+/g, ' ').trim();
              if (lt) return lt.slice(0, 80);
            }
          }
          const parentLbl = typeof node.closest === 'function' ? node.closest('label') : null;
          if (parentLbl) {
            const lt = String(parentLbl.innerText || parentLbl.textContent || '').replace(/\\s+/g, ' ').trim();
            if (lt) return lt.slice(0, 80);
          }
        } catch {}
        return String(
          node.getAttribute?.('aria-label')
          || node.getAttribute?.('placeholder')
          || node.name
          || node.id
          || node.getAttribute?.('role')
          || node.tagName
          || 'field'
        ).replace(/\\s+/g, ' ').trim().slice(0, 80);
      };
      const controlsSelector = 'input, textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"]';
      const nodes = Array.from(scope.querySelectorAll(controlsSelector)).slice(0, 120);
      for (const inp of nodes) {
        if (seen.has(inp)) continue;
        seen.add(inp);
        const tag = String(inp.tagName || '').toLowerCase();
        const rawType = String(inp.getAttribute?.('type') || '').toLowerCase();
        const role = String(inp.getAttribute?.('role') || '').toLowerCase();
        const isCe = inp.getAttribute?.('contenteditable') === 'true' || inp.isContentEditable === true;
        if (rawType === 'hidden' || rawType === 'submit' || rawType === 'button' || rawType === 'reset' || rawType === 'image') continue;
        const kind = isCe ? 'contenteditable' : (rawType || role || tag);
        const key = String(inp.name || inp.id || inp.getAttribute?.('aria-label') || role || tag || '').trim();
        const label = getLabelFor(inp);
        const isSensitive = rawType === 'password' || SENSITIVE_NAME_RE.test(key) || SENSITIVE_NAME_RE.test(label);
        let fpVal = '';
        let previewVal = '';
        if (rawType === 'checkbox' || rawType === 'radio') {
          const checked = Boolean(inp.checked);
          fpVal = String(checked);
          previewVal = checked ? 'Checked' : 'Unchecked';
        } else if (role === 'checkbox' || role === 'radio' || role === 'switch') {
          const checked = String(inp.getAttribute?.('aria-checked') || 'false').toLowerCase() === 'true';
          fpVal = String(checked);
          previewVal = checked ? 'Checked' : 'Unchecked';
        } else if (rawType === 'file') {
          const files = Array.from(inp.files || []).map(f => String(f.name || '').trim()).filter(Boolean);
          fpVal = files.length + ':' + files.join(',');
          uploadedFiles.push({
            field: label || key || 'file',
            required: Boolean(inp.required || inp.getAttribute?.('aria-required') === 'true'),
            files,
            status: files.length > 0 ? 'attached' : 'empty',
          });
          previewVal = files.length > 0 ? ('Attached: ' + files.join(', ')) : '(no file attached)';
        } else if (isCe) {
          const txt = String(inp.innerText || inp.textContent || '').replace(/\\s+/g, ' ').trim();
          fpVal = isSensitive ? ('[REDACTED:' + (txt.length > 0 ? 'set' : 'empty') + ']') : txt.slice(0, 120);
          previewVal = isSensitive ? '[REDACTED]' : txt.slice(0, 120);
        } else if (tag === 'select') {
          const selText = String(inp.options?.[inp.selectedIndex]?.text || inp.value || '').replace(/\\s+/g, ' ').trim();
          fpVal = String(inp.value || '').slice(0, 120);
          previewVal = selText.slice(0, 120);
        } else if (tag === 'input' || tag === 'textarea') {
          const rawVal = String(inp.value || '');
          fpVal = isSensitive ? ('[REDACTED:' + (rawVal.length > 0 ? 'set' : 'empty') + ']') : rawVal.slice(0, 120);
          previewVal = isSensitive ? '[REDACTED]' : rawVal.replace(/\\s+/g, ' ').trim().slice(0, 120);
        } else {
          // ARIA textbox/combobox custom container
          const txt = String(inp.getAttribute?.('aria-valuetext') || inp.innerText || inp.textContent || '').replace(/\\s+/g, ' ').trim();
          fpVal = isSensitive ? ('[REDACTED:' + (txt.length > 0 ? 'set' : 'empty') + ']') : txt.slice(0, 120);
          previewVal = isSensitive ? '[REDACTED]' : txt.slice(0, 120);
        }
        formParts.push(key + '=' + kind + ':' + fpVal);
        const isRequired = Boolean(inp.required || inp.getAttribute?.('aria-required') === 'true');
        if (isRequired && !isSensitive && !inp.disabled) {
          let isEmptyRequired = false;
          if (rawType === 'file') {
            isEmptyRequired = !previewVal || previewVal === '(no file attached)';
          } else if (rawType === 'checkbox') {
            isEmptyRequired = !Boolean(inp.checked);
          } else if (rawType === 'radio') {
            const gKey = String(inp.name || key || label);
            if (!seenMissingRadioGroups.has(gKey)) {
              let anyChecked = Boolean(inp.checked);
              if (!anyChecked && inp.name) {
                try {
                  const escName = String(inp.name).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
                  anyChecked = Boolean(scope.querySelector?.('input[type="radio"][name="' + escName + '"]:checked'));
                } catch {}
              }
              if (!anyChecked) {
                seenMissingRadioGroups.add(gKey);
                isEmptyRequired = true;
              }
            }
          } else if (role === 'checkbox' || role === 'radio' || role === 'switch') {
            isEmptyRequired = fpVal !== 'true';
          } else {
            isEmptyRequired = !String(fpVal || '').trim();
          }
          if (isEmptyRequired) {
            missingRequiredFields.push({ key: key || label, label, kind });
          }
        }
        if (previewVal && (previewVal !== 'Unchecked' || isRequired)) {
          reviewAnswers.push({ label, kind, value: previewVal, required: isRequired });
        }
      }
      return {
        fingerprint: formParts.join('|'),
        controls_count: formParts.length,
        uploaded_files: uploadedFiles,
        review_answers: reviewAnswers.slice(0, 25),
        missing_required_fields: missingRequiredFields.slice(0, 25),
      };
    };
`;

function buildInspectTargetForClickExpression(selector) {
  return `(() => {
    const selector = ${JSON.stringify(String(selector))};
    ${SHARED_FORM_STATE_COLLECTOR_JS}
    const findDeep = (root, sel, offsetX = 0, offsetY = 0) => {
      try {
        const direct = root.querySelector(sel);
        if (direct) return { el: direct, root, offsetX, offsetY };
      } catch (e) {
        return { __selectorError: e.message };
      }
      for (const node of Array.from(root.querySelectorAll('*'))) {
        if (node.shadowRoot) {
          const found = findDeep(node.shadowRoot, sel, offsetX, offsetY);
          if (found) return found;
        }
        if (node.tagName === 'IFRAME') {
          try {
            if (node.contentDocument) {
              const frRect = node.getBoundingClientRect();
              const nested = findDeep(node.contentDocument, sel, offsetX + frRect.left, offsetY + frRect.top);
              if (nested) return nested;
            }
          } catch { /* cross-origin iframe */ }
        }
      }
      return null;
    };
    const found = findDeep(document, selector);
    if (found && found.__selectorError) {
      return { ok: false, error: 'Invalid CSS selector: ' + found.__selectorError };
    }
    if (!found || !found.el) {
      const xFrames = [];
      for (const ifr of Array.from(document.querySelectorAll('iframe'))) {
        try { if (ifr.contentDocument) continue; } catch {}
        const src = String(ifr.getAttribute('src') || ifr.src || '').trim();
        if (src && !/^(?:about:|javascript:|data:)/i.test(src)) xFrames.push(src);
      }
      const frameHint = xFrames.length > 0
        ? ' Cross-origin iframe(s) detected (' + xFrames.slice(0, 3).join(', ') + ') — run veycraft cdp open "' + xFrames[0] + '" to interact with the embedded form directly.'
        : '';
      return { ok: false, error: 'Element not found for selector: ' + selector + frameHint, ...(xFrames.length > 0 ? { cross_origin_frames: xFrames } : {}) };
    }
    const { el, root, offsetX, offsetY } = found;
    if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') {
      return { ok: false, error: 'Element is disabled: ' + selector };
    }
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute?.('type') || '').toLowerCase();
    let clickTarget = el;
    let resolvedViaLabel = false;
    if (tag === 'input' && (type === 'radio' || type === 'checkbox')) {
      const r0 = el.getBoundingClientRect();
      if (r0.width <= 0 || r0.height <= 0) {
        let lbl = null;
        if (el.id) {
          const escId = String(el.id).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
          lbl = root.querySelector?.('label[for="' + escId + '"]') || document.querySelector('label[for="' + escId + '"]');
        }
        if (!lbl && typeof el.closest === 'function') lbl = el.closest('label');
        if (lbl) {
          clickTarget = lbl;
          resolvedViaLabel = true;
        }
      }
    }
    if (typeof clickTarget.scrollIntoView === 'function') {
      clickTarget.scrollIntoView({ block: 'center', inline: 'center' });
    }
    const rect = clickTarget.getBoundingClientRect();
    const hasCoords = rect.width > 0 && rect.height > 0;
    const role = String(el.getAttribute?.('role') || clickTarget.getAttribute?.('role') || '').toLowerCase().trim();
    const ariaLabel = String(el.getAttribute?.('aria-label') || clickTarget.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    const titleAttr = String(el.getAttribute?.('title') || clickTarget.getAttribute?.('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    const idAttr = String(el.id || '').trim();
    const nameAttr = String(el.getAttribute?.('name') || '').trim();
    const className = typeof el.className === 'string' ? el.className.slice(0, 160) : '';
    const hrefAttr = String(el.getAttribute?.('href') || '').trim().slice(0, 200);
    const formEl = typeof el.closest === 'function' ? el.closest('form') : null;
    const inForm = Boolean(formEl);
    let pointsToFileInput = false;
    if (tag === 'label') {
      const forId = el.getAttribute?.('for');
      if (forId) {
        const escFor = String(forId).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
        const targetInp = document.querySelector('#' + escFor) || root.querySelector?.('input[id="' + escFor + '"]');
        if (targetInp && String(targetInp.getAttribute?.('type') || '').toLowerCase() === 'file') pointsToFileInput = true;
      } else if (el.querySelector?.('input[type="file"]')) {
        pointsToFileInput = true;
      }
    }
    let collected = { fingerprint: '', controls_count: 0, uploaded_files: [], review_answers: [], missing_required_fields: [] };
    try {
      collected = collectFormState(formEl || document);
    } catch {}
    const headingEl = document.querySelector('h1, h2');
    const headingText = headingEl ? String(headingEl.innerText || headingEl.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160) : '';
    return {
      ok: true,
      __cdpInspectClick: true,
      selector,
      tag,
      type,
      role,
      aria_label: ariaLabel,
      title_attr: titleAttr,
      id: idAttr,
      name: nameAttr,
      class_name: className,
      href: hrefAttr,
      points_to_file_input: pointsToFileInput,
      in_form: inForm,
      text: String(clickTarget.innerText || clickTarget.textContent || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
      url_before: String(window.location.href || ''),
      page_title: String(document.title || '').trim().slice(0, 160),
      heading_text: headingText,
      form_state_fingerprint: collected.fingerprint,
      form_controls_count: collected.controls_count,
      uploaded_files: collected.uploaded_files,
      review_answers: collected.review_answers,
      missing_required_fields: collected.missing_required_fields || [],
      resolved_via_label: resolvedViaLabel,
      has_coords: hasCoords,
      x: hasCoords ? Math.round(offsetX + rect.left + rect.width / 2) : null,
      y: hasCoords ? Math.round(offsetY + rect.top + rect.height / 2) : null,
    };
  })()`;
}

function buildPostSubmitReceiptSnapshotExpression(submitSelector = '') {
  return `(() => {
    const submitSel = ${JSON.stringify(String(submitSelector || ''))};
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1 || el.hidden || el.getAttribute?.('aria-hidden') === 'true') return false;
      const cs = window.getComputedStyle?.(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
      const r = el.getBoundingClientRect?.();
      return Boolean(r && (r.width > 0 || r.height > 0));
    };
    const openModals = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open], .artdeco-modal')).filter(isVisible);
    let submitStillVisible = false;
    if (submitSel) {
      try {
        const btn = document.querySelector(submitSel);
        if (btn && isVisible(btn) && !btn.disabled && btn.getAttribute?.('aria-disabled') !== 'true') {
          submitStillVisible = true;
        }
      } catch {}
    }
    const validationErrors = [];
    try {
      for (const errEl of Array.from(document.querySelectorAll('[role="alert"], .error, .field-error, .form-error, .invalid-feedback, [aria-invalid="true"]'))) {
        if (!isVisible(errEl)) continue;
        const msg = String(errEl.innerText || errEl.textContent || errEl.getAttribute?.('aria-errormessage') || '').replace(/\\s+/g, ' ').trim();
        if (msg && !validationErrors.includes(msg.slice(0, 160))) {
          validationErrors.push(msg.slice(0, 160));
        }
        if (validationErrors.length >= 10) break;
      }
    } catch {}
    const bodyText = String(document.body?.innerText || document.documentElement?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 6000);
    return {
      __cdpPostSubmitReceipt: true,
      url: String(window.location.href || ''),
      title: String(document.title || '').trim(),
      text: bodyText,
      modal_closed: openModals.length === 0,
      submit_still_visible: submitStillVisible,
      validation_errors: validationErrors,
    };
  })()`;
}

function buildInspectTargetForFillExpression(selector) {
  return `(() => {
    const selector = ${JSON.stringify(String(selector))};
    const HONEYPOT_RE = /honeypot|trap|bot[_-]?check|website_url_honeypot|hp[_-]?field/i;
    const findDeep = (root, sel, offsetX = 0, offsetY = 0) => {
      try {
        const direct = root.querySelector(sel);
        if (direct) return { el: direct, root, offsetX, offsetY };
      } catch (e) {
        return { __selectorError: e.message };
      }
      for (const node of Array.from(root.querySelectorAll('*'))) {
        if (node.shadowRoot) {
          const found = findDeep(node.shadowRoot, sel, offsetX, offsetY);
          if (found) return found;
        }
        if (node.tagName === 'IFRAME') {
          try {
            if (node.contentDocument) {
              const frRect = node.getBoundingClientRect();
              const nested = findDeep(node.contentDocument, sel, offsetX + frRect.left, offsetY + frRect.top);
              if (nested) return nested;
            }
          } catch { /* cross-origin iframe */ }
        }
      }
      return null;
    };
    const found = findDeep(document, selector);
    if (found && found.__selectorError) {
      return { ok: false, error: 'Invalid CSS selector: ' + found.__selectorError };
    }
    if (!found || !found.el) {
      const xFrames = [];
      for (const ifr of Array.from(document.querySelectorAll('iframe'))) {
        try { if (ifr.contentDocument) continue; } catch {}
        const src = String(ifr.getAttribute('src') || ifr.src || '').trim();
        if (src && !/^(?:about:|javascript:|data:)/i.test(src)) xFrames.push(src);
      }
      const frameHint = xFrames.length > 0
        ? ' Cross-origin iframe(s) detected (' + xFrames.slice(0, 3).join(', ') + ') — run veycraft cdp open "' + xFrames[0] + '" to interact with the embedded form directly.'
        : '';
      return { ok: false, error: 'Element not found for selector: ' + selector + frameHint, ...(xFrames.length > 0 ? { cross_origin_frames: xFrames } : {}) };
    }
    const { el, root, offsetX, offsetY } = found;
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute?.('type') || (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : '')).toLowerCase();
    const role = String(el.getAttribute?.('role') || '').toLowerCase().trim();
    const name = String(el.getAttribute?.('name') || '');
    const id = String(el.id || '');
    const isContentEditable = el.getAttribute?.('contenteditable') === 'true' || el.isContentEditable === true;
    const NON_EDITABLE_INPUT_TYPES = new Set(['submit', 'button', 'reset', 'image']);
    const NON_EDITABLE_ROLES = new Set(['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option']);
    if (tag === 'button' || tag === 'a' || NON_EDITABLE_INPUT_TYPES.has(type) || NON_EDITABLE_ROLES.has(role)) {
      return { ok: false, blocked_by: 'non_editable_target', error: 'Refusing to fill non-editable interactive/button/link element (<' + tag + (role ? ' role="' + role + '"' : '') + '>): ' + selector };
    }
    const isEditableNative = tag === 'textarea' || tag === 'select' || (tag === 'input' && type !== 'hidden' && type !== 'file');
    const isEditableAria = role === 'textbox' || role === 'combobox' || role === 'searchbox' || role === 'spinbutton';
    if (type === 'hidden' || el.hidden || HONEYPOT_RE.test(name) || HONEYPOT_RE.test(id)) {
      return { ok: false, blocked_by: 'honeypot_or_hidden', error: 'Refusing to fill hidden or honeypot element: ' + selector };
    }
    if (type === 'file') {
      return { ok: false, error: 'Cannot set <input type="file"> via fill; use veycraft cdp upload.' };
    }
    if (!isEditableNative && !isContentEditable && !isEditableAria) {
      return { ok: false, blocked_by: 'non_editable_target', error: 'Refusing to fill non-editable element (<' + tag + '>): ' + selector };
    }
    if (el.disabled || el.readOnly || el.getAttribute?.('aria-disabled') === 'true') {
      return { ok: false, error: 'Element is disabled or read-only: ' + selector };
    }
    let clickTarget = el;
    let resolvedViaLabel = false;
    if (tag === 'input' && (type === 'radio' || type === 'checkbox')) {
      const r0 = el.getBoundingClientRect();
      if (r0.width <= 0 || r0.height <= 0) {
        let lbl = null;
        if (el.id) {
          const escId = String(el.id).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
          lbl = root.querySelector?.('label[for="' + escId + '"]') || document.querySelector('label[for="' + escId + '"]');
        }
        if (!lbl && typeof el.closest === 'function') lbl = el.closest('label');
        if (lbl) {
          clickTarget = lbl;
          resolvedViaLabel = true;
        }
      }
    }
    if (typeof clickTarget.scrollIntoView === 'function') {
      clickTarget.scrollIntoView({ block: 'center', inline: 'center' });
    }
    const rect = clickTarget.getBoundingClientRect();
    const hasCoords = rect.width > 0 && rect.height > 0;
    const hasAutoComplete = Boolean(el.getAttribute?.('aria-autocomplete'));
    const hasExpandedControls = Boolean(el.getAttribute?.('aria-controls')) && el.getAttribute?.('aria-expanded') !== null;
    const isRichOrMultilineText = tag === 'textarea' || isContentEditable;
    const isCombobox = !isRichOrMultilineText && (role === 'combobox' || hasAutoComplete || hasExpandedControls);
    const formEl = typeof el.closest === 'function' ? el.closest('form') : null;
    return {
      ok: true,
      __cdpInspectFill: true,
      selector,
      tag,
      type: isContentEditable ? 'contenteditable' : (type || tag),
      role,
      in_form: Boolean(formEl),
      is_combobox: isCombobox,
      is_contenteditable: isContentEditable,
      checked: Boolean(el.checked),
      resolved_via_label: resolvedViaLabel,
      has_coords: hasCoords,
      x: hasCoords ? Math.round(offsetX + rect.left + rect.width / 2) : null,
      y: hasCoords ? Math.round(offsetY + rect.top + rect.height / 2) : null,
    };
  })()`;
}

function buildFindComboboxOptionExpression(value) {
  return `(() => {
    const wanted = ${JSON.stringify(String(value || ''))}.trim().toLowerCase();
    const OPTION_SEL = '[role="option"], [role="listbox"] li, [class*="select__option" i], [data-test-single-typeahead-entity-form-search-result]';
    const collect = (root, offsetX = 0, offsetY = 0, out = []) => {
      for (const el of Array.from(root.querySelectorAll(OPTION_SEL))) {
        const cs = window.getComputedStyle(el);
        if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!text) continue;
        out.push({ el, text, offsetX, offsetY });
      }
      for (const node of Array.from(root.querySelectorAll('*'))) {
        if (node.shadowRoot) collect(node.shadowRoot, offsetX, offsetY, out);
      }
      return out;
    };
    const options = collect(document);
    if (options.length === 0) return { found: false, __cdpComboboxOption: true, count: 0 };
    const norm = (s) => s.toLowerCase();
    const pick = options.find(o => norm(o.text) === wanted)
      || options.find(o => norm(o.text).startsWith(wanted))
      || options.find(o => norm(o.text).includes(wanted))
      || options[0];
    if (typeof pick.el.scrollIntoView === 'function') {
      pick.el.scrollIntoView({ block: 'center', inline: 'center' });
    }
    const r = pick.el.getBoundingClientRect();
    return {
      found: true,
      __cdpComboboxOption: true,
      count: options.length,
      text: pick.text.slice(0, 120),
      x: Math.round(pick.offsetX + r.left + r.width / 2),
      y: Math.round(pick.offsetY + r.top + r.height / 2),
    };
  })()`;
}

function buildPrepareClearAndSelectExpression(selector) {
  return `(() => {
    const selector = ${JSON.stringify(String(selector))};
    const findDeep = (root, sel) => {
      try {
        const direct = root.querySelector(sel);
        if (direct) return direct;
      } catch { return null; }
      for (const node of Array.from(root.querySelectorAll('*'))) {
        if (node.shadowRoot) {
          const found = findDeep(node.shadowRoot, sel);
          if (found) return found;
        }
        if (node.tagName === 'IFRAME') {
          try { if (node.contentDocument) { const n = findDeep(node.contentDocument, sel); if (n) return n; } } catch {}
        }
      }
      return null;
    };
    const el = findDeep(document, selector);
    if (!el) return false;
    if (typeof el.focus === 'function') el.focus();
    if (el.getAttribute?.('contenteditable') === 'true') {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selObj = window.getSelection();
      if (selObj) { selObj.removeAllRanges(); selObj.addRange(range); }
      return true;
    }
    if (typeof el.select === 'function') {
      try { el.select(); } catch {}
    }
    return true;
  })()`;
}

function buildReadBackAndCommitFillExpression(selector, { dispatchChange = true } = {}) {
  return `(() => {
    const selector = ${JSON.stringify(String(selector))};
    const dispatchChange = ${JSON.stringify(Boolean(dispatchChange))};
    const findDeep = (root, sel) => {
      try {
        const direct = root.querySelector(sel);
        if (direct) return direct;
      } catch { return null; }
      for (const node of Array.from(root.querySelectorAll('*'))) {
        if (node.shadowRoot) {
          const found = findDeep(node.shadowRoot, sel);
          if (found) return found;
        }
        if (node.tagName === 'IFRAME') {
          try { if (node.contentDocument) { const n = findDeep(node.contentDocument, sel); if (n) return n; } } catch {}
        }
      }
      return null;
    };
    const el = findDeep(document, selector);
    if (!el) return { found: false };
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute?.('type') || (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : '')).toLowerCase();
    if (dispatchChange) {
      try {
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      } catch {}
    }
    const isEditable = el.getAttribute?.('contenteditable') === 'true';
    const isCheck = type === 'checkbox' || type === 'radio';
    return {
      found: true,
      tag,
      type: isEditable ? 'contenteditable' : (type || tag),
      checked: isCheck ? Boolean(el.checked) : undefined,
      value: isCheck
        ? Boolean(el.checked)
        : type === 'password'
          ? '[REDACTED]'
          : isEditable
            ? String(el.textContent || '')
            : String(el.value || ''),
    };
  })()`;
}

export async function dispatchTrustedMouseClick(client, x, y, { timeoutMs = 5000 } = {}) {
  const cx = Math.round(Number(x));
  const cy = Math.round(Number(y));
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
    throw new Error(`Invalid click coordinates (${x}, ${y}).`);
  }
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: cx,
    y: cy,
    button: 'none',
    clickCount: 0,
  }, { timeoutMs });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: cx,
    y: cy,
    button: 'left',
    clickCount: 1,
  }, { timeoutMs });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: cx,
    y: cy,
    button: 'left',
    clickCount: 1,
  }, { timeoutMs });
  return { x: cx, y: cy };
}

const EXPLICIT_SUBMIT_TEXT_RE = /\b(?:submit(?:\s+(?:my|your|this|the|final))?\s+(?:application|proposal|bid|form|now)|(?:review|continue|confirm|finish|complete)\s*(?:and|&|\/)\s*(?:submit|send|apply|confirm|finish)|submit\s*(?:and|&|\/)\s*(?:continue|finish|complete|apply)|(?:send|complete|finish|finalize|confirm)\s+(?:my\s+|your\s+|this\s+|the\s+)?(?:application|proposal|bid)|publish\s+(?:service|gig|listing|offer)|apply\s+(?:now|for\s+this\s+(?:job|role|position))|(?:1-click|one-click|instant|quick)\s+apply|submit)\b|^\s*(?:send|apply)\s*$|(?:إرسال\s+الطلب|ارسال\s+الطلب|تقديم\s+الطلب|مراجعة\s+وإرسال|تأكيد\s+وإرسال|متابعة\s+وإرسال|أرسل\s+العرض|انشر\s+الخدمة|قد[ّ]?م\s+الآن|^إرسال$|^تقديم$)/i;

const EXPLICIT_CANCEL_SUBMIT_RE = /\bcancel\s+submi|\b(?:don't|do\s+not)\s+submit\b|إلغاء\s+التقديم|إلغاء\s+الإرسال/i;

const NON_SUBMIT_STEP_RE = /\b(?:next(?:\s+step)?|continue(?:\s+to\s+review|\s+as\s+guest)?|review(?:\s+(?:your\s+)?application)?|back|previous|prev|cancel(?:\s+submission)?|close|dismiss|sign\s*in|log\s*in|register|search|filter|apply\s+filters?|upload|attach|browse|save\s+draft|save\s+(?:and|&)\s+continue|easy\s+apply|apply\s+on\s+company(?:\s+site)?|apply\s+externally|apply\s+manually|guest)\b|(?:التالي|مراجعة|رجوع|إلغاء|تسجيل\s+الدخول|بحث|رفع|حفظ\s+كمسودة)/i;

const SUBMIT_SELECTOR_RE = /(?:^|[\s>#\[.])(?:submit|btn-submit|submit-btn|submit_app|application-submit|send-application|apply-now)(?:$|[\s.#\]"'])/i;
const SAFE_STEP_SELECTOR_RE = /\b(?:next|continue|review|back|upload|search|login|easy-apply|save-draft)\b/i;
const AMBIGUOUS_ACTION_RE = /^\s*(?:confirm|finish|complete|done|proceed|ok|yes)\s*$/i;
const UPLOAD_TRIGGER_SIGNAL_RE = /\b(?:upload|attach|choose\s+file|select\s+file|browse|resume|cv|cover\s+letter|document|drop\s+file|add\s+file|replace\s+file|file\s+upload|file[-_]?input|file[-_]?picker)\b|(?:رفع|إرفاق|اختر\s+ملف|السيرة\s+الذاتية)/i;

export function isLikelyFinalSubmitTarget(targetInfo = {}, selector = '') {
  const tag = String(targetInfo?.tag || '').toLowerCase();
  const type = String(targetInfo?.type || '').toLowerCase();
  const role = String(targetInfo?.role || '').toLowerCase();
  const inForm = Boolean(targetInfo?.in_form);
  const text = String(targetInfo?.text || '').replace(/\s+/g, ' ').trim();
  const ariaLabel = String(targetInfo?.aria_label || '').replace(/\s+/g, ' ').trim();
  const combinedLabel = [text, ariaLabel].filter(Boolean).join(' ').trim();
  const sel = String(selector || '').trim();

  // Priority 1 (SEC-P0-04): Inspect visible text and aria-label independently so a contradictory
  // aria-label (e.g., aria-label="cancel submit" on text="Submit Application") can NEVER suppress
  // visible final-submission text.
  const textIsExplicitCancel = Boolean(text) && EXPLICIT_CANCEL_SUBMIT_RE.test(text);
  const ariaIsExplicitCancel = Boolean(ariaLabel) && EXPLICIT_CANCEL_SUBMIT_RE.test(ariaLabel);
  const textMatchesSubmit = Boolean(text) && !textIsExplicitCancel && EXPLICIT_SUBMIT_TEXT_RE.test(text);
  const ariaMatchesSubmit = Boolean(ariaLabel) && !ariaIsExplicitCancel && EXPLICIT_SUBMIT_TEXT_RE.test(ariaLabel);

  // Visible text indicating final submission ALWAYS wins (even if aria-label contradicts it).
  if (textMatchesSubmit) {
    return true;
  }
  // If aria-label indicates final submission (and visible text is not an explicit cancel), fail closed.
  if (ariaMatchesSubmit && !textIsExplicitCancel) {
    return true;
  }
  // If combined text+aria matches submit without an explicit cancel in visible text (or when no visible text exists, in ariaLabel):
  if (combinedLabel && EXPLICIT_SUBMIT_TEXT_RE.test(combinedLabel) && !textIsExplicitCancel && !( !text && ariaIsExplicitCancel )) {
    return true;
  }

  // Priority 2: Genuine intermediate / non-submitting actions (checked ONLY when Priority 1 did NOT match).
  // Require visible text (when present) to confirm the non-submit step so an aria-label alone cannot disguise an ambiguous button.
  if (text && NON_SUBMIT_STEP_RE.test(text)) {
    return false;
  }
  if (!text && ariaLabel && NON_SUBMIT_STEP_RE.test(ariaLabel)) {
    return false;
  }
  if (!combinedLabel && sel && SAFE_STEP_SELECTOR_RE.test(sel) && !SUBMIT_SELECTOR_RE.test(sel) && type !== 'submit') {
    return false;
  }

  // Priority 3: Structural submit indicators and ambiguous form / SPA actions fail closed.
  if (type === 'submit') return true;
  if (SUBMIT_SELECTOR_RE.test(sel) || /type=["']submit["']/i.test(sel)) {
    return true;
  }
  const isInteractiveAction = tag === 'button' || role === 'button' || (tag === 'a' && Boolean(combinedLabel));
  if (isInteractiveAction) {
    // Ambiguous CTA labels (Confirm, Finish, Complete, Done, Proceed, OK, Yes) fail closed
    // both inside <form> AND in SPA layouts outside <form>.
    if (combinedLabel && AMBIGUOUS_ACTION_RE.test(combinedLabel)) {
      return true;
    }
    if ((tag === 'button' || role === 'button') && inForm && !combinedLabel) {
      return true;
    }
  }
  return false;
}

export function validateUploadTriggerTarget(targetInfo = {}, selector = '') {
  if (!isObj(targetInfo) || targetInfo.ok === false) {
    return {
      ok: false,
      blocked_by: 'upload_trigger_not_found',
      error: targetInfo?.error || `Upload trigger element not found for selector: ${selector}`,
    };
  }
  const tag = String(targetInfo.tag || '').toLowerCase();
  const type = String(targetInfo.type || '').toLowerCase();
  const sel = String(selector || targetInfo.selector || '').trim();

  // Never allow `cdp upload` to click any final-submit or ambiguous submit target.
  if (isLikelyFinalSubmitTarget(targetInfo, sel)) {
    return {
      ok: false,
      blocked_by: 'upload_trigger_submit_blocked',
      error: `Refusing \`cdp upload\` trigger click on "${targetInfo.text || sel}": target looks like a final Submit/action control. File upload and final submission are strictly separate operations.`,
    };
  }
  if (type === 'submit' || type === 'reset' || SUBMIT_SELECTOR_RE.test(sel)) {
    return {
      ok: false,
      blocked_by: 'upload_trigger_submit_blocked',
      error: `Refusing \`cdp upload\` trigger click on submit/reset control "${sel}".`,
    };
  }

  // Direct <input type="file"> or <label> pointing to <input type="file"> is always valid.
  if ((tag === 'input' && type === 'file') || targetInfo.points_to_file_input === true) {
    return { ok: true, reason: 'explicit_file_input_or_label' };
  }

  // Require an explicit upload/file-chooser signal on non-file-input triggers (fail closed on ambiguous elements).
  const candidateMeta = [
    targetInfo.text,
    targetInfo.aria_label,
    targetInfo.title_attr,
    targetInfo.id,
    targetInfo.name,
    targetInfo.class_name,
    sel,
  ].filter(Boolean).join(' ');

  if (UPLOAD_TRIGGER_SIGNAL_RE.test(candidateMeta)) {
    return { ok: true, reason: 'verified_upload_trigger' };
  }

  return {
    ok: false,
    blocked_by: 'upload_trigger_not_allowed',
    error: `Refusing \`cdp upload\` click on "${targetInfo.text || sel}": element is neither a file input nor a recognizable file-upload trigger. Pass the exact <input type="file"> selector or a verified upload button with --trigger.`,
  };
}

const CDP_PLATFORM_DOMAIN_ALLOWLIST = Object.freeze([
  { platform: 'linkedin', domains: ['linkedin.com'] },
  { platform: 'greenhouse', domains: ['greenhouse.io'] },
  { platform: 'lever', domains: ['lever.co'] },
  { platform: 'ashby', domains: ['ashbyhq.com'] },
  { platform: 'workday', domains: ['myworkdayjobs.com', 'workday.com'] },
  { platform: 'taleo', domains: ['taleo.net', 'oraclecloud.com'] },
  { platform: 'smartrecruiters', domains: ['smartrecruiters.com'] },
  { platform: 'breezyhr', domains: ['breezy.hr'] },
  { platform: 'wellfound', domains: ['wellfound.com'] },
  { platform: 'wuzzuf', domains: ['wuzzuf.net'] },
  { platform: 'upwork', domains: ['upwork.com'] },
  { platform: 'fiverr', domains: ['fiverr.com'] },
  { platform: 'mostaql', domains: ['mostaql.com'] },
  { platform: 'khamsat', domains: ['khamsat.com'] },
  { platform: 'freelancer', domains: ['freelancer.com'] },
  { platform: 'malt', domains: ['malt.com', 'malt.fr', 'malt.de', 'malt.es', 'malt.nl', 'malt.uk', 'malt.be'] },
  { platform: 'indeed', domains: ['indeed.com', 'indeed.co.uk', 'indeed.de', 'indeed.fr', 'indeed.ca', 'indeed.nl', 'indeed.es', 'indeed.ae', 'indeed.com.eg'] },
  { platform: 'glassdoor', domains: ['glassdoor.com', 'glassdoor.co.uk', 'glassdoor.de', 'glassdoor.fr', 'glassdoor.ca'] },
  { platform: 'stepstone', domains: ['stepstone.de', 'stepstone.at', 'stepstone.ch', 'stepstone.be', 'stepstone.nl', 'stepstone.fr', 'stepstone.com', 'stepstone.example'] },
  { platform: 'naukri', domains: ['naukri.com'] },
]);

export function inferPlatformFromUrl(rawUrl) {
  const parsed = parseValidatedHttpUrl(rawUrl, { allowCredentials: false, standardPortsOnly: true });
  if (!parsed) return null;
  for (const entry of CDP_PLATFORM_DOMAIN_ALLOWLIST) {
    if (matchesAnyAllowedDomain(parsed.hostname, entry.domains)) {
      return entry.platform;
    }
  }
  return null;
}

function checkWorkspaceCircuitBreaker(root, rawUrl, { home = os.homedir(), nowMs = Date.now() } = {}) {
  if (!root) return { ok: true };
  const resolvedRoot = path.resolve(root);
  const cbPath = path.join(resolvedRoot, 'logs', 'circuit-breaker.json');
  if (!fs.existsSync(cbPath)) return { ok: true, platform: inferPlatformFromUrl(rawUrl) };
  let cb;
  try {
    refuseSymlink(cbPath, resolvedRoot, home);
    cb = JSON.parse(fs.readFileSync(cbPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      platform: inferPlatformFromUrl(rawUrl),
      cooldown_until: null,
      trigger_signal: 'corrupt_circuit_breaker',
      error: `Circuit breaker file "${cbPath}" is unreadable or invalid (${err instanceof Error ? err.message : String(err)}). Failing closed and refusing browser action.`,
    };
  }
  const platform = inferPlatformFromUrl(rawUrl);
  if (!platform) return { ok: true, platform: null };
  const entry = cb?.platforms?.[platform];
  if (entry && entry.status === 'tripped' && entry.cooldown_until) {
    const untilMs = Date.parse(entry.cooldown_until);
    if (Number.isFinite(untilMs) && untilMs > nowMs) {
      return {
        ok: false,
        platform,
        cooldown_until: entry.cooldown_until,
        trigger_signal: entry.trigger_signal || 'anti-bot cooldown',
        error: `Circuit breaker active for "${platform}" until ${entry.cooldown_until} (${entry.trigger_signal || 'anti-bot cooldown'}). Browser action refused.`,
      };
    }
  }
  return { ok: true, platform };
}

export function normalizeApprovalUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl.trim());
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol}//${u.host.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return String(rawUrl).trim();
  }
}

export function computeFormStateSha256(fingerprint = '') {
  const clean = String(fingerprint || '').trim();
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean, 'utf8').digest('hex');
}

export function computeSnapshotFormFingerprints(snapshot = {}) {
  const fields = Array.isArray(snapshot.fields) ? snapshot.fields : [];
  const structurePayload = fields.map(f => `${f.selector || ''}|${f.tag || ''}|${f.type || ''}|${f.label || ''}|${Boolean(f.required)}`).join('\n');
  const valuesPayload = fields.map(f => {
    const val = f.type === 'file'
      ? (Array.isArray(f.files) ? f.files.join(',') : String(f.value || ''))
      : (f.type === 'checkbox' || f.type === 'radio' ? String(Boolean(f.checked)) : String(f.value || ''));
    return `${f.selector || ''}=${val}`;
  }).join('\n');
  return {
    form_structure_sha256: computeFormStateSha256(`${normalizeApprovalUrl(snapshot.url || '')}\n${structurePayload}`),
    form_state_sha256: computeFormStateSha256(`${normalizeApprovalUrl(snapshot.url || '')}\n${structurePayload}\n---\n${valuesPayload}`),
  };
}

function getSubmitApprovalsPath(root) {
  return path.join(path.resolve(root), 'logs', 'approvals', 'submit-approvals.json');
}

function readSubmitApprovalsStore(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const storePath = getSubmitApprovalsPath(resolvedRoot);
  if (!fs.existsSync(storePath)) {
    return { path: storePath, grants: [] };
  }
  refuseSymlink(storePath, resolvedRoot, home);
  const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  if (!isObj(parsed) || !Array.isArray(parsed.grants)) {
    throw new Error(`Invalid submit approvals store at "${storePath}".`);
  }
  return { path: storePath, grants: parsed.grants };
}

function writeSubmitApprovalsStore(root, grants, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const storePath = getSubmitApprovalsPath(resolvedRoot);
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  writeAtomic(
    storePath,
    JSON.stringify({ schema_version: 1, updated_at: new Date().toISOString(), grants }, null, 2) + '\n',
    { mode: 0o600, boundary: resolvedRoot, home },
  );
  return storePath;
}

function normalizeTargetLabel(str) {
  return String(str || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

const FORM_STATE_SHA256_RE = /^[0-9a-f]{64}$/i;
const ALLOWED_APPROVAL_CONFIRM_SOURCES = new Set(['interactive_tty', 'explicit_user_response']);

function resolvePdfFileSha256IfPresent(root, cvPath, { home = os.homedir() } = {}) {
  if (!root || !cvPath) return null;
  try {
    const resolvedRoot = path.resolve(root);
    const abs = path.isAbsolute(cvPath) ? path.resolve(cvPath) : path.resolve(resolvedRoot, cvPath);
    if (!isWithinDir(abs, resolvedRoot) || !fs.existsSync(abs)) return null;
    refuseSymlink(abs, resolvedRoot, home);
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size <= 0) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  } catch {
    return null;
  }
}

export function createSubmitApprovalGrant(root, {
  jobId,
  company,
  jobTitle = null,
  cvFile = null,
  pdfPath = null,
  pdfSha256 = null,
  payloadSha256 = null,
  answers = null,
  applicationOrigin = null,
  uploadedFiles = [],
  answersCount = 0,
  url,
  attemptId = null,
  selector,
  targetText = null,
  formStateSha256 = null,
  ttlSeconds = 600,
  confirmedVia = 'interactive_tty',
  explicitAuthorizationStatement = null,
  requireReadyState = false,
} = {}, { home = os.homedir(), nowMs = Date.now() } = {}) {
  if (!root) throw new Error('Workspace root is required to record submission approval.');
  if (!ALLOWED_APPROVAL_CONFIRM_SOURCES.has(confirmedVia)) {
    throw new Error('Submission approvals may only be issued via interactive human confirmation (interactive_tty) or explicit human submission authorization.');
  }
  if (confirmedVia === 'explicit_user_response') {
    const authCheck = parseExplicitSubmitAuthorization(explicitAuthorizationStatement, { jobId, company });
    if (!authCheck.authorized) {
      throw new Error(`explicit_authorization_required: ${authCheck.reason}`);
    }
  }
  const cleanJobId = String(jobId || '').trim();
  const cleanCompany = String(company || '').trim();
  const cleanJobTitle = jobTitle ? String(jobTitle).replace(/\s+/g, ' ').trim() : null;
  const cleanCvFile = cvFile ? String(cvFile).trim() : null;
  const cleanUrl = String(url || '').trim();
  const normUrl = normalizeApprovalUrl(cleanUrl);
  const resolvedOrigin = applicationOrigin
    ? String(applicationOrigin).trim().toLowerCase()
    : extractApplicationOrigin(normUrl || cleanUrl);
  const cleanSel = String(selector || '').trim();
  const cleanFormHash = String(formStateSha256 || '').trim().toLowerCase();
  if (!cleanJobId) throw new Error('Approval requires non-empty job_id.');
  if (!cleanCompany) throw new Error('Approval requires non-empty company.');
  if (!normUrl) throw new Error('Approval requires a valid job URL.');
  if (!resolvedOrigin) throw new Error('Approval requires a valid HTTP(S) application origin.');
  if (!cleanSel) throw new Error('Approval requires a non-empty target CSS selector.');
  // SEC-P0-03: form_state_sha256 is STRICTLY MANDATORY. Fail closed if a reliable fingerprint cannot be generated.
  if (!FORM_STATE_SHA256_RE.test(cleanFormHash)) {
    throw new Error('Approval requires a verified 64-character form_state_sha256 fingerprint bound to the live form state. If the current DOM cannot be fingerprinted reliably, click Submit manually in Chrome.');
  }

  // Enforce unified state machine gate when requireReadyState is set OR an application-state record exists for jobId
  const existingAppState = findApplicationStateByJobId(root, cleanJobId, { home });
  if (requireReadyState || existingAppState) {
    const curr = existingAppState?.state?.current_state || null;
    if (curr !== 'ready_for_approval') {
      throw new Error(`not_ready_for_approval: Cannot issue submission approval for "${cleanJobId}" while state is "${curr || 'none'}" (must be "ready_for_approval").`);
    }
  }

  const resolvedPdfPath = normalizePdfBindingPath(pdfPath || cleanCvFile || existingAppState?.state?.pdf_path || null, root);
  let resolvedPdfSha256 = pdfSha256 ? String(pdfSha256).trim().toLowerCase() : null;
  if (resolvedPdfSha256 !== null && !FORM_STATE_SHA256_RE.test(resolvedPdfSha256)) {
    throw new Error('Approval pdf_sha256 must be a valid 64-character SHA-256 hex digest.');
  }
  if (!resolvedPdfSha256 && resolvedPdfPath) {
    resolvedPdfSha256 = resolvePdfFileSha256IfPresent(root, resolvedPdfPath, { home });
  }

  let resolvedPayloadSha256 = payloadSha256 ? String(payloadSha256).trim().toLowerCase() : null;
  if (resolvedPayloadSha256 !== null && !FORM_STATE_SHA256_RE.test(resolvedPayloadSha256)) {
    throw new Error('Approval payload_sha256 must be a valid 64-character SHA-256 hex digest.');
  }
  if (!resolvedPayloadSha256) {
    resolvedPayloadSha256 = computeApplicationPayloadSha256({
      jobId: cleanJobId,
      company: cleanCompany,
      url: cleanUrl,
      origin: resolvedOrigin,
      pdfPath: resolvedPdfPath,
      pdfSha256: resolvedPdfSha256,
      formStateSha256: cleanFormHash,
      answers: Array.isArray(answers) ? answers : [],
    }).payload_sha256;
  }

  const ttl = Math.max(60, Math.min(900, Math.floor(Number(ttlSeconds) || 600)));
  const cleanAttemptId = String(attemptId || '').trim() || `att_${crypto.randomBytes(6).toString('hex')}`;
  const approvalId = `appr_${crypto.randomBytes(8).toString('hex')}`;
  const approvalToken = `vca_${crypto.randomBytes(16).toString('hex')}`;
  const tokenSha256 = crypto.createHash('sha256').update(approvalToken, 'utf8').digest('hex');

  const store = readSubmitApprovalsStore(root, { home });
  const grant = {
    approval_id: approvalId,
    token_sha256: tokenSha256,
    job_id: cleanJobId,
    company: cleanCompany,
    job_title: cleanJobTitle,
    cv_file: cleanCvFile,
    pdf_path: resolvedPdfPath,
    pdf_sha256: resolvedPdfSha256,
    payload_sha256: resolvedPayloadSha256,
    application_origin: resolvedOrigin,
    uploaded_files: Array.isArray(uploadedFiles) ? uploadedFiles.slice(0, 10) : [],
    answers_count: Number.isInteger(answersCount) ? answersCount : (Array.isArray(answers) ? answers.length : 0),
    job_url: cleanUrl,
    normalized_url: normUrl,
    attempt_id: cleanAttemptId,
    selector: cleanSel,
    target_text: targetText ? String(targetText).replace(/\s+/g, ' ').trim() : null,
    form_state_sha256: cleanFormHash,
    confirmed_via: confirmedVia,
    created_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + ttl * 1000).toISOString(),
    invalidated: false,
    invalidated_at: null,
    invalidated_reason: null,
    consumed: false,
    consumed_at: null,
    outcome: null,
    do_not_retry: false,
  };
  const nextGrants = [...store.grants.slice(-199), grant];
  const storePath = writeSubmitApprovalsStore(root, nextGrants, { home });
  return {
    approval_id: approvalId,
    approval_token: approvalToken,
    store_path: storePath,
    grant,
  };
}

export { invalidateSubmitApprovalsForJob };

// Read-only lookup of approval metadata (never consumes) so pre-submit gate can check company blacklist & job_id dedup.
export function peekSubmitApprovalGrant(root, approvalToken, { home = os.homedir() } = {}) {
  const rawToken = String(approvalToken || '').trim();
  if (!root || !rawToken) return null;
  try {
    const store = readSubmitApprovalsStore(root, { home });
    const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
    const grant = store.grants.find(g => isObj(g) && g.token_sha256 === tokenHash);
    return grant || null;
  } catch {
    return null;
  }
}

export function verifyAndConsumeSubmitApproval(root, {
  approvalToken,
  url,
  selector,
  targetText = '',
  formStateSha256 = null,
  jobId = null,
  company = null,
  pdfPath = null,
  pdfSha256 = null,
  payloadSha256 = null,
} = {}, { home = os.homedir(), nowMs = Date.now() } = {}) {
  if (!root) {
    return {
      ok: false,
      blocked_by: 'missing_workspace_root',
      error: 'Workspace root is required to verify human submission approval.',
    };
  }
  const rawToken = String(approvalToken || '').trim();
  if (!rawToken) {
    return {
      ok: false,
      blocked_by: 'missing_human_approval',
      error: 'Refusing final Submit click without a valid one-time human approval token (--approval-token). A CLI flag alone (--confirm-submit) is not proof of human approval. Run `veycraft cdp approve-submit` in an interactive terminal or click Submit manually in Chrome.',
    };
  }

  let store;
  try {
    store = readSubmitApprovalsStore(root, { home });
  } catch (err) {
    return {
      ok: false,
      blocked_by: 'invalid_approval_store',
      error: `Cannot verify submission approval: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
  const idx = store.grants.findIndex(g => isObj(g) && g.token_sha256 === tokenHash);
  if (idx < 0) {
    return {
      ok: false,
      blocked_by: 'invalid_approval_token',
      error: 'Refusing final Submit click: approval token was not found. Issue a fresh application-specific approval via `veycraft cdp approve-submit` or submit manually in Chrome.',
    };
  }

  const grant = store.grants[idx];
  if (!ALLOWED_APPROVAL_CONFIRM_SOURCES.has(grant.confirmed_via)) {
    return {
      ok: false,
      blocked_by: 'invalid_approval_source',
      error: 'Refusing final Submit click: approval was not confirmed by an explicit human authorization.',
    };
  }
  if (grant.invalidated === true) {
    return {
      ok: false,
      blocked_by: 'approval_invalidated_payload_changed',
      error: `Refusing final Submit click: approval "${grant.approval_id}" was invalidated (${grant.invalidated_reason || 'application payload changed'}). Re-verify and request fresh approval.`,
    };
  }
  if (grant.consumed === true) {
    return {
      ok: false,
      blocked_by: 'approval_already_used',
      error: `Refusing final Submit click: approval "${grant.approval_id}" has already been consumed (one-time use enforced${grant.do_not_retry ? '; prior attempt outcome was uncertain — do NOT retry automatically' : ''}).`,
    };
  }
  const expiresMs = Date.parse(grant.expires_at || '');
  if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
    return {
      ok: false,
      blocked_by: 'approval_expired',
      error: `Refusing final Submit click: approval "${grant.approval_id}" expired at ${grant.expires_at}. Request fresh human approval.`,
    };
  }
  if (!grant.job_id || !grant.company || !grant.attempt_id || !grant.normalized_url || !grant.selector) {
    return {
      ok: false,
      blocked_by: 'invalid_approval_binding',
      error: `Refusing final Submit click: approval "${grant.approval_id}" is missing required job/company/URL/attempt/selector binding.`,
    };
  }
  const liveNormUrl = normalizeApprovalUrl(url);
  if (!liveNormUrl || liveNormUrl !== grant.normalized_url) {
    return {
      ok: false,
      blocked_by: 'approval_url_mismatch',
      error: `Refusing final Submit click: live page URL "${liveNormUrl || '(empty)'}" does not match approved job URL "${grant.normalized_url}".`,
    };
  }
  const liveOrigin = extractApplicationOrigin(liveNormUrl);
  if (grant.application_origin && (!liveOrigin || liveOrigin !== grant.application_origin)) {
    return {
      ok: false,
      blocked_by: 'approval_origin_mismatch',
      error: `Refusing final Submit click: live origin "${liveOrigin || '(empty)'}" does not match approved origin "${grant.application_origin}".`,
    };
  }
  if (jobId && String(jobId).trim() !== String(grant.job_id || '').trim()) {
    return {
      ok: false,
      blocked_by: 'approval_job_mismatch',
      error: `Refusing final Submit click: approval belongs to job "${grant.job_id}", not "${jobId}".`,
    };
  }
  if (company && String(company).trim().toLowerCase() !== String(grant.company || '').trim().toLowerCase()) {
    return {
      ok: false,
      blocked_by: 'approval_company_mismatch',
      error: `Refusing final Submit click: approval belongs to company "${grant.company}", not "${company}".`,
    };
  }
  if (pdfPath && grant.pdf_path) {
    const normInPdf = normalizePdfBindingPath(pdfPath, root);
    if (normInPdf !== grant.pdf_path && path.basename(normInPdf || '') !== path.basename(grant.pdf_path)) {
      return {
        ok: false,
        blocked_by: 'approval_pdf_path_mismatch',
        error: `Refusing final Submit click: PDF path "${normInPdf}" does not match approved PDF "${grant.pdf_path}".`,
      };
    }
  }
  if (grant.pdf_sha256) {
    const expectedPdfHash = String(grant.pdf_sha256).toLowerCase();
    if (pdfSha256 && String(pdfSha256).trim().toLowerCase() !== expectedPdfHash) {
      return {
        ok: false,
        blocked_by: 'approval_pdf_hash_mismatch',
        error: 'Refusing final Submit click: resume PDF SHA-256 changed after approval was granted.',
      };
    }
    const diskPdfHash = grant.pdf_path ? resolvePdfFileSha256IfPresent(root, grant.pdf_path, { home }) : null;
    if (diskPdfHash && diskPdfHash !== expectedPdfHash) {
      return {
        ok: false,
        blocked_by: 'approval_pdf_hash_mismatch',
        error: 'Refusing final Submit click: resume PDF file on disk changed after approval was granted.',
      };
    }
  }
  if (payloadSha256 && grant.payload_sha256 && String(payloadSha256).trim().toLowerCase() !== String(grant.payload_sha256).toLowerCase()) {
    return {
      ok: false,
      blocked_by: 'approval_payload_changed',
      error: 'Refusing final Submit click: bound application payload SHA-256 changed after approval was granted.',
    };
  }
  const liveSel = String(selector || '').trim();
  if (liveSel !== grant.selector) {
    return {
      ok: false,
      blocked_by: 'approval_selector_mismatch',
      error: `Refusing final Submit click: target selector "${liveSel}" does not match approved selector "${grant.selector}".`,
    };
  }
  if (grant.target_text && normalizeTargetLabel(targetText) !== normalizeTargetLabel(grant.target_text)) {
    return {
      ok: false,
      blocked_by: 'approval_target_mismatch',
      error: `Refusing final Submit click: target text "${targetText}" does not match approved target "${grant.target_text}".`,
    };
  }
  // SEC-P0-03: Form fingerprint verification is STRICTLY MANDATORY and NEVER skipped when null/missing.
  const grantHash = String(grant.form_state_sha256 || '').trim().toLowerCase();
  const liveHash = String(formStateSha256 || '').trim().toLowerCase();
  if (!FORM_STATE_SHA256_RE.test(grantHash)) {
    return {
      ok: false,
      blocked_by: 'missing_approval_form_hash',
      error: `Refusing final Submit click: approval "${grant.approval_id}" lacks a verified form_state_sha256 fingerprint. Re-issue approval from live browser state or click Submit manually in Chrome.`,
    };
  }
  if (!FORM_STATE_SHA256_RE.test(liveHash)) {
    return {
      ok: false,
      blocked_by: 'missing_live_form_hash',
      error: 'Refusing final Submit click: could not generate a reliable live form_state_sha256 fingerprint from the current DOM. Complete final submission manually in Chrome.',
    };
  }
  if (grantHash !== liveHash) {
    return {
      ok: false,
      blocked_by: 'approval_form_state_changed',
      error: 'Refusing final Submit click: verified form state changed after approval was granted. Re-inspect the form and obtain fresh human approval.',
    };
  }

  // Atomically mark approval consumed BEFORE dispatching the click so reuse or duplicate retry is impossible.
  const consumedGrant = {
    ...grant,
    consumed: true,
    consumed_at: new Date(nowMs).toISOString(),
    outcome: 'click_dispatched',
  };
  const nextGrants = [...store.grants];
  nextGrants[idx] = consumedGrant;
  writeSubmitApprovalsStore(root, nextGrants, { home });
  return {
    ok: true,
    grant: consumedGrant,
  };
}

export function recordSubmitApprovalOutcome(root, approvalId, { outcome, doNotRetry = false, receiptPath = null } = {}, { home = os.homedir() } = {}) {
  if (!root || !approvalId) return false;
  try {
    const store = readSubmitApprovalsStore(root, { home });
    const idx = store.grants.findIndex(g => isObj(g) && g.approval_id === approvalId);
    if (idx < 0) return false;
    const nextGrants = [...store.grants];
    nextGrants[idx] = {
      ...nextGrants[idx],
      outcome: outcome || nextGrants[idx].outcome,
      do_not_retry: Boolean(doNotRetry || nextGrants[idx].do_not_retry),
      ...(receiptPath ? { receipt_path: receiptPath } : {}),
    };
    writeSubmitApprovalsStore(root, nextGrants, { home });
    return true;
  } catch {
    return false;
  }
}

export function evaluateCdpSubmitGuard(root, {
  targetInfo,
  liveSnapshot = null,
  selector,
  approvalToken = null,
  confirmSubmit = false,
  jobId = null,
  company = null,
  pdfPath = null,
  pdfSha256 = null,
  payloadSha256 = null,
  home = os.homedir(),
  sourceRoot = null,
  nowMs = Date.now(),
} = {}) {
  const resolvedRoot = root ? path.resolve(root) : null;
  if (!resolvedRoot) {
    return {
      ok: false,
      blocked_by: 'missing_workspace_root',
      error: 'Refusing final Submit click: workspace root is required to enforce guardrails and human approval.',
      gate: null,
    };
  }

  const url = String(targetInfo?.url_before || '');
  const platform = inferPlatformFromUrl(url);
  const nowIso = new Date(nowMs).toISOString();

  // SEC-P0-06: Peek approval grant metadata (non-consuming) so employer blacklist, job_id dedup,
  // and 60-day cross-channel company::title dedup are enforced inside evaluatePreSubmitGate BEFORE token consumption.
  const peekedGrant = peekSubmitApprovalGrant(resolvedRoot, approvalToken, { home });

  // 1. ALWAYS enforce workspace guardrails & pre-submit gate — NEVER skip when files are missing/invalid (fail closed).
  const guardrailsPath = path.join(resolvedRoot, 'config', 'guardrails.yaml');
  if (!fs.existsSync(guardrailsPath)) {
    return {
      ok: false,
      blocked_by: 'missing_guardrails_config',
      error: `Refusing final Submit click on "${targetInfo?.text || selector}": workspace config/guardrails.yaml is missing. Failing closed (dry_run defaults to true until explicitly configured).`,
      gate: { dry_run: true, platform },
    };
  }
  let guardrailsRaw = '';
  try {
    refuseSymlink(guardrailsPath, resolvedRoot, home);
    guardrailsRaw = fs.readFileSync(guardrailsPath, 'utf8');
  } catch (err) {
    return {
      ok: false,
      blocked_by: 'invalid_guardrails_config',
      error: `Refusing final Submit click: unable to read config/guardrails.yaml (${err instanceof Error ? err.message : String(err)}).`,
      gate: { dry_run: true, platform },
    };
  }
  if (!/^[ \t]*dry_run:[ \t]*(true|false)\b/m.test(guardrailsRaw)) {
    return {
      ok: false,
      blocked_by: 'invalid_guardrails_config',
      error: 'Refusing final Submit click: config/guardrails.yaml is missing a valid boolean `dry_run: true|false` setting. Failing closed.',
      gate: { dry_run: true, platform },
    };
  }

  let gate;
  try {
    gate = evaluatePreSubmitGate(
      resolvedRoot,
      {
        platform,
        url,
        company: peekedGrant?.company || null,
        job_id: peekedGrant?.job_id || null,
        title: peekedGrant?.job_title || null,
      },
      { home, sourceRoot, nowIso },
    );
  } catch (err) {
    return {
      ok: false,
      blocked_by: 'pre_submit_gate_error',
      error: `Refusing final Submit click: pre-submit safety gate failed closed (${err instanceof Error ? err.message : String(err)}).`,
      gate: { dry_run: true, platform },
    };
  }

  const gateSummary = {
    dry_run: Boolean(gate.checks?.daily_cap?.dry_run),
    today_counted: gate.checks?.daily_cap?.today_counted ?? 0,
    effective_cap: gate.checks?.daily_cap?.effective_cap ?? null,
    platform,
  };
  if (gate.checks?.daily_cap?.dry_run === true) {
    return {
      ok: false,
      blocked_by: 'dry_run',
      error: `Refusing final Submit click on "${targetInfo?.text || selector}" while dry_run: true in config/guardrails.yaml.`,
      gate: gateSummary,
    };
  }
  if (!gate.allowed && Array.isArray(gate.violations) && gate.violations.length > 0) {
    return {
      ok: false,
      blocked_by: gate.violations[0].code || 'pre_submit_gate',
      error: gate.violations[0].message,
      gate: gateSummary,
    };
  }

  // 2. Autopilot is OUT OF SCOPE and never permitted.
  //    A CLI flag alone (--confirm-submit) is NOT proof of human approval.
  //    Require a valid, unused, unexpired, live-form-bound one-time human approval token,
  //    AND require complete required fields on the live form before consuming approval.
  if (!approvalToken) {
    const tokenPrecheck = verifyAndConsumeSubmitApproval(resolvedRoot, {
      approvalToken: null,
      url,
      selector,
      targetText: targetInfo?.text || '',
      formStateSha256: null,
    }, { home, nowMs });
    const flagNote = confirmSubmit
      ? ' Passing --confirm-submit alone is rejected; explicit per-application human approval is required.'
      : '';
    return {
      ok: false,
      blocked_by: tokenPrecheck.blocked_by,
      error: `${tokenPrecheck.error}${flagNote}`,
      gate: gateSummary,
    };
  }
  if (Array.isArray(targetInfo?.missing_required_fields) && targetInfo.missing_required_fields.length > 0) {
    const names = targetInfo.missing_required_fields.map(f => f.label || f.key).filter(Boolean).join(', ');
    return {
      ok: false,
      blocked_by: 'incomplete_required_fields',
      error: `Refusing final Submit click: required field(s) remain incomplete (${names}).`,
      gate: gateSummary,
    };
  }
  const inspectFormHash = computeFormStateSha256(targetInfo?.form_state_fingerprint || '');
  const snapshotFormHash = liveSnapshot
    ? computeSnapshotFormFingerprints(liveSnapshot).form_state_sha256
    : null;
  const formStateSha256 = snapshotFormHash && (payloadSha256 || peekedGrant?.payload_sha256)
    ? snapshotFormHash
    : inspectFormHash;
  const tokenCheck = verifyAndConsumeSubmitApproval(resolvedRoot, {
    approvalToken,
    url,
    selector,
    targetText: targetInfo?.text || '',
    formStateSha256,
    jobId,
    company,
    pdfPath,
    pdfSha256,
    payloadSha256,
  }, { home, nowMs });

  if (!tokenCheck.ok) {
    const flagNote = confirmSubmit && !approvalToken
      ? ' Passing --confirm-submit alone is rejected; explicit per-application human approval is required.'
      : '';
    return {
      ok: false,
      blocked_by: tokenCheck.blocked_by,
      error: `${tokenCheck.error}${flagNote}`,
      gate: gateSummary,
    };
  }

  return {
    ok: true,
    authorization: 'human_approval_token',
    approval: tokenCheck.grant,
    gate: gateSummary,
  };
}

function writeSubmissionClickReceipt(root, payload, { home = os.homedir() } = {}) {
  if (!root) return null;
  try {
    const resolvedRoot = path.resolve(root);
    const subDir = path.join(resolvedRoot, 'logs', 'submissions');
    fs.mkdirSync(subDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safePlat = String(payload.platform || 'web').replace(/[^a-z0-9_-]/gi, '');
    const relPath = path.join('logs', 'submissions', `${stamp}-${safePlat}.json`).replace(/\\/g, '/');
    const absPath = path.join(resolvedRoot, relPath);
    writeAtomic(absPath, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, boundary: resolvedRoot, home });
    return relPath;
  } catch {
    return null;
  }
}

export function parseFillManyInput(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error('`veycraft cdp fill-many` requires a non-empty JSON array or selector->value object (argument or --stdin).');
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Invalid JSON for \`cdp fill-many\`: ${err instanceof Error ? err.message : String(err)}`);
  }
  const entries = [];
  if (Array.isArray(parsed)) {
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!isObj(item) || typeof item.selector !== 'string' || !item.selector.trim()) {
        throw new Error(`fill-many item at index ${i} must be an object with a non-empty "selector" string.`);
      }
      entries.push({
        selector: item.selector.trim(),
        value: item.value === undefined || item.value === null ? '' : String(item.value),
        combobox: Boolean(item.combobox),
      });
    }
  } else if (isObj(parsed)) {
    for (const [sel, val] of Object.entries(parsed)) {
      if (!sel.trim()) continue;
      if (isObj(val) && Object.prototype.hasOwnProperty.call(val, 'value')) {
        entries.push({
          selector: sel.trim(),
          value: val.value === undefined || val.value === null ? '' : String(val.value),
          combobox: Boolean(val.combobox),
        });
      } else {
        entries.push({
          selector: sel.trim(),
          value: val === undefined || val === null ? '' : String(val),
          combobox: false,
        });
      }
    }
  } else {
    throw new Error('`cdp fill-many` JSON must be an array of { selector, value, combobox? } or an object mapping { selector: value }.');
  }
  if (entries.length === 0) {
    throw new Error('`cdp fill-many` received 0 fields to fill.');
  }
  if (entries.length > 60) {
    throw new Error(`\`cdp fill-many\` supports at most 60 fields per call (received ${entries.length}).`);
  }
  return entries;
}

async function readAllStdinText(stdinStream = process.stdin) {
  if (!stdinStream) return '';
  const chunks = [];
  for await (const chunk of stdinStream) {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
  }
  return chunks.join('');
}

function buildWaitConditionExpression({ selector = null, text = null, urlSubstr = null } = {}) {
  return `(() => {
    const sel = ${JSON.stringify(selector || null)};
    const wantText = ${JSON.stringify(text || null)};
    const wantUrl = ${JSON.stringify(urlSubstr || null)};
    const curUrl = String(window.location.href || '');
    const title = String(document.title || '').trim();

    const isVis = (el) => {
      if (!el || el.nodeType !== 1 || el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      const win = el.ownerDocument?.defaultView || window;
      const cs = win.getComputedStyle(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 || r.height > 0 || el.getClientRects().length > 0;
    };

    const findDeep = (root, s) => {
      try {
        const d = root.querySelector(s);
        if (d && isVis(d)) return d;
      } catch {
        return { __badSelector: true };
      }
      for (const n of Array.from(root.querySelectorAll('*'))) {
        if (n.shadowRoot) { const f = findDeep(n.shadowRoot, s); if (f) return f; }
        if (n.tagName === 'IFRAME') {
          try { if (n.contentDocument) { const f = findDeep(n.contentDocument, s); if (f) return f; } } catch {}
        }
      }
      return null;
    };

    if (sel) {
      const found = findDeep(document, sel);
      if (found && found.__badSelector) return { error: 'Invalid wait --selector: ' + sel };
      if (!found) return { matched: false, url: curUrl, title };
    }
    if (wantText) {
      const bodyTxt = String(document.body?.innerText || document.body?.textContent || '');
      if (!bodyTxt.toLowerCase().includes(wantText.toLowerCase())) {
        return { matched: false, url: curUrl, title };
      }
    }
    if (wantUrl) {
      if (!curUrl.toLowerCase().includes(wantUrl.toLowerCase())) {
        return { matched: false, url: curUrl, title };
      }
    }
    return { matched: true, url: curUrl, title };
  })()`;
}

export async function clickCdpSelector(client, selector, { timeoutMs = DEFAULT_TIMEOUT_MS, preInspected = null } = {}) {
  let targetActivated = false;
  const activateTarget = async () => {
    try {
      await client.send('Page.bringToFront', {}, { timeoutMs: Math.min(timeoutMs, 2000) });
      targetActivated = true;
    } catch { /* non-fatal on restricted targets */ }
  };

  await activateTarget();
  const info = isObj(preInspected) ? preInspected : await evalInPage(client, buildInspectTargetForClickExpression(selector), { timeoutMs });
  if (isObj(info) && info.clicked === true && info.ok === true) {
    return { ...info, target_activated: targetActivated };
  }
  if (!isObj(info) || !info.ok) {
    return {
      ok: false,
      target_activated: targetActivated,
      ...(info?.blocked_by ? { blocked_by: info.blocked_by } : {}),
      error: info?.error || `Element not found for selector: ${selector}`,
      ...(info?.cross_origin_frames ? { cross_origin_frames: info.cross_origin_frames } : {}),
    };
  }
  if (info.has_coords && Number.isFinite(info.x) && Number.isFinite(info.y)) {
    try {
      await dispatchTrustedMouseClick(client, info.x, info.y, { timeoutMs: Math.min(timeoutMs, 5000) });
      return {
        ok: true,
        clicked: true,
        trusted: true,
        target_activated: targetActivated,
        method: info.resolved_via_label ? 'cdp_mouse_label' : 'cdp_mouse',
        selector,
        tag: info.tag,
        text: info.text,
        x: info.x,
        y: info.y,
        url_before: info.url_before,
      };
    } catch {
      // Fall through to synthetic JS click fallback after bringing exact target to foreground
    }
  }
  await activateTarget();
  const fallback = await evalInPage(client, buildClickExpression(selector), { timeoutMs });
  if (isObj(fallback) && fallback.ok) {
    return { ...fallback, trusted: false, target_activated: targetActivated, method: 'js_click_fallback' };
  }
  return isObj(fallback) ? { ...fallback, target_activated: targetActivated } : { ok: false, target_activated: targetActivated, error: `Failed to click selector: ${selector}` };
}

function buildRadioGroupSelectExpression(selector, value) {
  return `(() => {
    const selector = ${JSON.stringify(String(selector))};
    const wanted = ${JSON.stringify(String(value ?? ''))}.trim().toLowerCase();
    const el = document.querySelector(selector);
    if (!el) return { found: false };
    const name = el.getAttribute('name');
    const group = name
      ? Array.from(document.querySelectorAll('input[type="radio"][name="' + String(name).replace(/"/g, '\\\\"') + '"]'))
      : [el];
    const labelText = (r) => {
      if (r.id) {
        const lbl = document.querySelector('label[for="' + String(r.id).replace(/"/g, '\\\\"') + '"]');
        if (lbl) return (lbl.innerText || lbl.textContent || '').trim();
      }
      const p = r.closest('label');
      return p ? (p.innerText || p.textContent || '').trim() : '';
    };
    const target = group.find(r => String(r.value || '').trim().toLowerCase() === wanted)
      || group.find(r => labelText(r).toLowerCase() === wanted)
      || group.find(r => labelText(r).toLowerCase().includes(wanted));
    if (!target) {
      return { found: true, matched: false, available: group.map(r => r.value || labelText(r)) };
    }
    if (!target.checked) target.click();
    target.checked = true;
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      found: true,
      matched: true,
      checked: Boolean(target.checked),
      value: String(target.value || ''),
      label: labelText(target),
    };
  })()`;
}

export async function fillCdpSelector(client, selector, value, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  platform = process.platform,
  combobox = false,
  optionWaitMs = 900,
  dynamicWaitMs = 1500,
  sleepImpl = sleep,
} = {}) {
  const strValue = String(value ?? '');
  let info = await evalInPage(client, buildInspectTargetForFillExpression(selector), { timeoutMs });
  // Bounded polling for delayed dynamic ATS controls that are temporarily absent
  if ((!isObj(info) || !info.ok) && /Element not found/i.test(String(info?.error || '')) && !info?.cross_origin_frames && dynamicWaitMs > 0) {
    const deadline = Date.now() + Math.min(dynamicWaitMs, timeoutMs);
    while (Date.now() < deadline) {
      await sleepImpl(150);
      info = await evalInPage(client, buildInspectTargetForFillExpression(selector), { timeoutMs: Math.min(timeoutMs, 3000) });
      if (isObj(info) && info.ok) break;
    }
  }
  if (isObj(info) && info.filled === true && info.ok === true) {
    return info;
  }
  if (!isObj(info) || !info.ok) {
    return {
      ok: false,
      ...(info?.blocked_by ? { blocked_by: info.blocked_by } : {}),
      error: info?.error || `Element not found for selector: ${selector}`,
      ...(info?.cross_origin_frames ? { cross_origin_frames: info.cross_origin_frames } : {}),
    };
  }

  // 1. <select>: match by option.value OR trimmed case-insensitive option.textContent via native setter + input/change
  if (info.tag === 'select') {
    const selRes = await evalInPage(client, buildFillExpression(selector, strValue), { timeoutMs });
    if (isObj(selRes) && selRes.ok) {
      return { ...selRes, method: 'select_native_setter' };
    }
    return isObj(selRes) ? selRes : { ok: false, blocked_by: 'unsupported_control', error: `Failed to select option for: ${selector}` };
  }

  // 2. Radio / checkbox: trusted CDP click on input or resolved <label>, or radio group option match
  if (info.type === 'checkbox' || info.type === 'radio') {
    const isBooleanLiteral = /^(?:true|false|1|0|yes|no|on|off|checked|unchecked)$/i.test(strValue.trim());
    if (info.type === 'radio' && !isBooleanLiteral && strValue.trim()) {
      const radioRes = await evalInPage(client, buildRadioGroupSelectExpression(selector, strValue), { timeoutMs });
      if (radioRes?.found && radioRes.matched && radioRes.checked) {
        return {
          ok: true,
          filled: true,
          trusted: false,
          method: 'radio_group_option',
          selector,
          tag: info.tag,
          type: info.type,
          read_back_value: radioRes.value || radioRes.label || strValue,
        };
      }
      if (radioRes?.found && !radioRes.matched) {
        return {
          ok: false,
          filled: false,
          blocked_by: 'unsupported_control',
          selector,
          error: `No matching radio option for "${strValue}" in group ${selector}.`,
          available_options: radioRes.available || [],
        };
      }
    }
    const wantChecked = /^(?:true|1|yes|on|checked)$/i.test(strValue.trim());
    if (Boolean(info.checked) !== wantChecked && info.has_coords && Number.isFinite(info.x) && Number.isFinite(info.y)) {
      try {
        await dispatchTrustedMouseClick(client, info.x, info.y, { timeoutMs: Math.min(timeoutMs, 5000) });
        const rb = await evalInPage(client, buildReadBackAndCommitFillExpression(selector, { dispatchChange: false }), { timeoutMs: 4000 });
        if (rb?.found && Boolean(rb.checked) === wantChecked) {
          return {
            ok: true,
            filled: true,
            trusted: true,
            method: info.resolved_via_label ? 'cdp_mouse_label' : 'cdp_mouse',
            selector,
            tag: info.tag,
            type: info.type,
            read_back_value: Boolean(rb.checked),
          };
        }
      } catch {
        // Fall through to JS fallback below
      }
    }
    const jsCheck = await evalInPage(client, buildFillExpression(selector, strValue), { timeoutMs });
    return isObj(jsCheck) ? jsCheck : { ok: false, blocked_by: 'unsupported_control', error: `Failed to set ${info.type}: ${selector}` };
  }

  // 2.5. Combobox / Typeahead (role="combobox", aria-autocomplete, React-Select, LinkedIn Location/Skills)
  // Exclude <textarea> and [contenteditable="true"] (e.g. X Bio & post composers with @mention aria-autocomplete)
  // unless --combobox was explicitly requested by the caller.
  const isCombobox = Boolean(combobox || (!info.is_contenteditable && info.tag !== 'textarea' && info.is_combobox));
  if (isCombobox && info.has_coords && Number.isFinite(info.x) && Number.isFinite(info.y)) {
    try {
      await dispatchTrustedMouseClick(client, info.x, info.y, { timeoutMs: Math.min(timeoutMs, 5000) });
      await evalInPage(client, buildPrepareClearAndSelectExpression(selector), { timeoutMs: 4000 }).catch(() => {});
      const selectAllMod = platform === 'darwin' ? 4 : 2;
      await client.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        modifiers: selectAllMod,
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
      }, { timeoutMs: 3000 }).catch(() => {});
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        modifiers: selectAllMod,
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
      }, { timeoutMs: 3000 }).catch(() => {});
      await client.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      }, { timeoutMs: 3000 }).catch(() => {});
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      }, { timeoutMs: 3000 }).catch(() => {});

      if (strValue.length > 0) {
        await client.send('Input.insertText', { text: strValue }, { timeoutMs: Math.min(timeoutMs, 8000) });
      }
      // Bounded polling for dynamic listbox option rendering
      let opt = null;
      const optDeadline = Date.now() + Math.max(150, Number(optionWaitMs) || 900);
      while (true) {
        opt = await evalInPage(client, buildFindComboboxOptionExpression(strValue), { timeoutMs: 4000 }).catch(() => null);
        if (opt?.found && Number.isFinite(opt.x) && Number.isFinite(opt.y)) break;
        if (Date.now() >= optDeadline) break;
        await sleepImpl(150);
      }
      // SEC-P0-02: Never blindly dispatch Enter inside a form when no visible selectable option is verified
      // (Enter triggers HTML implicit form submission). Only commit via clicking a verified visible option;
      // otherwise fail closed.
      if (!opt?.found || !Number.isFinite(opt.x) || !Number.isFinite(opt.y)) {
        return {
          ok: false,
          filled: false,
          trusted: true,
          combobox: true,
          blocked_by: 'combobox_option_not_verified',
          selector,
          tag: info.tag,
          type: 'combobox',
          error: `Refusing to send Enter in combobox "${selector}": no visible selectable listbox option matched "${strValue}". Failing closed to prevent implicit form submission.`,
        };
      }
      await dispatchTrustedMouseClick(client, opt.x, opt.y, { timeoutMs: Math.min(timeoutMs, 5000) });
      const selectionMethod = 'cdp_combobox_option';
      const selectedOptionText = opt.text || strValue;

      const rb = await evalInPage(client, buildReadBackAndCommitFillExpression(selector, { dispatchChange: false }), { timeoutMs: 4000 }).catch(() => null);
      const readBackVal = rb?.found ? String(rb.value || '') : (selectedOptionText || strValue);
      if (readBackVal.length > 0 || strValue.length === 0) {
        return {
          ok: true,
          filled: true,
          trusted: true,
          combobox: true,
          method: selectionMethod,
          selector,
          tag: info.tag,
          type: 'combobox',
          selected_option: selectedOptionText,
          read_back_value: readBackVal,
        };
      }
    } catch {
      return {
        ok: false,
        filled: false,
        combobox: true,
        blocked_by: 'combobox_selection_failed',
        selector,
        error: `Combobox selection failed for "${selector}"; failing closed without dispatching Enter.`,
      };
    }
  }

  // 3. Text / number / email / textarea / contenteditable: trusted CDP focus click + clear + Input.insertText
  if (info.has_coords && Number.isFinite(info.x) && Number.isFinite(info.y)) {
    try {
      await dispatchTrustedMouseClick(client, info.x, info.y, { timeoutMs: Math.min(timeoutMs, 5000) });
      await evalInPage(client, buildPrepareClearAndSelectExpression(selector), { timeoutMs: 4000 }).catch(() => {});
      const selectAllMod = platform === 'darwin' ? 4 : 2; // 4 = Meta (Cmd), 2 = Ctrl
      await client.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        modifiers: selectAllMod,
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
      }, { timeoutMs: 3000 }).catch(() => {});
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        modifiers: selectAllMod,
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
      }, { timeoutMs: 3000 }).catch(() => {});
      await client.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      }, { timeoutMs: 3000 }).catch(() => {});
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      }, { timeoutMs: 3000 }).catch(() => {});

      if (strValue.length > 0) {
        await client.send('Input.insertText', { text: strValue }, { timeoutMs: Math.min(timeoutMs, 8000) });
      }
      const rb = await evalInPage(client, buildReadBackAndCommitFillExpression(selector, { dispatchChange: true }), { timeoutMs: 4000 });
      const expectedReadBack = info.type === 'password' ? '[REDACTED]' : strValue;
      if (rb?.found && rb.value === expectedReadBack) {
        return {
          ok: true,
          filled: true,
          trusted: true,
          method: 'cdp_insert_text',
          selector,
          tag: info.tag,
          type: info.type,
          read_back_value: rb.value,
        };
      }
    } catch {
      // Fall through to native-setter fallback below
    }
  }

  const fallback = await evalInPage(client, buildFillExpression(selector, strValue), { timeoutMs });
  if (isObj(fallback) && fallback.ok) {
    return { ...fallback, trusted: false, method: 'native_setter_fallback' };
  }
  return isObj(fallback) ? fallback : { ok: false, error: `Failed to fill selector: ${selector}` };
}

export function parseCdpArgs(argv = [], { defaultJson = false } = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const parsed = {
    subcommand: null,
    positionals: [],
    port: DEFAULT_CDP_PORT,
    portExplicit: false,
    maxChars: DEFAULT_MAX_CHARS,
    targetId: null,
    urlMatch: null,
    trigger: null,
    combobox: false,
    fieldsOnly: false,
    useStdin: false,
    confirmSubmit: false,
    approvalToken: null,
    jobId: null,
    company: null,
    jobTitle: null,
    cvFile: null,
    expectedSha256: null,
    requirePdf: false,
    attemptId: null,
    targetText: null,
    formHash: null,
    ttlSeconds: 600,
    resetBrowser: false,
    launch: false,
    waitSelector: null,
    waitText: null,
    waitUrl: null,
    jitterMinMs: null,
    jitterMaxMs: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    timeoutExplicit: false,
    newTab: false,
    noLaunch: false,
    json: Boolean(defaultJson),
    help: false,
    error: null,
  };

  let passthrough = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (passthrough) {
      parsed.positionals.push(a);
      continue;
    }
    if (a === '--') {
      passthrough = true;
      continue;
    }
    if (a === '--help' || a === '-h') {
      parsed.help = true;
      continue;
    }
    if (a === '--json') {
      parsed.json = true;
      continue;
    }
    if (a === '--new-tab') {
      parsed.newTab = true;
      continue;
    }
    if (a === '--no-launch') {
      parsed.noLaunch = true;
      continue;
    }
    if (a === '--launch') {
      parsed.launch = true;
      continue;
    }
    if (a === '--combobox') {
      parsed.combobox = true;
      continue;
    }
    if (a === '--fields-only' || a === '--compact') {
      parsed.fieldsOnly = true;
      continue;
    }
    if (a === '--stdin' || a === '--value-stdin') {
      parsed.useStdin = true;
      continue;
    }
    if (a === '--confirm-submit') {
      parsed.confirmSubmit = true;
      continue;
    }
    if (a === '--reset-browser') {
      parsed.resetBrowser = true;
      continue;
    }
    if (a === '--approval-token') {
      const next = args[++i];
      if (!next || next.startsWith('-')) {
        parsed.error = '--approval-token requires a one-time human approval token.';
        return parsed;
      }
      parsed.approvalToken = next;
      continue;
    }
    if (a.startsWith('--approval-token=')) {
      const val = a.slice(17);
      if (!val) {
        parsed.error = '--approval-token= requires a one-time human approval token.';
        return parsed;
      }
      parsed.approvalToken = val;
      continue;
    }
    if (a === '--job-id') {
      const next = args[++i];
      if (!next || next.startsWith('-')) {
        parsed.error = '--job-id requires a non-empty job ID.';
        return parsed;
      }
      parsed.jobId = next;
      continue;
    }
    if (a.startsWith('--job-id=')) {
      const val = a.slice(9);
      if (!val) {
        parsed.error = '--job-id= requires a non-empty job ID.';
        return parsed;
      }
      parsed.jobId = val;
      continue;
    }
    if (a === '--company') {
      const next = args[++i];
      if (!next || next.startsWith('-')) {
        parsed.error = '--company requires a company name.';
        return parsed;
      }
      parsed.company = next;
      continue;
    }
    if (a.startsWith('--company=')) {
      const val = a.slice(10);
      if (!val) {
        parsed.error = '--company= requires a company name.';
        return parsed;
      }
      parsed.company = val;
      continue;
    }
    if (a === '--job-title') {
      const next = args[++i];
      if (!next || next.startsWith('-')) {
        parsed.error = '--job-title requires a job title.';
        return parsed;
      }
      parsed.jobTitle = next;
      continue;
    }
    if (a.startsWith('--job-title=')) {
      const val = a.slice(12);
      if (!val) {
        parsed.error = '--job-title= requires a job title.';
        return parsed;
      }
      parsed.jobTitle = val;
      continue;
    }
    if (a === '--cv-file') {
      const next = args[++i];
      if (!next || next.startsWith('-')) {
        parsed.error = '--cv-file requires a local CV file path or filename.';
        return parsed;
      }
      parsed.cvFile = next;
      continue;
    }
    if (a.startsWith('--cv-file=')) {
      const val = a.slice(10);
      if (!val) {
        parsed.error = '--cv-file= requires a local CV file path or filename.';
        return parsed;
      }
      parsed.cvFile = val;
      continue;
    }
    if (a === '--attempt-id') {
      const next = args[++i];
      if (!next || next.startsWith('-')) {
        parsed.error = '--attempt-id requires an attempt ID.';
        return parsed;
      }
      parsed.attemptId = next;
      continue;
    }
    if (a.startsWith('--attempt-id=')) {
      const val = a.slice(13);
      if (!val) {
        parsed.error = '--attempt-id= requires an attempt ID.';
        return parsed;
      }
      parsed.attemptId = val;
      continue;
    }
    if (a === '--target-text') {
      const next = args[++i];
      if (!next) {
        parsed.error = '--target-text requires button/target label text.';
        return parsed;
      }
      parsed.targetText = next;
      continue;
    }
    if (a.startsWith('--target-text=')) {
      const val = a.slice(14);
      if (!val) {
        parsed.error = '--target-text= requires button/target label text.';
        return parsed;
      }
      parsed.targetText = val;
      continue;
    }
    if (a === '--form-hash') {
      const next = args[++i];
      if (!next || !/^[0-9a-f]{64}$/i.test(next)) {
        parsed.error = '--form-hash requires a 64-character SHA-256 hex digest.';
        return parsed;
      }
      parsed.formHash = next.toLowerCase();
      continue;
    }
    if (a.startsWith('--form-hash=')) {
      const val = a.slice(12);
      if (!val || !/^[0-9a-f]{64}$/i.test(val)) {
        parsed.error = '--form-hash= requires a 64-character SHA-256 hex digest.';
        return parsed;
      }
      parsed.formHash = val.toLowerCase();
      continue;
    }
    if (a === '--ttl-seconds') {
      const next = args[++i];
      const n = next !== undefined && /^\d+$/.test(next) ? Number(next) : NaN;
      if (!Number.isInteger(n) || n < 60 || n > 900) {
        parsed.error = '--ttl-seconds requires an integer between 60 and 900 seconds.';
        return parsed;
      }
      parsed.ttlSeconds = n;
      continue;
    }
    if (a.startsWith('--ttl-seconds=')) {
      const raw = a.slice(14);
      const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(n) || n < 60 || n > 900) {
        parsed.error = '--ttl-seconds= requires an integer between 60 and 900 seconds.';
        return parsed;
      }
      parsed.ttlSeconds = n;
      continue;
    }
    if (a === '--selector') {
      const next = args[++i];
      if (!next) {
        parsed.error = '--selector requires a CSS selector.';
        return parsed;
      }
      parsed.waitSelector = next;
      continue;
    }
    if (a.startsWith('--selector=')) {
      const val = a.slice(11);
      if (!val) {
        parsed.error = '--selector= requires a CSS selector.';
        return parsed;
      }
      parsed.waitSelector = val;
      continue;
    }
    if (a === '--text') {
      const next = args[++i];
      if (!next) {
        parsed.error = '--text requires a text substring.';
        return parsed;
      }
      parsed.waitText = next;
      continue;
    }
    if (a.startsWith('--text=')) {
      const val = a.slice(7);
      if (!val) {
        parsed.error = '--text= requires a text substring.';
        return parsed;
      }
      parsed.waitText = val;
      continue;
    }
    if (a === '--url') {
      const next = args[++i];
      if (!next) {
        parsed.error = '--url requires a URL substring.';
        return parsed;
      }
      parsed.waitUrl = next;
      continue;
    }
    if (a.startsWith('--url=')) {
      const val = a.slice(6);
      if (!val) {
        parsed.error = '--url= requires a URL substring.';
        return parsed;
      }
      parsed.waitUrl = val;
      continue;
    }
    if (a === '--url-match') {
      const next = args[++i];
      if (!next || next.startsWith('-')) {
        parsed.error = '--url-match requires a URL substring.';
        return parsed;
      }
      parsed.urlMatch = next;
      continue;
    }
    if (a.startsWith('--url-match=')) {
      const val = a.slice(12);
      if (!val) {
        parsed.error = '--url-match= requires a URL substring.';
        return parsed;
      }
      parsed.urlMatch = val;
      continue;
    }
    if (a === '--jitter-min') {
      const next = args[++i];
      const n = next !== undefined && /^\d+$/.test(next) ? Number(next) : NaN;
      if (!Number.isInteger(n) || n < 0 || n > 120000) {
        parsed.error = '--jitter-min requires an integer between 0 and 120000 ms.';
        return parsed;
      }
      parsed.jitterMinMs = n;
      continue;
    }
    if (a.startsWith('--jitter-min=')) {
      const raw = a.slice(13);
      const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(n) || n < 0 || n > 120000) {
        parsed.error = '--jitter-min= requires an integer between 0 and 120000 ms.';
        return parsed;
      }
      parsed.jitterMinMs = n;
      continue;
    }
    if (a === '--jitter-max') {
      const next = args[++i];
      const n = next !== undefined && /^\d+$/.test(next) ? Number(next) : NaN;
      if (!Number.isInteger(n) || n < 0 || n > 120000) {
        parsed.error = '--jitter-max requires an integer between 0 and 120000 ms.';
        return parsed;
      }
      parsed.jitterMaxMs = n;
      continue;
    }
    if (a.startsWith('--jitter-max=')) {
      const raw = a.slice(13);
      const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(n) || n < 0 || n > 120000) {
        parsed.error = '--jitter-max= requires an integer between 0 and 120000 ms.';
        return parsed;
      }
      parsed.jitterMaxMs = n;
      continue;
    }
    if (a === '--port') {
      const next = args[++i];
      try {
        parsed.port = validateCdpPort(next);
        parsed.portExplicit = true;
      } catch (err) {
        parsed.error = err.message;
        return parsed;
      }
      continue;
    }
    if (a.startsWith('--port=')) {
      try {
        parsed.port = validateCdpPort(a.slice(7));
        parsed.portExplicit = true;
      } catch (err) {
        parsed.error = err.message;
        return parsed;
      }
      continue;
    }
    if (a === '--max-chars') {
      const next = args[++i];
      const n = next !== undefined && /^\d+$/.test(next) ? Number(next) : NaN;
      if (!Number.isInteger(n) || n < 500 || n > 100000) {
        parsed.error = '--max-chars requires an integer between 500 and 100000.';
        return parsed;
      }
      parsed.maxChars = n;
      continue;
    }
    if (a.startsWith('--max-chars=')) {
      const raw = a.slice(12);
      const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(n) || n < 500 || n > 100000) {
        parsed.error = '--max-chars= requires an integer between 500 and 100000.';
        return parsed;
      }
      parsed.maxChars = n;
      continue;
    }
    if (a === '--target' || a === '--target-id') {
      const next = args[++i];
      if (!next || next.startsWith('-')) {
        parsed.error = `${a} requires a CDP target ID.`;
        return parsed;
      }
      parsed.targetId = next.trim();
      continue;
    }
    if (a.startsWith('--target=')) {
      const val = a.slice(9).trim();
      if (!val) {
        parsed.error = '--target= requires a CDP target ID.';
        return parsed;
      }
      parsed.targetId = val;
      continue;
    }
    if (a.startsWith('--target-id=')) {
      const val = a.slice(12).trim();
      if (!val) {
        parsed.error = '--target-id= requires a CDP target ID.';
        return parsed;
      }
      parsed.targetId = val;
      continue;
    }
    if (a === '--require-pdf') {
      parsed.requirePdf = true;
      continue;
    }
    if (a === '--expected-sha256') {
      const next = args[++i];
      if (!next || !/^[0-9a-f]{64}$/i.test(next)) {
        parsed.error = '--expected-sha256 requires a 64-character SHA-256 hex digest.';
        return parsed;
      }
      parsed.expectedSha256 = next.toLowerCase();
      continue;
    }
    if (a.startsWith('--expected-sha256=')) {
      const val = a.slice(18);
      if (!val || !/^[0-9a-f]{64}$/i.test(val)) {
        parsed.error = '--expected-sha256= requires a 64-character SHA-256 hex digest.';
        return parsed;
      }
      parsed.expectedSha256 = val.toLowerCase();
      continue;
    }
    if (a === '--trigger') {
      const next = args[++i];
      if (!next || next.startsWith('-')) {
        parsed.error = '--trigger requires a CSS selector for the upload trigger button.';
        return parsed;
      }
      parsed.trigger = next;
      continue;
    }
    if (a.startsWith('--trigger=')) {
      const val = a.slice(10);
      if (!val) {
        parsed.error = '--trigger= requires a CSS selector for the upload trigger button.';
        return parsed;
      }
      parsed.trigger = val;
      continue;
    }
    if (a === '--timeout') {
      const next = args[++i];
      const n = next !== undefined && /^\d+$/.test(next) ? Number(next) : NaN;
      if (!Number.isInteger(n) || n < 500 || n > 120000) {
        parsed.error = '--timeout requires an integer between 500 and 120000 ms.';
        return parsed;
      }
      parsed.timeoutMs = n;
      parsed.timeoutExplicit = true;
      continue;
    }
    if (a.startsWith('--timeout=')) {
      const raw = a.slice(10);
      const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(n) || n < 500 || n > 120000) {
        parsed.error = '--timeout= requires an integer between 500 and 120000 ms.';
        return parsed;
      }
      parsed.timeoutMs = n;
      parsed.timeoutExplicit = true;
      continue;
    }

    // Allow negative numbers or JS expressions starting with '-' as values for eval or fill value
    const allowDashValue =
      (parsed.subcommand === 'eval' && parsed.positionals.length === 0)
      || (parsed.subcommand === 'fill' && parsed.positionals.length === 1);
    if (a.startsWith('-') && !allowDashValue) {
      parsed.error = `Unknown option for \`veycraft cdp\`: ${a}. Run \`veycraft cdp --help\` for usage.`;
      return parsed;
    }

    if (!parsed.subcommand) {
      parsed.subcommand = a.toLowerCase();
    } else {
      parsed.positionals.push(a);
    }
  }

  if (parsed.help || !parsed.subcommand) {
    parsed.subcommand = 'help';
    return parsed;
  }

  if (!CDP_SUBCOMMANDS.includes(parsed.subcommand)) {
    parsed.error = `Unknown cdp subcommand "${parsed.subcommand}". Supported: ${CDP_SUBCOMMANDS.filter(s => s !== 'help').join(', ')}.`;
    return parsed;
  }

  if (parsed.subcommand === 'open' && !parsed.positionals[0]) {
    parsed.error = 'Usage: veycraft cdp open <url> [--port <n>] [--new-tab] [--target <id>] [--json]';
  } else if (parsed.subcommand === 'eval' && !parsed.positionals[0]) {
    parsed.error = 'Usage: veycraft cdp eval <js> [--port <n>] [--target <id>] [--json]';
  } else if (parsed.subcommand === 'click' && !parsed.positionals[0]) {
    parsed.error = 'Usage: veycraft cdp click <selector> [--approval-token <token>] [--port <n>] [--target <id>] [--json]';
  } else if (parsed.subcommand === 'approve-submit' && (!parsed.jobId || !parsed.company || !parsed.waitUrl || !parsed.waitSelector)) {
    parsed.error = 'Usage: veycraft cdp approve-submit --job-id <id> --company "<company>" --url "<url>" --selector "<css>" [--job-title "<title>"] [--cv-file "<path>"] [--target-text "<text>"] [--attempt-id <id>] [--form-hash <sha256>] [--ttl-seconds <60..900>] [--port <n>] [--target <id>] [--json]';
  } else if (parsed.subcommand === 'fill' && (parsed.useStdin ? parsed.positionals.length < 1 : parsed.positionals.length < 2)) {
    parsed.error = 'Usage: veycraft cdp fill <selector> <value> (or --value-stdin) [--port <n>] [--target <id>] [--json]';
  } else if (parsed.subcommand === 'fill-many' && !parsed.useStdin && !parsed.positionals[0]) {
    parsed.error = 'Usage: veycraft cdp fill-many \'<json>\' (or --stdin) [--port <n>] [--target <id>] [--json]';
  } else if (parsed.subcommand === 'wait' && !parsed.waitSelector && !parsed.waitText && !parsed.waitUrl) {
    parsed.error = 'Usage: veycraft cdp wait (--selector <css> | --text <str> | --url <str>) [--timeout <ms>] [--json]';
  } else if (parsed.subcommand === 'upload' && (parsed.trigger ? parsed.positionals.length < 1 : parsed.positionals.length < 2)) {
    parsed.error = 'Usage: veycraft cdp upload <selector> <filePath> [--trigger <buttonSelector>] [--port <n>] [--target <id>] [--json]';
  }

  if (parsed.jitterMinMs !== null && parsed.jitterMaxMs !== null && parsed.jitterMinMs > parsed.jitterMaxMs) {
    parsed.error = '--jitter-min cannot exceed --jitter-max.';
    return parsed;
  }

  return parsed;
}

export function getCdpHelpLines() {
  return [
    'Veycraft Native Chrome DevTools Protocol (CDP) CLI (Zero-Dependency · 127.0.0.1 only):',
    '  veycraft cdp status [--port 9222] [--launch] [--json]                   Inspect CDP connection, open tabs & profile state (never launches Chrome unless --launch)',
    '  veycraft cdp login [url] [--port 9222] [--new-tab] [--reset-browser] [--json] Open login in a new tab of running Chrome (or launch Chrome); --reset-browser explicitly restarts Chrome',
    '  veycraft cdp close [--port 9222] [--json]                               Cleanly shut down active CDP Chrome (Browser.close) & unlock workspace/.chrome-profile',
    '  veycraft cdp migrate-profile [--json]                                   Safely copy legacy browser-profile/ -> workspace/.chrome-profile/ when Chrome is closed (preserves original)',
    '  veycraft cdp open <url> [--port 9222] [--new-tab] [--target <id>] [--url-match <s>] [--jitter-min <ms> --jitter-max <ms>] [--json]',
    '  veycraft cdp snapshot [--fields-only] [--max-chars 12000] [--port 9222] [--target <id>] [--url-match <s>] [--json] Extract visible text, fields, buttons & iframes',
    '  veycraft cdp eval <expr> [--port 9222] [--target <id>] [--url-match <s>] [--json] Read-only side-effect-free expression inspection on active tab',
    '  veycraft cdp approve-submit --job-id <id> --company "<co>" --url "<url>" --selector "<css>" [--target-text "<txt>"] [--json] Interactive human TTY one-time approval for one final Submit click',
    '  veycraft cdp click <selector> [--approval-token <token>] [--port 9222] [--target <id>] [--url-match <s>] [--jitter-min <ms> --jitter-max <ms>] [--json]',
    '  veycraft cdp fill <selector> <value|--value-stdin> [--combobox] [--port 9222] [--target <id>] [--url-match <s>] [--json]',
    '  veycraft cdp fill-many [<json>|--stdin] [--port 9222] [--target <id>] [--url-match <s>] [--json] Single-session trusted multi-field fill + consolidated read-back',
    '  veycraft cdp wait (--selector <css>|--text <s>|--url <s>) [--timeout 10000] [--port 9222] [--target <id>] [--json] Zero-token DOM/URL condition wait',
    '  veycraft cdp upload <selector> <filePath> [--trigger <btnSel>] [--port 9222] [--target <id>] [--url-match <s>] [--json] Attach local file via DOM.setFileInputFiles or File Chooser Interception',
    '',
    'Profile persistence: workspace/.chrome-profile/ (canonical, gitignored & excluded from npm pack).',
    'Final Submit policy: Every final submission requires explicit one-time human approval (interactive `cdp approve-submit` or manual browser click).',
    'Requirements: Node.js >= 22 (built-in WebSocket) and local Chrome, Chromium, or Microsoft Edge.',
  ];
}

export async function reconnectCdpTarget({
  root,
  port = DEFAULT_CDP_PORT,
  portExplicit = false,
  targetId = null,
  urlMatch = null,
  strictTarget = Boolean(targetId || urlMatch),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = 3,
  retryDelayMs = 150,
  reconnecting = true,
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  httpRequestImpl = httpRequestLocalCdp,
  WebSocketImpl = globalThis.WebSocket,
  detectBrowserImpl = detectHeadlessBrowser,
  spawnImpl = spawn,
  isPortAvailableImpl = isLocalPortAvailable,
  sleepImpl = sleep,
} = {}) {
  const validPort = validateCdpPort(port);
  const profileDir = resolveChromeProfileDir(root, { home });
  const attempts = Math.max(1, Number(maxRetries) || 3);
  let lastErr = null;
  let currentTarget = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const targets = await fetchCdpJson(validPort, '/json/list', {
        timeoutMs: Math.min(timeoutMs, 4000),
        httpRequestImpl,
      });
      const selected = selectCdpTarget(targets, {
        targetId: targetId || currentTarget?.id || null,
        urlMatch: targetId ? null : urlMatch,
        strictUrlMatch: Boolean(!targetId && urlMatch),
        port: validPort,
      });
      if (!selected) {
        const refLabel = targetId ? `--target "${targetId}"` : (urlMatch ? `--url-match "${urlMatch}"` : 'active page');
        const notFoundErr = makeCdpError(
          attempt > 1 && currentTarget ? 'target_closed' : 'target_not_found',
          `No CDP page target found matching ${refLabel} on ${CDP_HOST}:${validPort}.`,
          { targetId: targetId || currentTarget?.id || null, urlMatch, port: validPort },
        );
        lastErr = notFoundErr;
        if (attempt < attempts && retryDelayMs > 0) {
          await sleepImpl(retryDelayMs);
          continue;
        }
        throw notFoundErr;
      }
      if (typeof selected.webSocketDebuggerUrl !== 'string' || !selected.webSocketDebuggerUrl.trim()) {
        throw makeCdpError('cdp_connection_failed', `CDP target on ${CDP_HOST}:${validPort} did not return a valid webSocketDebuggerUrl.`);
      }
      currentTarget = selected;
      const client = new CdpClient(selected.webSocketDebuggerUrl, {
        port: validPort,
        WebSocketImpl,
        defaultTimeoutMs: timeoutMs,
      });
      await client.connect();
      writeRecordedCdpSession(profileDir, {
        targetId: selected.id || null,
        port: validPort,
        url: selected.url || null,
      });
      return {
        chrome: {
          connected: true,
          launched: false,
          host: CDP_HOST,
          port: validPort,
          profile_dir: profileDir,
        },
        target: selected,
        client,
        reconnected: reconnecting,
        attempts: attempt,
      };
    } catch (err) {
      lastErr = err;
      const code = classifyCdpError(err);
      const retryable = code === 'target_not_found' || code === 'target_closed' || code === 'cdp_connection_failed' || code === 'cdp_timeout';
      if (attempt < attempts && retryable) {
        if (retryDelayMs > 0) await sleepImpl(retryDelayMs);
        continue;
      }
      if (reconnecting && code !== 'target_not_found' && code !== 'target_closed') {
        throw makeCdpError(
          'session_reconnect_failed',
          `Failed to reconnect to CDP target "${targetId || urlMatch || 'active'}" after ${attempt} attempt(s): ${err instanceof Error ? err.message : String(err)}`,
          { targetId: targetId || null, urlMatch, port: validPort, causeCode: code },
        );
      }
      throw err;
    }
  }
  throw lastErr || makeCdpError(
    strictTarget ? 'target_not_found' : 'session_reconnect_failed',
    `Unable to reconnect CDP target on ${CDP_HOST}:${validPort}.`,
  );
}

async function connectToActiveTarget({
  root,
  port,
  portExplicit = false,
  initialUrl = 'about:blank',
  targetId = null,
  urlMatch = null,
  newTab = false,
  noLaunch = false,
  allowSessionLookup = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  launchTimeoutMs = 15000,
  maxRetries = 3,
  retryDelayMs = 150,
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  httpRequestImpl = httpRequestLocalCdp,
  WebSocketImpl = globalThis.WebSocket,
  detectBrowserImpl = detectHeadlessBrowser,
  spawnImpl = spawn,
  isPortAvailableImpl = isLocalPortAvailable,
  sleepImpl = sleep,
}) {
  const strictTarget = Boolean((targetId || urlMatch) && !newTab);
  const effectiveLaunch = Boolean(!noLaunch && !strictTarget);
  let chrome;
  try {
    chrome = await ensureCdpChrome({
      root,
      port,
      portExplicit,
      initialUrl,
      home,
      env,
      platform,
      launch: effectiveLaunch,
      launchTimeoutMs,
      httpRequestImpl,
      detectBrowserImpl,
      spawnImpl,
      isPortAvailableImpl,
    });
  } catch (err) {
    if (err && typeof err.cdpErrorCode === 'string') throw err;
    const msg = err instanceof Error ? err.message : String(err);
    const wrapped = makeCdpError(classifyCdpError(err, 'cdp_connection_failed'), msg, {
      fallbackCommand: err?.fallbackCommand,
      port: err?.port,
      profileDir: err?.profileDir,
    });
    throw wrapped;
  }
  const activePort = chrome.port;
  const profileDir = chrome.profile_dir || resolveChromeProfileDir(root, { home });

  let target = null;
  if (newTab) {
    target = await createCdpBlankTab(activePort, { httpRequestImpl });
  } else if (strictTarget) {
    const conn = await reconnectCdpTarget({
      root,
      port: activePort,
      portExplicit: true,
      targetId,
      urlMatch,
      strictTarget: true,
      timeoutMs,
      maxRetries,
      retryDelayMs,
      reconnecting: false,
      home,
      env,
      platform,
      httpRequestImpl,
      WebSocketImpl,
      detectBrowserImpl,
      spawnImpl,
      isPortAvailableImpl,
      sleepImpl,
    });
    conn.chrome = chrome;
    return conn;
  } else {
    const targets = await fetchCdpJson(activePort, '/json/list', { timeoutMs: 4000, httpRequestImpl });
    const recorded = allowSessionLookup ? readRecordedCdpSession(profileDir) : null;
    if (recorded?.targetId) {
      target = selectCdpTarget(targets, { targetId: recorded.targetId, port: activePort });
      if (!target) {
        throw makeCdpError(
          'target_not_found',
          `Stale recorded CDP session target "${recorded.targetId}" no longer exists on ${CDP_HOST}:${activePort}. Refusing to switch to another tab; run \`veycraft cdp open <url>\` or specify \`--target-id\`.`,
          { targetId: recorded.targetId, port: activePort },
        );
      }
    }
    if (!target) {
      target = selectCdpTarget(targets, { targetId, urlMatch, port: activePort });
    }
    if (!target) {
      target = await createCdpBlankTab(activePort, { httpRequestImpl });
    }
  }

  if (!target || typeof target.webSocketDebuggerUrl !== 'string') {
    throw makeCdpError('cdp_connection_failed', `CDP target on ${CDP_HOST}:${activePort} did not return a valid webSocketDebuggerUrl.`);
  }

  const attempts = Math.max(1, Number(maxRetries) || 3);
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let activeTarget = target;
    if (attempt > 1 && activeTarget?.id) {
      const refreshedTargets = await fetchCdpJson(activePort, '/json/list', { timeoutMs: 3000, httpRequestImpl }).catch(() => null);
      const refreshed = selectCdpTarget(refreshedTargets, { targetId: activeTarget.id, port: activePort });
      if (refreshed) activeTarget = refreshed;
    }
    const client = new CdpClient(activeTarget.webSocketDebuggerUrl, {
      port: activePort,
      WebSocketImpl,
      defaultTimeoutMs: timeoutMs,
    });
    try {
      await client.connect();
      writeRecordedCdpSession(profileDir, {
        targetId: activeTarget.id || null,
        port: activePort,
        url: activeTarget.url || null,
      });
      return { chrome, target: activeTarget, client };
    } catch (err) {
      lastErr = err;
      const code = classifyCdpError(err);
      if (attempt < attempts && (code === 'cdp_connection_failed' || code === 'target_closed' || code === 'cdp_timeout')) {
        if (retryDelayMs > 0) await sleepImpl(retryDelayMs);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || makeCdpError('cdp_connection_failed', `Failed to connect to CDP target on ${CDP_HOST}:${activePort}.`);
}

export async function runCdpCli(root, argv = [], {
  defaultJson = false,
  home = os.homedir(),
  cwd = process.cwd(),
  source = root,
  env = process.env,
  platform = process.platform,
  nodeVersion = process.versions.node,
  WebSocketImpl = globalThis.WebSocket,
  fetchImpl = globalThis.fetch,
  httpRequestImpl = httpRequestLocalCdp,
  detectBrowserImpl = detectHeadlessBrowser,
  spawnImpl = spawn,
  isPortAvailableImpl = isLocalPortAvailable,
  stdinText = null,
  stdinStream = process.stdin,
  stdoutStream = process.stdout,
  interactivePromptImpl = null,
  allowLoopbackNav = false,
  lookupImpl = null,
  sleepImpl = sleep,
} = {}) {
  const parsed = parseCdpArgs(argv, { defaultJson });
  if (parsed.error) {
    return {
      exitCode: 1,
      json: parsed.json,
      data: { ok: false, error: parsed.error },
      lines: [parsed.error],
    };
  }

  if (parsed.subcommand === 'help') {
    const lines = getCdpHelpLines();
    return {
      exitCode: 0,
      json: parsed.json,
      data: { ok: true, subcommands: CDP_SUBCOMMANDS.filter(s => s !== 'help'), usage: lines },
      lines,
    };
  }

  const runtime = checkCdpRuntimeSupport({ nodeVersion, WebSocketImpl, fetchImpl });
  if (!runtime.ok) {
    return {
      exitCode: 1,
      json: parsed.json,
      data: { ok: false, error: runtime.error, node_version: runtime.node_version, required_node_major: MIN_CDP_NODE_MAJOR },
      lines: [runtime.error],
    };
  }

  const {
    port, portExplicit, targetId, urlMatch, trigger, combobox, fieldsOnly, useStdin, confirmSubmit,
    approvalToken, jobId, company, jobTitle, cvFile, attemptId, targetText, formHash, ttlSeconds, resetBrowser, launch,
    waitSelector, waitText, waitUrl, jitterMinMs, jitterMaxMs, timeoutMs, timeoutExplicit, maxChars, newTab, noLaunch,
    requirePdf, expectedSha256,
  } = parsed;
  const applyOptionalJitter = async () => {
    if (jitterMinMs === null && jitterMaxMs === null) return null;
    const min = jitterMinMs ?? jitterMaxMs ?? 0;
    const max = jitterMaxMs ?? jitterMinMs ?? min;
    return sleepHumanJitter(min, max);
  };
  const resolveStdinValue = async () => {
    const raw = typeof stdinText === 'string' ? stdinText : await readAllStdinText(stdinStream);
    return raw.replace(/\r?\n$/, '');
  };
  const enforceTargetCircuitBreaker = (targetUrl, extra = {}) => {
    const cbCheck = checkWorkspaceCircuitBreaker(root, targetUrl || '', { home });
    if (!cbCheck.ok) {
      return {
        exitCode: 1,
        json: parsed.json,
        data: {
          ok: false,
          blocked_by: 'circuit_breaker',
          platform: cbCheck.platform,
          cooldown_until: cbCheck.cooldown_until,
          ...extra,
          error: cbCheck.error,
        },
        lines: [cbCheck.error],
      };
    }
    return null;
  };
  const runTargetOperation = async (connectOpts, fn) => {
    let conn = await connectToActiveTarget({ ...connectOpts, sleepImpl });
    try {
      return await fn(conn);
    } catch (err) {
      const code = classifyCdpError(err);
      const lockedTargetId = conn?.target?.id || connectOpts.targetId || null;
      if ((code === 'target_closed' || code === 'cdp_connection_failed') && lockedTargetId) {
        await conn.client.close().catch(() => {});
        conn = await reconnectCdpTarget({
          ...connectOpts,
          port: conn?.chrome?.port || connectOpts.port,
          targetId: lockedTargetId,
          urlMatch: null,
          strictTarget: true,
          reconnecting: true,
          sleepImpl,
        });
        return await fn(conn);
      }
      throw err;
    } finally {
      await conn?.client?.close().catch(() => {});
    }
  };

  try {

  if (parsed.subcommand === 'approve-submit') {
    let safeJobUrl;
    try {
      safeJobUrl = validateNavigationUrl(waitUrl, { cdpPort: port, allowLoopback: allowLoopbackNav });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { exitCode: 1, json: parsed.json, data: { ok: false, blocked_by: 'invalid_url', error: msg }, lines: [msg] };
    }

    const hasTty = Boolean(stdinStream?.isTTY && stdoutStream?.isTTY);
    if (!hasTty && typeof interactivePromptImpl !== 'function') {
      const msg = 'Refusing `cdp approve-submit` in a non-interactive terminal. Explicit human approval requires an interactive terminal (TTY), or you may click the final Submit button manually in Chrome.';
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, blocked_by: 'non_interactive_terminal', error: msg },
        lines: [msg],
      };
    }

    // Section 4 + SEC-P0-03: Never rely solely on caller/AI-supplied CLI arguments.
    // Connect to the live CDP browser tab, inspect actual DOM state, verify destination URL,
    // job title, uploaded document/CV status, key application answers, and live form fingerprint.
    let liveConn;
    try {
      liveConn = await connectToActiveTarget({
        root,
        port,
        portExplicit,
        targetId,
        urlMatch,
        noLaunch: true,
        timeoutMs: Math.min(timeoutMs, 8000),
        home,
        env,
        platform,
        httpRequestImpl,
        WebSocketImpl,
        detectBrowserImpl,
        spawnImpl,
        isPortAvailableImpl,
      });
    } catch (err) {
      const msg = `Refusing programmatic approval: unable to inspect live browser state (${err instanceof Error ? err.message : String(err)}). Open the application in Chrome or submit manually.`;
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'live_browser_unavailable', error: msg },
        lines: [msg],
      };
    }

    let liveInspect;
    try {
      await liveConn.client.send('Runtime.enable');
      liveInspect = await evalInPage(liveConn.client, buildInspectTargetForClickExpression(waitSelector), { timeoutMs: Math.min(timeoutMs, 8000) });
    } finally {
      await liveConn.client.close();
    }

    if (!isObj(liveInspect) || !liveInspect.ok) {
      const msg = `Refusing programmatic approval: live submit target "${waitSelector}" could not be verified (${liveInspect?.error || 'not found'}). Submit manually in Chrome.`;
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'live_target_unverifiable', error: msg },
        lines: [msg],
      };
    }

    const expectedNormUrl = normalizeApprovalUrl(safeJobUrl);
    const liveUrl = String(liveInspect.url_before || liveConn.target?.url || '').trim();
    const liveNormUrl = normalizeApprovalUrl(liveUrl);
    if (!liveNormUrl || liveNormUrl !== expectedNormUrl) {
      const msg = `Refusing programmatic approval: live browser URL "${liveNormUrl || '(empty)'}" does not match requested destination URL "${expectedNormUrl}".`;
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'approval_live_url_mismatch', live_url: liveNormUrl, expected_url: expectedNormUrl, error: msg },
        lines: [msg],
      };
    }

    const liveFormHash = computeFormStateSha256(liveInspect.form_state_fingerprint || '');
    if (!liveFormHash) {
      const msg = 'Refusing programmatic approval: could not generate a reliable live form_state_sha256 fingerprint from the current browser DOM. Complete final submission manually in Chrome.';
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'unverifiable_form_state', error: msg },
        lines: [msg],
      };
    }
    if (formHash && formHash.toLowerCase() !== liveFormHash) {
      const msg = `Refusing programmatic approval: caller-supplied --form-hash (${formHash.slice(0, 12)}...) does not match live browser form fingerprint (${liveFormHash.slice(0, 12)}...).`;
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'approval_form_hash_mismatch', live_form_hash: liveFormHash, error: msg },
        lines: [msg],
      };
    }

    const liveTargetText = String(liveInspect.text || '').replace(/\s+/g, ' ').trim();
    if (targetText && liveTargetText && normalizeTargetLabel(targetText) !== normalizeTargetLabel(liveTargetText)) {
      const msg = `Refusing programmatic approval: caller-supplied --target-text "${targetText}" does not match live button text "${liveTargetText}".`;
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'approval_live_target_mismatch', error: msg },
        lines: [msg],
      };
    }

    const liveDetectedTitle = String(liveInspect.heading_text || liveInspect.page_title || liveConn.target?.title || '').replace(/\s+/g, ' ').trim();
    const verifiedJobTitle = String(jobTitle || liveDetectedTitle || '').replace(/\s+/g, ' ').trim();
    if (!verifiedJobTitle) {
      const msg = 'Refusing programmatic approval: job title could not be verified from the live page or --job-title. Complete final submission manually in Chrome.';
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'missing_verified_job_title', error: msg },
        lines: [msg],
      };
    }

    const uploadedFiles = Array.isArray(liveInspect.uploaded_files) ? liveInspect.uploaded_files : [];
    const attachedFilenames = uploadedFiles.flatMap(u => Array.isArray(u.files) ? u.files : []).filter(Boolean);
    const missingRequiredUpload = uploadedFiles.find(u => u.required && u.status !== 'attached');
    if (missingRequiredUpload) {
      const msg = `Refusing programmatic approval: required file upload field "${missingRequiredUpload.field}" has no document attached in the live browser.`;
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'missing_uploaded_document', uploaded_files: uploadedFiles, error: msg },
        lines: [msg],
      };
    }

    let verifiedCvPath = null;
    let verifiedCvFilename = attachedFilenames[0] || null;
    if (cvFile) {
      const cvBase = path.basename(cvFile.trim());
      verifiedCvPath = cvFile.trim();
      verifiedCvFilename = cvBase;
      if (uploadedFiles.length > 0 && attachedFilenames.length > 0 && !attachedFilenames.some(f => f.toLowerCase() === cvBase.toLowerCase())) {
        const msg = `Refusing programmatic approval: --cv-file "${cvBase}" does not match the file attached in the live browser (${attachedFilenames.join(', ')}).`;
        return {
          exitCode: 1,
          json: parsed.json,
          data: { ok: false, approved: false, blocked_by: 'cv_file_mismatch', attached_files: attachedFilenames, error: msg },
          lines: [msg],
        };
      }
      if (uploadedFiles.length > 0 && attachedFilenames.length === 0) {
        const msg = `Refusing programmatic approval: --cv-file "${cvBase}" was declared, but no file is attached in the live browser's file input.`;
        return {
          exitCode: 1,
          json: parsed.json,
          data: { ok: false, approved: false, blocked_by: 'missing_uploaded_document', uploaded_files: uploadedFiles, error: msg },
          lines: [msg],
        };
      }
    }

    const reviewAnswers = Array.isArray(liveInspect.review_answers) ? liveInspect.review_answers : [];
    const effectiveAnswers = reviewAnswers.length > 0
      ? reviewAnswers
      : String(liveInspect.form_state_fingerprint || '')
        .split('|')
        .map(part => {
          const eq = part.indexOf('=');
          if (eq < 0) return null;
          const k = part.slice(0, eq).trim() || 'field';
          const rest = part.slice(eq + 1);
          const col = rest.indexOf(':');
          const kind = col >= 0 ? rest.slice(0, col).trim() : 'text';
          const val = col >= 0 ? rest.slice(col + 1).trim() : rest.trim();
          return val ? { label: k, kind, value: val } : null;
        })
        .filter(Boolean);
    if (effectiveAnswers.length === 0) {
      const msg = 'Refusing programmatic approval: no verified application answers could be read from the live browser form. Complete final submission manually in Chrome.';
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'unverifiable_form_answers', error: msg },
        lines: [msg],
      };
    }

    const liveMissingRequired = Array.isArray(liveInspect.missing_required_fields) ? liveInspect.missing_required_fields : [];
    if (liveMissingRequired.length > 0) {
      const names = liveMissingRequired.map(f => f.label || f.key).filter(Boolean).join(', ');
      const msg = `Refusing programmatic approval: required field(s) remain incomplete in live browser (${names}).`;
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'incomplete_required_fields', missing_required_fields: liveMissingRequired, error: msg },
        lines: [msg],
      };
    }

    let appStateMatch = findApplicationStateByJobId(root, jobId, { home });
    const boundPdfPath = normalizePdfBindingPath(verifiedCvPath || verifiedCvFilename || appStateMatch?.state?.pdf_path || null, root);
    const boundPdfSha256 = resolvePdfFileSha256IfPresent(root, boundPdfPath, { home }) || appStateMatch?.state?.pdf_sha256 || null;
    const boundOrigin = extractApplicationOrigin(liveUrl || safeJobUrl);
    const { payload_sha256: livePayloadSha256 } = computeApplicationPayloadSha256({
      jobId,
      company,
      url: liveUrl || safeJobUrl,
      origin: boundOrigin,
      pdfPath: boundPdfPath,
      pdfSha256: boundPdfSha256,
      formStateSha256: liveFormHash,
      answers: effectiveAnswers,
    });

    if (appStateMatch && appStateMatch.state?.current_state !== 'ready_for_approval') {
      // Allow live DOM verification inside approve-submit to advance `fields_filling` -> `fields_verified` -> `ready_for_approval`
      // ONLY when PDF is already validated, upload is verified, and live DOM proves 0 missing required fields.
      const st = appStateMatch.state;
      const canVerifyFromLiveDom =
        st.current_state === 'fields_filling' &&
        st.pdf_validated === true &&
        Boolean(st.pdf_sha256 || boundPdfSha256) &&
        (st.upload_verified === true || uploadedFiles.length === 0) &&
        liveMissingRequired.length === 0 &&
        !missingRequiredUpload;

      if (canVerifyFromLiveDom) {
        transitionApplicationState(root, appStateMatch.folder_rel, {
          toState: 'fields_verified',
          reason: 'Live DOM inspection verified all required fields completed in Chrome.',
          ctx: {
            form_read_back_verified: true,
            mismatches_count: 0,
            page_identity_valid: true,
          },
          metadata: { form_state_sha256: liveFormHash },
        }, { home });
        const readyDoc = transitionApplicationState(root, appStateMatch.folder_rel, {
          toState: 'ready_for_approval',
          reason: 'Live DOM pre-approval inspection confirmed readiness.',
          ctx: {
            pdf_validated: true,
            pdf_sha256: st.pdf_sha256 || boundPdfSha256,
            has_resume_upload: uploadedFiles.length > 0,
            upload_verified: true,
            form_read_back_verified: true,
            mismatches_count: 0,
            missing_required_count: 0,
            unsupported_controls_count: 0,
            blocking_issues_count: 0,
            form_state_sha256: liveFormHash,
            payload_sha256: livePayloadSha256,
          },
          metadata: {
            pdf_path: boundPdfPath,
            pdf_sha256: st.pdf_sha256 || boundPdfSha256,
            form_state_sha256: liveFormHash,
            payload_sha256: livePayloadSha256,
          },
        }, { home });
        appStateMatch = { ...appStateMatch, state: readyDoc };
      } else {
        const msg = `Refusing programmatic approval: application "${jobId}" is in state "${st.current_state || 'unknown'}", not "ready_for_approval".`;
        return {
          exitCode: 1,
          json: parsed.json,
          data: { ok: false, approved: false, blocked_by: 'not_ready_for_approval', current_state: st.current_state || null, error: msg },
          lines: [msg],
        };
      }
    }

    const uploadStatusSummary = uploadedFiles.length > 0
      ? uploadedFiles.map(u => `${u.field}: ${u.status === 'attached' ? `ATTACHED (${u.files.join(', ')})` : 'EMPTY'}`).join('; ')
      : (verifiedCvFilename ? `Declared CV: ${verifiedCvFilename} (no <input type="file"> on this final review step)` : 'No file input detected on this page');
    const cvDisplay = verifiedCvPath
      ? `${verifiedCvFilename} (${verifiedCvPath})`
      : (verifiedCvFilename || '(none attached on current step)');

    const resolvedAttemptId = attemptId || `att_${crypto.randomBytes(6).toString('hex')}`;
    const challengeCode = crypto.randomBytes(3).toString('hex').toUpperCase();
    const expectedPhrase = `APPROVE ${challengeCode}`;
    const resolvedTargetText = liveTargetText || targetText || null;
    const summaryLines = [
      '========================================================================',
      'WARNING: FINAL JOB APPLICATION SUBMISSION — CANNOT BE UNDONE',
      'Approving below authorizes ONE immediate Submit click that sends this',
      'application to the employer. Verify the LIVE browser state below:',
      '========================================================================',
      `  Company:          ${company}`,
      `  Job Title:        ${verifiedJobTitle}`,
      `  Job ID:           ${jobId}`,
      `  Attempt ID:       ${resolvedAttemptId}`,
      `  Destination URL:  ${liveNormUrl}`,
      `  Submit Target:    ${waitSelector}${resolvedTargetText ? ` ("${resolvedTargetText}")` : ''}`,
      `  CV File:          ${cvDisplay}`,
      `  Uploaded Docs:    ${uploadStatusSummary}`,
      `  Form Answers (${effectiveAnswers.length} verified from live browser):`,
      ...effectiveAnswers.slice(0, 15).map(a => `    - ${a.label}: ${a.value}`),
      ...(effectiveAnswers.length > 15 ? [`    ... (+${effectiveAnswers.length - 15} more verified fields)`] : []),
      `  Form Fingerprint: ${liveFormHash.slice(0, 16)}... (SHA-256 bound to live DOM)`,
      `  Approval TTL:     ${ttlSeconds}s (one-time, single-application only)`,
      '========================================================================',
      `Type exact phrase "${expectedPhrase}" to SEND this application (anything else cancels): `,
    ];

    const reviewPayload = {
      company,
      job_title: verifiedJobTitle,
      job_id: jobId,
      attempt_id: resolvedAttemptId,
      destination_url: liveNormUrl,
      selector: waitSelector,
      target_text: resolvedTargetText,
      cv_filename: verifiedCvFilename,
      cv_path: verifiedCvPath,
      uploaded_files: uploadedFiles,
      upload_status: uploadStatusSummary,
      answers: effectiveAnswers,
      form_state_sha256: liveFormHash,
      warning: 'Approving authorizes ONE immediate final submission to the employer and cannot be undone.',
    };

    let reply = '';
    if (typeof interactivePromptImpl === 'function') {
      reply = String(await interactivePromptImpl({
        challengeCode,
        expectedPhrase,
        promptText: summaryLines.join('\n'),
        review: reviewPayload,
        jobId,
        company,
        jobTitle: verifiedJobTitle,
        cvFile: verifiedCvPath || verifiedCvFilename,
        url: safeJobUrl,
        attemptId: resolvedAttemptId,
        selector: waitSelector,
        targetText: resolvedTargetText,
        formHash: liveFormHash,
      }) ?? '');
    } else {
      const rl = readline.createInterface({ input: stdinStream, output: stdoutStream });
      try {
        reply = await rl.question(`${summaryLines.join('\n')}`);
      } finally {
        rl.close();
      }
    }

    if (reply.trim() !== expectedPhrase) {
      const msg = 'Submission approval cancelled by user (confirmation phrase did not match). No approval token issued.';
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, approved: false, blocked_by: 'approval_cancelled', error: msg },
        lines: [msg],
      };
    }

    const created = createSubmitApprovalGrant(root, {
      jobId,
      company,
      jobTitle: verifiedJobTitle,
      cvFile: verifiedCvPath || verifiedCvFilename,
      pdfPath: boundPdfPath,
      pdfSha256: boundPdfSha256,
      payloadSha256: livePayloadSha256,
      answers: effectiveAnswers,
      applicationOrigin: boundOrigin,
      uploadedFiles: attachedFilenames,
      answersCount: effectiveAnswers.length,
      url: liveUrl || safeJobUrl,
      attemptId: resolvedAttemptId,
      selector: waitSelector,
      targetText: resolvedTargetText,
      formStateSha256: liveFormHash,
      ttlSeconds,
      confirmedVia: 'interactive_tty',
      requireReadyState: Boolean(appStateMatch),
    }, { home });
    if (appStateMatch?.folder_rel) {
      transitionApplicationState(root, appStateMatch.folder_rel, {
        toState: 'approved_for_submission',
        reason: `Issued single-use approval ${created.approval_id}`,
        ctx: {
          approval_id: created.approval_id,
          payload_sha256: created.grant.payload_sha256,
          bound_payload_sha256: created.grant.payload_sha256,
          form_state_sha256: created.grant.form_state_sha256,
          pdf_sha256: created.grant.pdf_sha256,
          missing_required_count: 0,
          unsupported_controls_count: 0,
        },
      }, { home });
    }
    const data = {
      ok: true,
      approved: true,
      approval_id: created.approval_id,
      approval_token: created.approval_token,
      job_id: created.grant.job_id,
      company: created.grant.company,
      job_title: created.grant.job_title,
      cv_file: created.grant.cv_file,
      pdf_path: created.grant.pdf_path,
      pdf_sha256: created.grant.pdf_sha256,
      payload_sha256: created.grant.payload_sha256,
      application_origin: created.grant.application_origin,
      uploaded_files: created.grant.uploaded_files,
      answers_verified_count: created.grant.answers_count,
      normalized_url: created.grant.normalized_url,
      attempt_id: created.grant.attempt_id,
      selector: created.grant.selector,
      form_state_sha256: created.grant.form_state_sha256,
      expires_at: created.grant.expires_at,
      one_time: true,
    };
    return {
      exitCode: 0,
      json: parsed.json,
      data,
      lines: [
        `One-time approval granted (${created.approval_id}) for ${created.grant.company} — ${created.grant.job_title} [${created.grant.job_id}]`,
        `Expires: ${created.grant.expires_at} (single-use; bound to live URL + selector + SHA-256 form state)`,
        `Token:   ${created.approval_token}`,
      ],
    };
  }

  if (parsed.subcommand === 'migrate-profile') {
    const runningProbe = await fetchCdpJson(port, '/json/version', { timeoutMs: 800, httpRequestImpl }).catch(() => null);
    const cdpRunning = Boolean(runningProbe && typeof runningProbe === 'object');
    const res = migrateLegacyChromeProfile(root, { home, cdpRunning });
    return {
      exitCode: res.ok ? 0 : 1,
      json: parsed.json,
      data: res,
      lines: [res.ok ? res.message : res.error],
    };
  }

  if (parsed.subcommand === 'close') {
    const closeRes = await closeCdpBrowser({
      root,
      port,
      portExplicit,
      home,
      timeoutMs: Math.min(timeoutMs, 3000),
      httpRequestImpl,
      WebSocketImpl,
      isPortAvailableImpl,
    });
    const lines = closeRes.already_stopped
      ? [`No active CDP Chrome found on ${CDP_HOST}:${closeRes.port} (profile already unlocked).`]
      : [`Closed CDP Chrome on ${CDP_HOST}:${closeRes.port} (port_released=${closeRes.port_released}) — workspace/.chrome-profile unlocked.`];
    return { exitCode: 0, json: parsed.json, data: closeRes, lines };
  }

  if (parsed.subcommand === 'status') {
    const profileDir = resolveChromeProfileDir(root, { home });
    const profileState = inspectChromeProfileState(root, { home });
    let chrome = null;
    try {
      chrome = await ensureCdpChrome({
        root,
        port,
        portExplicit,
        home,
        env,
        platform,
        launch: Boolean(launch && !noLaunch),
        httpRequestImpl,
        detectBrowserImpl,
        spawnImpl,
      });
    } catch (err) {
      if (!launch || noLaunch) {
        const runtimeEval = evaluateUniversalRuntime({
          root,
          home,
          env,
          platform,
          stdinIsTTY: Boolean(stdinStream?.isTTY),
          stdoutIsTTY: Boolean(stdoutStream?.isTTY),
          detectBrowserImpl,
          browserSessionInput: {
            cdpConnected: false,
            port,
            profileDir,
            userConfirmedVisible: null,
          },
          stage: 'startup',
        });
        const bs = runtimeEval.browser_session;
        const data = {
          ok: true,
          connected: false,
          running: false,
          launched: false,
          host: CDP_HOST,
          port,
          profile_dir: profileDir,
          profile_state: profileState,
          tabs_count: 0,
          tabs: [],
          cdp_connected: bs.cdp_connected,
          os_window_detected: bs.os_window_detected,
          window_foreground: bs.window_foreground,
          user_confirmed_visible: bs.user_confirmed_visible,
          remote_cloud: bs.remote_cloud,
          window_visibility: bs.window_visibility,
          runtime_guidance: runtimeEval.guidance,
          hint: `Run \`veycraft cdp open <url>\` or \`veycraft cdp login\` to launch Chrome CDP on ${CDP_HOST}:${port}.`,
        };
        return {
          exitCode: 0,
          json: parsed.json,
          data,
          lines: [
            `CDP Status: not running on http://${CDP_HOST}:${port}`,
            `Profile Dir: ${profileDir}`,
            ...(profileState.warning ? [`Warning: ${profileState.warning} ${profileState.guidance}`] : []),
            `Hint: ${data.hint}`,
          ],
        };
      }
      throw err;
    }
    const activePort = chrome.port;
    const rawTargets = await fetchCdpJson(activePort, '/json/list', { timeoutMs: 4000, httpRequestImpl });
    const pageTargets = (Array.isArray(rawTargets) ? rawTargets : []).filter(t => isObj(t) && t.type === 'page');
    const active = selectCdpTarget(pageTargets, { targetId, port: activePort });
    const tabs = pageTargets.map((t, idx) => ({
      index: idx + 1,
      id: t.id || null,
      title: String(t.title || ''),
      url: String(t.url || ''),
      active: Boolean(active && t.id === active.id),
    }));
    const runtimeEval = evaluateUniversalRuntime({
      root,
      home,
      env,
      platform,
      stdinIsTTY: Boolean(stdinStream?.isTTY),
      stdoutIsTTY: Boolean(stdoutStream?.isTTY),
      detectBrowserImpl,
      browserSessionInput: {
        cdpConnected: true,
        port: activePort,
        profileDir: chrome.profile_dir,
        activeTarget: active
          ? {
              target_id: active.id || null,
              title: String(active.title || ''),
              url: String(active.url || ''),
            }
          : null,
        osVisibilityEvidence: 'unknown',
        osWindowDetected: null,
        windowForeground: null,
        userConfirmedVisible: null,
        launchedBy: chrome.launched ? 'veycraft_cdp' : 'external_attached',
      },
      stage: 'connect',
    });
    const bs = runtimeEval.browser_session;
    const data = {
      ok: true,
      connected: true,
      running: true,
      launched: chrome.launched,
      host: CDP_HOST,
      port: activePort,
      browser: chrome.version?.Browser || 'Chromium',
      protocol_version: chrome.version?.['Protocol-Version'] || null,
      profile_dir: chrome.profile_dir,
      profile_state: profileState,
      tabs_count: tabs.length,
      tabs,
      cdp_connected: bs.cdp_connected,
      os_window_detected: bs.os_window_detected,
      window_foreground: bs.window_foreground,
      user_confirmed_visible: bs.user_confirmed_visible,
      remote_cloud: bs.remote_cloud,
      window_visibility: bs.window_visibility,
      runtime_guidance: runtimeEval.guidance,
    };
    const lines = [
      `CDP Connected: http://${CDP_HOST}:${activePort} (${data.browser}${chrome.launched ? ' · auto-launched' : ' · attached'})`,
      `Profile Dir:   ${data.profile_dir}`,
      ...(profileState.warning ? [`Warning:       ${profileState.warning} ${profileState.guidance}`] : []),
      `Open Tabs:     ${tabs.length}`,
      ...tabs.map(t => `  ${t.active ? '*' : ' '} [${t.index}] ${t.title || '(untitled)'} — ${t.url} (id=${t.id})`),
    ];
    return { exitCode: 0, json: parsed.json, data, lines };
  }

  if (parsed.subcommand === 'open' || parsed.subcommand === 'login') {
    const isLogin = parsed.subcommand === 'login';
    const rawUrl = parsed.positionals[0] || (isLogin ? DEFAULT_LOGIN_URL : '');
    const shouldValidateDns = typeof lookupImpl === 'function' || httpRequestImpl === httpRequestLocalCdp;
    const safeUrl = await validateNavigationUrlAsync(rawUrl, {
      cdpPort: port,
      allowLoopback: allowLoopbackNav,
      validateDns: shouldValidateDns,
      lookupImpl: typeof lookupImpl === 'function' ? lookupImpl : undefined,
    });
    if (!isLogin) {
      const cbBlocked = enforceTargetCircuitBreaker(safeUrl);
      if (cbBlocked) return cbBlocked;
    }

    const profileState = inspectChromeProfileState(root, { home });
    const profileDir = resolveChromeProfileDir(root, { home });

    // P0.3 & Section 3.5: Normal `cdp login` NEVER kills an existing Chrome session or destroys active tabs.
    // Probe requested port PLUS recorded/auto-fallback ports (when --port is not explicit) so an already-running
    // Chrome on a fallback port (9223..9232) is reused non-destructively via a new tab.
    let closedStale = false;
    let existingRunningBeforeLogin = false;
    let detectedExistingPort = null;
    if (isLogin) {
      if (resetBrowser && !noLaunch) {
        const closeRes = await closeCdpBrowser({
          root,
          port,
          portExplicit,
          home,
          timeoutMs: 3000,
          httpRequestImpl,
          WebSocketImpl,
          isPortAvailableImpl,
        }).catch(() => null);
        closedStale = Boolean(closeRes?.closed);
      } else {
        const candidatePorts = [port];
        if (!portExplicit) {
          const recPort = readRecordedCdpPort(profileDir);
          if (recPort && !candidatePorts.includes(recPort)) candidatePorts.push(recPort);
          for (let p = port + 1; p <= Math.min(port + 10, 65535); p++) {
            if (!candidatePorts.includes(p)) candidatePorts.push(p);
          }
        }
        for (const p of candidatePorts) {
          const probe = await fetchCdpJson(p, '/json/version', { timeoutMs: p === port ? 1200 : 400, httpRequestImpl }).catch(() => null);
          if (probe && typeof probe === 'object') {
            existingRunningBeforeLogin = true;
            detectedExistingPort = p;
            break;
          }
        }
      }
    }
    const effectiveNewTab = Boolean(newTab || (isLogin && existingRunningBeforeLogin && !targetId));
    const connectPort = detectedExistingPort || port;

    let conn;
    try {
      await applyOptionalJitter();
      conn = await connectToActiveTarget({
        root,
        port: connectPort,
        portExplicit: Boolean(portExplicit || detectedExistingPort),
        initialUrl: safeUrl,
        targetId,
        urlMatch,
        newTab: effectiveNewTab,
        noLaunch,
        allowSessionLookup: false,
        timeoutMs,
        launchTimeoutMs: Math.min(timeoutMs, 15000),
        home,
        env,
        platform,
        httpRequestImpl,
        WebSocketImpl,
        detectBrowserImpl,
        spawnImpl,
        isPortAvailableImpl,
        sleepImpl,
      });
    } catch (err) {
      if (isLogin) {
        const detectedBin = detectBrowserImpl({ platform, env, home });
        const fallbackCommand = err?.fallbackCommand || buildLoginFallbackCommand({
          binary: detectedBin,
          port: err?.port || connectPort,
          profileDir: err?.profileDir || profileDir,
          url: safeUrl,
          platform,
        });
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          exitCode: 1,
          json: parsed.json,
          data: {
            ok: false,
            mode: 'login',
            error: errMsg,
            port: err?.port || connectPort,
            profile_dir: err?.profileDir || profileDir,
            profile_state: profileState,
            fallbackCommand,
          },
          lines: [
            errMsg,
            ...(profileState.warning ? [`Warning: ${profileState.warning} ${profileState.guidance}`] : []),
            `Run this directly in your normal OS terminal, sign in once, and reply "done":`,
            `  ${fallbackCommand}`,
          ],
        };
      }
      throw err;
    }

    const { chrome, target, client } = conn;
    let offFetchPaused = null;
    let fetchEnabled = false;
    let ssrfRedirectViolation = null;
    try {
      await client.send('Page.enable');
      await client.send('Runtime.enable');

      // SEC-P0-08: Intercept navigation & redirect requests via CDP Fetch domain so EVERY redirect
      // destination (301/302/303/307/308, Location headers, sub-requests to metadata/LAN) is validated
      // against validateNavigationUrlAsync BEFORE Chrome connects.
      // Note: Chrome resolves DNS internally after Fetch.continueRequest; sub-second DNS rebinding between
      // Node's preflight lookup and Chrome's TCP connect remains a documented browser-engine residual risk.
      try {
        await client.send('Fetch.enable', {
          patterns: [{ urlPattern: '*', requestStage: 'Request' }],
        }, { timeoutMs: Math.min(timeoutMs, 3000) });
        fetchEnabled = true;
        offFetchPaused = client.on('Fetch.requestPaused', (params) => {
          const requestId = params?.requestId;
          const reqUrl = String(params?.request?.url || '');
          const resourceType = String(params?.resourceType || '');
          if (!requestId) return;
          (async () => {
            try {
              const isHttp = /^https?:\/\//i.test(reqUrl);
              if (isHttp || resourceType === 'Document') {
                await validateNavigationUrlAsync(reqUrl, {
                  cdpPort: chrome.port,
                  allowLoopback: allowLoopbackNav,
                  validateDns: shouldValidateDns,
                  lookupImpl: typeof lookupImpl === 'function' ? lookupImpl : undefined,
                });
              }
              await client.send('Fetch.continueRequest', { requestId }, { timeoutMs: 3000 }).catch(() => {});
            } catch (ssrfErr) {
              const errText = ssrfErr instanceof Error ? ssrfErr.message : String(ssrfErr);
              if (!ssrfRedirectViolation && (resourceType === 'Document' || params?.redirectedRequestId || isHttp)) {
                ssrfRedirectViolation = {
                  url: reqUrl,
                  resource_type: resourceType || 'Document',
                  error: errText,
                };
              }
              await client.send('Fetch.failRequest', {
                requestId,
                errorReason: 'BlockedByClient',
              }, { timeoutMs: 3000 }).catch(() => {});
            }
          })();
        });
      } catch {
        // Lightweight test mocks without Fetch.enable still enforce post-navigation URL validation below.
        fetchEnabled = false;
      }

      const loadPromise = client.waitForEvent('Page.loadEventFired', { timeoutMs }).catch(() => null);
      const nav = await client.send('Page.navigate', { url: safeUrl }, { timeoutMs });
      if (ssrfRedirectViolation) {
        await client.send('Page.navigate', { url: 'about:blank' }, { timeoutMs: 3000 }).catch(() => {});
        const blockMsg = `SSRF redirect guard blocked unsafe destination "${ssrfRedirectViolation.url}": ${ssrfRedirectViolation.error}`;
        return {
          exitCode: 1,
          json: parsed.json,
          data: {
            ok: false,
            blocked_by: 'ssrf_redirect_blocked',
            blocked_url: ssrfRedirectViolation.url,
            resource_type: ssrfRedirectViolation.resource_type,
            error: blockMsg,
          },
          lines: [blockMsg],
        };
      }
      if (nav?.errorText) {
        if (/BLOCKED_BY_CLIENT/i.test(String(nav.errorText)) && ssrfRedirectViolation) {
          const blockMsg = `SSRF redirect guard blocked unsafe destination "${ssrfRedirectViolation.url}": ${ssrfRedirectViolation.error}`;
          return {
            exitCode: 1,
            json: parsed.json,
            data: { ok: false, blocked_by: 'ssrf_redirect_blocked', blocked_url: ssrfRedirectViolation.url, error: blockMsg },
            lines: [blockMsg],
          };
        }
        throw makeCdpError('navigation_failed', `Navigation to "${safeUrl}" failed: ${nav.errorText}`, { url: safeUrl, errorText: nav.errorText });
      }
      await loadPromise;
      await sleepImpl(250);

      if (ssrfRedirectViolation) {
        await client.send('Page.navigate', { url: 'about:blank' }, { timeoutMs: 3000 }).catch(() => {});
        const blockMsg = `SSRF redirect guard blocked unsafe destination "${ssrfRedirectViolation.url}": ${ssrfRedirectViolation.error}`;
        return {
          exitCode: 1,
          json: parsed.json,
          data: {
            ok: false,
            blocked_by: 'ssrf_redirect_blocked',
            blocked_url: ssrfRedirectViolation.url,
            resource_type: ssrfRedirectViolation.resource_type,
            error: blockMsg,
          },
          lines: [blockMsg],
        };
      }

      const windowSurface = await surfaceCdpWindow(client, target.id, { timeoutMs: Math.min(timeoutMs, 4000) });
      const info = await evalInPage(
        client,
        '({ url: String(window.location.href || ""), title: String(document.title || "").trim() })',
        { timeoutMs: Math.min(timeoutMs, 8000) },
      );

      // Post-load defense-in-depth: catch meta-refresh or JS window.location redirects to private/local/metadata hosts.
      const finalUrl = String(info?.url || '').trim();
      if (finalUrl && finalUrl !== 'about:blank') {
        try {
          await validateNavigationUrlAsync(finalUrl, {
            cdpPort: chrome.port,
            allowLoopback: allowLoopbackNav,
            validateDns: shouldValidateDns,
            lookupImpl: typeof lookupImpl === 'function' ? lookupImpl : undefined,
          });
        } catch (postSsrfErr) {
          await client.send('Page.navigate', { url: 'about:blank' }, { timeoutMs: 3000 }).catch(() => {});
          const blockMsg = `SSRF post-navigation guard blocked unsafe landing URL "${finalUrl}": ${postSsrfErr instanceof Error ? postSsrfErr.message : String(postSsrfErr)}`;
          return {
            exitCode: 1,
            json: parsed.json,
            data: {
              ok: false,
              blocked_by: 'ssrf_redirect_blocked',
              blocked_url: finalUrl,
              error: blockMsg,
            },
            lines: [blockMsg],
          };
        }
      }

      writeRecordedCdpSession(chrome.profile_dir, {
        targetId: target.id || null,
        port: chrome.port,
        url: finalUrl || safeUrl,
      });

      const fallbackCommand = isLogin
        ? buildLoginFallbackCommand({
            binary: chrome.binary || detectBrowserImpl({ platform, env, home }),
            port: chrome.port,
            profileDir: chrome.profile_dir,
            url: safeUrl,
            platform,
          })
        : null;
      const machineCaps = detectMachineCapabilities({
        root,
        home,
        env,
        platform,
        stdinIsTTY: Boolean(stdinStream?.isTTY),
        stdoutIsTTY: Boolean(stdoutStream?.isTTY),
        detectBrowserImpl,
      });
      const osWindowDetected = Boolean(windowSurface.os_window_detected);
      const cdpSurfaceApiOk = Boolean(
        osWindowDetected &&
        windowSurface.bounds_applied &&
        windowSurface.bring_to_front_ok,
      );
      const windowForeground = Boolean(
        cdpSurfaceApiOk &&
        !machineCaps.is_background_shell &&
        machineCaps.desktop_session_visible === 'supported',
      );
      // Backwards-compatible legacy alias: strictly conservative (NEVER true in a background shell or headless desktop).
      // Canonical visibility truth is `window_visibility` + `user_confirmed_visible` + evidence fields.
      const windowSurfaced = windowForeground;
      const browserSession = evaluateBrowserSessionState({
        cdpConnected: true,
        port: chrome.port,
        profileDir: chrome.profile_dir,
        activeTarget: {
          target_id: target.id || null,
          title: info?.title || '',
          url: finalUrl || safeUrl,
        },
        osVisibilityEvidence: osWindowDetected
          ? (machineCaps.is_background_shell ? 'hidden' : 'confirmed')
          : 'unknown',
        osWindowDetected,
        windowForeground,
        windowId: windowSurface.window_id,
        boundsApplied: windowSurface.bounds_applied,
        userConfirmedVisible: null,
        launchedBy: chrome.launched ? 'veycraft_cdp' : 'external_attached',
        isRemoteBrowser: false,
        isBackgroundShell: machineCaps.is_background_shell,
        desktopSessionVisible: machineCaps.desktop_session_visible,
      });
      const data = {
        ok: true,
        mode: isLogin ? 'login' : 'open',
        port: chrome.port,
        launched: chrome.launched,
        closed_stale: closedStale,
        reused_running_browser: Boolean(isLogin && existingRunningBeforeLogin && !resetBrowser),
        opened_new_tab: effectiveNewTab,
        profile_dir: chrome.profile_dir,
        ...(isLogin ? { profile_state: profileState } : {}),
        redirect_interception_active: fetchEnabled,
        target_id: target.id || null,
        url: finalUrl || safeUrl,
        title: info?.title || '',
        navigated_to: safeUrl,
        cdp_connected: browserSession.cdp_connected,
        cdp_surface_api_ok: cdpSurfaceApiOk,
        os_window_detected: browserSession.os_window_detected,
        window_foreground: browserSession.window_foreground,
        user_confirmed_visible: browserSession.user_confirmed_visible,
        remote_cloud: browserSession.remote_cloud,
        window_visibility: browserSession.window_visibility,
        window_surfaced: windowSurfaced,
        window_id: windowSurface.window_id,
        bounds_applied: windowSurface.bounds_applied,
        bring_to_front_ok: windowSurface.bring_to_front_ok,
        ...(fallbackCommand ? { fallbackCommand } : {}),
      };
      return {
        exitCode: 0,
        json: parsed.json,
        data,
        lines: [
          `${isLogin ? 'Login window ready' : 'Opened'}: ${data.url}`,
          `Title:  ${data.title || '(untitled)'}`,
          `Target: ${data.target_id || 'default'} (http://${CDP_HOST}:${chrome.port})`,
          ...(isLogin && profileState.warning ? [`Warning: ${profileState.warning} ${profileState.guidance}`] : []),
        ],
      };
    } finally {
      if (offFetchPaused) offFetchPaused();
      if (fetchEnabled) {
        await client.send('Fetch.disable', {}, { timeoutMs: 2000 }).catch(() => {});
      }
      await client.close();
    }
  }

  if (parsed.subcommand === 'snapshot') {
    return await runTargetOperation({
      root,
      port,
      portExplicit,
      targetId,
      urlMatch,
      noLaunch,
      timeoutMs,
      home,
      env,
      platform,
      httpRequestImpl,
      WebSocketImpl,
      detectBrowserImpl,
      spawnImpl,
    }, async ({ target, client }) => {
      const cbBlocked = enforceTargetCircuitBreaker(target.url || '');
      if (cbBlocked) return cbBlocked;
      await client.send('Runtime.enable');
      const snap = await evalInPage(client, buildSnapshotExpression(maxChars, { fieldsOnly }), { timeoutMs });
      const postCbBlocked = enforceTargetCircuitBreaker(snap?.url || target.url || '');
      if (postCbBlocked) return postCbBlocked;
      const data = {
        ...(isObj(snap) ? snap : { ok: true, text: '' }),
        target_id: target.id || null,
      };
      const lines = [
        `URL:    ${data.url || ''}`,
        `Title:  ${data.title || '(untitled)'}`,
        `Stats:  ${data.fields_only ? 'fields-only' : `${data.total_chars || 0} chars${data.truncated ? ` (truncated to ${maxChars})` : ''} · ${data.links_count || 0} links`} · ${data.fields_count || 0} fields · ${data.buttons_count || 0} buttons${data.frames_count ? ` · ${data.frames_count} iframes` : ''}`,
        ...(data.auth_or_challenge_detected ? [`Warning: auth_or_challenge_detected=${data.auth_or_challenge_detected}`] : []),
        ...(Array.isArray(data.frames) && data.frames.some(f => !f.same_origin)
          ? [`Cross-Origin Iframes: ${data.frames.filter(f => !f.same_origin).map(f => f.src).join(', ')}`]
          : []),
        ...(data.text ? ['', data.text] : []),
      ];
      return { exitCode: 0, json: parsed.json, data, lines };
    });
  }

  if (parsed.subcommand === 'eval') {
    const jsExpr = parsed.positionals.join(' ');
    const evalValidation = validateReadOnlyCdpEvalExpression(jsExpr);
    if (!evalValidation.ok) {
      return {
        exitCode: 1,
        json: parsed.json,
        data: { ok: false, blocked_by: 'eval_read_only_violation', error: evalValidation.error },
        lines: [evalValidation.error],
      };
    }
    return await runTargetOperation({
      root,
      port,
      portExplicit,
      targetId,
      urlMatch,
      noLaunch,
      timeoutMs,
      home,
      env,
      platform,
      httpRequestImpl,
      WebSocketImpl,
      detectBrowserImpl,
      spawnImpl,
    }, async ({ target, client }) => {
      const cbBlocked = enforceTargetCircuitBreaker(target.url || '');
      if (cbBlocked) return cbBlocked;
      await client.send('Runtime.enable');
      // Defense-in-depth: strict read-only allowlist above PLUS V8 native throwOnSideEffect=true.
      const result = await evalInPage(client, jsExpr, {
        timeoutMs,
        throwOnSideEffect: true,
        awaitPromise: false,
      });
      const data = {
        ok: true,
        read_only: true,
        target_id: target.id || null,
        result: result === undefined ? null : result,
      };
      return {
        exitCode: 0,
        json: parsed.json,
        data,
        lines: [typeof result === 'string' ? result : JSON.stringify(result, null, 2)],
      };
    });
  }

  if (parsed.subcommand === 'click') {
    const selector = parsed.positionals[0];
    const jitter = await applyOptionalJitter();
    const { chrome, target, client } = await connectToActiveTarget({
      root,
      port,
      portExplicit,
      targetId,
      urlMatch,
      noLaunch,
      timeoutMs,
      home,
      env,
      platform,
      httpRequestImpl,
      WebSocketImpl,
      detectBrowserImpl,
      spawnImpl,
      sleepImpl,
    });
    try {
      await client.send('Runtime.enable');
      // Bring the exact target tab to foreground before coordinate inspection so layout/events match the target tab.
      await client.send('Page.bringToFront', {}, { timeoutMs: Math.min(timeoutMs, 2000) }).catch(() => {});
      const inspected = await evalInPage(client, buildInspectTargetForClickExpression(selector), { timeoutMs });
      if (!isObj(inspected) || !inspected.ok) {
        const errMsg = inspected?.error || `Failed to click selector "${selector}".`;
        return {
          exitCode: 1,
          json: parsed.json,
          data: {
            ok: false,
            target_id: target.id || null,
            selector,
            error: errMsg,
            ...(inspected?.cross_origin_frames ? { cross_origin_frames: inspected.cross_origin_frames } : {}),
          },
          lines: [errMsg],
        };
      }

      // Enforce active workspace circuit-breaker cooldown before any click
      const cbBlocked = enforceTargetCircuitBreaker(inspected.url_before || target.url || '', { selector });
      if (cbBlocked) return cbBlocked;

      // Enforce programmatic final-Submit gate (dry_run, active_hours, caps, platform disabled, one-time human approval token)
      let submitAuth = null;
      const isFinalSubmit = isLikelyFinalSubmitTarget(inspected, selector);
      if (isFinalSubmit) {
        const guard = evaluateCdpSubmitGuard(root, {
          targetInfo: inspected,
          selector,
          approvalToken,
          confirmSubmit,
          home,
          sourceRoot: source,
        });
        if (!guard.ok) {
          return {
            exitCode: 1,
            json: parsed.json,
            data: {
              ok: false,
              blocked_by: guard.blocked_by,
              selector,
              button_text: inspected.text || null,
              gate: guard.gate || null,
              error: guard.error,
            },
            lines: [guard.error],
          };
        }
        submitAuth = guard;
      }

      const beforeTargets = await fetchCdpJson(chrome.port, '/json/list', { timeoutMs: 2500, httpRequestImpl }).catch(() => []);
      const res = await clickCdpSelector(client, selector, { timeoutMs, preInspected: inspected });
      if (!isObj(res) || !res.ok) {
        if (isFinalSubmit && submitAuth?.approval?.approval_id) {
          recordSubmitApprovalOutcome(root, submitAuth.approval.approval_id, {
            outcome: 'click_failed',
            doNotRetry: true,
          }, { home });
        }
        const errMsg = res?.error || `Failed to click selector "${selector}".`;
        return {
          exitCode: 1,
          json: parsed.json,
          data: { ok: false, target_id: target.id || null, selector, error: errMsg },
          lines: [errMsg],
        };
      }
      await sleepImpl(isFinalSubmit ? 1000 : 200);
      const afterTargets = await fetchCdpJson(chrome.port, '/json/list', { timeoutMs: 2500, httpRequestImpl }).catch(() => []);
      const newTabTarget = detectNewCdpTarget(beforeTargets, afterTargets, { port: chrome.port });

      if (isFinalSubmit && submitAuth) {
        let postSnap = null;
        for (let attempt = 0; attempt < 6; attempt++) {
          let transientNavErr = false;
          try {
            postSnap = await evalInPage(
              client,
              buildPostSubmitReceiptSnapshotExpression(selector),
              { timeoutMs: 5000 },
            );
          } catch (snapErr) {
            const msg = snapErr instanceof Error ? snapErr.message : String(snapErr);
            if (/execution context was destroyed|cannot find context/i.test(msg)) {
              transientNavErr = true;
            }
            postSnap = null;
          }
          const sameUrlStillVisible = Boolean(
            isObj(postSnap) &&
            postSnap.submit_still_visible === true &&
            normalizeApprovalUrl(postSnap.url || '') === normalizeApprovalUrl(res.url_before || ''),
          );
          if (!transientNavErr && !sameUrlStillVisible) break;
          if (attempt >= 5) break;
          const tTick = Date.now();
          await sleepImpl(200);
          // Instant mocked sleepImpl in unit tests: retry only if execution context was destroyed.
          if (!transientNavErr && (Date.now() - tTick) < 30) break;
        }
        const postObj = isObj(postSnap) ? postSnap : null;
        const urlAfter = postObj?.url
          || (typeof postSnap === 'string' && /^https?:\/\//i.test(postSnap) ? postSnap : null)
          || await evalInPage(client, 'String(window.location.href || "")', { timeoutMs: 5000 }).catch(() => res.url_before);
        const postText = typeof postObj?.text === 'string' ? postObj.text : '';
        const modalClosed = postObj ? Boolean(postObj.modal_closed) : false;
        const submitStillVisible = postObj ? Boolean(postObj.submit_still_visible) : false;
        const validationErrors = Array.isArray(postObj?.validation_errors) ? postObj.validation_errors : [];
        const receiptVerification = verifySubmissionReceipt(postText, {
          modalClosed,
          url: urlAfter || '',
          submitStillVisible,
          validationErrors,
        });
        const confirmed = receiptVerification.confirmed === true;
        const confirmedFailure = receiptVerification.outcome_class === 'confirmed_failure';
        const submissionStatus = confirmed
          ? 'submitted'
          : (confirmedFailure ? 'submission_failed' : 'submission_uncertain');

        const receiptPath = writeSubmissionClickReceipt(root, {
          clicked_at: new Date().toISOString(),
          authorization: submitAuth.authorization,
          approval_id: submitAuth.approval?.approval_id || null,
          job_id: submitAuth.approval?.job_id || null,
          company: submitAuth.approval?.company || null,
          job_title: submitAuth.approval?.job_title || null,
          attempt_id: submitAuth.approval?.attempt_id || null,
          platform: inferPlatformFromUrl(res.url_before || urlAfter),
          selector,
          button_text: res.text || inspected.text || null,
          url_before: res.url_before || null,
          url_after: urlAfter || null,
          status: submissionStatus,
          outcome_class: receiptVerification.outcome_class,
          receipt_verified: confirmed,
          retry_allowed: false,
          do_not_retry: !confirmed && !confirmedFailure,
          receipt_verification: receiptVerification,
          gate: submitAuth.gate || null,
        }, { home });

        if (submitAuth.approval?.approval_id) {
          recordSubmitApprovalOutcome(root, submitAuth.approval.approval_id, {
            outcome: submissionStatus,
            doNotRetry: !confirmed && !confirmedFailure,
            receiptPath,
          }, { home });
        }

        const submitData = {
          ...res,
          ok: confirmed,
          submitted: confirmed,
          submission_status: submissionStatus,
          outcome_class: receiptVerification.outcome_class,
          submission_failed: confirmedFailure,
          submission_uncertain: !confirmed && !confirmedFailure,
          receipt_verified: confirmed,
          retry_allowed: false,
          do_not_retry: !confirmed && !confirmedFailure,
          receipt_verification: receiptVerification,
          approval_id: submitAuth.approval?.approval_id || null,
          job_id: submitAuth.approval?.job_id || null,
          company: submitAuth.approval?.company || null,
          job_title: submitAuth.approval?.job_title || null,
          attempt_id: submitAuth.approval?.attempt_id || null,
          target_id: target.id || null,
          url_after: urlAfter,
          ...(receiptPath ? { submission_receipt: receiptPath, authorization: submitAuth.authorization } : {}),
          ...(newTabTarget ? { new_tab_target_id: newTabTarget.id || null, new_tab_url: newTabTarget.url || '' } : {}),
          ...(jitter ? { jitter_delay_ms: jitter.delay_ms } : {}),
          ...(!confirmed ? {
            error: confirmedFailure
              ? `Submission on "${res.text || selector}" FAILED validation (${receiptVerification.reason}). Fix the form errors and obtain fresh human approval before resubmitting.`
              : `Submission click dispatched on "${res.text || selector}", but confirmation receipt could NOT be verified (${receiptVerification.reason}). Marked submission_uncertain — DO NOT retry automatically to avoid duplicate applications.`,
          } : {}),
        };
        return {
          exitCode: confirmed ? 0 : 1,
          json: parsed.json,
          data: submitData,
          lines: confirmed
            ? [
                `Submitted & receipt verified (${receiptVerification.matched_signal}) for ${submitData.company || 'application'} [${submitData.job_id || selector}]${receiptPath ? ` [receipt: ${receiptPath}]` : ''}`,
              ]
            : [
                submitData.error,
                ...(receiptPath ? [`Uncertain receipt log: ${receiptPath}`] : []),
              ],
        };
      }

      const urlAfter = await evalInPage(client, 'String(window.location.href || "")', { timeoutMs: 5000 }).catch(() => res.url_before);
      const data = {
        ...res,
        target_id: target.id || null,
        url_after: urlAfter,
        ...(newTabTarget ? { new_tab_target_id: newTabTarget.id || null, new_tab_url: newTabTarget.url || '' } : {}),
        ...(jitter ? { jitter_delay_ms: jitter.delay_ms } : {}),
      };
      return {
        exitCode: 0,
        json: parsed.json,
        data,
        lines: [
          `Clicked <${data.tag}> (${selector})${data.text ? ` "${data.text}"` : ''}`,
          ...(newTabTarget ? [`New tab opened: ${newTabTarget.url || '(loading)'} (--target ${newTabTarget.id})`] : []),
        ],
      };
    } finally {
      await client.close();
    }
  }

  if (parsed.subcommand === 'fill') {
    const selector = parsed.positionals[0];
    const value = useStdin ? await resolveStdinValue() : parsed.positionals.slice(1).join(' ');
    const jitter = await applyOptionalJitter();
    const { target, client } = await connectToActiveTarget({
      root,
      port,
      portExplicit,
      targetId,
      urlMatch,
      noLaunch,
      timeoutMs,
      home,
      env,
      platform,
      httpRequestImpl,
      WebSocketImpl,
      detectBrowserImpl,
      spawnImpl,
      sleepImpl,
    });
    try {
      const cbBlocked = enforceTargetCircuitBreaker(target.url || '', { selector });
      if (cbBlocked) return cbBlocked;
      await client.send('Runtime.enable');
      const res = await fillCdpSelector(client, selector, value, { timeoutMs, platform, combobox, sleepImpl });
      if (!isObj(res) || !res.ok) {
        const errMsg = res?.error || `Failed to fill selector "${selector}".`;
        return {
          exitCode: 1,
          json: parsed.json,
          data: {
            ok: false,
            ...(res?.blocked_by ? { blocked_by: res.blocked_by } : {}),
            target_id: target.id || null,
            selector,
            error: errMsg,
            ...(res?.available_options ? { available_options: res.available_options } : {}),
            ...(res?.cross_origin_frames ? { cross_origin_frames: res.cross_origin_frames } : {}),
          },
          lines: [errMsg],
        };
      }
      const data = {
        ...res,
        target_id: target.id || null,
        ...(jitter ? { jitter_delay_ms: jitter.delay_ms } : {}),
      };
      return {
        exitCode: 0,
        json: parsed.json,
        data,
        lines: [`Filled <${data.tag}> (${selector}) -> read-back: ${JSON.stringify(data.read_back_value)}`],
      };
    } finally {
      await client.close();
    }
  }

  if (parsed.subcommand === 'fill-many') {
    const rawPayload = useStdin ? await resolveStdinValue() : parsed.positionals.join(' ');
    let entries;
    try {
      entries = parseFillManyInput(rawPayload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { exitCode: 1, json: parsed.json, data: { ok: false, error: msg }, lines: [msg] };
    }

    const HONEYPOT_SEL_RE = /honeypot|trap|bot[_-]?check|website_url_honeypot|hp[_-]?field/i;
    const jitter = await applyOptionalJitter();
    const { target, client } = await connectToActiveTarget({
      root,
      port,
      portExplicit,
      targetId,
      urlMatch,
      noLaunch,
      timeoutMs,
      home,
      env,
      platform,
      httpRequestImpl,
      WebSocketImpl,
      detectBrowserImpl,
      spawnImpl,
      sleepImpl,
    });
    try {
      const cbBlocked = enforceTargetCircuitBreaker(target.url || '');
      if (cbBlocked) return cbBlocked;
      await client.send('Runtime.enable');
      const results = [];
      const honeypotsSkipped = [];
      let filledCount = 0;
      let failedCount = 0;

      for (const item of entries) {
        if (HONEYPOT_SEL_RE.test(item.selector)) {
          honeypotsSkipped.push(item.selector);
          continue;
        }
        const res = await fillCdpSelector(client, item.selector, item.value, {
          timeoutMs,
          platform,
          combobox: Boolean(combobox || item.combobox),
          sleepImpl,
        });
        if (isObj(res) && res.ok) {
          filledCount++;
          results.push({
            selector: item.selector,
            ok: true,
            tag: res.tag || null,
            type: res.type || null,
            method: res.method || null,
            read_back_value: res.read_back_value,
          });
        } else {
          failedCount++;
          results.push({
            selector: item.selector,
            ok: false,
            ...(res?.blocked_by ? { blocked_by: res.blocked_by } : {}),
            error: res?.error || `Failed to fill selector "${item.selector}".`,
            ...(res?.cross_origin_frames ? { cross_origin_frames: res.cross_origin_frames } : {}),
          });
        }
      }

      const data = {
        ok: failedCount === 0,
        never_submitted: true,
        target_id: target.id || null,
        total_requested: entries.length,
        filled_count: filledCount,
        failed_count: failedCount,
        honeypots_skipped: honeypotsSkipped,
        results,
        ...(jitter ? { jitter_delay_ms: jitter.delay_ms } : {}),
      };
      const lines = [
        `Batch Fill Summary: ${filledCount} filled, ${failedCount} failed${honeypotsSkipped.length ? `, ${honeypotsSkipped.length} honeypot(s) skipped` : ''}`,
        ...results.map(r => r.ok
          ? `  [✓] ${r.selector} -> ${JSON.stringify(r.read_back_value)}`
          : `  [✗] ${r.selector} -> ${r.error}`),
      ];
      return { exitCode: failedCount === 0 ? 0 : 1, json: parsed.json, data, lines };
    } finally {
      await client.close();
    }
  }

  if (parsed.subcommand === 'wait') {
    const waitBudgetMs = timeoutExplicit ? timeoutMs : 10000;
    const pollIntervalMs = 120;
    return await runTargetOperation({
      root,
      port,
      portExplicit,
      targetId,
      urlMatch,
      noLaunch,
      timeoutMs: Math.max(timeoutMs, waitBudgetMs),
      home,
      env,
      platform,
      httpRequestImpl,
      WebSocketImpl,
      detectBrowserImpl,
      spawnImpl,
    }, async ({ target, client }) => {
      const cbBlocked = enforceTargetCircuitBreaker(target.url || '');
      if (cbBlocked) return cbBlocked;
      await client.send('Runtime.enable');
      const expr = buildWaitConditionExpression({
        selector: waitSelector,
        text: waitText,
        urlSubstr: waitUrl,
      });
      const started = Date.now();
      let lastState = null;
      while (true) {
        const state = await evalInPage(client, expr, { timeoutMs: Math.min(waitBudgetMs, 5000) });
        lastState = state;
        if (isObj(state) && state.error) {
          return {
            exitCode: 1,
            json: parsed.json,
            data: { ok: false, matched: false, error: state.error, target_id: target.id || null },
            lines: [state.error],
          };
        }
        if (isObj(state) && state.matched === true) {
          const elapsedMs = Date.now() - started;
          const data = {
            ok: true,
            matched: true,
            elapsed_ms: elapsedMs,
            target_id: target.id || null,
            url: state.url || '',
            title: state.title || '',
            conditions: {
              ...(waitSelector ? { selector: waitSelector } : {}),
              ...(waitText ? { text: waitText } : {}),
              ...(waitUrl ? { url: waitUrl } : {}),
            },
          };
          return {
            exitCode: 0,
            json: parsed.json,
            data,
            lines: [`Condition matched in ${elapsedMs}ms (${state.url || 'active tab'})`],
          };
        }
        if (Date.now() - started >= waitBudgetMs) break;
        await sleepImpl(pollIntervalMs);
      }
      const elapsedMs = Date.now() - started;
      const errMsg = `Timed out after ${elapsedMs}ms waiting for condition (${[
        waitSelector ? `selector="${waitSelector}"` : null,
        waitText ? `text="${waitText}"` : null,
        waitUrl ? `url="${waitUrl}"` : null,
      ].filter(Boolean).join(', ')}).`;
      return {
        exitCode: 1,
        json: parsed.json,
        data: {
          ok: false,
          matched: false,
          timed_out: true,
          elapsed_ms: elapsedMs,
          target_id: target.id || null,
          url: lastState?.url || '',
          error: errMsg,
        },
        lines: [errMsg],
      };
    });
  }

  if (parsed.subcommand === 'upload') {
    const hasExplicitTrigger = Boolean(trigger);
    const selector = hasExplicitTrigger && parsed.positionals.length === 1 ? null : parsed.positionals[0];
    const rawFilePath = hasExplicitTrigger && parsed.positionals.length === 1
      ? parsed.positionals[0]
      : parsed.positionals.slice(1).join(' ');
    const validatedFile = validateLocalUploadPath(rawFilePath, {
      root,
      source,
      home,
      cwd,
      requirePdf,
      expectedSha256,
    });
    await applyOptionalJitter();
    const { target, client } = await connectToActiveTarget({
      root,
      port,
      portExplicit,
      targetId,
      urlMatch,
      noLaunch,
      timeoutMs,
      home,
      env,
      platform,
      httpRequestImpl,
      WebSocketImpl,
      detectBrowserImpl,
      spawnImpl,
      isPortAvailableImpl,
      sleepImpl,
    });

    const pollAndVerifyUploadDom = async ({ verifySelector = null, verifyTrigger = null, method = 'direct_file_input', extraData = {} } = {}) => {
      const started = Date.now();
      const pendingDeadline = started + Math.min(timeoutMs, 2500);
      const unconfirmedDeadline = started + Math.min(timeoutMs, 800);
      let firstProbe = true;
      let lastState = null;

      while (true) {
        let probe;
        try {
          probe = await evalInPage(
            client,
            buildVerifyUploadDomExpression({
              selector: verifySelector,
              triggerSelector: verifyTrigger,
              expectedName: validatedFile.basename,
              dispatchEvents: firstProbe && method === 'direct_file_input',
            }),
            { timeoutMs: Math.min(timeoutMs, 5000) },
          );
        } catch (probeErr) {
          lastState = {
            upload_state: 'upload_unconfirmed',
            verified: false,
            attached_files: [],
            read_back_size: null,
            dom_confirmed: false,
            reason: `Upload DOM verification failed: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`,
          };
          break;
        }
        firstProbe = false;
        const state = evaluateUploadVerificationState(probe, {
          expectedName: validatedFile.basename,
          expectedSize: validatedFile.size,
        });
        lastState = state;

        if (state.upload_state === 'upload_rejected' || state.upload_state === 'upload_failed') {
          break;
        }
        if (state.upload_state === 'upload_verified') {
          const hasRichProbe = isObj(probe) && Array.isArray(probe.files);
          if (hasRichProbe && !probe.dom_confirmed && !probe.upload_pending && method === 'direct_file_input' && Date.now() - started < 100) {
            await sleepImpl(120);
            const recheck = await evalInPage(
              client,
              buildVerifyUploadDomExpression({
                selector: verifySelector,
                triggerSelector: verifyTrigger,
                expectedName: validatedFile.basename,
                dispatchEvents: false,
              }),
              { timeoutMs: Math.min(timeoutMs, 5000) },
            ).catch(() => null);
            if (recheck) {
              const recheckedState = evaluateUploadVerificationState(recheck, {
                expectedName: validatedFile.basename,
                expectedSize: validatedFile.size,
              });
              lastState = recheckedState;
              if (recheckedState.upload_state === 'upload_pending') {
                if (Date.now() < pendingDeadline) {
                  await sleepImpl(120);
                  continue;
                }
                break;
              }
            }
          }
          break;
        }

        const deadline = state.upload_state === 'upload_pending' ? pendingDeadline : unconfirmedDeadline;
        if (Date.now() >= deadline) break;
        await sleepImpl(120);
      }

      const finalState = lastState || {
        upload_state: 'upload_unconfirmed',
        verified: false,
        input_file_selected: false,
        visible_attachment_confirmed: false,
        server_receipt_verified: false,
        verification_scope: 'unconfirmed',
        attached_files: [],
        read_back_size: null,
        dom_confirmed: false,
        reason: `Uploaded file "${validatedFile.basename}" could not be confirmed in the DOM.`,
      };
      const verified = finalState.upload_state === 'upload_verified';
      const verificationScope = finalState.verification_scope || (
        verified
          ? (finalState.dom_confirmed ? 'visible_attachment_confirmed' : 'browser_input_selected_pending_submit')
          : 'unconfirmed'
      );
      const data = {
        ok: verified,
        uploaded: verified,
        upload_state: finalState.upload_state,
        method,
        verification_scope: verificationScope,
        input_file_selected: Boolean(finalState.input_file_selected ?? verified),
        visible_attachment_confirmed: Boolean(finalState.visible_attachment_confirmed ?? finalState.dom_confirmed),
        server_receipt_verified: Boolean(finalState.server_receipt_verified === true),
        transfer_mode: finalState.dom_confirmed ? 'ats_ui_confirmed_check_async' : 'deferred_until_form_submit',
        target_id: target.id || null,
        selector: verifySelector || verifyTrigger,
        ...(verifyTrigger ? { trigger: verifyTrigger } : {}),
        ...extraData,
        file_path: validatedFile.resolved,
        filename: validatedFile.basename,
        size_bytes: validatedFile.size,
        sha256: validatedFile.sha256,
        read_back_size: finalState.read_back_size,
        dom_confirmed: finalState.dom_confirmed,
        ...(finalState.confirmation_text ? { confirmation_text: finalState.confirmation_text } : {}),
        attached_files: finalState.attached_files,
        ...(!verified ? { blocked_by: finalState.upload_state, error: finalState.reason } : {}),
      };
      const scopeSummary = verificationScope === 'visible_attachment_confirmed'
        ? 'visible ATS confirmation (client DOM)'
        : 'browser input attached (transfer deferred until submit)';
      return {
        exitCode: verified ? 0 : 1,
        json: parsed.json,
        data,
        lines: [
          verified
            ? `Uploaded "${data.filename}" (${data.size_bytes} bytes, ${data.upload_state}, ${scopeSummary}) -> ${data.selector}`
            : `Upload ${data.upload_state}: ${data.error}`,
        ],
      };
    };

    const runFileChooserInterception = async (triggerSelector) => {
      await client.send('Page.enable', {}, { timeoutMs });
      await client.send('DOM.enable', {}, { timeoutMs });
      await client.send('Runtime.enable', {}, { timeoutMs });

      const triggerInspect = await evalInPage(
        client,
        buildInspectTargetForClickExpression(triggerSelector),
        { timeoutMs },
      ).catch(() => null);
      const triggerValidation = validateUploadTriggerTarget(triggerInspect, triggerSelector);
      if (!triggerValidation.ok) {
        return {
          exitCode: 1,
          json: parsed.json,
          data: {
            ok: false,
            uploaded: false,
            upload_state: 'upload_rejected',
            blocked_by: triggerValidation.blocked_by,
            target_id: target.id || null,
            selector: selector || triggerSelector,
            trigger: triggerSelector,
            button_text: triggerInspect?.text || null,
            error: triggerValidation.error,
          },
          lines: [triggerValidation.error],
        };
      }

      await client.send('Page.setInterceptFileChooserDialog', { enabled: true }, { timeoutMs });
      try {
        const chooserPromise = client.waitForEvent('Page.fileChooserOpened', {
          timeoutMs: Math.min(timeoutMs, 10000),
        });
        const clickRes = await clickCdpSelector(client, triggerSelector, { timeoutMs, preInspected: triggerInspect });
        if (!isObj(clickRes) || !clickRes.ok) {
          chooserPromise.catch(() => {});
          const errMsg = clickRes?.error || `Upload trigger element not found for selector: ${triggerSelector}`;
          return {
            exitCode: 1,
            json: parsed.json,
            data: {
              ok: false,
              uploaded: false,
              upload_state: 'upload_failed',
              target_id: target.id || null,
              selector: selector || triggerSelector,
              trigger: triggerSelector,
              error: errMsg,
            },
            lines: [errMsg],
          };
        }
        const chooserEvt = await chooserPromise;
        const chooserBackendNodeId = chooserEvt?.backendNodeId;
        if (!Number.isInteger(chooserBackendNodeId) || chooserBackendNodeId <= 0) {
          const errMsg = `Page.fileChooserOpened did not provide a valid backendNodeId for trigger: ${triggerSelector}`;
          return {
            exitCode: 1,
            json: parsed.json,
            data: {
              ok: false,
              uploaded: false,
              upload_state: 'upload_failed',
              target_id: target.id || null,
              selector: selector || triggerSelector,
              trigger: triggerSelector,
              error: errMsg,
            },
            lines: [errMsg],
          };
        }
        await client.send('DOM.setFileInputFiles', {
          backendNodeId: chooserBackendNodeId,
          files: [validatedFile.resolved],
        }, { timeoutMs });
        return await pollAndVerifyUploadDom({
          verifySelector: selector || null,
          verifyTrigger: triggerSelector,
          method: 'file_chooser_interception',
          extraData: { backend_node_id: chooserBackendNodeId },
        });
      } finally {
        await client.send('Page.setInterceptFileChooserDialog', { enabled: false }, { timeoutMs: 3000 }).catch(() => {});
      }
    };

    try {
      const cbBlocked = enforceTargetCircuitBreaker(target.url || '', { selector: selector || trigger });
      if (cbBlocked) return cbBlocked;
      if (hasExplicitTrigger && !selector) {
        return await runFileChooserInterception(trigger);
      }

      await client.send('DOM.enable', {}, { timeoutMs });
      await client.send('Runtime.enable', {}, { timeoutMs });

      const resolveFileInputTarget = async () => {
        const doc = await client.send('DOM.getDocument', { depth: -1, pierce: true }, { timeoutMs });
        const rootNodeId = doc?.root?.nodeId;
        let foundNodeId = 0;
        let foundBackendNodeId = null;

        if (Number.isInteger(rootNodeId) && rootNodeId > 0) {
          const queried = await client.send('DOM.querySelector', { nodeId: rootNodeId, selector }, { timeoutMs }).catch(() => null);
          if (Number.isInteger(queried?.nodeId) && queried.nodeId > 0) {
            foundNodeId = queried.nodeId;
          }
        }

        if (!foundNodeId) {
          const deepEval = await client.send('Runtime.evaluate', {
            expression: `(() => {
              const sel = ${JSON.stringify(String(selector))};
              const findDeep = (rootNode) => {
                try {
                  const direct = rootNode.querySelector(sel);
                  if (direct) return direct;
                } catch { return null; }
                for (const el of Array.from(rootNode.querySelectorAll('*'))) {
                  if (el.shadowRoot) {
                    const nested = findDeep(el.shadowRoot);
                    if (nested) return nested;
                  }
                  if (el.tagName === 'IFRAME') {
                    try {
                      if (el.contentDocument) {
                        const inFrame = findDeep(el.contentDocument);
                        if (inFrame) return inFrame;
                      }
                    } catch { /* cross-origin iframe */ }
                  }
                }
                return null;
              };
              return findDeep(document);
            })()`,
            returnByValue: false,
          }, { timeoutMs });
          const objectId = deepEval?.result?.objectId;
          if (objectId) {
            const requested = await client.send('DOM.requestNode', { objectId }, { timeoutMs }).catch(() => null);
            if (Number.isInteger(requested?.nodeId) && requested.nodeId > 0) {
              foundNodeId = requested.nodeId;
            } else {
              const described = await client.send('DOM.describeNode', { objectId }, { timeoutMs }).catch(() => null);
              if (Number.isInteger(described?.node?.backendNodeId) && described.node.backendNodeId > 0) {
                foundBackendNodeId = described.node.backendNodeId;
              }
            }
          }
        }
        return { nodeId: foundNodeId, backendNodeId: foundBackendNodeId };
      };

      const discoveryDeadline = Date.now() + Math.min(timeoutMs, 1500);
      let { nodeId, backendNodeId } = await resolveFileInputTarget();
      while (!nodeId && !backendNodeId && !hasExplicitTrigger && Date.now() < discoveryDeadline) {
        await sleepImpl(120);
        ({ nodeId, backendNodeId } = await resolveFileInputTarget());
      }

      if (!nodeId && !backendNodeId) {
        if (hasExplicitTrigger) {
          return await runFileChooserInterception(trigger);
        }
        const errMsg = `File input element not found for selector: ${selector}`;
        return {
          exitCode: 1,
          json: parsed.json,
          data: {
            ok: false,
            uploaded: false,
            upload_state: 'upload_failed',
            target_id: target.id || null,
            selector,
            error: errMsg,
          },
          lines: [errMsg],
        };
      }

      const preCheck = await evalInPage(client, buildPreUploadCheckExpression(selector), { timeoutMs: Math.min(timeoutMs, 3000) }).catch(() => null);
      if (isObj(preCheck) && preCheck.found && preCheck.tag === 'input' && preCheck.type === 'file' && preCheck.accept) {
        if (!isFileAcceptedByAcceptAttr(preCheck.accept, validatedFile.basename)) {
          const errMsg = `upload_rejected: Target file input "${selector}" accepts "${preCheck.accept}" which excludes "${validatedFile.basename}".`;
          return {
            exitCode: 1,
            json: parsed.json,
            data: {
              ok: false,
              uploaded: false,
              upload_state: 'upload_rejected',
              blocked_by: 'upload_rejected',
              target_id: target.id || null,
              selector,
              accepted_formats: preCheck.accept,
              filename: validatedFile.basename,
              error: errMsg,
            },
            lines: [errMsg],
          };
        }
      }

      const setFilesParams = nodeId
        ? { nodeId, files: [validatedFile.resolved] }
        : { backendNodeId, files: [validatedFile.resolved] };
      try {
        await client.send('DOM.setFileInputFiles', setFilesParams, { timeoutMs });
      } catch (setErr) {
        const triggerTarget = hasExplicitTrigger ? trigger : selector;
        if (/not a file input|file input|invalid node/i.test(String(setErr?.message || '')) || hasExplicitTrigger) {
          return await runFileChooserInterception(triggerTarget);
        }
        throw setErr;
      }

      return await pollAndVerifyUploadDom({
        verifySelector: selector,
        verifyTrigger: hasExplicitTrigger ? trigger : null,
        method: 'direct_file_input',
      });
    } finally {
      await client.close();
    }
  }

  return {
    exitCode: 1,
    json: parsed.json,
    data: { ok: false, error: `Unhandled cdp subcommand "${parsed.subcommand}".` },
    lines: [`Unhandled cdp subcommand "${parsed.subcommand}".`],
  };
  } catch (cliErr) {
    const errMsg = cliErr instanceof Error ? cliErr.message : String(cliErr);
    if (/^upload_rejected:/i.test(errMsg)) {
      return {
        exitCode: 1,
        json: parsed.json,
        data: {
          ok: false,
          uploaded: false,
          upload_state: 'upload_rejected',
          blocked_by: 'upload_rejected',
          error: errMsg,
        },
        lines: [errMsg],
      };
    }
    if (cliErr && typeof cliErr.cdpErrorCode === 'string') {
      const errorCode = classifyCdpError(cliErr);
      return {
        exitCode: 1,
        json: parsed.json,
        data: {
          ok: false,
          error_code: errorCode,
          ...(cliErr.targetId ? { target_id: cliErr.targetId } : {}),
          error: errMsg,
        },
        lines: [errMsg],
      };
    }
    throw cliErr;
  }
}

export async function executeGuardedSubmitClick(root, {
  selector,
  approvalToken,
  jobId = null,
  company = null,
  pdfPath = null,
  pdfSha256 = null,
  payloadSha256 = null,
  port = DEFAULT_CDP_PORT,
  portExplicit = false,
  targetId = null,
  urlMatch = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollTimeoutMs = 5000,
  pollIntervalMs = 200,
  _failAfterDispatch = null,
} = {}, {
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  sourceRoot = null,
  httpRequestImpl = httpRequestLocalCdp,
  WebSocketImpl = globalThis.WebSocket,
  detectBrowserImpl = detectHeadlessBrowser,
  spawnImpl = spawn,
  sleepImpl = sleep,
  preGuardCheck = null,
  onAfterApprovalConsumed = null,
  onBeforeClickDispatch = null,
} = {}) {
  const { chrome, target, client } = await connectToActiveTarget({
    root,
    port,
    portExplicit,
    targetId,
    urlMatch,
    noLaunch: true,
    timeoutMs,
    home,
    env,
    platform,
    httpRequestImpl,
    WebSocketImpl,
    detectBrowserImpl,
    spawnImpl,
    sleepImpl,
  });

  try {
    await client.send('Runtime.enable');
    const inspected = await evalInPage(client, buildInspectTargetForClickExpression(selector), { timeoutMs });
    if (!isObj(inspected) || !inspected.ok) {
      return {
        ok: false,
        dispatched: false,
        blocked_by: 'submit_target_not_found',
        target_id: target.id || null,
        error: inspected?.error || `Submit target "${selector}" not found.`,
      };
    }

    const cbCheck = checkWorkspaceCircuitBreaker(root, inspected.url_before || target.url || '', { home });
    if (!cbCheck.ok) {
      return {
        ok: false,
        dispatched: false,
        blocked_by: 'circuit_breaker',
        target_id: target.id || null,
        error: cbCheck.error,
      };
    }

    if (!isLikelyFinalSubmitTarget(inspected, selector)) {
      return {
        ok: false,
        dispatched: false,
        blocked_by: 'not_a_submit_control',
        target_id: target.id || null,
        error: `Target selector "${selector}" is not recognized as a final Submit control.`,
      };
    }

    const liveSnapshot = await evalInPage(
      client,
      buildSnapshotExpression(DEFAULT_MAX_CHARS, { fieldsOnly: true }),
      { timeoutMs },
    );
    if (isObj(liveSnapshot) && liveSnapshot.auth_or_challenge_detected) {
      return {
        ok: false,
        dispatched: false,
        blocked_by: liveSnapshot.auth_or_challenge_detected,
        target_id: target.id || null,
        error: `Refusing Submit: blocker detected on live page (${liveSnapshot.auth_or_challenge_detected}).`,
      };
    }

    if (typeof preGuardCheck === 'function') {
      const preRes = await preGuardCheck({ chrome, target, inspected, liveSnapshot: isObj(liveSnapshot) ? liveSnapshot : null });
      if (preRes && preRes.ok === false) {
        return {
          ok: false,
          dispatched: false,
          blocked_by: preRes.blocked_by || 'precondition_failed',
          target_id: target.id || null,
          error: preRes.error || 'Submission precondition failed before consuming approval.',
        };
      }
    }

    const guard = evaluateCdpSubmitGuard(root, {
      targetInfo: inspected,
      liveSnapshot: isObj(liveSnapshot) ? liveSnapshot : null,
      selector,
      approvalToken,
      jobId,
      company,
      pdfPath,
      pdfSha256,
      payloadSha256,
      home,
      sourceRoot,
    });
    if (!guard.ok) {
      return {
        ok: false,
        dispatched: false,
        blocked_by: guard.blocked_by,
        target_id: target.id || null,
        gate: guard.gate || null,
        error: guard.error,
      };
    }

    if (typeof onAfterApprovalConsumed === 'function') {
      await onAfterApprovalConsumed({ approval: guard.approval, target, inspected });
    }
    if (typeof onBeforeClickDispatch === 'function') {
      await onBeforeClickDispatch({ approval: guard.approval, target, inspected });
    }

    let clickRes;
    try {
      clickRes = await clickCdpSelector(client, selector, { timeoutMs, preInspected: inspected });
    } catch (clickErr) {
      const errMsg = clickErr instanceof Error ? clickErr.message : String(clickErr);
      recordSubmitApprovalOutcome(root, guard.approval?.approval_id, {
        outcome: 'submission_uncertain',
        doNotRetry: true,
      }, { home });
      return {
        ok: false,
        dispatched: true,
        outcome: 'submission_uncertain',
        transport_interrupted: true,
        do_not_retry: true,
        approval: guard.approval,
        target_id: target.id || null,
        error_code: classifyCdpError(clickErr),
        error: `Transport interrupted during Submit dispatch (${errMsg}); submission outcome is uncertain and retry is blocked.`,
      };
    }

    if (!isObj(clickRes) || !clickRes.ok) {
      recordSubmitApprovalOutcome(root, guard.approval?.approval_id, {
        outcome: 'submission_uncertain',
        doNotRetry: true,
      }, { home });
      return {
        ok: false,
        dispatched: true,
        outcome: 'submission_uncertain',
        do_not_retry: true,
        approval: guard.approval,
        target_id: target.id || null,
        error: clickRes?.error || `Failed clicking "${selector}".`,
      };
    }

    if (_failAfterDispatch === 'ws_disconnect') {
      recordSubmitApprovalOutcome(root, guard.approval?.approval_id, {
        outcome: 'submission_uncertain',
        doNotRetry: true,
      }, { home });
      return {
        ok: false,
        dispatched: true,
        outcome: 'submission_uncertain',
        transport_interrupted: true,
        do_not_retry: true,
        approval: guard.approval,
        target_id: target.id || null,
        error_code: 'target_closed',
        error: 'Simulated WebSocket disconnect after Submit click; outcome uncertain, do not retry.',
      };
    }
    if (_failAfterDispatch === 'timeout') {
      recordSubmitApprovalOutcome(root, guard.approval?.approval_id, {
        outcome: 'submission_uncertain',
        doNotRetry: true,
      }, { home });
      return {
        ok: false,
        dispatched: true,
        outcome: 'submission_uncertain',
        transport_interrupted: true,
        do_not_retry: true,
        approval: guard.approval,
        target_id: target.id || null,
        error_code: 'cdp_timeout',
        error: 'Simulated timeout waiting for ATS confirmation after Submit click; do not retry.',
      };
    }

    // Bounded confirmation polling loop (never re-clicks Submit on timeout/disconnect)
    const pollStart = Date.now();
    const maxMs = Math.max(200, Number(pollTimeoutMs) || 5000);
    const stepMs = Math.max(50, Math.min(1000, Number(pollIntervalMs) || 200));
    const urlBeforeNorm = normalizeApprovalUrl(inspected.url_before || target.url || '');
    let lastSnap = null;
    let lastReceiptEval = null;

    while (true) {
      await sleepImpl(stepMs);
      let postSnap;
      try {
        postSnap = await evalInPage(
          client,
          buildPostSubmitReceiptSnapshotExpression(selector),
          { timeoutMs: Math.min(timeoutMs, 4000) },
        );
      } catch (pollErr) {
        const msg = pollErr instanceof Error ? pollErr.message : String(pollErr);
        // Transient execution context loss during live HTTP 303/form navigation on open WS -> keep polling within bound
        if (/execution context was destroyed|cannot find context/i.test(msg) && !client.closed && (Date.now() - pollStart) < maxMs) {
          continue;
        }
        recordSubmitApprovalOutcome(root, guard.approval?.approval_id, {
          outcome: 'submission_uncertain',
          doNotRetry: true,
        }, { home });
        return {
          ok: false,
          dispatched: true,
          outcome: 'submission_uncertain',
          transport_interrupted: true,
          do_not_retry: true,
          approval: guard.approval,
          target_id: target.id || null,
          snapshot: lastSnap,
          error_code: classifyCdpError(pollErr),
          error: `Browser/WebSocket interrupted while waiting for confirmation (${msg}); retry blocked.`,
        };
      }

      if (isObj(postSnap)) {
        lastSnap = postSnap;
        const rv = verifySubmissionReceipt(postSnap.text || '', {
          modalClosed: Boolean(postSnap.modal_closed),
          url: postSnap.url || '',
          submitStillVisible: Boolean(postSnap.submit_still_visible),
          validationErrors: Array.isArray(postSnap.validation_errors) ? postSnap.validation_errors : [],
        });
        lastReceiptEval = rv;

        if (rv.confirmed === true) {
          recordSubmitApprovalOutcome(root, guard.approval?.approval_id, {
            outcome: 'submitted_confirmed',
            doNotRetry: true,
          }, { home });
          return {
            ok: true,
            dispatched: true,
            outcome: 'submitted_confirmed',
            do_not_retry: true,
            approval: guard.approval,
            target_id: target.id || null,
            url_before: inspected.url_before,
            url_after: postSnap.url || inspected.url_before,
            snapshot: postSnap,
            receipt_verification: rv,
          };
        }

        if (rv.outcome_class === 'confirmed_failure') {
          recordSubmitApprovalOutcome(root, guard.approval?.approval_id, {
            outcome: 'submission_failed',
            doNotRetry: false,
          }, { home });
          return {
            ok: false,
            dispatched: true,
            outcome: 'submission_failed',
            do_not_retry: false,
            approval: guard.approval,
            target_id: target.id || null,
            url_before: inspected.url_before,
            url_after: postSnap.url || inspected.url_before,
            snapshot: postSnap,
            receipt_verification: rv,
            error: rv.reason,
          };
        }

        if (rv.outcome_class === 'verification_gate') {
          recordSubmitApprovalOutcome(root, guard.approval?.approval_id, {
            outcome: 'submitted_unconfirmed',
            doNotRetry: true,
          }, { home });
          return {
            ok: false,
            dispatched: true,
            outcome: 'submitted_unconfirmed',
            do_not_retry: true,
            approval: guard.approval,
            target_id: target.id || null,
            url_before: inspected.url_before,
            url_after: postSnap.url || inspected.url_before,
            snapshot: postSnap,
            receipt_verification: rv,
            error: rv.reason,
          };
        }
      }

      if ((Date.now() - pollStart) >= maxMs) {
        const navigatedAway = Boolean(lastSnap?.url && normalizeApprovalUrl(lastSnap.url) !== urlBeforeNorm && !lastSnap?.submit_still_visible);
        const timeoutOutcome = navigatedAway ? 'submitted_unconfirmed' : 'submission_uncertain';
        recordSubmitApprovalOutcome(root, guard.approval?.approval_id, {
          outcome: timeoutOutcome,
          doNotRetry: true,
        }, { home });
        return {
          ok: false,
          dispatched: true,
          outcome: timeoutOutcome,
          timed_out: !navigatedAway,
          do_not_retry: true,
          approval: guard.approval,
          target_id: target.id || null,
          url_before: inspected.url_before,
          url_after: lastSnap?.url || inspected.url_before,
          snapshot: lastSnap,
          receipt_verification: lastReceiptEval,
          error: navigatedAway
            ? 'Application submitted and navigated away without authoritative confirmation evidence.'
            : 'Timed out waiting for submission confirmation; outcome uncertain and further retries blocked.',
        };
      }
    }
  } finally {
    await client.close().catch(() => {});
  }
}
