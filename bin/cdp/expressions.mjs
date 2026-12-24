// Auto-modularized from bin/cdp-ops.mjs (zero-dependency, strictly acyclic).
import { DEFAULT_MAX_CHARS } from './validation.mjs';

export function buildPreUploadCheckExpression(selector) {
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

export function buildVerifyUploadDomExpression({ selector = null, triggerSelector = null, expectedName = '', dispatchEvents = true } = {}) {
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


export function buildSnapshotExpression(maxChars, { fieldsOnly = false } = {}) {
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

export function buildClickExpression(selector) {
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

export function buildFillExpression(selector, value) {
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

export function buildInspectTargetForClickExpression(selector) {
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

export function buildPostSubmitReceiptSnapshotExpression(submitSelector = '') {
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

export function buildInspectTargetForFillExpression(selector) {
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

export function buildFindComboboxOptionExpression(value) {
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

export function buildPrepareClearAndSelectExpression(selector) {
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

export function buildReadBackAndCommitFillExpression(selector, { dispatchChange = true } = {}) {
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


export function buildWaitConditionExpression({ selector = null, text = null, urlSubstr = null } = {}) {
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


export function buildRadioGroupSelectExpression(selector, value) {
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
