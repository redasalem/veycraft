// Zero-dependency Pure-JS TrueType (.ttf) Parser & PDF Type0 / CIDFontType2 Embedder
// for Veycraft's Native PDF CV Engine.
//
// Parses bundled OFL-1.1 TrueType fonts (IBM Plex Sans Arabic Regular & Bold), exposes exact
// glyph IDs and advance widths from `cmap` (format 4 & 12) and `hmtx`, and emits standard
// ISO 32000-1 PDF font objects:
//   - Type0 composite font (/Encoding /Identity-H)
//   - Descendant CIDFontType2 (/CIDToGIDMap /Identity, exact /W width table)
//   - FontDescriptor + FlateDecode-compressed /FontFile2
//   - /ToUnicode CMap mapping every used GID back to canonical logical UTF-16BE Unicode
//     (including 1-to-2 Lam-Alef ligature mappings so ATS extractors get clean logical Arabic).

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const BUNDLED_FONTS_DIR = path.join(__dirname, 'fonts');

const FONT_CACHE = new Map();

function readU16(buf, off) {
  return buf.readUInt16BE(off);
}
function readI16(buf, off) {
  return buf.readInt16BE(off);
}
function readU32(buf, off) {
  return buf.readUInt32BE(off);
}

export function parseTrueTypeFont(ttfBuffer, { postScriptName = 'EmbeddedFont' } = {}) {
  const buf = Buffer.isBuffer(ttfBuffer) ? ttfBuffer : Buffer.from(ttfBuffer);
  if (buf.length < 12) {
    throw new Error('Invalid TrueType font buffer (too small).');
  }
  const numTables = readU16(buf, 4);
  const tables = new Map();
  for (let i = 0; i < numTables; i++) {
    const off = 12 + i * 16;
    const tag = buf.toString('ascii', off, off + 4);
    const offset = readU32(buf, off + 8);
    const length = readU32(buf, off + 12);
    tables.set(tag, { offset, length });
  }

  for (const req of ['head', 'hhea', 'maxp', 'hmtx', 'cmap']) {
    if (!tables.has(req)) {
      throw new Error(`TrueType font missing required table: ${req}`);
    }
  }

  // head
  const headOff = tables.get('head').offset;
  const unitsPerEm = readU16(buf, headOff + 18);
  const xMin = readI16(buf, headOff + 36);
  const yMin = readI16(buf, headOff + 38);
  const xMax = readI16(buf, headOff + 40);
  const yMax = readI16(buf, headOff + 42);

  // hhea
  const hheaOff = tables.get('hhea').offset;
  const ascent = readI16(buf, hheaOff + 4);
  const descent = readI16(buf, hheaOff + 6);
  const numberOfHMetrics = readU16(buf, hheaOff + 34);

  // maxp
  const maxpOff = tables.get('maxp').offset;
  const numGlyphs = readU16(buf, maxpOff + 4);

  // OS/2 (optional capHeight & weight)
  let capHeight = Math.round(ascent * 0.72);
  let italicAngle = 0;
  if (tables.has('OS/2')) {
    const os2 = tables.get('OS/2');
    const version = readU16(buf, os2.offset);
    if (version >= 2 && os2.length >= 90) {
      const ch = readI16(buf, os2.offset + 88);
      if (ch > 0) capHeight = ch;
    }
  }
  if (tables.has('post')) {
    const postOff = tables.get('post').offset;
    italicAngle = Math.round(buf.readInt32BE(postOff + 4) / 65536);
  }

  // hmtx (advance width per GID)
  const hmtxOff = tables.get('hmtx').offset;
  const advanceWidths = new Uint16Array(numGlyphs);
  let lastAdvance = 500;
  for (let gid = 0; gid < numGlyphs; gid++) {
    if (gid < numberOfHMetrics) {
      lastAdvance = readU16(buf, hmtxOff + gid * 4);
    }
    advanceWidths[gid] = lastAdvance;
  }

  // cmap (parse Format 4 BMP and Format 12 full Unicode)
  const cmapOff = tables.get('cmap').offset;
  const numSubtables = readU16(buf, cmapOff + 2);
  let format4Off = null;
  let format12Off = null;
  for (let i = 0; i < numSubtables; i++) {
    const rec = cmapOff + 4 + i * 8;
    const platformId = readU16(buf, rec);
    const encodingId = readU16(buf, rec + 2);
    const subOff = cmapOff + readU32(buf, rec + 4);
    const fmt = readU16(buf, subOff);
    if (fmt === 12 && (platformId === 3 && encodingId === 10 || platformId === 0)) {
      format12Off = subOff;
    } else if (fmt === 4 && ((platformId === 3 && encodingId === 1) || platformId === 0)) {
      format4Off = subOff;
    }
  }

  const cpToGid = new Map();
  if (format4Off !== null) {
    const segCount = readU16(buf, format4Off + 6) / 2;
    let pos = format4Off + 14;
    const endCodes = new Uint16Array(segCount);
    const startCodes = new Uint16Array(segCount);
    const idDeltas = new Int16Array(segCount);
    const idRangeOffsets = new Uint16Array(segCount);
    for (let i = 0; i < segCount; i++) { endCodes[i] = readU16(buf, pos); pos += 2; }
    pos += 2; // reservedPad
    for (let i = 0; i < segCount; i++) { startCodes[i] = readU16(buf, pos); pos += 2; }
    for (let i = 0; i < segCount; i++) { idDeltas[i] = readI16(buf, pos); pos += 2; }
    const idRangeBase = pos;
    for (let i = 0; i < segCount; i++) { idRangeOffsets[i] = readU16(buf, pos); pos += 2; }
    for (let i = 0; i < segCount; i++) {
      if (startCodes[i] === 0xFFFF && endCodes[i] === 0xFFFF) continue;
      for (let cp = startCodes[i]; cp <= endCodes[i]; cp++) {
        let gid = 0;
        if (idRangeOffsets[i] === 0) {
          gid = (cp + idDeltas[i]) & 0xFFFF;
        } else {
          const ro = idRangeBase + i * 2 + idRangeOffsets[i] + (cp - startCodes[i]) * 2;
          if (ro + 2 <= buf.length) {
            const raw = readU16(buf, ro);
            gid = raw === 0 ? 0 : (raw + idDeltas[i]) & 0xFFFF;
          }
        }
        if (gid > 0 && gid < numGlyphs) cpToGid.set(cp, gid);
      }
    }
  }
  if (format12Off !== null) {
    const nGroups = readU32(buf, format12Off + 12);
    let pos = format12Off + 16;
    for (let i = 0; i < nGroups; i++) {
      const startChar = readU32(buf, pos);
      const endChar = readU32(buf, pos + 4);
      const startGid = readU32(buf, pos + 8);
      pos += 12;
      for (let cp = startChar; cp <= endChar; cp++) {
        const gid = startGid + (cp - startChar);
        if (gid > 0 && gid < numGlyphs) cpToGid.set(cp, gid);
      }
    }
  }

  const scaleTo1000 = (val) => Math.round((val * 1000) / unitsPerEm);

  return {
    postScriptName,
    rawBuffer: buf,
    compressedBuffer: zlib.deflateSync(buf, { level: 9 }),
    unitsPerEm,
    numGlyphs,
    ascent: scaleTo1000(ascent),
    descent: scaleTo1000(descent),
    capHeight: scaleTo1000(capHeight),
    italicAngle,
    bbox: [scaleTo1000(xMin), scaleTo1000(yMin), scaleTo1000(xMax), scaleTo1000(yMax)],
    cpToGid,
    advanceWidths,
    getGlyphId(cp) {
      return cpToGid.get(cp) ?? 0;
    },
    getAdvance1000(gid) {
      const raw = gid >= 0 && gid < numGlyphs ? advanceWidths[gid] : advanceWidths[0];
      return Math.round((raw * 1000) / unitsPerEm);
    },
    getAdvancePt(gid, fontSizePt) {
      const raw = gid >= 0 && gid < numGlyphs ? advanceWidths[gid] : advanceWidths[0];
      return (raw * fontSizePt) / unitsPerEm;
    },
  };
}

export function loadBundledResumeFonts() {
  if (FONT_CACHE.has('ibm-plex-sans-arabic')) {
    return FONT_CACHE.get('ibm-plex-sans-arabic');
  }
  const regularPath = path.join(BUNDLED_FONTS_DIR, 'IBMPlexSansArabic-Regular.ttf');
  const boldPath = path.join(BUNDLED_FONTS_DIR, 'IBMPlexSansArabic-Bold.ttf');
  if (!fs.existsSync(regularPath) || !fs.existsSync(boldPath)) {
    throw new Error(`Bundled OFL TrueType fonts missing under ${BUNDLED_FONTS_DIR}`);
  }
  const fonts = {
    regular: parseTrueTypeFont(fs.readFileSync(regularPath), { postScriptName: 'IBMPlexSansArabic-Regular' }),
    bold: parseTrueTypeFont(fs.readFileSync(boldPath), { postScriptName: 'IBMPlexSansArabic-Bold' }),
  };
  FONT_CACHE.set('ibm-plex-sans-arabic', fonts);
  return fonts;
}

export function encodeUtf16BeHex(str) {
  let hex = '';
  for (let i = 0; i < str.length; i++) {
    hex += str.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return hex;
}

/**
 * Build a PDF /ToUnicode CMap stream mapping each used 2-byte CID -> canonical UTF-16BE string.
 * Supports 1-to-many mappings (e.g., Arabic Lam-Alef ligature CID -> <06440627>) and distinct
 * CIDs sharing the same visual GID (e.g., mirrored RTL parentheses vs. LTR parentheses) so
 * ATS parsers always extract clean, canonical logical Unicode text without collisions.
 */
export function buildToUnicodeCMapStream(cidToLogicalMap) {
  const entries = [...cidToLogicalMap.entries()].sort((a, b) => a[0] - b[0]);
  const lines = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
  ];

  // PDF spec requires at most 100 entries per beginbfchar block
  for (let i = 0; i < entries.length; i += 100) {
    const slice = entries.slice(i, i + 100);
    lines.push(`${slice.length} beginbfchar`);
    for (const [cid, logicalStr] of slice) {
      const cidHex = cid.toString(16).toUpperCase().padStart(4, '0');
      const uniHex = encodeUtf16BeHex(logicalStr);
      lines.push(`<${cidHex}> <${uniHex}>`);
    }
    lines.push('endbfchar');
  }

  lines.push(
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
    '',
  );
  return Buffer.from(lines.join('\n'), 'ascii');
}

/**
 * Build a binary ISO 32000-1 /CIDToGIDMap stream mapping each 2-byte CID -> 2-byte big-endian GID.
 */
export function buildCidToGidMapStream(cidToGidMap) {
  let maxCid = 0;
  for (const cid of cidToGidMap.keys()) {
    if (cid > maxCid) maxCid = cid;
  }
  const buf = Buffer.alloc((maxCid + 1) * 2);
  for (const [cid, gid] of cidToGidMap.entries()) {
    buf.writeUInt16BE(gid & 0xFFFF, cid * 2);
  }
  return buf;
}

/**
 * Build PDF /W width array for all used CIDs in compact [cid [w1 w2 ...]] runs.
 */
export function buildCidWidthsArray(font, cidToGidMap) {
  const sortedCids = [...cidToGidMap.keys()].sort((a, b) => a - b);
  if (sortedCids.length === 0) return '[]';
  const parts = [];
  let runStart = sortedCids[0];
  let runWidths = [font.getAdvance1000(cidToGidMap.get(sortedCids[0]))];
  for (let i = 1; i < sortedCids.length; i++) {
    const cid = sortedCids[i];
    const w = font.getAdvance1000(cidToGidMap.get(cid));
    if (cid === sortedCids[i - 1] + 1) {
      runWidths.push(w);
    } else {
      parts.push(`${runStart} [${runWidths.join(' ')}]`);
      runStart = cid;
      runWidths = [w];
    }
  }
  parts.push(`${runStart} [${runWidths.join(' ')}]`);
  return `[${parts.join(' ')}]`;
}
