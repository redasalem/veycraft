// Zero-dependency Genuine Native PDF CV Rendering & Validation Engine for Veycraft.
//
// Architectural Contract:
//   - Generates ATS-friendly vector PDF resumes DIRECTLY from structured resume data via
//     native PDF 1.4 drawing operations (BT/ET, Tf, Tm, Tj/TJ, vector rules, /Annot /Link).
//   - NEVER uses HTML, CSS, or a headless browser intermediary (neither on disk nor in memory).
//   - Embeds bundled OFL-1.1 TrueType fonts (IBM Plex Sans Arabic Regular & Bold) as Type0 /
//     CIDFontType2 (Identity-H) with FlateDecode FontFile2, exact /W widths, and canonical
//     /ToUnicode CMap for selectable, searchable Unicode text extraction.
//   - Implements UAX #9 Bidirectional layout and Arabic contextual shaping (isolated/initial/
//     medial/final + mandatory Lam-Alef ligatures) while emitting PDF text runs in logical
//     reading order at exact visual coordinates so BOTH visual rendering and ATS extraction match.
//   - Validates every generated PDF via structural checks, embedded-font checks, extractPdfText(),
//     link annotations, layout overflow/overlap checks, contact/date/history checks, and
//     zero-placeholder / anti-hallucination checks.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { isObj, isWithinDir, refuseSymlink, writeAtomic } from './fs-safety.mjs';
import { extractPdfText } from './resume-data.mjs';
import { BANNED_AI_CLICHES } from './career-intelligence.mjs';
import {
  ARABIC_CHAR_RE,
  detectBaseDirection,
  resolveBidiLine,
  shapeArabicRun,
} from './pdf-bidi.mjs';
import {
  buildCidToGidMapStream,
  buildCidWidthsArray,
  buildToUnicodeCMapStream,
  encodeUtf16BeHex,
  loadBundledResumeFonts,
} from './pdf-ttf.mjs';

export const MAX_ATS_PDF_BYTES = 5 * 1024 * 1024; // 5 MB standard ATS resume upload ceiling
export const MIN_VALID_PDF_BYTES = 250;
export const NATIVE_PDF_ENGINE_ID = 'native_pdf_engine';

const A4_WIDTH_PT = 595.28;
const A4_HEIGHT_PT = 841.89;

// Restrained, high-contrast executive resume palette (prints crisply in color and grayscale)
const COLOR_INK_PRIMARY = '0.059 0.090 0.165'; // #0F172A (Slate 900)
const COLOR_INK_BODY = '0.118 0.161 0.231'; // #1E293B (Slate 800)
const COLOR_INK_MUTED = '0.278 0.333 0.412'; // #475569 (Slate 600)
const COLOR_INK_SUBTLE = '0.392 0.455 0.545'; // #64748B (Slate 500)
const COLOR_LINK = '0.114 0.306 0.537'; // #1D4E89 (Executive Navy)
const COLOR_RULE = '0.796 0.835 0.882'; // #CBD5E1 (Slate 300)
const COLOR_HEADER_ACCENT = '0.059 0.090 0.165'; // #0F172A

const SECTION_LABELS = Object.freeze({
  ltr: {
    summary: 'SUMMARY',
    skills: 'CORE SKILLS',
    experience: 'PROFESSIONAL EXPERIENCE',
    projects: 'SELECTED PROJECTS',
    certifications: 'CERTIFICATIONS',
    additions: 'ADDITIONAL CONFIRMED HIGHLIGHTS',
    education: 'EDUCATION',
    languages: 'LANGUAGES',
  },
  rtl: {
    summary: 'الملخص المهني',
    skills: 'المهارات الأساسية',
    experience: 'الخبرة العملية',
    projects: 'المشاريع المختارة',
    certifications: 'الشهادات',
    additions: 'إنجازات إضافية مؤكدة',
    education: 'التعليم',
    languages: 'اللغات',
  },
});

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function findBannedCliches(text) {
  const txt = String(text || '');
  const found = [];
  for (const cliche of BANNED_AI_CLICHES) {
    const esc = String(cliche).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, 'i').test(txt)) {
      found.push(cliche);
    }
  }
  return found;
}

function normalizeResumeTextForFont(text) {
  return String(text ?? '')
    .replace(/\u00A0/g, ' ')
    .replace(/[\u2010\u2011]/g, '-')
    .replace(/[\u200B\uFEFF]/g, '')
    .replace(/\t/g, '  ');
}

export function collectDraftStringsForCharacterAudit(draft = {}) {
  const parts = [
    draft.headline,
    draft.summary,
    ...(Array.isArray(draft.skills) ? draft.skills : []),
    ...(Array.isArray(draft.verified_links) ? draft.verified_links.flatMap(l => [l?.label, l?.url]) : []),
    ...(Array.isArray(draft.experience) ? draft.experience.flatMap(r => [r?.title, r?.company, r?.location, r?.date_range, ...(Array.isArray(r?.bullets) ? r.bullets : [])]) : []),
    ...(Array.isArray(draft.projects) ? draft.projects.flatMap(p => [p?.title, p?.tech, p?.description, p?.url]) : []),
    ...(Array.isArray(draft.certifications) ? draft.certifications.flatMap(c => (typeof c === 'string' ? [c] : [c?.name, c?.issuer, c?.date])) : []),
    ...(Array.isArray(draft.user_confirmed_additions) ? draft.user_confirmed_additions : []),
    ...(Array.isArray(draft.education) ? draft.education.flatMap(e => [e?.degree, e?.institution, e?.end_date]) : []),
    ...(Array.isArray(draft.languages) ? draft.languages : []),
    draft.contact?.name,
    draft.contact?.email,
    draft.contact?.phone,
    draft.contact?.location,
  ];
  return parts.filter(Boolean).join('\n');
}

export function findUnsupportedNativePdfChars(text) {
  const { regular } = loadBundledResumeFonts();
  const normalized = normalizeResumeTextForFont(text);
  const unsupported = [];
  const seen = new Set();
  for (const ch of normalized) {
    if (ch === '\n' || ch === '\r' || ch === '\t' || ch === '\u200C' || ch === '\u200D') continue;
    const cp = ch.codePointAt(0);
    if (regular.getGlyphId(cp) > 0) continue;
    if (!seen.has(ch)) {
      seen.add(ch);
      unsupported.push({
        char: ch,
        codepoint: `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`,
        is_arabic: ARABIC_CHAR_RE.test(ch),
      });
    }
  }
  return unsupported;
}

function detectDocumentDirection(draft = {}) {
  const explicit = String(draft.language || draft.dir || '').trim().toLowerCase();
  if (explicit === 'ar' || explicit === 'rtl' || explicit === 'arabic') return 'rtl';
  if (explicit === 'en' || explicit === 'ltr' || explicit === 'english') return 'ltr';

  // Count Arabic vs Latin letters across headline, summary, and experience headings/bullets
  const sample = [
    draft.contact?.name,
    draft.headline,
    draft.summary,
    ...(Array.isArray(draft.experience) ? draft.experience.flatMap(r => [r?.title, ...(r?.bullets || []).slice(0, 2)]) : []),
  ].filter(Boolean).join(' ');

  let arabicCount = 0;
  let latinCount = 0;
  for (const ch of sample) {
    if (ARABIC_CHAR_RE.test(ch)) arabicCount++;
    else if (/[A-Za-z]/.test(ch)) latinCount++;
  }
  return arabicCount > 0 && arabicCount >= latinCount ? 'rtl' : 'ltr';
}

// ---------------- Glyph Shaping, Width Measurement & Word Wrapping ----------------

function resolveDisplayGlyphId(font, displayCp, logicalText) {
  let gid = font.getGlyphId(displayCp);
  if (gid > 0) return gid;
  // Fallback to base logical codepoint if font lacks a rare presentation form
  const baseCp = logicalText ? logicalText.codePointAt(0) : displayCp;
  gid = font.getGlyphId(baseCp);
  if (gid > 0) return gid;
  // Final safe fallback to space or '?' rather than emitting broken .notdef tofu
  const qGid = font.getGlyphId(0x3F);
  return qGid > 0 ? qGid : 0;
}

function shapeRunToGlyphs(run, font, fontSizePt, tracker) {
  const shaped = shapeArabicRun(run.text, { mirrorBrackets: run.dir === 'rtl' });
  const glyphs = [];
  let widthPt = 0;
  for (const item of shaped) {
    const gid = resolveDisplayGlyphId(font, item.displayCp, item.logicalText);
    const advPt = font.getAdvancePt(gid, fontSizePt);
    const adv1000 = (font.advanceWidths[gid] * 1000) / font.unitsPerEm;
    const isZeroWidthMark = advPt === 0 && item.logicalText && /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0300-\u036F]/.test(item.logicalText);
    const cid = tracker ? tracker.allocCid(gid, item.logicalText) : gid;
    glyphs.push({ gid, cid, advPt, adv1000, isZeroWidthMark, logicalText: item.logicalText });
    widthPt += advPt;
  }
  return { glyphs, widthPt };
}

/**
 * Separate line base direction from document alignment:
 * - In an RTL document, any line containing Arabic keeps 'rtl' base direction (even if it starts
 *   with an English job title like "Senior Full-Stack Engineer | شركة المدار الرقمي (Al-Madar Digital)").
 * - Purely Latin/ASCII lines inside an RTL document (e.g. "TypeScript • React • Node.js") use 'ltr'
 *   base direction for natural run order while still respecting the document's right alignment!
 */
function resolveLineBaseDir(text, docDir) {
  const hasArabic = ARABIC_CHAR_RE.test(String(text || ''));
  if (docDir === 'rtl') {
    return hasArabic ? 'rtl' : 'ltr';
  }
  return hasArabic ? detectBaseDirection(text, 'ltr') : 'ltr';
}

function measureStringWidthPt(text, font, fontSizePt, { baseDir = null } = {}) {
  const clean = normalizeResumeTextForFont(text);
  if (!clean) return 0;
  const bidi = resolveBidiLine(clean, { baseDir });
  let total = 0;
  for (const run of bidi.logicalRuns) {
    total += shapeRunToGlyphs(run, font, fontSizePt, null).widthPt;
  }
  return total;
}

function breakOversizedToken(token, font, fontSizePt, maxWidthPt, baseDir) {
  // Prefer breaking long URLs/identifiers at natural delimiters before hard character breaks
  const pieces = [];
  let remaining = token;
  while (remaining.length > 0) {
    if (measureStringWidthPt(remaining, font, fontSizePt, { baseDir }) <= maxWidthPt) {
      pieces.push(remaining);
      break;
    }
    const chars = [...remaining];
    let bestBreak = 1;
    let delimBreak = -1;
    for (let i = 1; i <= chars.length; i++) {
      const candidate = chars.slice(0, i).join('');
      if (measureStringWidthPt(candidate, font, fontSizePt, { baseDir }) > maxWidthPt) {
        break;
      }
      bestBreak = i;
      const ch = chars[i - 1];
      if (ch === '/' || ch === '-' || ch === '_' || ch === '.' || ch === '?' || ch === '&' || ch === ',') {
        delimBreak = i;
      }
    }
    const cutAt = delimBreak >= Math.max(4, Math.floor(bestBreak * 0.5)) ? delimBreak : Math.max(1, bestBreak);
    pieces.push(chars.slice(0, cutAt).join(''));
    remaining = chars.slice(cutAt).join('');
  }
  return pieces;
}

export function wrapTextToWidth(text, font, fontSizePt, maxWidthPt, { baseDir = null } = {}) {
  const paragraphs = normalizeResumeTextForFont(text).split(/\r?\n/);
  const outLines = [];
  for (const para of paragraphs) {
    const trimmed = para.replace(/\s+/g, ' ').trim();
    if (!trimmed) continue;
    const words = trimmed.split(' ').filter(Boolean);
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (measureStringWidthPt(candidate, font, fontSizePt, { baseDir }) <= maxWidthPt) {
        current = candidate;
        continue;
      }
      if (current) {
        outLines.push(current);
        current = '';
      }
      if (measureStringWidthPt(word, font, fontSizePt, { baseDir }) <= maxWidthPt) {
        current = word;
      } else {
        const chunks = breakOversizedToken(word, font, fontSizePt, maxWidthPt, baseDir);
        for (let i = 0; i < chunks.length; i++) {
          if (i < chunks.length - 1) outLines.push(chunks[i]);
          else current = chunks[i];
        }
      }
    }
    if (current) outLines.push(current);
  }
  return outLines;
}

function gidHex4(gid) {
  return gid.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * Emit PDF text drawing commands for a single wrapped line.
 *
 * Visual accuracy + ATS logical reading order:
 *   1. Visual X positions of each run are laid out in UAX #9 visual order (left-to-right).
 *   2. PDF operators are emitted in LOGICAL run order, each positioned at its exact visual (x, y)
 *      via `1 0 0 1 <x> <y> Tm`, and RTL runs emit glyphs in logical order right-to-left using
 *      exact positive TJ displacement adjustments.
 *   3. The line is wrapped in `/Span << /ActualText <FEFF...> >> BDC ... EMC` for clean
 *      copy/paste across PDF viewers.
 */
function buildLinePdfCommands({
  text,
  fontKey,
  font,
  fontSizePt,
  colorRgb,
  xLeft,
  xRight,
  yBaseline,
  align = 'left',
  baseDir = null,
  tracker,
}) {
  const clean = normalizeResumeTextForFont(text);
  if (!clean) return { commands: [], widthPt: 0, startX: xLeft, endX: xLeft };

  const bidi = resolveBidiLine(clean, { baseDir });
  const shapedByLogical = bidi.logicalRuns.map((run) => ({
    run,
    ...shapeRunToGlyphs(run, font, fontSizePt, tracker),
  }));

  const totalWidthPt = shapedByLogical.reduce((acc, item) => acc + item.widthPt, 0);
  const availableWidth = xRight - xLeft;
  let lineStartX = xLeft;
  if (align === 'right') {
    lineStartX = Math.max(xLeft, xRight - totalWidthPt);
  } else if (align === 'center') {
    lineStartX = xLeft + Math.max(0, (availableWidth - totalWidthPt) / 2);
  }

  // Assign exact visual X bounds in UAX #9 visual order (left-to-right)
  const visualXByLogicalIdx = new Map();
  let cursorX = lineStartX;
  for (const vRun of bidi.visualRuns) {
    const shaped = shapedByLogical[vRun.logicalIndex];
    visualXByLogicalIdx.set(vRun.logicalIndex, {
      xStart: cursorX,
      xEnd: cursorX + shaped.widthPt,
    });
    cursorX += shaped.widthPt;
  }

  const actualTextHex = `FEFF${encodeUtf16BeHex(clean)}`;
  const cmds = [
    `/Span << /ActualText <${actualTextHex}> >> BDC`,
    `${colorRgb} rg`,
    'BT',
    `/${fontKey} ${fontSizePt.toFixed(2)} Tf`,
  ];

  // Emit runs in LOGICAL order at each run's exact visual X coordinate
  for (const item of shapedByLogical) {
    const { run, glyphs } = item;
    if (glyphs.length === 0) continue;
    const bounds = visualXByLogicalIdx.get(run.logicalIndex);
    if (run.dir === 'ltr') {
      const hexStr = glyphs.map(g => gidHex4(g.cid)).join('');
      cmds.push(`1 0 0 1 ${bounds.xStart.toFixed(2)} ${yBaseline.toFixed(2)} Tm <${hexStr}> Tj`);
    } else {
      // RTL run: place glyphs in logical order right-to-left using exact penX tracking.
      // Zero-width combining marks (e.g. Arabic Tanwin/Tashkeel) anchor over their preceding
      // base glyph without shifting the horizontal RTL advance cursor.
      let cursorRightX = bounds.xEnd;
      let prevBaseX = bounds.xEnd;
      let prevBaseAdvPt = 0;
      const placements = [];
      for (const g of glyphs) {
        if (g.isZeroWidthMark) {
          const markX = prevBaseAdvPt > 0 ? prevBaseX + prevBaseAdvPt * 0.25 : cursorRightX;
          placements.push({ cid: g.cid, x: markX, advPt: 0 });
        } else {
          const gx = cursorRightX - g.advPt;
          placements.push({ cid: g.cid, x: gx, advPt: g.advPt });
          prevBaseX = gx;
          prevBaseAdvPt = g.advPt;
          cursorRightX -= g.advPt;
        }
      }
      const first = placements[0];
      const tjParts = [`<${gidHex4(first.cid)}>`];
      let penX = first.x + first.advPt;
      for (let i = 1; i < placements.length; i++) {
        const cur = placements[i];
        const shiftLeft1000 = ((penX - cur.x) * 1000) / fontSizePt;
        if (Math.abs(shiftLeft1000) > 0.01) {
          tjParts.push(`${Number(shiftLeft1000.toFixed(2))} <${gidHex4(cur.cid)}>`);
        } else {
          tjParts.push(`<${gidHex4(cur.cid)}>`);
        }
        penX = cur.x + cur.advPt;
      }
      cmds.push(`1 0 0 1 ${first.x.toFixed(2)} ${yBaseline.toFixed(2)} Tm [${tjParts.join(' ')}] TJ`);
    }
  }

  cmds.push('ET', 'EMC');
  return {
    commands: cmds,
    widthPt: totalWidthPt,
    startX: lineStartX,
    endX: lineStartX + totalWidthPt,
  };
}

// ---------------- Native PDF Resume Layout & Document Assembler ----------------

export function renderNativeResumePdfWithMetrics(draft, {
  pageWidth = A4_WIDTH_PT,
  pageHeight = A4_HEIGHT_PT,
  marginX = 42,
  marginTop = 40,
  marginBottom = 42,
} = {}) {
  if (!isObj(draft)) {
    throw new Error('resume_generation_failed: renderNativeResumePdfBuffer requires a draft object.');
  }

  const fonts = loadBundledResumeFonts();
  const docDir = detectDocumentDirection(draft);
  const labels = SECTION_LABELS[docDir] || SECTION_LABELS.ltr;
  const defaultAlign = docDir === 'rtl' ? 'right' : 'left';
  const printableWidth = pageWidth - marginX * 2;
  const xLeft = marginX;
  const xRight = pageWidth - marginX;
  const topY = pageHeight - marginTop;
  const bottomY = marginBottom;

  // Shared CID allocator across Regular & Bold (which share identical GIDs) guarantees every
  // (gid, logicalText) pair gets a unique CID with zero /ToUnicode collisions — e.g. mirrored
  // RTL "(" (visual GID of ")") vs. LTR ")" (same visual GID, different logical Unicode!).
  let nextCid = 1;
  const globalKeyToCid = new Map();
  const makeFontTracker = () => {
    const cidToGid = new Map();
    const cidToLogical = new Map();
    return {
      cidToGid,
      cidToLogical,
      allocCid(gid, logicalText) {
        const key = `${gid}\u0000${logicalText}`;
        let cid = globalKeyToCid.get(key);
        if (cid === undefined) {
          cid = nextCid++;
          globalKeyToCid.set(key, cid);
        }
        cidToGid.set(cid, gid);
        cidToLogical.set(cid, logicalText);
        return cid;
      },
    };
  };
  const regularTracker = makeFontTracker();
  const boldTracker = makeFontTracker();
  const getFontAndTracker = (weight) => (weight === 'bold'
    ? { fontKey: 'F2', font: fonts.bold, tracker: boldTracker }
    : { fontKey: 'F1', font: fonts.regular, tracker: regularTracker });

  // Layout state & geometry telemetry for automated anti-clip/anti-overlap verification
  const pages = [];
  let curPage = null;
  let y = topY;
  let maxLineWidthPt = 0;
  let overflowCount = 0;
  let overlapCount = 0;
  let orphanHeadingCount = 0;

  const startNewPage = () => {
    curPage = {
      commands: [],
      annots: [],
      drawnBands: [], // { yTop, yBottom, kind }
      lastBlockKind: null,
    };
    pages.push(curPage);
    y = topY;
  };
  startNewPage();

  const ensureSpace = (neededPt, { isHeading = false } = {}) => {
    if (y - neededPt < bottomY && curPage.commands.length > 0) {
      if (curPage.lastBlockKind === 'h2') {
        orphanHeadingCount++;
      }
      startNewPage();
    }
    if (isHeading && y - neededPt < bottomY && curPage.commands.length > 0) {
      startNewPage();
    }
  };

  const recordBand = (yBaseline, fontSizePt, kind) => {
    const yTop = yBaseline + fontSizePt * 0.85;
    const yBottom = yBaseline - fontSizePt * 0.22;
    const prev = curPage.drawnBands[curPage.drawnBands.length - 1];
    if (prev && yTop > prev.yBottom + 0.75 && Math.abs(yTop - prev.yTop) > 1) {
      // Only flag genuine vertical line overlap (same-row left+right pair shares baseline)
      overlapCount++;
    }
    curPage.drawnBands.push({ yTop, yBottom, kind });
    curPage.lastBlockKind = kind;
  };

  const drawSingleLine = ({
    text,
    weight = 'regular',
    fontSizePt = 9.5,
    colorRgb = COLOR_INK_BODY,
    left = xLeft,
    right = xRight,
    yBaseline,
    align = defaultAlign,
    baseDir = docDir,
    kind = 'text',
    trackBand = true,
  }) => {
    const { fontKey, font, tracker } = getFontAndTracker(weight);
    const res = buildLinePdfCommands({
      text,
      fontKey,
      font,
      fontSizePt,
      colorRgb,
      xLeft: left,
      xRight: right,
      yBaseline,
      align,
      baseDir,
      tracker,
    });
    const avail = right - left;
    if (res.widthPt > maxLineWidthPt) maxLineWidthPt = res.widthPt;
    if (res.widthPt > avail + 1.5) overflowCount++;
    curPage.commands.push(...res.commands);
    if (trackBand && res.commands.length > 0) {
      recordBand(yBaseline, fontSizePt, kind);
    }
    return res;
  };

  const drawRule = (yRule, { colorRgb = COLOR_RULE, lineWidth = 0.65, left = xLeft, right = xRight } = {}) => {
    curPage.commands.push(
      'q',
      `${colorRgb} RG`,
      `${lineWidth.toFixed(2)} w`,
      `${left.toFixed(2)} ${yRule.toFixed(2)} m ${right.toFixed(2)} ${yRule.toFixed(2)} l S`,
      'Q',
    );
  };

  // ---------------- 1. Header (Name, Headline, Contact, Verified Links) ----------------

  const displayName = String(draft.contact?.name || draft.headline || 'Candidate Resume').trim();
  const hasSeparateHeadline = Boolean(draft.contact?.name && draft.headline && draft.contact.name !== draft.headline);

  // Candidate Name (18pt Bold)
  const nameFontSize = 18;
  const nameLeading = 22;
  const nameDir = resolveLineBaseDir(displayName, docDir);
  const nameLines = wrapTextToWidth(displayName, fonts.bold, nameFontSize, printableWidth, { baseDir: nameDir });
  ensureSpace(nameLines.length * nameLeading + 8);
  for (const ln of nameLines) {
    y -= nameFontSize * 0.85;
    drawSingleLine({
      text: ln,
      weight: 'bold',
      fontSizePt: nameFontSize,
      colorRgb: COLOR_INK_PRIMARY,
      yBaseline: y,
      align: defaultAlign,
      baseDir: nameDir,
      kind: 'h1',
    });
    y -= (nameLeading - nameFontSize * 0.85);
  }

  // Professional Headline (10.5pt Bold)
  if (hasSeparateHeadline) {
    const headFontSize = 10.5;
    const headLeading = 14;
    const headDir = resolveLineBaseDir(draft.headline, docDir);
    const headLines = wrapTextToWidth(draft.headline, fonts.bold, headFontSize, printableWidth, { baseDir: headDir });
    for (const ln of headLines) {
      y -= headFontSize * 0.85;
      drawSingleLine({
        text: ln,
        weight: 'bold',
        fontSizePt: headFontSize,
        colorRgb: COLOR_INK_MUTED,
        yBaseline: y,
        align: defaultAlign,
        baseDir: headDir,
        kind: 'headline',
      });
      y -= (headLeading - headFontSize * 0.85);
    }
  }

  // Contact Info Line (email | phone | location)
  const contactBits = [draft.contact?.email, draft.contact?.phone, draft.contact?.location]
    .map(v => String(v || '').trim())
    .filter(Boolean);
  if (contactBits.length > 0) {
    const metaFontSize = 9;
    const metaLeading = 12.5;
    const contactText = contactBits.join('  •  ');
    const contactDir = resolveLineBaseDir(contactText, docDir);
    const contactLines = wrapTextToWidth(contactText, fonts.regular, metaFontSize, printableWidth, { baseDir: contactDir });
    y -= 2;
    for (const ln of contactLines) {
      y -= metaFontSize * 0.85;
      drawSingleLine({
        text: ln,
        weight: 'regular',
        fontSizePt: metaFontSize,
        colorRgb: COLOR_INK_MUTED,
        yBaseline: y,
        align: defaultAlign,
        baseDir: contactDir,
        kind: 'contact',
      });
      y -= (metaLeading - metaFontSize * 0.85);
    }
  }

  // Verified Links with EXACT measured /Annot /Link rectangles (respects RTL Arabic link labels!)
  const validLinks = (Array.isArray(draft.verified_links) ? draft.verified_links : [])
    .filter(l => l && typeof l.url === 'string' && /^https?:\/\//i.test(l.url.trim()));
  if (validLinks.length > 0) {
    const linkFontSize = 8.8;
    const linkLeading = 12.5;
    const sepText = '  |  ';
    const sepWidth = measureStringWidthPt(sepText, fonts.regular, linkFontSize, { baseDir: 'ltr' });

    const linkRows = [];
    let currentRow = [];
    let currentRowWidth = 0;

    for (const l of validLinks) {
      const labelPart = l.label ? `${String(l.label).trim()}: ` : '';
      const fullSeg = `${labelPart}${l.url.trim()}`;
      const segBaseDir = ARABIC_CHAR_RE.test(labelPart) ? 'rtl' : 'ltr';
      const segW = measureStringWidthPt(fullSeg, fonts.regular, linkFontSize, { baseDir: segBaseDir });
      if (segW > printableWidth) {
        if (currentRow.length > 0) {
          linkRows.push(currentRow);
          currentRow = [];
          currentRowWidth = 0;
        }
        const wrappedUrlLines = wrapTextToWidth(fullSeg, fonts.regular, linkFontSize, printableWidth, { baseDir: segBaseDir });
        for (const wl of wrappedUrlLines) {
          linkRows.push([{ text: wl, url: l.url.trim(), baseDir: segBaseDir, width: measureStringWidthPt(wl, fonts.regular, linkFontSize, { baseDir: segBaseDir }) }]);
        }
        continue;
      }
      const addedW = currentRow.length > 0 ? sepWidth + segW : segW;
      if (currentRow.length > 0 && currentRowWidth + addedW > printableWidth) {
        linkRows.push(currentRow);
        currentRow = [{ text: fullSeg, url: l.url.trim(), baseDir: segBaseDir, width: segW }];
        currentRowWidth = segW;
      } else {
        currentRow.push({ text: fullSeg, url: l.url.trim(), baseDir: segBaseDir, width: segW });
        currentRowWidth += addedW;
      }
    }
    if (currentRow.length > 0) linkRows.push(currentRow);

    for (const row of linkRows) {
      const rowTotalW = row.reduce((acc, seg, idx) => acc + seg.width + (idx > 0 ? sepWidth : 0), 0);
      y -= linkFontSize * 0.85;
      // Visual placement of multiple link segments: right-to-left for RTL docs, left-to-right for LTR docs
      const visualOrder = docDir === 'rtl' ? [...row].reverse() : row;
      let rx = defaultAlign === 'right' ? Math.max(xLeft, xRight - rowTotalW) : xLeft;
      for (let idx = 0; idx < visualOrder.length; idx++) {
        if (idx > 0) {
          drawSingleLine({
            text: sepText,
            weight: 'regular',
            fontSizePt: linkFontSize,
            colorRgb: COLOR_INK_SUBTLE,
            left: rx,
            right: xRight,
            yBaseline: y,
            align: 'left',
            baseDir: 'ltr',
            kind: 'links',
            trackBand: false,
          });
          rx += sepWidth;
        }
        const seg = visualOrder[idx];
        const drawn = drawSingleLine({
          text: seg.text,
          weight: 'regular',
          fontSizePt: linkFontSize,
          colorRgb: COLOR_LINK,
          left: rx,
          right: xRight,
          yBaseline: y,
          align: 'left',
          baseDir: seg.baseDir,
          kind: 'links',
          trackBand: idx === 0,
        });
        curPage.annots.push({
          url: seg.url,
          rect: [
            Number(drawn.startX.toFixed(2)),
            Number((y - 2).toFixed(2)),
            Number(Math.min(xRight, drawn.endX).toFixed(2)),
            Number((y + linkFontSize + 1).toFixed(2)),
          ],
        });
        rx += seg.width;
      }
      y -= (linkLeading - linkFontSize * 0.85);
    }
  }

  // Subtle executive header separator
  y -= 4;
  drawRule(y, { colorRgb: COLOR_HEADER_ACCENT, lineWidth: 1.1 });
  y -= 8;

  // ---------------- Reusable Section & Block Renderers ----------------

  const drawSectionHeading = (title, minFollowerPt = 28) => {
    const h2FontSize = 10;
    const headingBlockPt = 24;
    // Keep heading with its first following content block (zero orphan headings!)
    ensureSpace(headingBlockPt + minFollowerPt, { isHeading: true });
    y -= 6;
    y -= h2FontSize * 0.85;
    drawSingleLine({
      text: title,
      weight: 'bold',
      fontSizePt: h2FontSize,
      colorRgb: COLOR_INK_PRIMARY,
      yBaseline: y,
      align: defaultAlign,
      baseDir: docDir,
      kind: 'h2',
    });
    y -= 4;
    drawRule(y, { colorRgb: COLOR_RULE, lineWidth: 0.65 });
    y -= 9;
  };

  const drawParagraph = (text, { fontSizePt = 9.5, leading = 13.5, colorRgb = COLOR_INK_BODY, weight = 'regular' } = {}) => {
    const baseDir = resolveLineBaseDir(text, docDir);
    const font = weight === 'bold' ? fonts.bold : fonts.regular;
    const lines = wrapTextToWidth(text, font, fontSizePt, printableWidth, { baseDir });
    for (const ln of lines) {
      ensureSpace(leading);
      y -= fontSizePt * 0.85;
      drawSingleLine({
        text: ln,
        weight,
        fontSizePt,
        colorRgb,
        yBaseline: y,
        align: defaultAlign,
        baseDir,
        kind: 'p',
      });
      y -= (leading - fontSizePt * 0.85);
    }
    y -= 2;
  };

  const drawBullet = (text, { fontSizePt = 9.3, leading = 13.2 } = {}) => {
    const baseDir = resolveLineBaseDir(text, docDir);
    const indentPt = 12;
    const bulletWidth = printableWidth - indentPt;
    const lines = wrapTextToWidth(text, fonts.regular, fontSizePt, bulletWidth, { baseDir });
    if (lines.length === 0) return;

    // Keep first 2 lines of a bullet together if near bottom of page
    ensureSpace(Math.min(lines.length, 2) * leading);

    for (let i = 0; i < lines.length; i++) {
      if (i > 0) ensureSpace(leading);
      y -= fontSizePt * 0.85;
      if (i === 0) {
        if (docDir === 'rtl') {
          drawSingleLine({
            text: '•',
            weight: 'bold',
            fontSizePt,
            colorRgb: COLOR_INK_MUTED,
            left: xRight - indentPt,
            right: xRight - 2,
            yBaseline: y,
            align: 'right',
            baseDir: 'rtl',
            kind: 'bullet-glyph',
            trackBand: false,
          });
        } else {
          drawSingleLine({
            text: '•',
            weight: 'bold',
            fontSizePt,
            colorRgb: COLOR_INK_MUTED,
            left: xLeft + 2,
            right: xLeft + indentPt,
            yBaseline: y,
            align: 'left',
            baseDir: 'ltr',
            kind: 'bullet-glyph',
            trackBand: false,
          });
        }
      }
      drawSingleLine({
        text: lines[i],
        weight: 'regular',
        fontSizePt,
        colorRgb: COLOR_INK_BODY,
        left: docDir === 'rtl' ? xLeft : xLeft + indentPt,
        right: docDir === 'rtl' ? xRight - indentPt : xRight,
        yBaseline: y,
        align: defaultAlign,
        baseDir,
        kind: 'li',
      });
      y -= (leading - fontSizePt * 0.85);
    }
    y -= 1.2;
  };

  // ---------------- 2. Summary ----------------

  if (draft.summary && String(draft.summary).trim()) {
    drawSectionHeading(labels.summary, 28);
    drawParagraph(String(draft.summary).trim());
  }

  // ---------------- 3. Core Skills ----------------

  const skills = (Array.isArray(draft.skills) ? draft.skills : []).map(s => String(s || '').trim()).filter(Boolean);
  if (skills.length > 0) {
    drawSectionHeading(labels.skills, 22);
    const sep = docDir === 'rtl' ? '  •  ' : '  •  ';
    drawParagraph(skills.join(sep), { fontSizePt: 9.3, leading: 13.5 });
  }

  // ---------------- 4. Professional Experience ----------------

  const experience = (Array.isArray(draft.experience) ? draft.experience : []).filter(r => r && (r.title || r.company));
  if (experience.length > 0) {
    drawSectionHeading(labels.experience, 36);
    for (let rIdx = 0; rIdx < experience.length; rIdx++) {
      const role = experience[rIdx];
      const titleCompany = [role.title, role.company].map(s => String(s || '').trim()).filter(Boolean).join('  |  ');
      const dateStr = String(role.date_range || '').trim();
      const roleFontSize = 9.8;
      const roleLeading = 13.5;
      const dateFontSize = 8.8;
      const roleDir = resolveLineBaseDir(titleCompany, docDir);
      const dateBaseDir = ARABIC_CHAR_RE.test(dateStr) ? 'rtl' : 'ltr';
      const dateW = dateStr ? measureStringWidthPt(dateStr, fonts.regular, dateFontSize, { baseDir: dateBaseDir }) : 0;
      const titleW = measureStringWidthPt(titleCompany, fonts.bold, roleFontSize, { baseDir: roleDir });
      const fitsSameRow = dateStr && (titleW + dateW + 16 <= printableWidth);

      const firstBulletEst = Array.isArray(role.bullets) && role.bullets.length > 0 ? 15 : 0;
      ensureSpace((fitsSameRow ? roleLeading : roleLeading * 2) + firstBulletEst + 4);
      if (rIdx > 0) y -= 4;

      if (fitsSameRow) {
        y -= roleFontSize * 0.85;
        if (docDir === 'rtl') {
          drawSingleLine({
            text: titleCompany,
            weight: 'bold',
            fontSizePt: roleFontSize,
            colorRgb: COLOR_INK_PRIMARY,
            left: xLeft + dateW + 12,
            right: xRight,
            yBaseline: y,
            align: 'right',
            baseDir: roleDir,
            kind: 'h3',
          });
          drawSingleLine({
            text: dateStr,
            weight: 'regular',
            fontSizePt: dateFontSize,
            colorRgb: COLOR_INK_MUTED,
            left: xLeft,
            right: xLeft + dateW + 4,
            yBaseline: y,
            align: 'left',
            baseDir: dateBaseDir,
            kind: 'date',
            trackBand: false,
          });
        } else {
          drawSingleLine({
            text: titleCompany,
            weight: 'bold',
            fontSizePt: roleFontSize,
            colorRgb: COLOR_INK_PRIMARY,
            left: xLeft,
            right: xRight - dateW - 12,
            yBaseline: y,
            align: 'left',
            baseDir: roleDir,
            kind: 'h3',
          });
          drawSingleLine({
            text: dateStr,
            weight: 'regular',
            fontSizePt: dateFontSize,
            colorRgb: COLOR_INK_MUTED,
            left: xRight - dateW - 4,
            right: xRight,
            yBaseline: y,
            align: 'right',
            baseDir: dateBaseDir,
            kind: 'date',
            trackBand: false,
          });
        }
        y -= (roleLeading - roleFontSize * 0.85);
      } else {
        const titleLines = wrapTextToWidth(titleCompany, fonts.bold, roleFontSize, printableWidth, { baseDir: roleDir });
        for (const ln of titleLines) {
          ensureSpace(roleLeading);
          y -= roleFontSize * 0.85;
          drawSingleLine({
            text: ln,
            weight: 'bold',
            fontSizePt: roleFontSize,
            colorRgb: COLOR_INK_PRIMARY,
            yBaseline: y,
            align: defaultAlign,
            baseDir: roleDir,
            kind: 'h3',
          });
          y -= (roleLeading - roleFontSize * 0.85);
        }
        if (dateStr) {
          ensureSpace(12);
          y -= dateFontSize * 0.85;
          drawSingleLine({
            text: dateStr,
            weight: 'regular',
            fontSizePt: dateFontSize,
            colorRgb: COLOR_INK_MUTED,
            yBaseline: y,
            align: defaultAlign,
            baseDir: dateBaseDir,
            kind: 'date',
          });
          y -= (12 - dateFontSize * 0.85);
        }
      }

      y -= 1.5;
      for (const b of (Array.isArray(role.bullets) ? role.bullets : [])) {
        const cleanB = String(b || '').trim();
        if (cleanB) drawBullet(cleanB);
      }
    }
  }

  // ---------------- 5. Selected Projects ----------------

  const projects = (Array.isArray(draft.projects) ? draft.projects : []).filter(p => p && (p.title || p.description));
  if (projects.length > 0) {
    drawSectionHeading(labels.projects, 30);
    for (const p of projects) {
      const tech = p.tech ? ` (${String(p.tech).trim()})` : '';
      const desc = p.description ? `: ${String(p.description).trim()}` : '';
      const line = `${String(p.title || '').trim()}${tech}${desc}`.trim();
      if (line) drawBullet(line);
    }
  }

  // ---------------- 6. Certifications ----------------

  const certifications = (Array.isArray(draft.certifications) ? draft.certifications : [])
    .map(c => (typeof c === 'string' ? c.trim() : [c?.name, c?.issuer, c?.date].filter(Boolean).join(' — ').trim()))
    .filter(Boolean);
  if (certifications.length > 0) {
    drawSectionHeading(labels.certifications, 24);
    for (const cert of certifications) {
      drawBullet(cert);
    }
  }

  // ---------------- 7. Additional User-Confirmed Highlights ----------------

  const additions = (Array.isArray(draft.user_confirmed_additions) ? draft.user_confirmed_additions : [])
    .map(a => String(a || '').trim())
    .filter(Boolean);
  if (additions.length > 0) {
    drawSectionHeading(labels.additions, 24);
    for (const add of additions) {
      drawBullet(add);
    }
  }

  // ---------------- 8. Education ----------------

  const education = (Array.isArray(draft.education) ? draft.education : [])
    .map(ed => (typeof ed === 'string' ? ed.trim() : [ed?.degree, ed?.institution, ed?.end_date].filter(Boolean).join(', ').trim()))
    .filter(Boolean);
  if (education.length > 0) {
    drawSectionHeading(labels.education, 24);
    for (const ed of education) {
      drawBullet(ed);
    }
  }

  // ---------------- 9. Languages ----------------

  const languages = (Array.isArray(draft.languages) ? draft.languages : [])
    .map(l => String(l || '').trim())
    .filter(Boolean);
  if (languages.length > 0) {
    drawSectionHeading(labels.languages, 20);
    drawParagraph(languages.join('  •  '), { fontSizePt: 9.3, leading: 13 });
  }

  // Drop trailing blank page if any
  const nonEmptyPages = pages.filter(p => p.commands.length > 0);
  if (nonEmptyPages.length === 0) {
    throw new Error('resume_generation_failed: Rendered resume had zero printable content.');
  }

  // Add subtle page numbering footer on multi-page resumes
  if (nonEmptyPages.length > 1) {
    const totalP = nonEmptyPages.length;
    for (let i = 0; i < totalP; i++) {
      const savedPage = curPage;
      curPage = nonEmptyPages[i];
      const footerText = docDir === 'rtl' ? `صفحة ${i + 1} من ${totalP}` : `Page ${i + 1} of ${totalP}`;
      drawSingleLine({
        text: footerText,
        weight: 'regular',
        fontSizePt: 8,
        colorRgb: COLOR_INK_SUBTLE,
        left: xLeft,
        right: xRight,
        yBaseline: 20,
        align: 'center',
        baseDir: docDir,
        kind: 'footer',
        trackBand: false,
      });
      curPage = savedPage;
    }
  }

  // ---------------- Assemble ISO 32000-1 PDF Object Graph ----------------

  const objects = [];
  const addObj = (bodyBufOrStr) => {
    const buf = Buffer.isBuffer(bodyBufOrStr) ? bodyBufOrStr : Buffer.from(bodyBufOrStr, 'latin1');
    objects.push(buf);
    return objects.length;
  };
  const makeStreamObj = (dictFields, rawStreamBuf, { compress = true } = {}) => {
    const payload = compress ? zlib.deflateSync(rawStreamBuf, { level: 9 }) : rawStreamBuf;
    const filterPart = compress ? ' /Filter /FlateDecode' : '';
    const header = Buffer.from(`<< ${dictFields}${filterPart} /Length ${payload.length} >>\nstream\n`, 'latin1');
    const footer = Buffer.from('\nendstream', 'latin1');
    return Buffer.concat([header, payload, footer]);
  };

  const catalogId = addObj(''); // 1
  const pagesId = addObj(''); // 2

  const embedFont = (font, tracker) => {
    // Always include space CID so empty/minimal streams stay valid
    const spaceGid = font.getGlyphId(0x20);
    if (spaceGid > 0) {
      tracker.allocCid(spaceGid, ' ');
    }

    const fontFileHeader = Buffer.from(
      `<< /Length ${font.compressedBuffer.length} /Length1 ${font.rawBuffer.length} /Filter /FlateDecode >>\nstream\n`,
      'latin1',
    );
    const fontFileId = addObj(Buffer.concat([fontFileHeader, font.compressedBuffer, Buffer.from('\nendstream', 'latin1')]));

    const descriptorId = addObj(
      `<< /Type /FontDescriptor /FontName /${font.postScriptName} /Flags 32 /FontBBox [${font.bbox.join(' ')}] /ItalicAngle ${font.italicAngle} /Ascent ${font.ascent} /Descent ${font.descent} /CapHeight ${font.capHeight} /StemV 80 /FontFile2 ${fontFileId} 0 R >>`,
    );

    const cidToGidBuf = buildCidToGidMapStream(tracker.cidToGid);
    const cidToGidId = addObj(makeStreamObj('', cidToGidBuf, { compress: true }));

    const wArray = buildCidWidthsArray(font, tracker.cidToGid);
    const cidFontId = addObj(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${font.postScriptName} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptorId} 0 R /DW 500 /W ${wArray} /CIDToGIDMap ${cidToGidId} 0 R >>`,
    );

    const toUnicodeBuf = buildToUnicodeCMapStream(tracker.cidToLogical);
    const toUnicodeId = addObj(makeStreamObj('', toUnicodeBuf, { compress: true }));

    const type0Id = addObj(
      `<< /Type /Font /Subtype /Type0 /BaseFont /${font.postScriptName} /Encoding /Identity-H /DescendantFonts [${cidFontId} 0 R] /ToUnicode ${toUnicodeId} 0 R >>`,
    );
    return type0Id;
  };

  const fontRegularId = embedFont(fonts.regular, regularTracker);
  const fontBoldId = embedFont(fonts.bold, boldTracker);

  const pageIds = [];
  for (const p of nonEmptyPages) {
    const contentBuf = Buffer.from(p.commands.join('\n') + '\n', 'latin1');
    const contentId = addObj(makeStreamObj('', contentBuf, { compress: true }));
    const annotIds = [];
    for (const a of p.annots) {
      const safeUri = a.url.replace(/[()\\]/g, m => '\\' + m);
      const annotId = addObj(
        `<< /Type /Annot /Subtype /Link /Rect [${a.rect.map(n => n.toFixed(2)).join(' ')}] /Border [0 0 0] /A << /S /URI /URI (${safeUri}) >> >>`,
      );
      annotIds.push(annotId);
    }
    const annotsEntry = annotIds.length > 0 ? ` /Annots [${annotIds.map(id => `${id} 0 R`).join(' ')}]` : '';
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R${annotsEntry} >>`,
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`, 'latin1');
  objects[pagesId - 1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`,
    'latin1',
  );

  // PDF 1.4 binary header with high-byte comment per ISO 32000-1 §7.5.2
  const parts = [Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34, 0x0A, 0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A])];
  const offsets = [0];
  let byteOffset = parts[0].length;
  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteOffset);
    const prefix = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const suffix = Buffer.from('\nendobj\n', 'latin1');
    parts.push(prefix, objects[i], suffix);
    byteOffset += prefix.length + objects[i].length + suffix.length;
  }
  const xrefOffset = byteOffset;
  const xrefLines = [
    `xref\n0 ${objects.length + 1}\n`,
    '0000000000 65535 f \n',
  ];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  parts.push(Buffer.from(xrefLines.join(''), 'latin1'));

  const buffer = Buffer.concat(parts);
  const layoutMetrics = {
    direction: docDir,
    printable_width_pt: Number(printableWidth.toFixed(2)),
    max_line_width_pt: Number(maxLineWidthPt.toFixed(2)),
    overflow_count: overflowCount,
    overlap_count: overlapCount,
    orphan_heading_count: orphanHeadingCount,
    page_count: nonEmptyPages.length,
    margins_pt: { left: marginX, right: marginX, top: marginTop, bottom: marginBottom },
  };

  return {
    buffer,
    engine: NATIVE_PDF_ENGINE_ID,
    page_count: nonEmptyPages.length,
    page_dimensions: nonEmptyPages.map(() => ({ width: pageWidth, height: pageHeight })),
    layout_metrics: layoutMetrics,
    fonts_embedded: [fonts.regular.postScriptName, fonts.bold.postScriptName],
  };
}

export function renderNativeResumePdfBuffer(draft, opts = {}) {
  return renderNativeResumePdfWithMetrics(draft, opts).buffer;
}

// ---------------- PDF Structural, Embedded-Font, Text & Link Validation ----------------

export function extractPdfPageDimensions(buf) {
  const latin1 = buf.toString('latin1');
  const boxes = [];
  for (const m of latin1.matchAll(/\/MediaBox\s*\[\s*([0-9.-]+)\s+([0-9.-]+)\s+([0-9.-]+)\s+([0-9.-]+)\s*\]/g)) {
    const x1 = Number(m[1]);
    const y1 = Number(m[2]);
    const x2 = Number(m[3]);
    const y2 = Number(m[4]);
    const width = Math.abs(x2 - x1);
    const height = Math.abs(y2 - y1);
    if (Number.isFinite(width) && Number.isFinite(height)) {
      boxes.push({ width: Number(width.toFixed(2)), height: Number(height.toFixed(2)) });
    }
  }
  return boxes;
}

export function hasEmbeddedTrueTypeFonts(buf) {
  const latin1 = buf.toString('latin1');
  return /\/FontFile2\b/.test(latin1) && /\/Subtype\s*\/Type0\b/.test(latin1) && /\/ToUnicode\b/.test(latin1);
}

export function extractPdfLinkAnnotations(buf) {
  const latin1 = buf.toString('latin1');
  const uris = new Set();
  const scanTextForUris = (txt) => {
    for (const m of String(txt || '').matchAll(/\/URI\s*\(([^)]+)\)/g)) {
      const raw = m[1].replace(/\\([()\\])/g, '$1').trim();
      if (raw) uris.add(raw);
    }
  };
  scanTextForUris(latin1);
  // Also inspect FlateDecode object streams if a third-party PDF uses /ObjStm
  let cursor = 0;
  while (cursor < buf.length) {
    const pos = latin1.indexOf('stream', cursor);
    if (pos < 0) break;
    let start = pos + 6;
    if (latin1[start] === '\r' && latin1[start + 1] === '\n') start += 2;
    else if (latin1[start] === '\n' || latin1[start] === '\r') start += 1;
    else { cursor = pos + 6; continue; }
    const end = latin1.indexOf('endstream', start);
    if (end < 0) break;
    cursor = end + 9;
    const dict = latin1.slice(Math.max(0, pos - 400), pos);
    if (/\/Filter\s*(?:\[[^\]]*\/FlateDecode|\/FlateDecode)/.test(dict) && !/\/Subtype\s*\/Image\b/.test(dict)) {
      try {
        const inflated = zlib.inflateSync(buf.subarray(start, end), { maxOutputLength: 1024 * 1024 }).toString('latin1');
        scanTextForUris(inflated);
      } catch { /* ignore non-standard or clipped streams */ }
    }
  }
  return [...uris];
}

function normalizeForPdfSearch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .trim();
}

export function validateResumePdf(pdfPath, expected = {}, {
  boundary = null,
  home = os.homedir(),
  maxBytes = MAX_ATS_PDF_BYTES,
  layoutMetrics = null,
} = {}) {
  const errors = [];
  const warnings = [];

  if (!pdfPath || typeof pdfPath !== 'string') {
    return { valid: false, errors: ['Missing PDF path.'], warnings };
  }
  const absPath = path.resolve(pdfPath);
  if (boundary && !isWithinDir(absPath, path.resolve(boundary))) {
    return { valid: false, errors: [`PDF path escapes workspace boundary: ${pdfPath}`], warnings };
  }
  if (!fs.existsSync(absPath)) {
    return { valid: false, errors: [`PDF file does not exist: ${pdfPath}`], warnings };
  }
  if (boundary) {
    refuseSymlink(absPath, path.resolve(boundary), home);
  }
  const st = fs.lstatSync(absPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    return { valid: false, errors: [`PDF path must be a regular non-symlink file: ${pdfPath}`], warnings };
  }
  if (st.size < MIN_VALID_PDF_BYTES) {
    return { valid: false, errors: [`PDF file is too small (${st.size} bytes < ${MIN_VALID_PDF_BYTES}).`], warnings };
  }
  if (st.size > maxBytes) {
    return { valid: false, errors: [`PDF size (${st.size} bytes) exceeds ATS upload limit (${maxBytes} bytes).`], warnings };
  }

  const buf = fs.readFileSync(absPath);
  if (buf.subarray(0, 5).toString('utf8') !== '%PDF-') {
    errors.push('Invalid PDF signature: missing %PDF- header.');
  }
  const tail = buf.subarray(Math.max(0, buf.length - 2048)).toString('latin1');
  if (!/%%EOF\b/.test(tail)) {
    errors.push('Corrupted PDF structure: missing %%EOF trailer.');
  }

  const dimensions = extractPdfPageDimensions(buf);
  const linkAnnotations = extractPdfLinkAnnotations(buf);
  const embeddedFonts = hasEmbeddedTrueTypeFonts(buf);

  let extracted = null;
  try {
    extracted = extractPdfText(buf, { maxInputBytes: maxBytes });
  } catch (err) {
    errors.push(`PDF text extraction failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const extractedText = String(extracted?.text || '');
  const collapsedExtracted = normalizeForPdfSearch(extractedText);

  const extractedChars = Number(extracted?.char_count ?? 0);
  const extractedWords = Number(extracted?.word_count ?? 0);

  if (extracted) {
    if (extracted.pages < 1) {
      errors.push('PDF has zero pages.');
    }
    if (dimensions.length > 0 && dimensions.some(d => d.width < 200 || d.height < 200)) {
      errors.push(`Invalid PDF page dimensions detected: ${JSON.stringify(dimensions)}`);
    }
    if (extractedChars < 40 || extractedWords < 8) {
      errors.push(`Extracted text is unexpectedly sparse (${extractedChars} chars, ${extractedWords} words); possible blank or unextractable PDF.`);
    }
    if (extracted.pages > 1 && (extractedChars / extracted.pages) < 35) {
      errors.push(`Sparse page density (${Math.round(extractedChars / extracted.pages)} chars/page across ${extracted.pages} pages); possible blank trailing page.`);
    }
    if (extractedText.includes('\uFFFD')) {
      errors.push('Missing-glyph replacement character (U+FFFD) detected in extracted PDF text.');
    }
    if (/\{\{[A-Za-z0-9_]+\}\}/.test(extractedText)) {
      errors.push('Unresolved template placeholder {{...}} detected in PDF text.');
    }
    const cliches = findBannedCliches(extractedText);
    if (cliches.length > 0) {
      errors.push(`Banned AI cliché(s) found in PDF text: ${cliches.join(', ')}.`);
    }

    if (expected && isObj(expected)) {
      if (expected.email && !collapsedExtracted.includes(normalizeForPdfSearch(expected.email))) {
        errors.push(`Verified applicant email "${expected.email}" missing from extracted PDF text.`);
      }
      if (expected.phone && !collapsedExtracted.includes(normalizeForPdfSearch(expected.phone).replace(/^\+/, ''))) {
        errors.push(`Verified applicant phone "${expected.phone}" missing from extracted PDF text.`);
      }
      if (expected.name && !collapsedExtracted.includes(normalizeForPdfSearch(expected.name))) {
        errors.push(`Verified applicant name "${expected.name}" missing from extracted PDF text.`);
      }
      for (const role of (Array.isArray(expected.experience) ? expected.experience : [])) {
        if (role?.company && !collapsedExtracted.includes(normalizeForPdfSearch(role.company))) {
          errors.push(`Verified employer "${role.company}" missing from extracted PDF text.`);
        }
        if (role?.date_range && !collapsedExtracted.includes(normalizeForPdfSearch(role.date_range))) {
          errors.push(`Verified date range "${role.date_range}" missing from extracted PDF text.`);
        }
      }
      for (const proj of (Array.isArray(expected.projects) ? expected.projects : [])) {
        if (proj?.title && !collapsedExtracted.includes(normalizeForPdfSearch(proj.title))) {
          errors.push(`Verified project "${proj.title}" missing from extracted PDF text.`);
        }
      }
      for (const lnk of (Array.isArray(expected.links) ? expected.links : [])) {
        const u = String(lnk?.url || lnk || '').trim();
        if (!u) continue;
        const inText = collapsedExtracted.includes(normalizeForPdfSearch(u));
        const inAnnot = linkAnnotations.some(a => normalizeForPdfSearch(a) === normalizeForPdfSearch(u));
        if (!inText && !inAnnot) {
          errors.push(`Verified link "${u}" missing from PDF text and link annotations.`);
        }
      }
      for (const forbidden of (Array.isArray(expected.forbiddenSkills) ? expected.forbiddenSkills : [])) {
        const sk = String(forbidden || '').trim();
        if (!sk) continue;
        const esc = sk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, 'i').test(extractedText)) {
          errors.push(`Unsupported/forbidden skill "${sk}" detected in PDF text.`);
        }
      }
    }
  }

  if (layoutMetrics && isObj(layoutMetrics)) {
    if (Number(layoutMetrics.overflow_count) > 0) {
      errors.push(`Visual layout horizontal overflow detected (${layoutMetrics.overflow_count} line(s) exceeded printable width).`);
    }
    if (Number(layoutMetrics.overlap_count) > 0) {
      errors.push(`Visual layout vertical line overlap detected (${layoutMetrics.overlap_count} overlapping band(s)).`);
    }
    if (Number(layoutMetrics.orphan_heading_count) > 0) {
      errors.push(`Orphan section heading detected at page break (${layoutMetrics.orphan_heading_count}).`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    bytes: st.size,
    sha256: sha256Hex(buf),
    page_count: extracted?.pages || dimensions.length || 0,
    page_dimensions: dimensions,
    embedded_fonts: embeddedFonts,
    link_annotations: linkAnnotations,
    extracted_chars: extractedChars,
    extracted_words: extractedWords,
    extracted_text: extractedText,
    layout_metrics: layoutMetrics || null,
  };
}

// ---------------- Unified Synchronous & Async Native PDF Generation Entrypoints ----------------

export function generateAndValidateResumePdfSync({
  draft,
  pdfPath,
  boundary = null,
  home = os.homedir(),
  expected = {},
  renderPdfImpl = null,
} = {}) {
  if (!isObj(draft)) {
    return { ok: false, state: 'resume_generation_failed', error: 'generateAndValidateResumePdfSync requires a draft object.' };
  }
  const absPdfPath = path.resolve(pdfPath);
  const effectiveBoundary = boundary ? path.resolve(boundary) : path.dirname(absPdfPath);
  if (boundary && !isWithinDir(absPdfPath, effectiveBoundary)) {
    return { ok: false, state: 'resume_generation_failed', error: `Refusing PDF output outside workspace boundary: ${pdfPath}` };
  }
  fs.mkdirSync(path.dirname(absPdfPath), { recursive: true });
  refuseSymlink(path.dirname(absPdfPath), effectiveBoundary, home);

  let engineUsed = NATIVE_PDF_ENGINE_ID;
  let layoutMetrics = null;

  try {
    if (typeof renderPdfImpl === 'function') {
      const res = renderPdfImpl({ draft, pdfPath: absPdfPath });
      if (res && typeof res.then === 'function') {
        throw new Error('Async renderPdfImpl is not supported in synchronous PDF pipeline; use generateAndValidateResumePdf().');
      }
      engineUsed = 'custom_renderer';
    } else {
      const rendered = renderNativeResumePdfWithMetrics(draft);
      writeAtomic(absPdfPath, rendered.buffer, { mode: 0o600, boundary: effectiveBoundary, home });
      engineUsed = rendered.engine;
      layoutMetrics = rendered.layout_metrics;
    }
  } catch (err) {
    try { if (fs.existsSync(absPdfPath)) fs.unlinkSync(absPdfPath); } catch { /* ignore */ }
    return {
      ok: false,
      state: 'resume_generation_failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!fs.existsSync(absPdfPath)) {
    return {
      ok: false,
      state: 'resume_generation_failed',
      error: `PDF renderer (${engineUsed || 'unknown'}) did not produce output at ${absPdfPath}.`,
    };
  }

  const validation = validateResumePdf(absPdfPath, expected, {
    boundary: effectiveBoundary,
    home,
    layoutMetrics,
  });

  if (!validation.valid) {
    try { fs.unlinkSync(absPdfPath); } catch { /* ignore */ }
    return {
      ok: false,
      state: 'resume_validation_failed',
      engine: engineUsed,
      error: `PDF validation failed: ${validation.errors.join('; ')}`,
      validation,
    };
  }

  return {
    ok: true,
    state: 'resume_ready',
    engine: engineUsed,
    path: absPdfPath,
    bytes: validation.bytes,
    sha256: validation.sha256,
    page_count: validation.page_count,
    page_dimensions: validation.page_dimensions,
    embedded_fonts: validation.embedded_fonts,
    link_annotations: validation.link_annotations,
    extracted_chars: validation.extracted_chars,
    extracted_words: validation.extracted_words,
    layout_metrics: validation.layout_metrics,
    validation,
  };
}

export async function generateAndValidateResumePdf({
  draft,
  pdfPath,
  boundary = null,
  home = os.homedir(),
  expected = {},
  renderPdfImpl = null,
} = {}) {
  if (typeof renderPdfImpl === 'function') {
    if (!isObj(draft)) {
      return { ok: false, state: 'resume_generation_failed', error: 'generateAndValidateResumePdf requires a draft object.' };
    }
    const absPdfPath = path.resolve(pdfPath);
    const effectiveBoundary = boundary ? path.resolve(boundary) : path.dirname(absPdfPath);
    if (boundary && !isWithinDir(absPdfPath, effectiveBoundary)) {
      return { ok: false, state: 'resume_generation_failed', error: `Refusing PDF output outside workspace boundary: ${pdfPath}` };
    }
    fs.mkdirSync(path.dirname(absPdfPath), { recursive: true });
    refuseSymlink(path.dirname(absPdfPath), effectiveBoundary, home);
    try {
      await renderPdfImpl({ draft, pdfPath: absPdfPath });
    } catch (err) {
      try { if (fs.existsSync(absPdfPath)) fs.unlinkSync(absPdfPath); } catch { /* ignore */ }
      return {
        ok: false,
        state: 'resume_generation_failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const validation = validateResumePdf(absPdfPath, expected, { boundary: effectiveBoundary, home });
    if (!validation.valid) {
      try { fs.unlinkSync(absPdfPath); } catch { /* ignore */ }
      return {
        ok: false,
        state: 'resume_validation_failed',
        engine: 'custom_renderer',
        error: `PDF validation failed: ${validation.errors.join('; ')}`,
        validation,
      };
    }
    return {
      ok: true,
      state: 'resume_ready',
      engine: 'custom_renderer',
      path: absPdfPath,
      bytes: validation.bytes,
      sha256: validation.sha256,
      page_count: validation.page_count,
      page_dimensions: validation.page_dimensions,
      embedded_fonts: validation.embedded_fonts,
      link_annotations: validation.link_annotations,
      extracted_chars: validation.extracted_chars,
      extracted_words: validation.extracted_words,
      layout_metrics: validation.layout_metrics,
      validation,
    };
  }
  return generateAndValidateResumePdfSync({ draft, pdfPath, boundary, home, expected });
}

export function markdownToBaselineDraft(cvMarkdown) {
  const lines = String(cvMarkdown || '').split(/\r?\n/);
  let headline = 'Candidate Resume';
  let summary = '';
  const skills = [];
  const experience = [];
  const projects = [];
  const certifications = [];
  const education = [];
  const languages = [];
  const verifiedLinks = [];
  const contact = {};
  let section = 'header';
  let curRole = null;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^#\s+/.test(trimmed)) {
      const h = trimmed.replace(/^#\s+/, '').trim();
      if (headline === 'Candidate Resume' && h) {
        headline = h;
        contact.name = h;
      }
      continue;
    }
    if (/^##\s+/.test(trimmed)) {
      const sName = trimmed.replace(/^##\s+/, '').trim().toLowerCase();
      curRole = null;
      if (/summary|profile|about|ملخص/.test(sName)) section = 'summary';
      else if (/skill|stack|competenc|مهارات/.test(sName)) section = 'skills';
      else if (/experience|work|employment|history|خبرة/.test(sName)) section = 'experience';
      else if (/project|مشاريع/.test(sName)) section = 'projects';
      else if (/certif|licens|شهادات/.test(sName)) section = 'certifications';
      else if (/education|degree|academic|تعليم/.test(sName)) section = 'education';
      else if (/language|لغات/.test(sName)) section = 'languages';
      else section = 'other';
      continue;
    }
    if (/^###\s+/.test(trimmed)) {
      const h3 = trimmed.replace(/^###\s+/, '').trim();
      if (section === 'experience') {
        const parts = h3.split('|').map(x => x.trim());
        const dateMatch = h3.match(/\(([^)]+)\)\s*$/);
        curRole = {
          title: parts[0] || h3,
          company: (parts[1] || '').replace(/\([^)]+\)\s*$/, '').trim() || 'Employer',
          date_range: dateMatch ? dateMatch[1] : 'Verified',
          bullets: [],
        };
        experience.push(curRole);
      }
      continue;
    }
    if (section === 'header') {
      const emailM = trimmed.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/);
      if (emailM && !contact.email) contact.email = emailM[0];
      const phoneM = trimmed.match(/(?:\+?\d[\d\s().-]{7,}\d)/);
      if (phoneM && !contact.phone) contact.phone = phoneM[0].trim();
      const urlMatches = trimmed.match(/https?:\/\/[^\s|]+/g) || [];
      for (const u of urlMatches) verifiedLinks.push({ label: 'Link', url: u });
      if (!emailM && !phoneM && urlMatches.length === 0 && !trimmed.startsWith('**')) {
        summary = summary ? `${summary} ${trimmed}` : trimmed;
      } else if (trimmed.startsWith('**') && trimmed.endsWith('**')) {
        headline = trimmed.replace(/^\*\*|\*\*$/g, '').trim();
      }
      continue;
    }
    const clean = trimmed.replace(/^[-*•]\s+/, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim();
    if (section === 'summary') {
      summary = summary ? `${summary} ${clean}` : clean;
    } else if (section === 'skills') {
      skills.push(clean);
    } else if (section === 'experience') {
      if (curRole) curRole.bullets.push(clean);
      else experience.push({ title: clean, company: '', date_range: '', bullets: [] });
    } else if (section === 'projects') {
      projects.push({ title: clean.split(':')[0].trim(), tech: '', description: clean });
    } else if (section === 'certifications') {
      certifications.push(clean);
    } else if (section === 'education') {
      education.push({ degree: clean, institution: '', end_date: '' });
    } else if (section === 'languages') {
      languages.push(clean);
    } else {
      summary = summary ? `${summary} ${clean}` : clean;
    }
  }

  return {
    headline,
    contact,
    verified_links: verifiedLinks,
    summary,
    skills,
    experience,
    projects,
    certifications,
    education,
    languages,
  };
}
