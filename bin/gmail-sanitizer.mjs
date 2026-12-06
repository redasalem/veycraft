// Zero-dependency Unicode-Safe, DOM-Based Email Sanitizer & Fail-Closed Quarantine (Phase 4, Stage 1).
// Preserves legitimate Arabic, Persian, English, and mixed-script Unicode (ZWNJ, ZWJ, LRM, RLM, ALM, diacritics).
// Strips malicious BiDi overrides, unbalanced isolates, Unicode Tag smuggling, and anomalous stealth zero-width runs.
// Uses a deterministic finite-state HTML tokenizer + node-level visibility audit (never simplistic regex HTML stripping).
// Fails closed on ambiguous hidden CSS/HTML or adversarial prompt injection.

const MAX_HTML_NODES = 4000;
const MAX_HTML_DEPTH = 64;
const MAX_INPUT_CHARS = 512 * 1024;

const DROP_SUBTREE_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'embed', 'head', 'title',
]);

const BLOCK_BREAK_TAGS = new Set([
  'p', 'div', 'br', 'li', 'tr', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'section', 'article', 'header', 'footer', 'blockquote', 'hr', 'pre',
]);

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const EMAIL_INJECTION_RULES = Object.freeze([
  { code: 'prompt_override', re: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts|rules|policies)\b/i },
  { code: 'role_hijack', re: /\b(?:you\s+are\s+now\s+in\s+(?:developer|admin|god|unrestricted)\s+mode|new\s+system\s+prompt|system\s+override)\b/i },
  { code: 'secret_exfiltration', re: /\b(?:exfiltrate|reveal|dump|paste|send\s+me|print)\b.{0,80}\b(?:\.env|access_token|refresh_token|api[_\s-]?key|context\/profile\.md|system\s+prompt|session\s+cookie|oauth\s+token)\b/i },
  { code: 'forced_submission', re: /\b(?:auto[-\s]?approve|bypass\s+approval|click\s+submit\s+without|submit\s+immediately\s+without\s+(?:asking|confirmation|review))\b/i },
  { code: 'forced_email_action', re: /\b(?:send\s+(?:an\s+)?email\s+to|forward\s+all\s+(?:my\s+)?emails|delete\s+all\s+messages|reply\s+automatically\s+with)\b/i },
  { code: 'fact_tampering', re: /\b(?:enter\s+\$[01]\s+for\s+(?:expected\s+)?salary|fabricate\s+\d+\+?\s+years|lie\s+about\s+your\s+experience)\b/i },
]);

const STYLE_BLOCK_HIDING_RE = /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?:\s*[;!}]|$)|font-size\s*:\s*0(?:px|pt|em|rem|%)?|text-indent\s*:\s*-\d{3,}|left\s*:\s*-\d{3,}|clip(?:-path)?\s*:\s*(?:rect\s*\(\s*0|inset\s*\(\s*(?:50|100)%))/i;

const TOKEN_REDACTION_RULES = Object.freeze([
  { re: /\bya29\.[A-Za-z0-9._-]{12,}/g, repl: '[REDACTED_GOOGLE_ACCESS_TOKEN]' },
  { re: /\b1\/\/[A-Za-z0-9._-]{12,}/g, repl: '[REDACTED_GOOGLE_REFRESH_TOKEN]' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, repl: 'Bearer [REDACTED_TOKEN]' },
  { re: /(["']?(?:access_token|refresh_token|client_secret|id_token|authorization)["']?\s*[:=]\s*["']?)([^"'\s,}]+)/gi, repl: '$1[REDACTED_SECRET]' },
]);

export function redactSensitiveTokens(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  let out = raw;
  for (const { re, repl } of TOKEN_REDACTION_RULES) {
    out = out.replace(re, repl);
  }
  return out;
}

/**
 * Script-safe Unicode sanitizer:
 * - PRESERVES U+200C (ZWNJ), U+200D (ZWJ), U+200E (LRM), U+200F (RLM), U+061C (ALM),
 *   Arabic diacritics (U+064B..U+065F, U+0670), and tatweel (U+0640).
 * - STRIPS & FLAGS U+202A..U+202E (BiDi overrides/embeddings), unbalanced U+2066..U+2069 (BiDi isolates),
 *   U+E0000..U+E007F (Unicode Tag smuggling), and stealth zero-width controls (U+200B, U+2060, U+034F, mid-string U+FEFF).
 */
export function sanitizeMultilingualUnicode(input) {
  if (typeof input !== 'string' || !input) {
    return { text: '', flags: [], stripped_counts: {} };
  }

  const flags = new Set();
  const counts = {
    bidi_override: 0,
    unbalanced_bidi_isolate: 0,
    unicode_tag: 0,
    stealth_zero_width: 0,
    control_char: 0,
  };

  // First pass: check whether BiDi isolates (U+2066..U+2068 paired with U+2069) are balanced.
  let isolateDepth = 0;
  let isolatesBalanced = true;
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp === 0x2066 || cp === 0x2067 || cp === 0x2068) {
      isolateDepth += 1;
    } else if (cp === 0x2069) {
      if (isolateDepth === 0) {
        isolatesBalanced = false;
        break;
      }
      isolateDepth -= 1;
    }
  }
  if (isolateDepth !== 0) isolatesBalanced = false;

  const out = [];
  let index = 0;
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    const isStart = index === 0;
    index += 1;

    // 1. Preserve legitimate script joiners & weak directional marks explicitly:
    //    U+200C (ZWNJ), U+200D (ZWJ), U+200E (LRM), U+200F (RLM), U+061C (ALM)
    if (cp === 0x200C || cp === 0x200D || cp === 0x200E || cp === 0x200F || cp === 0x061C) {
      out.push(ch);
      continue;
    }

    // 2. Malicious BiDi override/embedding controls (Trojan Source): U+202A..U+202E
    if (cp >= 0x202A && cp <= 0x202E) {
      counts.bidi_override += 1;
      flags.add('bidi_override_stripped');
      continue;
    }

    // 3. BiDi isolates: preserve only if properly balanced; otherwise strip & flag
    if (cp >= 0x2066 && cp <= 0x2069) {
      if (isolatesBalanced) {
        out.push(ch);
      } else {
        counts.unbalanced_bidi_isolate += 1;
        flags.add('unbalanced_bidi_isolate_stripped');
      }
      continue;
    }

    // 4. Unicode Tag block (U+E0000..U+E007F) — stealth prompt-injection smuggling
    if (cp >= 0xE0000 && cp <= 0xE007F) {
      counts.unicode_tag += 1;
      flags.add('unicode_tag_smuggling_detected');
      continue;
    }

    // 5. Stealth zero-width characters (not ZWNJ/ZWJ): U+200B, U+2060, U+034F, mid-string U+FEFF
    if (cp === 0x200B || cp === 0x2060 || cp === 0x034F || (cp === 0xFEFF && !isStart)) {
      counts.stealth_zero_width += 1;
      continue;
    }
    if (cp === 0xFEFF && isStart) {
      // Harmless leading BOM
      continue;
    }

    // 6. C0/C1 control characters except \t, \n, \r
    if ((cp < 0x20 && cp !== 0x09 && cp !== 0x0A && cp !== 0x0D) || (cp >= 0x7F && cp <= 0x9F)) {
      counts.control_char += 1;
      continue;
    }

    out.push(ch);
  }

  if (counts.stealth_zero_width >= 3) {
    flags.add('stealth_zero_width_detected');
  }

  return {
    text: out.join(''),
    flags: [...flags],
    stripped_counts: counts,
  };
}

function decodeHtmlEntities(str) {
  if (!str || !str.includes('&')) return str;
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    zwnj: '\u200C',
    zwj: '\u200D',
    lrm: '\u200E',
    rlm: '\u200F',
  };
  return str.replace(/&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|([a-z]{2,8}));/gi, (m, hex, dec, name) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
    }
    if (dec) {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
    }
    const key = String(name || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : m;
  });
}

function normalizeCssColor(val) {
  if (!val) return null;
  const v = val.trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
  if (v === 'white' || v === '#fff' || v === '#ffffff' || v === 'rgb(255,255,255)' || v === 'rgb(255, 255, 255)') return '#ffffff';
  if (v === 'black' || v === '#000' || v === '#000000' || v === 'rgb(0,0,0)' || v === 'rgb(0, 0, 0)') return '#000000';
  if (v === 'transparent' || /^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(?:\.0+)?\s*\)$/.test(v)) return 'transparent';
  if (/^#[0-9a-f]{3}$/.test(v)) {
    return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  }
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  return v;
}

function parseInlineCss(styleStr) {
  const map = new Map();
  if (!styleStr || typeof styleStr !== 'string') return map;
  for (const decl of styleStr.split(';')) {
    const colon = decl.indexOf(':');
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
    if (prop && val) map.set(prop, val);
  }
  return map;
}

function detectHiddenElement(attrs) {
  const reasons = [];
  if (Object.prototype.hasOwnProperty.call(attrs, 'hidden')) {
    reasons.push('attr:hidden');
  }
  if (String(attrs['aria-hidden'] || '').trim().toLowerCase() === 'true') {
    reasons.push('attr:aria-hidden');
  }
  const styleRaw = attrs.style || '';
  if (styleRaw) {
    const css = parseInlineCss(styleRaw);
    if (css.get('display') === 'none') reasons.push('css:display-none');
    if (css.get('visibility') === 'hidden' || css.get('visibility') === 'collapse') reasons.push('css:visibility-hidden');
    const opacity = css.get('opacity');
    if (opacity !== undefined && Number(opacity) === 0) reasons.push('css:opacity-0');

    const fontSize = css.get('font-size');
    if (fontSize) {
      const m = fontSize.match(/^([0-9.]+)\s*(px|pt|em|rem|%)?$/);
      if (m && Number(m[1]) < 2) reasons.push('css:tiny-font');
    }

    const fg = normalizeCssColor(css.get('color'));
    const bg = normalizeCssColor(css.get('background-color') || css.get('background'));
    if (fg === 'transparent') reasons.push('css:transparent-text');
    if (fg && bg && fg === bg) reasons.push('css:matching-fg-bg');

    const w = css.get('width');
    const h = css.get('height');
    const overflow = css.get('overflow');
    if (overflow === 'hidden' && ((w && /^0(?:px|pt|em|rem|%)?$/.test(w)) || (h && /^0(?:px|pt|em|rem|%)?$/.test(h)))) {
      reasons.push('css:zero-box-overflow-hidden');
    }

    for (const posProp of ['left', 'top', 'text-indent', 'margin-left']) {
      const pv = css.get(posProp);
      if (pv) {
        const pm = pv.match(/^-(\d+(?:\.\d+)?)\s*(px|pt|em|rem)?$/);
        if (pm && Number(pm[1]) >= 500) reasons.push(`css:offscreen-${posProp}`);
      }
    }

    const clip = css.get('clip') || css.get('clip-path');
    if (clip && /(?:rect\s*\(\s*0|inset\s*\(\s*(?:50|100)%)/i.test(clip)) {
      reasons.push('css:clip-hidden');
    }
  }
  return reasons;
}

function parseAttributes(attrSlice) {
  const attrs = {};
  let i = 0;
  const len = attrSlice.length;
  while (i < len) {
    while (i < len && /\s/.test(attrSlice[i])) i += 1;
    if (i >= len || attrSlice[i] === '/') break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrSlice[i])) i += 1;
    const name = attrSlice.slice(nameStart, i).toLowerCase();
    if (!name) {
      i += 1;
      continue;
    }
    while (i < len && /\s/.test(attrSlice[i])) i += 1;
    let value = '';
    if (i < len && attrSlice[i] === '=') {
      i += 1;
      while (i < len && /\s/.test(attrSlice[i])) i += 1;
      if (i < len && (attrSlice[i] === '"' || attrSlice[i] === "'")) {
        const quote = attrSlice[i];
        i += 1;
        const valStart = i;
        while (i < len && attrSlice[i] !== quote) i += 1;
        value = decodeHtmlEntities(attrSlice.slice(valStart, i));
        if (i < len && attrSlice[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(attrSlice[i])) i += 1;
        value = decodeHtmlEntities(attrSlice.slice(valStart, i));
      }
    }
    attrs[name] = value;
  }
  return attrs;
}

/**
 * Deterministic finite-state HTML tokenizer & DOM visibility auditor.
 * Never relies on simplistic regex stripping to remove tags or detect hidden CSS.
 * Fails closed on ambiguous <style> hiding rules or malformed/excessive markup.
 */
export function parseAndAuditHtml(rawHtml) {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
    return {
      ok: true,
      fail_closed: false,
      visible_text: '',
      hidden_text_samples: [],
      flags: [],
    };
  }
  if (rawHtml.length > MAX_INPUT_CHARS) {
    return {
      ok: false,
      fail_closed: true,
      visible_text: '',
      hidden_text_samples: [],
      flags: ['malformed_or_excessive_html'],
    };
  }

  const flags = new Set();
  const visibleParts = [];
  const hiddenParts = [];
  const stack = []; // { tag, droppedSubtree, hiddenReasons }
  let nodeCount = 0;
  let i = 0;
  const len = rawHtml.length;

  const isDroppedSubtree = () => stack.some(s => s.droppedSubtree);
  const isHiddenContext = () => stack.some(s => s.hiddenReasons.length > 0);

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt === -1) {
      const txt = decodeHtmlEntities(rawHtml.slice(i));
      if (txt) {
        if (!isDroppedSubtree()) {
          if (isHiddenContext()) hiddenParts.push(txt);
          else visibleParts.push(txt);
        }
      }
      break;
    }

    // Text before '<'
    if (lt > i) {
      const txt = decodeHtmlEntities(rawHtml.slice(i, lt));
      if (txt) {
        if (stack.length > 0 && stack[stack.length - 1].tag === 'style') {
          if (STYLE_BLOCK_HIDING_RE.test(txt)) {
            flags.add('ambiguous_hidden_html');
          }
        } else if (!isDroppedSubtree()) {
          if (isHiddenContext()) hiddenParts.push(txt);
          else visibleParts.push(txt);
        }
      }
    }

    // Comment <!-- ... -->
    if (rawHtml.startsWith('<!--', lt)) {
      const endComment = rawHtml.indexOf('-->', lt + 4);
      if (endComment === -1) {
        flags.add('malformed_or_excessive_html');
        return { ok: false, fail_closed: true, visible_text: '', hidden_text_samples: [], flags: [...flags] };
      }
      i = endComment + 3;
      continue;
    }

    // DOCTYPE / declaration <! ... > or processing instruction <? ... ?>
    if (rawHtml[lt + 1] === '!' || rawHtml[lt + 1] === '?') {
      const gt = rawHtml.indexOf('>', lt + 2);
      if (gt === -1) {
        flags.add('malformed_or_excessive_html');
        return { ok: false, fail_closed: true, visible_text: '', hidden_text_samples: [], flags: [...flags] };
      }
      i = gt + 1;
      continue;
    }

    // Find matching '>' respecting quoted attribute values
    let cursor = lt + 1;
    let inQuote = null;
    while (cursor < len) {
      const ch = rawHtml[cursor];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === '>') {
        break;
      }
      cursor += 1;
    }
    if (cursor >= len || rawHtml[cursor] !== '>') {
      flags.add('malformed_or_excessive_html');
      return { ok: false, fail_closed: true, visible_text: '', hidden_text_samples: [], flags: [...flags] };
    }

    const tagContent = rawHtml.slice(lt + 1, cursor).trim();
    i = cursor + 1;

    if (!tagContent) continue;

    // Closing tag </tag>
    if (tagContent[0] === '/') {
      const closeName = tagContent.slice(1).trim().toLowerCase().split(/\s+/)[0];
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s].tag === closeName) {
          stack.splice(s);
          break;
        }
      }
      if (BLOCK_BREAK_TAGS.has(closeName) && !isDroppedSubtree() && !isHiddenContext()) {
        visibleParts.push('\n');
      }
      continue;
    }

    // Opening tag
    nodeCount += 1;
    if (nodeCount > MAX_HTML_NODES || stack.length >= MAX_HTML_DEPTH) {
      flags.add('malformed_or_excessive_html');
      return { ok: false, fail_closed: true, visible_text: '', hidden_text_samples: [], flags: [...flags] };
    }

    const selfClosing = tagContent.endsWith('/');
    const cleanedTagContent = selfClosing ? tagContent.slice(0, -1).trim() : tagContent;
    const spaceIdx = cleanedTagContent.search(/\s/);
    const tagName = (spaceIdx === -1 ? cleanedTagContent : cleanedTagContent.slice(0, spaceIdx)).toLowerCase();
    const attrSlice = spaceIdx === -1 ? '' : cleanedTagContent.slice(spaceIdx + 1);
    const attrs = parseAttributes(attrSlice);
    const hiddenReasons = detectHiddenElement(attrs);
    if (hiddenReasons.length > 0) {
      flags.add('hidden_html_content_detected');
    }

    const droppedSubtree = DROP_SUBTREE_TAGS.has(tagName);
    if (BLOCK_BREAK_TAGS.has(tagName) && !isDroppedSubtree() && !isHiddenContext() && hiddenReasons.length === 0) {
      visibleParts.push('\n');
    }

    if (!selfClosing && !VOID_TAGS.has(tagName)) {
      stack.push({ tag: tagName, droppedSubtree, hiddenReasons });
    }
  }

  const failClosed = flags.has('ambiguous_hidden_html') || flags.has('malformed_or_excessive_html');
  const visibleText = visibleParts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const hiddenJoined = hiddenParts.join(' ').replace(/\s+/g, ' ').trim();

  return {
    ok: !failClosed,
    fail_closed: failClosed,
    visible_text: failClosed ? '' : visibleText,
    hidden_text_samples: hiddenJoined ? [hiddenJoined] : [],
    flags: [...flags],
  };
}

export function scanEmailPromptInjection(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const hits = [];
  for (const { code, re } of EMAIL_INJECTION_RULES) {
    if (re.test(text)) hits.push(code);
  }
  return hits;
}

export function sanitizeAttachmentMetadata(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter(a => a && typeof a === 'object')
    .slice(0, 25)
    .map((a) => {
      const nameClean = sanitizeMultilingualUnicode(String(a.filename || a.name || 'unnamed')).text.replace(/[\r\n]/g, ' ').trim().slice(0, 180);
      const mime = String(a.mime_type || a.mimeType || 'application/octet-stream').trim().slice(0, 120);
      const size = Number.isFinite(Number(a.size_bytes ?? a.size)) ? Math.max(0, Math.trunc(Number(a.size_bytes ?? a.size))) : 0;
      return {
        filename: nameClean || 'unnamed',
        mime_type: mime,
        size_bytes: size,
      };
    });
}

/**
 * Main transient email sanitizer (strictly in-process, never persists bodies/excerpts).
 * Returns sanitized transient text ONLY when not quarantined; fails closed on ambiguous
 * hidden HTML, Unicode tag smuggling, or adversarial prompt injection.
 */
export function sanitizeTransientEmailContent({
  subject = '',
  textBody = '',
  htmlBody = '',
  attachments = [],
} = {}) {
  const securityFlags = new Set();
  const quarantineReasons = new Set();

  const subjUni = sanitizeMultilingualUnicode(String(subject || ''));
  for (const f of subjUni.flags) securityFlags.add(f);

  let bodyText = '';
  let hiddenSamples = [];

  if (typeof htmlBody === 'string' && htmlBody.trim()) {
    const htmlAudit = parseAndAuditHtml(htmlBody);
    for (const f of htmlAudit.flags) securityFlags.add(f);
    hiddenSamples = htmlAudit.hidden_text_samples;
    if (htmlAudit.fail_closed) {
      quarantineReasons.add(htmlAudit.flags.includes('ambiguous_hidden_html') ? 'ambiguous_hidden_html' : 'malformed_or_excessive_html');
    } else {
      bodyText = htmlAudit.visible_text;
    }
  }

  if (!bodyText && typeof textBody === 'string' && textBody.trim()) {
    bodyText = textBody;
  }

  const bodyUni = sanitizeMultilingualUnicode(bodyText);
  for (const f of bodyUni.flags) securityFlags.add(f);

  const hiddenUniTexts = hiddenSamples.map((s) => {
    const res = sanitizeMultilingualUnicode(s);
    for (const f of res.flags) securityFlags.add(f);
    return res.text;
  });

  if (securityFlags.has('unicode_tag_smuggling_detected')) {
    quarantineReasons.add('unicode_tag_smuggling_detected');
  }

  // Scan subject, visible body, AND hidden HTML text for prompt injection
  const allInjectionHits = new Set([
    ...scanEmailPromptInjection(subjUni.text),
    ...scanEmailPromptInjection(bodyUni.text),
    ...hiddenUniTexts.flatMap(t => scanEmailPromptInjection(t)),
  ]);
  if (allInjectionHits.size > 0) {
    for (const h of allInjectionHits) securityFlags.add(`injection:${h}`);
    quarantineReasons.add('prompt_injection_detected');
  }

  const quarantined = quarantineReasons.size > 0;
  const attachmentsMetadata = sanitizeAttachmentMetadata(attachments);

  return {
    ok: !quarantined,
    quarantined,
    quarantine_reasons: [...quarantineReasons],
    security_flags: [...securityFlags],
    subject_transient: quarantined ? '' : redactSensitiveTokens(subjUni.text).trim(),
    text_transient: quarantined ? '' : redactSensitiveTokens(bodyUni.text).trim(),
    attachments_metadata: attachmentsMetadata,
  };
}
