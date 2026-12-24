// Auto-modularized from bin/cdp-ops.mjs (zero-dependency, strictly acyclic).
import os from 'node:os';
import { spawn } from 'node:child_process';
import { detectHeadlessBrowser } from '../core-ops.mjs';
import { isObj } from '../fs-safety.mjs';
import { DEFAULT_CDP_PORT, DEFAULT_MAX_CHARS, DEFAULT_TIMEOUT_MS, classifyCdpError, sleep } from './validation.mjs';
import { buildClickExpression, buildFillExpression, buildFindComboboxOptionExpression, buildInspectTargetForClickExpression, buildInspectTargetForFillExpression, buildPostSubmitReceiptSnapshotExpression, buildPrepareClearAndSelectExpression, buildRadioGroupSelectExpression, buildReadBackAndCommitFillExpression, buildSnapshotExpression } from './expressions.mjs';
import { connectToActiveTarget, evalInPage, httpRequestLocalCdp } from './session.mjs';
import { checkWorkspaceCircuitBreaker, evaluateCdpSubmitGuard, isLikelyFinalSubmitTarget, normalizeApprovalUrl, recordSubmitApprovalOutcome, verifySubmissionReceipt } from './approvals.mjs';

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
