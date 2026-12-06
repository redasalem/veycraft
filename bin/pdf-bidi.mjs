// Zero-dependency Unicode Bidirectional Algorithm (UAX #9) & Arabic Contextual Shaping Engine
// for Veycraft's Native PDF CV Renderer.
//
// Responsibilities:
// 1. Arabic contextual shaping (isolated / initial / medial / final forms + mandatory Lam-Alef
//    ligatures U+FEF5..U+FEFC + Kashida U+0640 + transparent combining marks) while preserving
//    the exact canonical logical Unicode mapping for every emitted glyph (for PDF /ToUnicode CMap).
// 2. UAX #9 Bidirectional resolution: character classes (L, R, AL, EN, AN, ES, ET, CS, NSM, BN,
//    WS, ON), paragraph base direction detection (P2/P3), weak-type resolution (W1-W7 for numbers,
//    dates, emails, URLs, phone numbers), neutral resolution (N1-N2), implicit levels (I1-I2),
//    mirroring of paired brackets on RTL runs, and visual run ordering while preserving logical
//    reading order for ATS text extraction.

export const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

// Arabic contextual forms table: baseCodePoint -> [isolated, final, initial, medial]
// null means that letter is right-joining only (does not join to the following letter).
const ARABIC_FORMS = new Map([
  [0x0621, [0xFE80, null, null, null]], // HAMZA
  [0x0622, [0xFE81, 0xFE82, null, null]], // ALEF WITH MADDA ABOVE
  [0x0623, [0xFE83, 0xFE84, null, null]], // ALEF WITH HAMZA ABOVE
  [0x0624, [0xFE85, 0xFE86, null, null]], // WAW WITH HAMZA ABOVE
  [0x0625, [0xFE87, 0xFE88, null, null]], // ALEF WITH HAMZA BELOW
  [0x0626, [0xFE89, 0xFE8A, 0xFE8B, 0xFE8C]], // YEH WITH HAMZA ABOVE
  [0x0627, [0xFE8D, 0xFE8E, null, null]], // ALEF
  [0x0628, [0xFE8F, 0xFE90, 0xFE91, 0xFE92]], // BEH
  [0x0629, [0xFE93, 0xFE94, null, null]], // TEH MARBUTA
  [0x062A, [0xFE95, 0xFE96, 0xFE97, 0xFE98]], // TEH
  [0x062B, [0xFE99, 0xFE9A, 0xFE9B, 0xFE9C]], // THEH
  [0x062C, [0xFE9D, 0xFE9E, 0xFE9F, 0xFEA0]], // JEEM
  [0x062D, [0xFEA1, 0xFEA2, 0xFEA3, 0xFEA4]], // HAH
  [0x062E, [0xFEA5, 0xFEA6, 0xFEA7, 0xFEA8]], // KHAH
  [0x062F, [0xFEA9, 0xFEAA, null, null]], // DAL
  [0x0630, [0xFEAB, 0xFEAC, null, null]], // THAL
  [0x0631, [0xFEAD, 0xFEAE, null, null]], // REH
  [0x0632, [0xFEAF, 0xFEB0, null, null]], // ZAIN
  [0x0633, [0xFEB1, 0xFEB2, 0xFEB3, 0xFEB4]], // SEEN
  [0x0634, [0xFEB5, 0xFEB6, 0xFEB7, 0xFEB8]], // SHEEN
  [0x0635, [0xFEB9, 0xFEBA, 0xFEBB, 0xFEBC]], // SAD
  [0x0636, [0xFEBD, 0xFEBE, 0xFEBF, 0xFEC0]], // DAD
  [0x0637, [0xFEC1, 0xFEC2, 0xFEC3, 0xFEC4]], // TAH
  [0x0638, [0xFEC5, 0xFEC6, 0xFEC7, 0xFEC8]], // ZAH
  [0x0639, [0xFEC9, 0xFECA, 0xFECB, 0xFECC]], // AIN
  [0x063A, [0xFECD, 0xFECE, 0xFECF, 0xFED0]], // GHAIN
  [0x0640, [0x0640, 0x0640, 0x0640, 0x0640]], // TATWEEL (KASHIDA) - dual-joining
  [0x0641, [0xFED1, 0xFED2, 0xFED3, 0xFED4]], // FEH
  [0x0642, [0xFED5, 0xFED6, 0xFED7, 0xFED8]], // QAF
  [0x0643, [0xFED9, 0xFEDA, 0xFEDB, 0xFEDC]], // KAF
  [0x0644, [0xFEDD, 0xFEDE, 0xFEDF, 0xFEE0]], // LAM
  [0x0645, [0xFEE1, 0xFEE2, 0xFEE3, 0xFEE4]], // MEEM
  [0x0646, [0xFEE5, 0xFEE6, 0xFEE7, 0xFEE8]], // NOON
  [0x0647, [0xFEE9, 0xFEEA, 0xFEEB, 0xFEEC]], // HEH
  [0x0648, [0xFEED, 0xFEEE, null, null]], // WAW
  [0x0649, [0xFEEF, 0xFEF0, null, null]], // ALEF MAKSURA
  [0x064A, [0xFEF1, 0xFEF2, 0xFEF3, 0xFEF4]], // YEH
  // Common extended Arabic/Persian letters
  [0x0671, [0xFB50, 0xFB51, null, null]], // ALEF WASLA
  [0x067E, [0xFB56, 0xFB57, 0xFB58, 0xFB59]], // PEH
  [0x0686, [0xFB7A, 0xFB7B, 0xFB7C, 0xFB7D]], // TCHEH
  [0x0698, [0xFB8A, 0xFB8B, null, null]], // JEH
  [0x06A9, [0xFB8E, 0xFB8F, 0xFB90, 0xFB91]], // KEHEH
  [0x06AF, [0xFB92, 0xFB93, 0xFB94, 0xFB95]], // GAF
  [0x06CC, [0xFBFC, 0xFBFD, 0xFBFE, 0xFBFF]], // FARSI YEH
]);

// Mandatory Lam-Alef ligatures: alefCodePoint -> [isolatedForm, finalForm]
const LAM_ALEF_LIGATURES = new Map([
  [0x0622, [0xFEF5, 0xFEF6]], // LAM WITH ALEF WITH MADDA ABOVE
  [0x0623, [0xFEF7, 0xFEF8]], // LAM WITH ALEF WITH HAMZA ABOVE
  [0x0625, [0xFEF9, 0xFEFA]], // LAM WITH ALEF WITH HAMZA BELOW
  [0x0627, [0xFEFB, 0xFEFC]], // LAM WITH ALEF
]);

const MIRROR_MAP = new Map([
  ['(', ')'], [')', '('],
  ['[', ']'], [']', '['],
  ['{', '}'], ['}', '{'],
  ['<', '>'], ['>', '<'],
  ['\u00AB', '\u00BB'], ['\u00BB', '\u00AB'],
  ['\u2039', '\u203A'], ['\u203A', '\u2039'],
]);

const OPEN_TO_CLOSE_BRACKET = new Map([
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['<', '>'],
  ['\u00AB', '\u00BB'],
  ['\u2039', '\u203A'],
]);

const CLOSE_TO_OPEN_BRACKET = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
  ['>', '<'],
  ['\u00BB', '\u00AB'],
  ['\u203A', '\u2039'],
]);

function isTransparentArabicMark(cp) {
  return (
    (cp >= 0x0610 && cp <= 0x061A) ||
    (cp >= 0x064B && cp <= 0x065F) ||
    cp === 0x0670 ||
    (cp >= 0x06D6 && cp <= 0x06DC) ||
    (cp >= 0x06DF && cp <= 0x06E4) ||
    (cp >= 0x06E7 && cp <= 0x06E8) ||
    (cp >= 0x06EA && cp <= 0x06ED) ||
    cp === 0x200D || // ZWJ handled explicitly below
    cp === 0x200C
  );
}

function canJoinAfter(cp) {
  if (cp === 0x200D) return true; // ZWJ
  const forms = ARABIC_FORMS.get(cp);
  return Boolean(forms && forms[2] !== null);
}

function canJoinBefore(cp) {
  if (cp === 0x200D) return true; // ZWJ
  const forms = ARABIC_FORMS.get(cp);
  return Boolean(forms && forms[1] !== null);
}

/**
 * Shape an Arabic/mixed string into an array of shaped glyph descriptors:
 *   { displayCp: number, logicalText: string }
 * Each descriptor knows BOTH the visual glyph codepoint (Presentation Forms-B or base)
 * and the exact canonical logical Unicode string it represents (e.g., Lam-Alef ligature
 * maps displayCp 0xFEFB -> logicalText "\u0644\u0627").
 */
export function shapeArabicRun(text, { mirrorBrackets = false } = {}) {
  const cps = [...String(text || '')].map(ch => ch.codePointAt(0));
  const out = [];

  const findPrevNonTransparent = (idx) => {
    for (let k = idx - 1; k >= 0; k--) {
      const c = cps[k];
      if (c === 0x200C) return -1; // ZWNJ breaks joining
      if (c === 0x200D) return c;
      if (isTransparentArabicMark(c)) continue;
      return c;
    }
    return -1;
  };

  const findNextNonTransparent = (idx) => {
    for (let k = idx + 1; k < cps.length; k++) {
      const c = cps[k];
      if (c === 0x200C) return -1;
      if (c === 0x200D) return c;
      if (isTransparentArabicMark(c)) continue;
      return c;
    }
    return -1;
  };

  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i];

    // Strip invisible zero-width joiners from emitted glyphs after joining checks
    if (cp === 0x200C || cp === 0x200D) continue;

    // Mandatory Lam-Alef ligature check (ignoring transparent marks between Lam and Alef)
    if (cp === 0x0644) {
      let nextIdx = i + 1;
      const betweenMarks = [];
      while (nextIdx < cps.length && isTransparentArabicMark(cps[nextIdx]) && cps[nextIdx] !== 0x200C && cps[nextIdx] !== 0x200D) {
        betweenMarks.push(cps[nextIdx]);
        nextIdx++;
      }
      if (nextIdx < cps.length && LAM_ALEF_LIGATURES.has(cps[nextIdx])) {
        const alefCp = cps[nextIdx];
        const prevCp = findPrevNonTransparent(i);
        const joinsPrev = prevCp >= 0 && canJoinAfter(prevCp);
        const [isolLig, finaLig] = LAM_ALEF_LIGATURES.get(alefCp);
        const logicalText = String.fromCodePoint(cp, ...betweenMarks, alefCp);
        out.push({
          displayCp: joinsPrev ? finaLig : isolLig,
          logicalText,
        });
        i = nextIdx;
        continue;
      }
    }

    const forms = ARABIC_FORMS.get(cp);
    if (forms) {
      const prevCp = findPrevNonTransparent(i);
      const nextCp = findNextNonTransparent(i);
      const joinsPrev = prevCp >= 0 && canJoinAfter(prevCp) && forms[1] !== null;
      const joinsNext = nextCp >= 0 && canJoinBefore(nextCp) && forms[2] !== null;

      let displayCp = forms[0];
      if (joinsPrev && joinsNext && forms[3] !== null) displayCp = forms[3];
      else if (joinsPrev && forms[1] !== null) displayCp = forms[1];
      else if (joinsNext && forms[2] !== null) displayCp = forms[2];

      out.push({
        displayCp,
        logicalText: String.fromCodePoint(cp),
      });
      continue;
    }

    const ch = String.fromCodePoint(cp);
    if (mirrorBrackets && MIRROR_MAP.has(ch)) {
      out.push({
        displayCp: MIRROR_MAP.get(ch).codePointAt(0),
        logicalText: ch,
      });
    } else {
      out.push({
        displayCp: cp,
        logicalText: ch,
      });
    }
  }

  return out;
}

// ---------------- UAX #9 Unicode Bidirectional Algorithm ----------------

export function getBidiClass(cp) {
  // Arabic letters (AL)
  if (
    (cp >= 0x0608 && cp <= 0x0608) ||
    cp === 0x060B ||
    cp === 0x060D ||
    (cp >= 0x061B && cp <= 0x064A) ||
    (cp >= 0x066D && cp <= 0x066F) ||
    (cp >= 0x0671 && cp <= 0x06D5) ||
    (cp >= 0x06E5 && cp <= 0x06E6) ||
    (cp >= 0x06EE && cp <= 0x06EF) ||
    (cp >= 0x06FA && cp <= 0x06FF) ||
    (cp >= 0x0750 && cp <= 0x077F) ||
    (cp >= 0x08A0 && cp <= 0x08FF) ||
    (cp >= 0xFB50 && cp <= 0xFDFF) ||
    (cp >= 0xFE70 && cp <= 0xFEFC)
  ) {
    return 'AL';
  }
  // Hebrew / other strong R
  if (cp >= 0x0590 && cp <= 0x05FF) return 'R';
  // Arabic-Indic numbers (AN)
  if ((cp >= 0x0660 && cp <= 0x0669) || (cp >= 0x06F0 && cp <= 0x06F9)) return 'AN';
  // European numbers (EN)
  if (cp >= 0x0030 && cp <= 0x0039) return 'EN';
  // Non-spacing marks (NSM)
  if (isTransparentArabicMark(cp) || (cp >= 0x0300 && cp <= 0x036F)) return 'NSM';
  // European number separators (ES)
  if (cp === 0x002B || cp === 0x002D) return 'ES'; // + -
  // European number terminators (ET)
  if (cp === 0x0023 || cp === 0x0024 || cp === 0x0025 || cp === 0x00A2 || cp === 0x00A3 || cp === 0x00A5 || cp === 0x20AC) return 'ET';
  // Common number separators (CS)
  if (cp === 0x002C || cp === 0x002E || cp === 0x002F || cp === 0x003A || cp === 0x00A0 || cp === 0x060C) return 'CS';
  // Whitespace (WS)
  if (cp === 0x0020 || cp === 0x0009 || cp === 0x000C || (cp >= 0x2000 && cp <= 0x200A)) return 'WS';
  // Paragraph separators (B)
  if (cp === 0x000A || cp === 0x000D) return 'B';
  // Strong Latin / Greek / Cyrillic / CJK letters (L)
  if (
    (cp >= 0x0041 && cp <= 0x005A) ||
    (cp >= 0x0061 && cp <= 0x007A) ||
    (cp >= 0x00C0 && cp <= 0x024F) ||
    (cp >= 0x0370 && cp <= 0x052F) ||
    (cp >= 0x1E00 && cp <= 0x1EFF)
  ) {
    return 'L';
  }
  return 'ON';
}

/**
 * Detect base paragraph direction per UAX #9 P2/P3:
 * First strong character determines 'rtl' (AL/R) or 'ltr' (L).
 */
export function detectBaseDirection(text, fallback = 'ltr') {
  for (const ch of String(text || '')) {
    const cls = getBidiClass(ch.codePointAt(0));
    if (cls === 'AL' || cls === 'R') return 'rtl';
    if (cls === 'L') return 'ltr';
  }
  return fallback;
}

/**
 * Resolve UAX #9 bidirectional levels for a single line of text.
 * Returns:
 *   {
 *     baseDir: 'ltr' | 'rtl',
 *     logicalRuns: Array<{ text, dir: 'ltr'|'rtl', level: number, logicalIndex: number, visualIndex: number }>,
 *     visualRuns: Array<{ text, dir: 'ltr'|'rtl', level: number, logicalIndex: number, visualIndex: number }>,
 *   }
 *
 * Notice how this gives the PDF engine BOTH:
 * - visualRuns (ordered left-to-right on the page) to compute exact visual X coordinates, AND
 * - logicalRuns (ordered in original Unicode reading order) to emit PDF content stream operators
 *   in logical reading order at each run's exact visual X coordinate!
 */
export function resolveBidiLine(lineText, { baseDir = null } = {}) {
  const chars = [...String(lineText || '')];
  if (chars.length === 0) {
    return { baseDir: baseDir || 'ltr', logicalRuns: [], visualRuns: [] };
  }

  const effectiveDir = baseDir === 'rtl' || baseDir === 'ltr'
    ? baseDir
    : detectBaseDirection(lineText, 'ltr');
  const baseLevel = effectiveDir === 'rtl' ? 1 : 0;
  const n = chars.length;
  const cps = chars.map(c => c.codePointAt(0));
  const origTypes = cps.map(getBidiClass);
  const types = origTypes.slice();

  // W1: Examine each nonspacing mark (NSM) and change its type to the previous character's type
  for (let i = 0; i < n; i++) {
    if (types[i] === 'NSM') {
      types[i] = i === 0 ? (baseLevel === 1 ? 'R' : 'L') : types[i - 1];
    }
  }

  // W2: Search backward from each EN until the first strong type (R, L, AL); if AL, change EN -> AN
  // Exception for technical/ASCII contexts: preserve EN when immediately adjacent to L/URL/email/ISO-date
  // patterns (already handled naturally because Latin letters have class L, so EN after L stays EN).
  for (let i = 0; i < n; i++) {
    if (types[i] === 'EN') {
      let strong = baseLevel === 1 ? 'R' : 'L';
      for (let k = i - 1; k >= 0; k--) {
        if (types[k] === 'L' || types[k] === 'R' || types[k] === 'AL') {
          strong = types[k];
          break;
        }
      }
      // Keep European digits (0-9) as EN so phone numbers (+20 100...), dates (2024-01),
      // and numbers inside Arabic sentences stay left-to-right (UAX #9 I1/I2 puts both EN and AN at level 2!).
      if (strong === 'AL') {
        types[i] = 'AN';
      }
    }
  }

  // W3: Change all ALs to R
  for (let i = 0; i < n; i++) {
    if (types[i] === 'AL') types[i] = 'R';
  }

  // W4: Single ES between two ENs (or two ANs for Arabic-Indic ISO dates like ٢٠٢١-٠٣) -> that type;
  // single CS between two ENs or two ANs -> that type.
  for (let i = 1; i < n - 1; i++) {
    if (types[i] === 'ES') {
      if (types[i - 1] === 'EN' && types[i + 1] === 'EN') types[i] = 'EN';
      else if (types[i - 1] === 'AN' && types[i + 1] === 'AN') types[i] = 'AN';
    } else if (types[i] === 'CS') {
      if (types[i - 1] === 'EN' && types[i + 1] === 'EN') types[i] = 'EN';
      else if (types[i - 1] === 'AN' && types[i + 1] === 'AN') types[i] = 'AN';
    }
  }

  // W5: Sequence of ETs adjacent to EN changes to EN
  for (let i = 0; i < n; i++) {
    if (types[i] !== 'ET') continue;
    let end = i;
    while (end + 1 < n && types[end + 1] === 'ET') end++;
    const adjEn = (i > 0 && types[i - 1] === 'EN') || (end + 1 < n && types[end + 1] === 'EN');
    if (adjEn) {
      for (let k = i; k <= end; k++) types[k] = 'EN';
    }
    i = end;
  }

  // W6: Remaining ES, ET, CS -> ON (preserve '+' before AN for international phone numbers like +20)
  for (let i = 0; i < n; i++) {
    if (types[i] === 'ES' && cps[i] === 0x002B && i + 1 < n && (types[i + 1] === 'AN' || types[i + 1] === 'EN')) {
      types[i] = types[i + 1];
      continue;
    }
    if (types[i] === 'ES' || types[i] === 'ET' || types[i] === 'CS') {
      types[i] = 'ON';
    }
  }

  // W7: Search backward from each EN for first strong type (L or R); if L, change EN -> L
  for (let i = 0; i < n; i++) {
    if (types[i] === 'EN') {
      let strong = baseLevel === 1 ? 'R' : 'L';
      for (let k = i - 1; k >= 0; k--) {
        if (types[k] === 'L' || types[k] === 'R') {
          strong = types[k];
          break;
        }
      }
      if (strong === 'L') types[i] = 'L';
    }
  }

  // N0: UAX #9 Paired Brackets Algorithm (resolves ()[]{}<> pairs from enclosed strong types)
  const effectiveStrong = (t) => (t === 'L' ? 'L' : (t === 'R' || t === 'EN' || t === 'AN' ? 'R' : null));
  const eDirStrong = baseLevel === 1 ? 'R' : 'L';
  const bracketStack = [];
  const bracketPairs = [];
  for (let i = 0; i < n; i++) {
    const ch = chars[i];
    if (OPEN_TO_CLOSE_BRACKET.has(ch)) {
      if (bracketStack.length < 63) {
        bracketStack.push({ idx: i, expectedClose: OPEN_TO_CLOSE_BRACKET.get(ch) });
      }
    } else if (CLOSE_TO_OPEN_BRACKET.has(ch)) {
      for (let s = bracketStack.length - 1; s >= 0; s--) {
        if (bracketStack[s].expectedClose === ch) {
          bracketPairs.push({ open: bracketStack[s].idx, close: i });
          bracketStack.length = s;
          break;
        }
      }
    }
  }
  bracketPairs.sort((a, b) => a.open - b.open);
  for (const pair of bracketPairs) {
    let foundEmb = false;
    let foundOpp = false;
    const oppStrong = eDirStrong === 'L' ? 'R' : 'L';
    for (let k = pair.open + 1; k < pair.close; k++) {
      const st = effectiveStrong(types[k]);
      if (st === eDirStrong) { foundEmb = true; break; }
      if (st === oppStrong) foundOpp = true;
    }
    let resolvedBracket = null;
    if (foundEmb) {
      resolvedBracket = eDirStrong;
    } else if (foundOpp) {
      let contextStrong = eDirStrong;
      for (let k = pair.open - 1; k >= 0; k--) {
        const st = effectiveStrong(types[k]);
        if (st) { contextStrong = st; break; }
      }
      // If a parenthetical contains ONLY opposite-direction strong text (e.g., "(Al-Madar Digital)"
      // or "(React / Node.js)" inside an RTL line), keep both brackets in that enclosed direction
      // so the parenthetical stays cleanly grouped and unmirrored.
      resolvedBracket = oppStrong === 'L' ? 'L' : contextStrong;
    }
    if (resolvedBracket) {
      types[pair.open] = resolvedBracket;
      types[pair.close] = resolvedBracket;
    }
  }

  // N1 & N2: Resolve remaining neutrals (WS, ON, B) based on surrounding strong types (L vs R/EN/AN)
  for (let i = 0; i < n; i++) {
    if (effectiveStrong(types[i])) continue;
    let end = i;
    while (end + 1 < n && !effectiveStrong(types[end + 1])) end++;
    const prevS = i > 0 ? effectiveStrong(types[i - 1]) : eDirStrong;
    const nextS = end + 1 < n ? effectiveStrong(types[end + 1]) : eDirStrong;
    const resolved = prevS === nextS ? prevS : eDirStrong;
    for (let k = i; k <= end; k++) types[k] = resolved;
    i = end;
  }

  // I1 & I2: Assign implicit embedding levels
  const levels = new Array(n).fill(baseLevel);
  for (let i = 0; i < n; i++) {
    if (baseLevel === 0) {
      if (types[i] === 'R') levels[i] = 1;
      else if (types[i] === 'AN' || types[i] === 'EN') levels[i] = 2;
    } else {
      if (types[i] === 'L' || types[i] === 'EN' || types[i] === 'AN') levels[i] = 2;
    }
  }

  // L1: Reset trailing whitespace to paragraph base level
  for (let i = n - 1; i >= 0; i--) {
    if (origTypes[i] === 'WS' || origTypes[i] === 'B') levels[i] = baseLevel;
    else break;
  }

  // Group contiguous characters with identical level into logical runs
  const logicalRuns = [];
  let start = 0;
  for (let i = 1; i <= n; i++) {
    if (i === n || levels[i] !== levels[start]) {
      const level = levels[start];
      logicalRuns.push({
        text: chars.slice(start, i).join(''),
        dir: level % 2 === 1 ? 'rtl' : 'ltr',
        level,
        logicalIndex: logicalRuns.length,
        visualIndex: 0,
      });
      start = i;
    }
  }

  // L2: Reverse contiguous sequences of runs from maxLevel down to lowest odd level
  const visualRuns = logicalRuns.slice();
  let maxLevel = 0;
  let minOdd = Infinity;
  for (const r of visualRuns) {
    if (r.level > maxLevel) maxLevel = r.level;
    if (r.level % 2 === 1 && r.level < minOdd) minOdd = r.level;
  }
  if (minOdd !== Infinity) {
    for (let lvl = maxLevel; lvl >= minOdd; lvl--) {
      let i = 0;
      while (i < visualRuns.length) {
        if (visualRuns[i].level >= lvl) {
          let j = i;
          while (j + 1 < visualRuns.length && visualRuns[j + 1].level >= lvl) j++;
          let lo = i;
          let hi = j;
          while (lo < hi) {
            const tmp = visualRuns[lo];
            visualRuns[lo] = visualRuns[hi];
            visualRuns[hi] = tmp;
            lo++;
            hi--;
          }
          i = j + 1;
        } else {
          i++;
        }
      }
    }
  }
  visualRuns.forEach((r, idx) => {
    r.visualIndex = idx;
  });

  return {
    baseDir: effectiveDir,
    logicalRuns,
    visualRuns,
  };
}
