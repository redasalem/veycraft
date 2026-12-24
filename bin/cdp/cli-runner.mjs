// Auto-modularized from bin/cdp-ops.mjs (zero-dependency, strictly acyclic).
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { detectHeadlessBrowser, inspectChromeProfileState, migrateLegacyChromeProfile } from '../core-ops.mjs';
import { detectMachineCapabilities, evaluateBrowserSessionState, evaluateUniversalRuntime } from '../runtime-capabilities.mjs';
import { isObj } from '../fs-safety.mjs';
import { computeApplicationPayloadSha256, extractApplicationOrigin, findApplicationStateByJobId, normalizePdfBindingPath, transitionApplicationState } from '../application-state.mjs';
import { CDP_HOST, CDP_SUBCOMMANDS, DEFAULT_CDP_PORT, DEFAULT_LOGIN_URL, DEFAULT_MAX_CHARS, DEFAULT_TIMEOUT_MS, MIN_CDP_NODE_MAJOR, checkCdpRuntimeSupport, classifyCdpError, evaluateUploadVerificationState, isFileAcceptedByAcceptAttr, makeCdpError, sleep, validateCdpPort, validateLocalUploadPath, validateNavigationUrl, validateNavigationUrlAsync, validateReadOnlyCdpEvalExpression } from './validation.mjs';
import { buildInspectTargetForClickExpression, buildPostSubmitReceiptSnapshotExpression, buildPreUploadCheckExpression, buildSnapshotExpression, buildVerifyUploadDomExpression, buildWaitConditionExpression } from './expressions.mjs';
import { buildLoginFallbackCommand, closeCdpBrowser, connectToActiveTarget, detectNewCdpTarget, ensureCdpChrome, evalInPage, fetchCdpJson, httpRequestLocalCdp, isLocalPortAvailable, readRecordedCdpPort, reconnectCdpTarget, resolveChromeProfileDir, selectCdpTarget, sleepHumanJitter, surfaceCdpWindow, writeRecordedCdpSession } from './session.mjs';
import { checkWorkspaceCircuitBreaker, computeFormStateSha256, createSubmitApprovalGrant, evaluateCdpSubmitGuard, inferPlatformFromUrl, isLikelyFinalSubmitTarget, normalizeApprovalUrl, normalizeTargetLabel, recordSubmitApprovalOutcome, resolvePdfFileSha256IfPresent, validateUploadTriggerTarget, verifySubmissionReceipt, writeSubmissionClickReceipt } from './approvals.mjs';
import { clickCdpSelector, fillCdpSelector, parseFillManyInput } from './actions.mjs';

async function readAllStdinText(stdinStream = process.stdin) {
  if (!stdinStream) return '';
  const chunks = [];
  for await (const chunk of stdinStream) {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
  }
  return chunks.join('');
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
