// Auto-modularized from bin/cdp-ops.mjs (zero-dependency, strictly acyclic).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePreSubmitGate } from '../career-intelligence.mjs';
import { isObj, isWithinDir, matchesAnyAllowedDomain, parseValidatedHttpUrl, refuseSymlink, writeAtomic } from '../fs-safety.mjs';
import { computeApplicationPayloadSha256, extractApplicationOrigin, findApplicationStateByJobId, invalidateSubmitApprovalsForJob, normalizePdfBindingPath, parseExplicitSubmitAuthorization } from '../application-state.mjs';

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

export function checkWorkspaceCircuitBreaker(root, rawUrl, { home = os.homedir(), nowMs = Date.now() } = {}) {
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

export function normalizeTargetLabel(str) {
  return String(str || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

const FORM_STATE_SHA256_RE = /^[0-9a-f]{64}$/i;
const ALLOWED_APPROVAL_CONFIRM_SOURCES = new Set(['interactive_tty', 'explicit_user_response']);

export function resolvePdfFileSha256IfPresent(root, cvPath, { home = os.homedir() } = {}) {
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

export function writeSubmissionClickReceipt(root, payload, { home = os.homedir() } = {}) {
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
