// Zero-dependency Local-First CV Ingestion & Structured Resume Intelligence Engine for Veycraft (P1.1).
// Mirrors schemas/resume-data.schema.json with strict verified vs. inferred fact provenance.
// Reuses hardened DOCX extraction from bin/fs-safety.mjs and provides bounded pure-Node PDF text extraction + scanned-PDF detection.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  isObj,
  isWithinDir,
  refuseSymlink,
  writeAtomic,
  readFileBoundedSync,
  extractDocxText,
  DOCX_LIMITS,
  decodeXmlHtmlEntities,
  stripHtmlBlocks,
  stripMarkupTags,
} from './fs-safety.mjs';

export const PDF_LIMITS = Object.freeze({
  MAX_INPUT_BYTES: 15 * 1024 * 1024,          // 15 MB max PDF file size
  MAX_STREAMS: 500,                            // max stream objects inspected
  MAX_INFLATED_STREAM_BYTES: 4 * 1024 * 1024,  // 4 MB per decompressed stream
  MAX_TOTAL_INFLATED_BYTES: 20 * 1024 * 1024,  // 20 MB cumulative inflated budget
  MAX_CMAP_ENTRIES: 10000,                     // cap ToUnicode CMap table entries
});

const SUPPORTED_CV_FORMATS = Object.freeze(['pdf', 'docx', 'md', 'txt', 'html', 'word-html-doc']);

// ---------------- Pure-Node Local PDF Text Extractor & Scanned-PDF Detector ----------------

function decodeAsciiHex(str) {
  const clean = String(str || '').replace(/[^0-9A-Fa-f]/g, '');
  if (!clean) return Buffer.alloc(0);
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  return Buffer.from(padded, 'hex');
}

function decodeAscii85(str) {
  const clean = String(str || '').replace(/\s+/g, '').replace(/~>$/, '');
  const out = [];
  let tuple = [];
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === 'z' && tuple.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    const code = ch.charCodeAt(0) - 33;
    if (code < 0 || code > 84) continue;
    tuple.push(code);
    if (tuple.length === 5) {
      let val = 0;
      for (const d of tuple) val = val * 85 + d;
      out.push((val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
      tuple = [];
    }
  }
  if (tuple.length >= 2) {
    const pad = 5 - tuple.length;
    while (tuple.length < 5) tuple.push(84);
    let val = 0;
    for (const d of tuple) val = val * 85 + d;
    const bytes = [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff];
    for (let j = 0; j < 4 - pad; j++) out.push(bytes[j]);
  }
  return Buffer.from(out);
}

function decodeUtf16BeHex(hex) {
  const clean = String(hex || '').replace(/[^0-9A-Fa-f]/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const buf = Buffer.from(padded, 'hex');
  if (buf.length < 2) return buf.toString('latin1');
  let out = '';
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const cp = (buf[i] << 8) | buf[i + 1];
    if (cp === 0xfeff && i === 0) continue;
    out += String.fromCharCode(cp);
  }
  return out;
}

function decodeWinAnsiBytes(buf) {
  // Windows-1252 subset for common resume punctuation (bullets, dashes, smart quotes)
  const WIN1252 = {
    0x80: '\u20AC', 0x82: '\u201A', 0x85: '\u2026', 0x91: '\u2018', 0x92: '\u2019',
    0x93: '\u201C', 0x94: '\u201D', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
    0x99: '\u2122',
  };
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b >= 0x80 && b <= 0x9f && WIN1252[b]) {
      out += WIN1252[b];
    } else if (b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b !== 0x7f)) {
      out += String.fromCharCode(b);
    }
  }
  return out;
}

function decodePdfLiteralString(rawInside) {
  const bytes = [];
  for (let i = 0; i < rawInside.length; i++) {
    const ch = rawInside[i];
    if (ch === '\\' && i + 1 < rawInside.length) {
      const next = rawInside[++i];
      if (next === 'n') bytes.push(0x0a);
      else if (next === 'r') bytes.push(0x0d);
      else if (next === 't') bytes.push(0x09);
      else if (next === 'b') bytes.push(0x08);
      else if (next === 'f') bytes.push(0x0c);
      else if (next === '(' || next === ')' || next === '\\') bytes.push(next.charCodeAt(0));
      else if (next === '\r') {
        if (rawInside[i + 1] === '\n') i++;
      } else if (next === '\n') {
        // escaped line continuation
      } else if (next >= '0' && next <= '7') {
        let oct = next;
        if (i + 1 < rawInside.length && rawInside[i + 1] >= '0' && rawInside[i + 1] <= '7') oct += rawInside[++i];
        if (i + 1 < rawInside.length && rawInside[i + 1] >= '0' && rawInside[i + 1] <= '7') oct += rawInside[++i];
        bytes.push(parseInt(oct, 8) & 0xff);
      } else {
        bytes.push(next.charCodeAt(0) & 0xff);
      }
    } else {
      bytes.push(rawInside.charCodeAt(i) & 0xff);
    }
  }
  const buf = Buffer.from(bytes);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return decodeUtf16BeHex(buf.subarray(2).toString('hex'));
  }
  return decodeWinAnsiBytes(buf);
}

function parseToUnicodeCMap(text, cmap, maxEntries = PDF_LIMITS.MAX_CMAP_ENTRIES) {
  let added = 0;
  // beginbfchar ... endbfchar
  const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfcharRe.exec(text)) !== null) {
    const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let pm;
    while ((pm = pairRe.exec(m[1])) !== null) {
      if (cmap.size >= maxEntries) return added;
      const key = pm[1].toUpperCase();
      const val = decodeUtf16BeHex(pm[2]);
      if (val) {
        cmap.set(key, val);
        added++;
      }
    }
  }
  // beginbfrange ... endbfrange
  const bfrangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrangeRe.exec(text)) !== null) {
    const lines = m[1].split(/\r?\n/);
    for (const line of lines) {
      const rangeSimple = line.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/);
      if (rangeSimple) {
        const start = parseInt(rangeSimple[1], 16);
        const end = parseInt(rangeSimple[2], 16);
        const keyLen = rangeSimple[1].length;
        const dstStart = parseInt(rangeSimple[3], 16);
        const span = Math.min(end - start, 512);
        for (let offset = 0; offset <= span; offset++) {
          if (cmap.size >= maxEntries) return added;
          const k = (start + offset).toString(16).toUpperCase().padStart(keyLen, '0');
          const vHex = (dstStart + offset).toString(16).toUpperCase().padStart(rangeSimple[3].length, '0');
          const val = decodeUtf16BeHex(vHex);
          if (val) {
            cmap.set(k, val);
            added++;
          }
        }
        continue;
      }
      const rangeArray = line.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([^\]]+)\]/);
      if (rangeArray) {
        const start = parseInt(rangeArray[1], 16);
        const keyLen = rangeArray[1].length;
        const targets = [...rangeArray[3].matchAll(/<([0-9A-Fa-f]+)>/g)].map(x => x[1]);
        for (let offset = 0; offset < targets.length; offset++) {
          if (cmap.size >= maxEntries) return added;
          const k = (start + offset).toString(16).toUpperCase().padStart(keyLen, '0');
          const val = decodeUtf16BeHex(targets[offset]);
          if (val) {
            cmap.set(k, val);
            added++;
          }
        }
      }
    }
  }
  return added;
}

function decodePdfHexString(hexRaw, cmap) {
  const clean = String(hexRaw || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (!clean) return '';
  if (clean.startsWith('FEFF') && clean.length >= 6) {
    return decodeUtf16BeHex(clean.slice(4));
  }
  if (cmap && cmap.size > 0) {
    // Try 4-hex-digit (2-byte CID) lookup first, then 2-hex-digit (1-byte) lookup
    if (clean.length % 4 === 0) {
      let matched = 0;
      let out4 = '';
      for (let i = 0; i < clean.length; i += 4) {
        const code = clean.slice(i, i + 4);
        if (cmap.has(code)) {
          out4 += cmap.get(code);
          matched++;
        } else {
          const cp = parseInt(code, 16);
          if (cp >= 0x20 && cp <= 0x7e) out4 += String.fromCharCode(cp);
        }
      }
      if (matched > 0) return out4;
    }
    if (clean.length % 2 === 0) {
      let matched = 0;
      let out2 = '';
      for (let i = 0; i < clean.length; i += 2) {
        const code = clean.slice(i, i + 2);
        if (cmap.has(code)) {
          out2 += cmap.get(code);
          matched++;
        } else {
          const cp = parseInt(code, 16);
          if (cp >= 0x20 && cp <= 0x7e) out2 += String.fromCharCode(cp);
        }
      }
      if (matched > 0) return out2;
    }
  }
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const buf = Buffer.from(padded, 'hex');
  // Heuristic: if every even byte is 0x00 for ASCII-range text, treat as UTF-16BE
  if (buf.length >= 4 && buf.length % 2 === 0) {
    let zeroHi = 0;
    for (let i = 0; i < buf.length; i += 2) {
      if (buf[i] === 0 && buf[i + 1] >= 0x20 && buf[i + 1] <= 0x7e) zeroHi++;
    }
    if (zeroHi >= Math.floor((buf.length / 2) * 0.7)) {
      return decodeUtf16BeHex(padded);
    }
  }
  return decodeWinAnsiBytes(buf);
}

function extractTextFromPdfContentStream(contentStr, cmap) {
  const lines = [];
  let currentLine = '';
  const flushLine = () => {
    const trimmed = currentLine.replace(/[ \t]+/g, ' ').trim();
    if (trimmed) lines.push(trimmed);
    currentLine = '';
  };

  // Tokenize BT ... ET blocks (also handle PDFs that emit Tj/TJ directly)
  const btBlocks = [];
  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  let bm;
  while ((bm = btRe.exec(contentStr)) !== null) {
    btBlocks.push(bm[1]);
  }
  const blocksToScan = btBlocks.length > 0 ? btBlocks : (/\bT[jJ]\b/.test(contentStr) ? [contentStr] : []);

  for (const block of blocksToScan) {
    let i = 0;
    let lastY = null;
    const stack = [];
    while (i < block.length) {
      const ch = block[i];
      // Skip whitespace & PDF comments
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '%') {
        while (i < block.length && block[i] !== '\n' && block[i] !== '\r') i++;
        continue;
      }
      // Literal string (...)
      if (ch === '(') {
        let depth = 1;
        let j = i + 1;
        let raw = '';
        while (j < block.length && depth > 0) {
          const c = block[j];
          if (c === '\\' && j + 1 < block.length) {
            raw += c + block[j + 1];
            j += 2;
            continue;
          }
          if (c === '(') depth++;
          else if (c === ')') {
            depth--;
            if (depth === 0) { j++; break; }
          }
          raw += c;
          j++;
        }
        stack.push({ kind: 'str', value: decodePdfLiteralString(raw) });
        i = j;
        continue;
      }
      // Hex string <...> (skip dictionary << >>)
      if (ch === '<') {
        if (block[i + 1] === '<') { i += 2; continue; }
        const end = block.indexOf('>', i + 1);
        if (end < 0) break;
        const hex = block.slice(i + 1, end);
        stack.push({ kind: 'str', value: decodePdfHexString(hex, cmap) });
        i = end + 1;
        continue;
      }
      if (ch === '>' && block[i + 1] === '>') { i += 2; continue; }
      // Array [...] (for TJ operator)
      if (ch === '[') {
        let j = i + 1;
        const items = [];
        while (j < block.length && block[j] !== ']') {
          const c = block[j];
          if (/\s/.test(c)) { j++; continue; }
          if (c === '(') {
            let depth = 1;
            let k = j + 1;
            let raw = '';
            while (k < block.length && depth > 0) {
              const cc = block[k];
              if (cc === '\\' && k + 1 < block.length) {
                raw += cc + block[k + 1];
                k += 2;
                continue;
              }
              if (cc === '(') depth++;
              else if (cc === ')') {
                depth--;
                if (depth === 0) { k++; break; }
              }
              raw += cc;
              k++;
            }
            items.push({ kind: 'str', value: decodePdfLiteralString(raw) });
            j = k;
            continue;
          }
          if (c === '<' && block[j + 1] !== '<') {
            const end = block.indexOf('>', j + 1);
            if (end < 0) break;
            items.push({ kind: 'str', value: decodePdfHexString(block.slice(j + 1, end), cmap) });
            j = end + 1;
            continue;
          }
          const numMatch = block.slice(j).match(/^[+-]?(?:\d+\.?\d*|\.\d+)/);
          if (numMatch) {
            items.push({ kind: 'num', value: Number(numMatch[0]) });
            j += numMatch[0].length;
            continue;
          }
          j++;
        }
        stack.push({ kind: 'arr', value: items });
        i = j + 1;
        continue;
      }
      // Number
      const numMatch = block.slice(i).match(/^[+-]?(?:\d+\.?\d*|\.\d+)(?=[\s/<>[\]()%]|$)/);
      if (numMatch) {
        stack.push({ kind: 'num', value: Number(numMatch[0]) });
        i += numMatch[0].length;
        continue;
      }
      // Name /Foo
      if (ch === '/') {
        let j = i + 1;
        while (j < block.length && !/[\s/<>[\]()%]/.test(block[j])) j++;
        stack.push({ kind: 'name', value: block.slice(i + 1, j) });
        i = j;
        continue;
      }
      // Operator token
      let j = i;
      while (j < block.length && !/[\s/<>[\]()%]/.test(block[j])) j++;
      const op = block.slice(i, j);
      i = j;

      if (op === 'Tj') {
        const arg = stack.pop();
        if (arg?.kind === 'str') currentLine += arg.value;
        stack.length = 0;
      } else if (op === 'TJ') {
        const arg = stack.pop();
        if (arg?.kind === 'arr') {
          for (const it of arg.value) {
            if (it.kind === 'str') currentLine += it.value;
            else if (it.kind === 'num' && it.value <= -120 && currentLine && !currentLine.endsWith(' ')) {
              currentLine += ' ';
            }
          }
        }
        stack.length = 0;
      } else if (op === "'" || op === '"') {
        const arg = stack.pop();
        flushLine();
        if (arg?.kind === 'str') currentLine += arg.value;
        stack.length = 0;
      } else if (op === 'T*') {
        flushLine();
        stack.length = 0;
      } else if (op === 'Td' || op === 'TD') {
        const ty = stack.pop();
        const tx = stack.pop();
        if (ty?.kind === 'num' && Math.abs(ty.value) > 2) {
          flushLine();
        } else if (tx?.kind === 'num' && tx.value > 4 && currentLine && !currentLine.endsWith(' ')) {
          currentLine += ' ';
        }
        stack.length = 0;
      } else if (op === 'Tm') {
        const f = stack.pop();
        stack.pop(); // e
        if (f?.kind === 'num') {
          if (lastY !== null && Math.abs(f.value - lastY) > 2) {
            flushLine();
          } else if (currentLine && !currentLine.endsWith(' ')) {
            currentLine += ' ';
          }
          lastY = f.value;
        }
        stack.length = 0;
      } else {
        stack.length = 0;
      }
    }
    flushLine();
  }
  return lines.join('\n');
}

export function extractPdfText(rawBuf, limits = {}) {
  if (!Buffer.isBuffer(rawBuf) && !(rawBuf instanceof Uint8Array)) {
    throw new Error('Invalid PDF input: expected a Buffer or Uint8Array.');
  }
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  const maxInputBytes = Number(limits.maxInputBytes) || PDF_LIMITS.MAX_INPUT_BYTES;
  const maxStreams = Number(limits.maxStreams) || PDF_LIMITS.MAX_STREAMS;
  const maxInflatedStreamBytes = Number(limits.maxInflatedStreamBytes) || PDF_LIMITS.MAX_INFLATED_STREAM_BYTES;
  const maxTotalInflatedBytes = Number(limits.maxTotalInflatedBytes) || PDF_LIMITS.MAX_TOTAL_INFLATED_BYTES;

  if (buf.length === 0) {
    throw new Error('Corrupted or empty PDF file (0 bytes).');
  }
  if (buf.length > maxInputBytes) {
    throw new Error(`PDF file exceeds maximum safe size (${buf.length} > ${maxInputBytes} bytes).`);
  }

  const headerProbe = buf.subarray(0, Math.min(1024, buf.length)).toString('latin1');
  if (!headerProbe.includes('%PDF-')) {
    throw new Error('Invalid PDF file: missing %PDF- header signature.');
  }

  const latin1 = buf.toString('latin1');
  if (/\/Encrypt\b/.test(latin1)) {
    throw new Error('Encrypted/password-protected PDF detected. Export an unencrypted PDF, DOCX, or paste plain text locally.');
  }

  const hasEof = /%%EOF\b/.test(latin1.slice(Math.max(0, latin1.length - 2048)));
  const hasObjects = /\b\d+\s+\d+\s+obj\b/.test(latin1);
  if (!hasObjects && !hasEof) {
    throw new Error('Corrupted PDF file: no PDF object definitions or %%EOF marker found.');
  }

  const pageMatches = latin1.match(/\/Type\s*\/Page\b(?!s)/g) || [];
  const pages = Math.max(1, pageMatches.length);
  const imageMatches = latin1.match(/\/Subtype\s*\/Image\b/g) || [];
  const imageCount = imageMatches.length;

  const decodedStreams = [];
  const warnings = [];
  let totalInflatedBytes = 0;
  let streamCount = 0;
  let corruptStreamCount = 0;

  let cursor = 0;
  while (cursor < buf.length && streamCount < maxStreams) {
    const streamPos = latin1.indexOf('stream', cursor);
    if (streamPos < 0) break;
    // Verify token boundary before `stream`
    const prevChar = streamPos > 0 ? latin1[streamPos - 1] : '\n';
    if (/[A-Za-z0-9_/]/.test(prevChar)) {
      cursor = streamPos + 6;
      continue;
    }
    let dataStart = streamPos + 6;
    if (latin1[dataStart] === '\r' && latin1[dataStart + 1] === '\n') dataStart += 2;
    else if (latin1[dataStart] === '\n' || latin1[dataStart] === '\r') dataStart += 1;
    else {
      cursor = streamPos + 6;
      continue;
    }

    const endStreamPos = latin1.indexOf('endstream', dataStart);
    if (endStreamPos < 0) {
      corruptStreamCount++;
      warnings.push('Truncated PDF stream missing endstream marker.');
      break;
    }
    streamCount++;
    cursor = endStreamPos + 9;

    // Inspect preceding dictionary (up to 600 chars before `stream`)
    const dictSlice = latin1.slice(Math.max(0, streamPos - 600), streamPos);
    const dictStart = dictSlice.lastIndexOf('<<');
    const dict = dictStart >= 0 ? dictSlice.slice(dictStart) : dictSlice;

    // Skip embedded image binaries and object/xref streams (not page text content)
    if (/\/Subtype\s*\/Image\b/.test(dict) || /\/Type\s*\/XRef\b/.test(dict)) {
      continue;
    }

    let rawStream = buf.subarray(dataStart, endStreamPos);
    // Strip trailing single EOL before endstream
    if (rawStream.length >= 2 && rawStream[rawStream.length - 2] === 0x0d && rawStream[rawStream.length - 1] === 0x0a) {
      rawStream = rawStream.subarray(0, rawStream.length - 2);
    } else if (rawStream.length >= 1 && (rawStream[rawStream.length - 1] === 0x0a || rawStream[rawStream.length - 1] === 0x0d)) {
      rawStream = rawStream.subarray(0, rawStream.length - 1);
    }

    const filters = [];
    const filterBlock = dict.match(/\/Filter\s*(?:\[([^\]]+)\]|\/([A-Za-z0-9]+))/);
    if (filterBlock) {
      if (filterBlock[1]) {
        for (const fm of filterBlock[1].matchAll(/\/([A-Za-z0-9]+)/g)) filters.push(fm[1]);
      } else if (filterBlock[2]) {
        filters.push(filterBlock[2]);
      }
    }

    let decodedBuf = rawStream;
    let decodeFailed = false;
    for (const flt of filters) {
      try {
        if (flt === 'FlateDecode' || flt === 'Fl') {
          const remainingBudget = Math.max(0, maxTotalInflatedBytes - totalInflatedBytes);
          const cap = Math.min(maxInflatedStreamBytes, remainingBudget);
          if (cap <= 0) {
            throw new Error('PDF decompression budget exceeded (possible zip/flate bomb).');
          }
          try {
            decodedBuf = zlib.inflateSync(decodedBuf, { maxOutputLength: cap });
          } catch (e1) {
            if (/maxOutputLength|output length/i.test(String(e1?.message || ''))) throw e1;
            decodedBuf = zlib.inflateRawSync(decodedBuf, { maxOutputLength: cap });
          }
          totalInflatedBytes += decodedBuf.length;
        } else if (flt === 'ASCIIHexDecode' || flt === 'AHx') {
          decodedBuf = decodeAsciiHex(decodedBuf.toString('latin1'));
        } else if (flt === 'ASCII85Decode' || flt === 'A85') {
          decodedBuf = decodeAscii85(decodedBuf.toString('latin1'));
        } else if (flt === 'DCTDecode' || flt === 'JPXDecode' || flt === 'JBIG2Decode' || flt === 'CCITTFaxDecode') {
          // Image-only stream
          decodeFailed = true;
          break;
        } else {
          warnings.push(`Unsupported PDF stream filter: /${flt}`);
          decodeFailed = true;
          break;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/budget exceeded|maxOutputLength|output length/i.test(msg)) {
          throw new Error(`PDF decompression safety limit exceeded: ${msg}`);
        }
        corruptStreamCount++;
        decodeFailed = true;
        break;
      }
    }
    if (!decodeFailed && decodedBuf.length > 0) {
      decodedStreams.push(decodedBuf.toString('latin1'));
    }
  }

  // Pass 1: Collect all ToUnicode CMap tables
  const cmap = new Map();
  for (const s of decodedStreams) {
    if (s.includes('beginbfchar') || s.includes('beginbfrange')) {
      parseToUnicodeCMap(s, cmap);
    }
  }

  // Pass 2: Extract text from all content streams
  const extractedChunks = [];
  for (const s of decodedStreams) {
    if (s.includes('beginbfchar') || s.includes('beginbfrange')) continue;
    if (!/\bBT\b/.test(s) && !/\bT[jJ]\b/.test(s)) continue;
    const chunk = extractTextFromPdfContentStream(s, cmap);
    if (chunk.trim()) extractedChunks.push(chunk.trim());
  }

  const text = extractedChunks
    .join('\n')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const meaningfulChars = (text.match(/[A-Za-z0-9\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF\u00C0-\u024F]/g) || []).length;
  const wordCount = text ? text.split(/\s+/).filter(Boolean).length : 0;

  // If zero readable text AND streams failed decompression (corrupt file, not a valid scanned image PDF)
  if (meaningfulChars === 0 && corruptStreamCount > 0 && imageCount === 0) {
    throw new Error('Corrupted or unreadable PDF file: compressed stream(s) could not be decoded and no readable text was found.');
  }

  const charsPerPage = meaningfulChars / pages;
  const isScanned = (imageCount > 0 && (meaningfulChars < 40 || charsPerPage < 25))
    || (meaningfulChars < 20 && corruptStreamCount === 0 && (imageCount > 0 || pages >= 1));

  if (isScanned) {
    warnings.push('PDF appears to be scanned or image-only (little or no embedded text layer detected).');
  }
  if (!hasEof) {
    warnings.push('PDF is missing a trailing %%EOF marker; extraction may be incomplete.');
  }

  const guidance = isScanned
    ? 'This PDF appears to be scanned or image-only and has no reliable embedded text layer. Run local OCR (e.g., `ocrmypdf input.pdf output.pdf` or Tesseract), export a text-based PDF/DOCX from your word processor, or paste your CV text into context/cv.md.'
    : null;

  return {
    ok: !isScanned && meaningfulChars > 0,
    format: 'pdf',
    text,
    pages,
    stream_count: streamCount,
    image_count: imageCount,
    has_tounicode_cmap: cmap.size > 0,
    char_count: meaningfulChars,
    word_count: wordCount,
    is_scanned: isScanned,
    needs_ocr: isScanned,
    extraction_quality: isScanned ? 'scanned_or_image_only' : (meaningfulChars >= 120 ? 'text_layer' : 'sparse_text'),
    warnings,
    guidance,
  };
}

// ---------------- Unified Local-First CV Document Extractor ----------------

function extractHtmlTextSafe(html) {
  const withoutBlocks = stripHtmlBlocks(String(html || ''), ['style', 'script']);
  const withNewlines = withoutBlocks.replace(/<\/?(?:p|div|li|tr|h[1-6]|br|section|header|main|article)\b[^>]*>/gi, '\n');
  return decodeXmlHtmlEntities(stripMarkupTags(withNewlines, ' '))
    .split(/\r?\n/)
    .map(l => l.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

export function extractCvDocument(filePath, {
  root = null,
  home = os.homedir(),
  limits = {},
} = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('CV file path must be a non-empty string.');
  }
  const resolved = path.resolve(filePath.trim());
  const boundary = root ? path.resolve(root) : path.dirname(resolved);
  if (root && !isWithinDir(resolved, boundary)) {
    throw new Error(`Refusing CV source outside workspace boundary: ${filePath}`);
  }
  refuseSymlink(resolved, boundary, home);
  if (!fs.existsSync(resolved)) {
    throw new Error(`CV file not found: ${resolved}`);
  }
  const st = fs.lstatSync(resolved);
  if (!st.isFile()) {
    throw new Error(`CV path is not a regular file: ${resolved}`);
  }

  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.docx') {
    const rawBuf = readFileBoundedSync(resolved, limits.maxDocxBytes || DOCX_LIMITS.MAX_INPUT_BYTES, '.docx file');
    const text = extractDocxText(rawBuf, limits.docxLimits || {});
    const meaningfulChars = (text.match(/[A-Za-z0-9\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF\u00C0-\u024F]/g) || []).length;
    if (meaningfulChars === 0) {
      throw new Error(`DOCX file contains no readable text: ${resolved}`);
    }
    return {
      ok: true,
      format: 'docx',
      source_path: resolved,
      text,
      is_scanned: false,
      needs_ocr: false,
      extraction_quality: 'text_layer',
      warnings: [],
      guidance: null,
    };
  }

  // Sniff magic bytes even when extension is missing or mismatched
  const sniffBuf = readFileBoundedSync(resolved, limits.maxInputBytes || PDF_LIMITS.MAX_INPUT_BYTES, 'CV file');
  const isPdfMagic = sniffBuf.subarray(0, Math.min(1024, sniffBuf.length)).toString('latin1').includes('%PDF-');
  if (ext === '.pdf' || isPdfMagic) {
    const pdf = extractPdfText(sniffBuf, limits.pdfLimits || {});
    return {
      ...pdf,
      source_path: resolved,
    };
  }

  if (ext === '.doc' && sniffBuf.length >= 4 && sniffBuf[0] === 0xd0 && sniffBuf[1] === 0xcf && sniffBuf[2] === 0x11 && sniffBuf[3] === 0xe0) {
    throw new Error('Legacy binary .doc (OLE2) detected. Save as .docx, .pdf, .txt, or .md for local extraction.');
  }

  if (sniffBuf.includes(0)) {
    throw new Error(`Unsupported binary CV file "${path.basename(resolved)}". Supported local formats: ${SUPPORTED_CV_FORMATS.join(', ')}.`);
  }

  const rawText = sniffBuf.toString('utf8');
  if (ext === '.html' || ext === '.htm' || (ext === '.doc' && /<html|<body|<p|<div/i.test(rawText))) {
    const text = extractHtmlTextSafe(rawText);
    if (!text.trim()) throw new Error(`HTML CV file is empty: ${resolved}`);
    return {
      ok: true,
      format: ext === '.doc' ? 'word-html-doc' : 'html',
      source_path: resolved,
      text,
      is_scanned: false,
      needs_ocr: false,
      extraction_quality: 'text_layer',
      warnings: [],
      guidance: null,
    };
  }

  if (ext && ext !== '.md' && ext !== '.markdown' && ext !== '.txt' && ext !== '.doc') {
    throw new Error(`Unsupported CV file extension "${ext}". Supported formats: .pdf, .docx, .md, .txt, .html, Word-HTML .doc.`);
  }
  if (!rawText.trim()) {
    throw new Error(`CV file is empty: ${resolved}`);
  }
  return {
    ok: true,
    format: ext.replace(/^\./, '') || 'txt',
    source_path: resolved,
    text: rawText,
    is_scanned: false,
    needs_ocr: false,
    extraction_quality: 'text_layer',
    warnings: [],
    guidance: null,
  };
}

// ---------------- Date Normalization & Work-History Consistency ----------------

const MONTH_MAP = Object.freeze({
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
});

export function normalizeResumeDate(raw, { defaultMonth = '01' } = {}) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (/^(?:present|current|now|ongoing|today|حتى\s+الآن|حالي[اً]?)$/i.test(s)) {
    return { present: true, iso: null };
  }
  // YYYY-MM
  const ym = s.match(/^(\d{4})[-/.](0?[1-9]|1[0-2])$/);
  if (ym) return { present: false, iso: `${ym[1]}-${ym[2].padStart(2, '0')}`, precision: 'month' };
  // MM/YYYY or MM-YYYY
  const my = s.match(/^(0?[1-9]|1[0-2])[-/.](\d{4})$/);
  if (my) return { present: false, iso: `${my[2]}-${my[1].padStart(2, '0')}`, precision: 'month' };
  // Month YYYY (e.g., Jan 2022, September 2020)
  const monY = s.match(/^([A-Za-z]+)\.?\s+(\d{4})$/);
  if (monY && MONTH_MAP[monY[1].toLowerCase()]) {
    return { present: false, iso: `${monY[2]}-${MONTH_MAP[monY[1].toLowerCase()]}`, precision: 'month' };
  }
  // YYYY only
  const yOnly = s.match(/^((?:19|20)\d{2})$/);
  if (yOnly) {
    return { present: false, iso: `${yOnly[1]}-${defaultMonth}`, yearOnly: yOnly[1], precision: 'year' };
  }
  return null;
}

function ymToMonths(ym) {
  const m = String(ym || '').match(/^(\d{4})-(0[1-9]|1[0-2])$/);
  if (!m) return null;
  return Number(m[1]) * 12 + (Number(m[2]) - 1);
}

export function checkWorkHistoryConsistency(workHistory = [], { nowIso = new Date().toISOString() } = {}) {
  const errors = [];
  const warnings = [];
  if (!Array.isArray(workHistory)) {
    return { ok: false, errors: ['work_history must be an array.'], warnings: [], total_experience_years: 0, overlapping_pairs: [] };
  }

  const nowDate = new Date(Date.parse(nowIso) || Date.now());
  const currentYm = `${nowDate.getUTCFullYear()}-${String(nowDate.getUTCMonth() + 1).padStart(2, '0')}`;
  const currentMonths = ymToMonths(currentYm);
  const intervals = [];

  for (let i = 0; i < workHistory.length; i++) {
    const role = workHistory[i];
    if (!isObj(role)) {
      errors.push(`work_history[${i}] must be an object.`);
      continue;
    }
    const label = `${role.title || '(untitled)'} @ ${role.employer || '(unknown)'}`;
    const startM = ymToMonths(role.start_date);
    const endM = role.end_date === null ? null : ymToMonths(role.end_date);

    if (startM === null) {
      errors.push(`work_history[${i}] (${label}): invalid start_date "${role.start_date}".`);
      continue;
    }
    if (startM > currentMonths + 2) {
      errors.push(`work_history[${i}] (${label}): start_date "${role.start_date}" is in the future (now: ${currentYm}).`);
    }
    if (role.current === true && role.end_date !== null) {
      errors.push(`work_history[${i}] (${label}): current=true requires end_date=null (got "${role.end_date}").`);
    }
    if (role.current === false && role.end_date === null) {
      errors.push(`work_history[${i}] (${label}): current=false requires a non-null end_date.`);
    }
    if (role.end_date !== null && endM === null) {
      errors.push(`work_history[${i}] (${label}): invalid end_date "${role.end_date}".`);
      continue;
    }
    const effectiveEndM = role.current === true ? currentMonths : (endM ?? currentMonths);
    if (endM !== null && startM > endM) {
      errors.push(`work_history[${i}] (${label}): start_date "${role.start_date}" is after end_date "${role.end_date}".`);
      continue;
    }
    const durMonths = Math.max(0, effectiveEndM - startM + 1);
    if (durMonths > 50 * 12) {
      warnings.push(`work_history[${i}] (${label}): duration exceeds 50 years (${Math.round(durMonths / 12)} yrs); verify dates.`);
    }
    intervals.push({ index: i, label, start: startM, end: effectiveEndM, current: Boolean(role.current) });
  }

  // Detect overlapping roles & compute non-overlapping merged experience duration
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const overlappingPairs = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      if (sorted[j].start <= sorted[i].end) {
        const overlapMonths = Math.min(sorted[i].end, sorted[j].end) - sorted[j].start + 1;
        if (overlapMonths >= 2) {
          overlappingPairs.push({
            a: sorted[i].label,
            b: sorted[j].label,
            overlap_months: overlapMonths,
          });
          warnings.push(`Overlapping work dates (${overlapMonths} mo): "${sorted[i].label}" and "${sorted[j].label}". Non-overlapping duration used for experience total.`);
        }
      }
    }
  }

  // Merge intervals so overlapping jobs are never double-counted
  const merged = [];
  for (const iv of sorted) {
    if (merged.length === 0 || iv.start > merged[merged.length - 1].end + 1) {
      merged.push({ start: iv.start, end: iv.end });
    } else {
      merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, iv.end);
    }
  }
  const totalMonths = merged.reduce((acc, iv) => acc + Math.max(0, iv.end - iv.start + 1), 0);
  const totalYears = Math.round((totalMonths / 12) * 10) / 10;

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    total_experience_months: totalMonths,
    total_experience_years: totalYears,
    overlapping_pairs: overlappingPairs,
  };
}

// ---------------- Strict Schema Validator (`schemas/resume-data.schema.json`) ----------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_CC_RE = /^\+[1-9]\d{0,3}$/;
const PHONE_NAT_RE = /^[0-9][0-9 ()-]*$/;
const LINKEDIN_URL_RE = /^$|^https:\/\/([a-z0-9-]+\.)?linkedin\.com\//i;
const GITHUB_URL_RE = /^$|^https:\/\/github\.com\//i;
const HTTPS_OR_EMPTY_RE = /^$|^https:\/\//i;
const HTTPS_STRICT_RE = /^https:\/\//i;
const YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const EDU_DATE_RE = /^\d{4}(-(0[1-9]|1[0-2]))?$/;

const REQUIRED_RESUME_KEYS = Object.freeze([
  'owner_verified', 'first_name', 'last_name', 'email',
  'phone_country_code', 'phone_national', 'city_autocomplete',
  'linkedin_url', 'github_url', 'portfolio_url',
  'work_history', 'education', 'skills_with_years',
]);

function isIsoDateTimeString(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(val) && !Number.isNaN(Date.parse(val));
}

export function validateResumeData(data, { nowIso = new Date().toISOString() } = {}) {
  const errors = [];
  const warnings = [];
  if (!isObj(data)) {
    return { valid: false, errors: ['resume-data must be a JSON object.'], warnings: [], consistency: null };
  }

  for (const key of REQUIRED_RESUME_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) {
      errors.push(`Missing required field "${key}".`);
    }
  }

  if (typeof data.owner_verified !== 'boolean') {
    errors.push('Field "owner_verified" must be a boolean.');
  }
  if (data.verified_at !== undefined && data.verified_at !== null && !isIsoDateTimeString(data.verified_at)) {
    errors.push('Field "verified_at" must be an ISO date-time string or null.');
  }
  if (typeof data.first_name !== 'string' || data.first_name.trim().length < 1) {
    errors.push('Field "first_name" must be a non-empty string.');
  }
  if (typeof data.last_name !== 'string' || data.last_name.trim().length < 1) {
    errors.push('Field "last_name" must be a non-empty string.');
  }
  if (typeof data.email !== 'string' || !EMAIL_RE.test(data.email)) {
    errors.push('Field "email" must be a valid email address.');
  }
  if (typeof data.phone_country_code !== 'string' || !PHONE_CC_RE.test(data.phone_country_code)) {
    errors.push('Field "phone_country_code" must match ^\\+[1-9]\\d{0,3}$ (e.g., "+20", "+1").');
  }
  if (typeof data.phone_national !== 'string' || !PHONE_NAT_RE.test(data.phone_national)) {
    errors.push('Field "phone_national" must match ^[0-9][0-9 ()-]*$.');
  }
  if (typeof data.city_autocomplete !== 'string' || data.city_autocomplete.trim().length < 1 || data.city_autocomplete.length > 80) {
    errors.push('Field "city_autocomplete" must be a string of 1..80 characters.');
  }
  if (typeof data.linkedin_url !== 'string' || !LINKEDIN_URL_RE.test(data.linkedin_url)) {
    errors.push('Field "linkedin_url" must be empty or an https://linkedin.com/ URL.');
  }
  if (typeof data.github_url !== 'string' || !GITHUB_URL_RE.test(data.github_url)) {
    errors.push('Field "github_url" must be empty or an https://github.com/ URL.');
  }
  if (typeof data.portfolio_url !== 'string' || !HTTPS_OR_EMPTY_RE.test(data.portfolio_url)) {
    errors.push('Field "portfolio_url" must be empty or an https:// URL.');
  }

  // work_history
  let consistency = null;
  if (!Array.isArray(data.work_history)) {
    errors.push('Field "work_history" must be an array.');
  } else {
    for (let i = 0; i < data.work_history.length; i++) {
      const w = data.work_history[i];
      if (!isObj(w)) {
        errors.push(`work_history[${i}] must be an object.`);
        continue;
      }
      if (typeof w.employer !== 'string' || !w.employer.trim()) errors.push(`work_history[${i}].employer must be a non-empty string.`);
      if (typeof w.title !== 'string' || !w.title.trim()) errors.push(`work_history[${i}].title must be a non-empty string.`);
      if (typeof w.start_date !== 'string' || !YM_RE.test(w.start_date)) errors.push(`work_history[${i}].start_date must match YYYY-MM.`);
      if (w.end_date !== null && (typeof w.end_date !== 'string' || !YM_RE.test(w.end_date))) errors.push(`work_history[${i}].end_date must be YYYY-MM or null.`);
      if (typeof w.current !== 'boolean') errors.push(`work_history[${i}].current must be a boolean.`);
      if (!Array.isArray(w.bullets) || w.bullets.some(b => typeof b !== 'string' || !b.trim())) {
        errors.push(`work_history[${i}].bullets must be an array of non-empty strings.`);
      }
      for (const optArr of ['responsibilities', 'achievements', 'measurable_impact']) {
        if (w[optArr] !== undefined && (!Array.isArray(w[optArr]) || w[optArr].some(x => typeof x !== 'string' || !x.trim()))) {
          errors.push(`work_history[${i}].${optArr} must be an array of non-empty strings.`);
        }
      }
    }
    consistency = checkWorkHistoryConsistency(data.work_history, { nowIso });
    for (const ce of consistency.errors) errors.push(ce);
    for (const cw of consistency.warnings) warnings.push(cw);
  }

  // education
  if (!Array.isArray(data.education)) {
    errors.push('Field "education" must be an array.');
  } else {
    for (let i = 0; i < data.education.length; i++) {
      const ed = data.education[i];
      if (!isObj(ed)) {
        errors.push(`education[${i}] must be an object.`);
        continue;
      }
      if (typeof ed.institution !== 'string' || !ed.institution.trim()) errors.push(`education[${i}].institution must be a non-empty string.`);
      if (typeof ed.degree !== 'string') errors.push(`education[${i}].degree must be a string.`);
      if (ed.start_date !== undefined && ed.start_date !== null && (typeof ed.start_date !== 'string' || !EDU_DATE_RE.test(ed.start_date))) {
        errors.push(`education[${i}].start_date must match YYYY or YYYY-MM or null.`);
      }
      if (ed.end_date !== undefined && ed.end_date !== null && (typeof ed.end_date !== 'string' || !EDU_DATE_RE.test(ed.end_date))) {
        errors.push(`education[${i}].end_date must match YYYY or YYYY-MM or null.`);
      }
      if (typeof ed.start_date === 'string' && typeof ed.end_date === 'string' && EDU_DATE_RE.test(ed.start_date) && EDU_DATE_RE.test(ed.end_date)) {
        const sY = Number(ed.start_date.slice(0, 4));
        const eY = Number(ed.end_date.slice(0, 4));
        if (sY > eY) errors.push(`education[${i}]: start_date "${ed.start_date}" is after end_date "${ed.end_date}".`);
      }
    }
  }

  // skills_with_years & skills_order
  if (!isObj(data.skills_with_years)) {
    errors.push('Field "skills_with_years" must be an object mapping skill name to number (0..60).');
  } else {
    for (const [k, v] of Object.entries(data.skills_with_years)) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 60) {
        errors.push(`skills_with_years["${k}"] must be a finite number between 0 and 60.`);
      }
    }
    if (data.skills_order !== undefined) {
      if (!Array.isArray(data.skills_order)) {
        errors.push('Field "skills_order" must be an array of strings.');
      } else {
        for (const s of data.skills_order) {
          if (typeof s !== 'string' || !Object.prototype.hasOwnProperty.call(data.skills_with_years, s)) {
            errors.push(`skills_order item "${s}" must exist in skills_with_years.`);
          }
        }
      }
    }
  }

  // projects
  if (data.projects !== undefined) {
    if (!Array.isArray(data.projects)) {
      errors.push('Field "projects" must be an array.');
    } else {
      for (let i = 0; i < data.projects.length; i++) {
        const p = data.projects[i];
        if (!isObj(p) || typeof p.name !== 'string' || !p.name.trim() || !Array.isArray(p.bullets)) {
          errors.push(`projects[${i}] requires non-empty name and bullets array.`);
        } else if (p.url !== undefined && (typeof p.url !== 'string' || !HTTPS_STRICT_RE.test(p.url))) {
          errors.push(`projects[${i}].url must be an https:// URL.`);
        }
      }
    }
  }

  // fact_provenance
  if (data.fact_provenance !== undefined) {
    if (!isObj(data.fact_provenance)) {
      errors.push('Field "fact_provenance" must be an object.');
    } else {
      const fp = data.fact_provenance;
      if (fp.verified_facts !== undefined) {
        if (!Array.isArray(fp.verified_facts)) errors.push('fact_provenance.verified_facts must be an array.');
        else {
          fp.verified_facts.forEach((it, idx) => {
            if (!isObj(it) || typeof it.claim !== 'string' || !it.claim.trim() || typeof it.source !== 'string' || !it.source.trim()) {
              errors.push(`fact_provenance.verified_facts[${idx}] requires non-empty claim and source.`);
            }
          });
        }
      }
      if (fp.user_confirmed_facts !== undefined) {
        if (!Array.isArray(fp.user_confirmed_facts)) errors.push('fact_provenance.user_confirmed_facts must be an array.');
        else {
          fp.user_confirmed_facts.forEach((it, idx) => {
            if (!isObj(it) || typeof it.claim !== 'string' || !it.claim.trim() || !isIsoDateTimeString(it.confirmed_at)) {
              errors.push(`fact_provenance.user_confirmed_facts[${idx}] requires non-empty claim and ISO confirmed_at.`);
            }
          });
        }
      }
      if (fp.inferred_info !== undefined) {
        if (!Array.isArray(fp.inferred_info)) errors.push('fact_provenance.inferred_info must be an array.');
        else {
          fp.inferred_info.forEach((it, idx) => {
            if (!isObj(it) || typeof it.claim !== 'string' || !it.claim.trim() || typeof it.basis !== 'string' || !it.basis.trim() || it.requires_confirmation !== true) {
              errors.push(`fact_provenance.inferred_info[${idx}] requires non-empty claim, basis, and requires_confirmation: true.`);
            }
          });
        }
      }
      if (fp.missing_info !== undefined && (!Array.isArray(fp.missing_info) || fp.missing_info.some(x => typeof x !== 'string' || !x.trim()))) {
        errors.push('fact_provenance.missing_info must be an array of non-empty strings.');
      }
      if (fp.proposed_improvements !== undefined) {
        if (!Array.isArray(fp.proposed_improvements)) errors.push('fact_provenance.proposed_improvements must be an array.');
        else {
          fp.proposed_improvements.forEach((it, idx) => {
            if (!isObj(it) || typeof it.field !== 'string' || !it.field.trim() || typeof it.proposal !== 'string' || !it.proposal.trim() || typeof it.reason !== 'string' || !it.reason.trim()) {
              errors.push(`fact_provenance.proposed_improvements[${idx}] requires non-empty field, proposal, and reason.`);
            }
          });
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    consistency,
  };
}

// ---------------- Evidence-Based Structured Resume Extraction ----------------

const SECTION_HEADINGS = Object.freeze({
  experience: /^(?:#+\s*)?(?:work\s+experience|professional\s+experience|experience|employment(?:\s+history)?|career\s+history|الخبرات\s+العملية)\s*:?$/i,
  education: /^(?:#+\s*)?(?:education|academic\s+background|qualifications|التعليم|المؤهل\s+العلمي)\s*:?$/i,
  skills: /^(?:#+\s*)?(?:skills|technical\s+skills|core\s+skills|technologies|tech\s+stack|المهارات(?:\s+التقنية)?)\s*:?$/i,
  projects: /^(?:#+\s*)?(?:projects|selected\s+projects|key\s+projects|المشاريع)\s*:?$/i,
  certifications: /^(?:#+\s*)?(?:certifications|certificates|licenses|الشهادات)\s*:?$/i,
  languages: /^(?:#+\s*)?(?:languages|اللغات)\s*:?$/i,
  summary: /^(?:#+\s*)?(?:summary|professional\s+summary|profile|about(?:\s+me)?|objective|نبذة)\s*:?$/i,
});

const DATE_RANGE_RE = /((?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{4}|\d{4}[-/.](?:0?[1-9]|1[0-2])|(?:0?[1-9]|1[0-2])[-/.]\d{4}|(?:19|20)\d{2})\s*(?:–|—|-|\bto\b)\s*((?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{4}|\d{4}[-/.](?:0?[1-9]|1[0-2])|(?:0?[1-9]|1[0-2])[-/.]\d{4}|(?:19|20)\d{2}|Present|Current|Now|Ongoing|حتى\s+الآن)/i;

const DEGREE_RE = /\b(?:B\.?Sc\.?|B\.?S\.?|B\.?A\.?|B\.?Eng\.?|M\.?Sc\.?|M\.?S\.?|M\.?A\.?|M\.?B\.?A\.?|Ph\.?D\.?|Bachelor(?:'s)?|Master(?:'s)?|Doctorate|Associate|Diploma|بكالوريوس|ماجستير|دكتوراه)\b/i;

const MEASURABLE_IMPACT_RE = /\b\d+(?:\.\d+)?%|\$\d[\d,.]*[KMBkmb]?|\b\d+(?:\.\d+)?x\b|\b\d[\d,]*\+?\s*(?:users|requests|customers|clients|ms|seconds|minutes|hours|days|deployments|tests|endpoints|services|engineers)\b/i;

const KNOWN_SENIORITY_RE = /\b(principal|staff|lead|architect|head\s+of|vp|director|cto|senior|sr\.?|mid[- ]?level|junior|jr\.?|intern|entry[- ]?level)\b/i;

function classifySectionHeading(line) {
  const clean = String(line || '').replace(/[*_`]/g, '').trim();
  if (!clean || clean.length > 60) return null;
  for (const [sec, re] of Object.entries(SECTION_HEADINGS)) {
    if (re.test(clean)) return sec;
  }
  return null;
}

function cleanBulletText(line) {
  return String(line || '').replace(/^\s*[-*•▪◦‣–]\s+/, '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
}

function parseNameFromHeader(headerLines) {
  for (const raw of headerLines.slice(0, 6)) {
    const clean = raw.replace(/^#+\s*/, '').replace(/[*_`]/g, '').trim();
    if (!clean || clean.length < 3 || clean.length > 60) continue;
    if (/@|https?:\/\/|\+\d|\b(?:resume|curriculum\s+vitae|cv|candidate\s+profile|summary|experience|skills|headline|email|phone|github|linkedin)\b/i.test(clean)) {
      continue;
    }
    if (/\b(?:engineer|developer|architect|designer|manager|analyst|scientist|specialist|consultant|director|lead|full[- ]?stack|backend|frontend)\b/i.test(clean)) {
      continue;
    }
    const tokens = clean.split(/\s+/).filter(t => /^[A-Za-z\u00C0-\u024F\u0600-\u06FF'-]{2,}$/.test(t));
    if (tokens.length >= 2 && tokens.length <= 4) {
      return {
        full_name: tokens.join(' '),
        first_name: tokens[0],
        last_name: tokens.slice(1).join(' '),
      };
    }
  }
  return null;
}

function parseWorkHistorySection(sectionLines) {
  const roles = [];
  let currentRole = null;

  const pushCurrent = () => {
    if (!currentRole) return;
    if (currentRole.employer && currentRole.title && currentRole.start_date) {
      if (currentRole.bullets.length === 0) {
        currentRole.bullets.push(`${currentRole.title} at ${currentRole.employer}`);
      }
      roles.push(currentRole);
    }
    currentRole = null;
  };

  for (const raw of sectionLines) {
    const line = raw.replace(/[*_`]/g, '').trim();
    if (!line) continue;

    const isBullet = /^\s*[-*•▪◦‣]\s+/.test(raw);
    const dateMatch = !isBullet ? line.match(DATE_RANGE_RE) : null;

    if (dateMatch) {
      pushCurrent();
      const startParsed = normalizeResumeDate(dateMatch[1], { defaultMonth: '01' });
      const endParsed = normalizeResumeDate(dateMatch[2], { defaultMonth: '12' });
      const beforeDate = line.slice(0, dateMatch.index).replace(/[|()[\],–—-]+\s*$/, '').trim();
      const afterDate = line.slice(dateMatch.index + dateMatch[0].length).replace(/^\s*[|()[\],–—-]+/, '').trim();
      const headerText = beforeDate || afterDate;

      let title = '';
      let employer = '';
      let location = '';

      // Common patterns: "Title — Employer | Location", "Title at Employer", "Title | Employer | Location", "Employer - Title"
      const atMatch = headerText.match(/^(.+?)\s+(?:@|\bat\b)\s+(.+)$/i);
      if (atMatch) {
        title = atMatch[1].replace(/^#+\s*/, '').trim();
        const rhsParts = atMatch[2].split(/\s*[|,]\s*/);
        employer = rhsParts[0].trim();
        if (rhsParts.length > 1) location = rhsParts.slice(1).join(', ').trim();
      } else {
        const parts = headerText.replace(/^#+\s*/, '').split(/\s*(?:\||—|–|\s-\s)\s*/).map(s => s.trim()).filter(Boolean);
        if (parts.length >= 2) {
          title = parts[0];
          employer = parts[1];
          if (parts.length >= 3) location = parts.slice(2).join(', ');
        } else if (parts.length === 1) {
          title = parts[0];
          employer = afterDate && beforeDate ? afterDate : '';
        }
      }

      currentRole = {
        employer: employer || '',
        title: title || '',
        ...(location ? { location } : {}),
        start_date: startParsed?.iso || '',
        end_date: endParsed?.present ? null : (endParsed?.iso || null),
        current: Boolean(endParsed?.present),
        bullets: [],
        achievements: [],
        measurable_impact: [],
        _date_precision: startParsed?.precision || 'month',
      };
      continue;
    }

    // Sub-header line right after a title+date line missing employer (e.g. Employer | Location on line 2)
    if (currentRole && !currentRole.employer && !isBullet && currentRole.bullets.length === 0) {
      const subParts = line.replace(/^#+\s*/, '').split(/\s*(?:\||—|–|\s-\s)\s*/).map(s => s.trim()).filter(Boolean);
      if (subParts.length >= 1) {
        currentRole.employer = subParts[0];
        if (subParts.length >= 2 && !currentRole.location) currentRole.location = subParts.slice(1).join(', ');
        continue;
      }
    }

    // Support 2-line header: Line 1 = "Title | Employer", Line 2 = "Jan 2022 - Present"
    if (!isBullet && !currentRole && line.length <= 120) {
      const nextIdx = sectionLines.indexOf(raw) + 1;
      const nextLine = nextIdx < sectionLines.length ? sectionLines[nextIdx].replace(/[*_`]/g, '').trim() : '';
      const dm = nextLine ? nextLine.match(DATE_RANGE_RE) : null;
      const nonDateRemainder = dm
        ? `${nextLine.slice(0, dm.index)}${nextLine.slice(dm.index + dm[0].length)}`.replace(/[|()[\],–—-\s]/g, '')
        : '';
      if (dm && nonDateRemainder.length < 18) {
        // Combine into a synthetic role header handled on next iteration
        const parts = line.replace(/^#+\s*/, '').split(/\s*(?:\||—|–|\s-\s|\s+at\s+|@)\s*/i).map(s => s.trim()).filter(Boolean);
        const sp = normalizeResumeDate(dm[1], { defaultMonth: '01' });
        const ep = normalizeResumeDate(dm[2], { defaultMonth: '12' });
        currentRole = {
          title: parts[0] || line,
          employer: parts[1] || '',
          ...(parts[2] ? { location: parts.slice(2).join(', ') } : {}),
          start_date: sp?.iso || '',
          end_date: ep?.present ? null : (ep?.iso || null),
          current: Boolean(ep?.present),
          bullets: [],
          achievements: [],
          measurable_impact: [],
          _skip_next_date_line: nextLine,
        };
        continue;
      }
    }

    if (currentRole) {
      if (currentRole._skip_next_date_line && line === currentRole._skip_next_date_line) {
        delete currentRole._skip_next_date_line;
        continue;
      }
      const bullet = cleanBulletText(raw);
      if (bullet.length >= 8) {
        currentRole.bullets.push(bullet);
        if (MEASURABLE_IMPACT_RE.test(bullet)) {
          currentRole.measurable_impact.push(bullet);
          currentRole.achievements.push(bullet);
        }
      }
    }
  }
  pushCurrent();

  return roles.map((r) => {
    const clean = {
      employer: r.employer,
      title: r.title,
      ...(r.location ? { location: r.location } : {}),
      start_date: r.start_date,
      end_date: r.end_date,
      current: r.current,
      bullets: r.bullets,
      ...(r.achievements.length ? { achievements: r.achievements } : {}),
      ...(r.measurable_impact.length ? { measurable_impact: r.measurable_impact } : {}),
    };
    return clean;
  });
}

function parseEducationSection(sectionLines) {
  const items = [];
  for (const raw of sectionLines) {
    const line = raw.replace(/^#+\s*/, '').replace(/^\s*[-*•▪◦‣]\s+/, '').replace(/[*_`]/g, '').trim();
    if (!line || line.length < 4) continue;
    const dm = line.match(DATE_RANGE_RE);
    let startDate = null;
    let endDate = null;
    let rest = line;
    if (dm) {
      const sp = normalizeResumeDate(dm[1]);
      const ep = normalizeResumeDate(dm[2]);
      startDate = sp?.yearOnly || sp?.iso || null;
      endDate = ep?.present ? null : (ep?.yearOnly || ep?.iso || null);
      rest = line.replace(dm[0], '').replace(/[|()[\],–—-]+\s*$/, '').trim();
    } else {
      const singleYear = line.match(/\b((?:19|20)\d{2})\b/);
      if (singleYear) {
        endDate = singleYear[1];
        rest = line.replace(singleYear[0], '').replace(/[|()[\],–—-]+\s*$/, '').trim();
      }
    }

    const parts = rest.split(/\s*(?:\||—|–|\s-\s|,\s*(?=[A-Z]))\s*/).map(s => s.trim()).filter(Boolean);
    let degree = '';
    let fieldOfStudy = '';
    let institution = '';
    let grade = '';

    for (const p of parts) {
      if (/\b(?:gpa|cgpa|grade|honors|distinction)\b/i.test(p)) {
        grade = p;
      } else if (!degree && DEGREE_RE.test(p)) {
        const inMatch = p.match(/^(.+?)\s+\bin\b\s+(.+)$/i);
        if (inMatch) {
          degree = inMatch[1].trim();
          fieldOfStudy = inMatch[2].trim();
        } else {
          degree = p;
        }
      } else if (!institution) {
        institution = p;
      } else if (!fieldOfStudy) {
        fieldOfStudy = p;
      }
    }

    if (!institution && parts.length === 1 && !degree) {
      institution = parts[0];
    }
    if (institution) {
      items.push({
        institution,
        degree: degree || '',
        ...(fieldOfStudy ? { field_of_study: fieldOfStudy } : {}),
        ...(startDate ? { start_date: startDate } : {}),
        ...(endDate ? { end_date: endDate } : {}),
        ...(grade ? { grade } : {}),
      });
    }
  }
  return items;
}

function parseSkillsAndYears(rawText, skillsLines, workHistory, nowIso) {
  const explicitSkills = new Map(); // normalizedLower -> { canonical, years, verifiedYears }
  const addSkill = (rawName, explicitYears = null) => {
    const clean = String(rawName || '')
      .replace(/[*_`()[\]]/g, '')
      .replace(/^\s*[-*•]\s*/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || clean.length < 2 || clean.length > 36) return;
    if (/^(?:and|or|with|years?|months?|skills?|technologies|languages|frameworks|tools|core|other)$/i.test(clean)) return;
    const key = clean.toLowerCase();
    const prev = explicitSkills.get(key);
    if (!prev) {
      explicitSkills.set(key, {
        canonical: clean,
        years: explicitYears,
        verifiedYears: explicitYears !== null,
      });
    } else if (explicitYears !== null && (!prev.verifiedYears || explicitYears > (prev.years ?? 0))) {
      prev.years = explicitYears;
      prev.verifiedYears = true;
    }
  };

  // 1. Explicit "X years of <Skill>" or "<Skill> (X yrs)" mentions in full CV text
  const skillWithYearRe = /\b([A-Za-z][A-Za-z0-9.+#/-]{1,24})\s*\(\s*(\d+(?:\.\d+)?)\+?\s*(?:years?|yrs?)\s*\)/gi;
  let sm;
  while ((sm = skillWithYearRe.exec(rawText)) !== null) {
    const yrs = Math.min(60, Math.max(0, Number(sm[2])));
    if (Number.isFinite(yrs)) addSkill(sm[1], yrs);
  }
  const yearsOfSkillRe = /\b(\d+(?:\.\d+)?)\+?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:experience\s+(?:with|in)\s+)?([A-Za-z][A-Za-z0-9.+#/-]{1,24})\b/gi;
  while ((sm = yearsOfSkillRe.exec(rawText)) !== null) {
    const yrs = Math.min(60, Math.max(0, Number(sm[1])));
    if (Number.isFinite(yrs)) addSkill(sm[2], yrs);
  }

  // 2. Parse Skills section lines and inline "Skills: ..." lines
  const candidateSkillLines = [
    ...skillsLines,
    ...rawText.split(/\r?\n/).filter(l => /^\s*(?:[-*•]\s*)?(?:technical\s+)?(?:skills|technologies|tech\s+stack|stack|frameworks|tools|languages)\s*:/i.test(l)),
  ];
  for (const line of candidateSkillLines) {
    const stripped = line.replace(/^\s*(?:[-*•]\s*)?[A-Za-z &/]+:\s*/, '');
    for (const tok of stripped.split(/[,•·|;]/)) {
      const m = tok.trim().match(/^(.+?)\s*\(\s*(\d+(?:\.\d+)?)\+?\s*(?:years?|yrs?)\s*\)$/i);
      if (m) {
        addSkill(m[1], Math.min(60, Math.max(0, Number(m[2]))));
      } else {
        addSkill(tok, null);
      }
    }
  }

  // 3. Estimate conservative years ONLY from dated work_history entries mentioning each skill (tagged as inferred!)
  const nowDate = new Date(Date.parse(nowIso) || Date.now());
  const nowM = nowDate.getUTCFullYear() * 12 + nowDate.getUTCMonth();
  const inferredSkillYears = [];
  const skillsWithYears = {};
  const skillsOrder = [];

  for (const entry of explicitSkills.values()) {
    if (skillsOrder.length >= 25) break;
    if (entry.verifiedYears && entry.years !== null) {
      skillsWithYears[entry.canonical] = Math.round(entry.years * 10) / 10;
      skillsOrder.push(entry.canonical);
      continue;
    }
    // Check dated work history mentions
    const esc = entry.canonical.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const skillRe = new RegExp(`(?:^|[^A-Za-z0-9])${esc}(?:$|[^A-Za-z0-9])`, 'i');
    const intervals = [];
    for (const role of workHistory) {
      const blob = `${role.title} ${role.bullets.join(' ')}`;
      if (!skillRe.test(blob)) continue;
      const s = ymToMonths(role.start_date);
      const e = role.current ? nowM : ymToMonths(role.end_date);
      if (s !== null && e !== null && e >= s) intervals.push({ start: s, end: e });
    }
    intervals.sort((a, b) => a.start - b.start);
    const merged = [];
    for (const iv of intervals) {
      if (!merged.length || iv.start > merged[merged.length - 1].end + 1) merged.push({ ...iv });
      else merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, iv.end);
    }
    const months = merged.reduce((acc, iv) => acc + (iv.end - iv.start + 1), 0);
    const estYears = months > 0 ? Math.round((months / 12) * 10) / 10 : 0;
    skillsWithYears[entry.canonical] = estYears;
    skillsOrder.push(entry.canonical);
    if (estYears > 0) {
      inferredSkillYears.push({
        skill: entry.canonical,
        years: estYears,
        basis: `Estimated from ${intervals.length} dated work-history role(s) mentioning "${entry.canonical}".`,
      });
    }
  }

  return {
    skills_with_years: skillsWithYears,
    skills_order: skillsOrder,
    verified_skill_entries: [...explicitSkills.values()].filter(e => e.verifiedYears),
    all_skill_names: skillsOrder,
    inferred_skill_years: inferredSkillYears,
  };
}

function inferSeniority(headline, workHistory, totalYears) {
  const titleSources = [headline, ...workHistory.map(r => r.title)].filter(Boolean);
  for (const t of titleSources) {
    const m = String(t).match(KNOWN_SENIORITY_RE);
    if (m) {
      const raw = m[1].toLowerCase();
      let level = 'mid';
      if (/^(?:cto|vp|director|head\s+of)$/.test(raw)) level = 'executive';
      else if (/^(?:principal|staff|lead|architect)$/.test(raw)) level = 'staff_or_lead';
      else if (/^(?:senior|sr\.?)$/.test(raw)) level = 'senior';
      else if (/^(?:mid[- ]?level)$/.test(raw)) level = 'mid';
      else level = 'junior';
      return {
        level,
        explicit_in_title: true,
        basis: `Explicitly stated in verified title/headline ("${t}").`,
      };
    }
  }
  if (totalYears >= 8) {
    return { level: 'staff_or_lead', explicit_in_title: false, basis: `Inferred from ${totalYears} non-overlapping years in dated work_history.` };
  }
  if (totalYears >= 5) {
    return { level: 'senior', explicit_in_title: false, basis: `Inferred from ${totalYears} non-overlapping years in dated work_history.` };
  }
  if (totalYears >= 2) {
    return { level: 'mid', explicit_in_title: false, basis: `Inferred from ${totalYears} non-overlapping years in dated work_history.` };
  }
  if (totalYears > 0) {
    return { level: 'junior', explicit_in_title: false, basis: `Inferred from ${totalYears} non-overlapping years in dated work_history.` };
  }
  return { level: null, explicit_in_title: false, basis: 'Insufficient dated work history or seniority title in CV.' };
}

export function extractStructuredResumeData(rawText, {
  source = 'context/cv.md',
  nowIso = new Date().toISOString(),
} = {}) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  const lines = text.split('\n');

  // Split into sections
  const sections = { header: [], summary: [], experience: [], education: [], skills: [], projects: [], certifications: [], languages: [] };
  let activeSection = 'header';
  for (const line of lines) {
    const sec = classifySectionHeading(line);
    if (sec) {
      activeSection = sec;
      continue;
    }
    sections[activeSection].push(line);
  }

  const verifiedFacts = [];
  const inferredInfo = [];
  const missingInfo = [];
  const proposedImprovements = [];

  const addVerified = (claim) => {
    if (claim && !verifiedFacts.some(v => v.claim === claim)) {
      verifiedFacts.push({ claim, source, verified_at: null });
    }
  };
  const addInferred = (claim, basis) => {
    if (claim && basis && !inferredInfo.some(i => i.claim === claim)) {
      inferredInfo.push({ claim, basis, requires_confirmation: true });
    }
  };

  // 1. Contact & Identity (direct evidence only; never fabricate)
  const nameObj = parseNameFromHeader(sections.header);
  if (nameObj) {
    addVerified(`Full name: ${nameObj.full_name}`);
    addInferred(
      `Split name into first_name="${nameObj.first_name}", last_name="${nameObj.last_name}"`,
      `Parsed from top header line "${nameObj.full_name}" in ${source}.`,
    );
  } else {
    missingInfo.push('first_name and last_name (not clearly detected in CV header)');
  }

  const emailMatch = text.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  const email = emailMatch ? emailMatch[1] : '';
  if (email) addVerified(`Email: ${email}`);
  else missingInfo.push('email');

  const phoneMatch = text.match(/(\+[1-9]\d{0,3})[\s.-]*([0-9][0-9 ()-]{5,18})/);
  const phoneCountryCode = phoneMatch ? phoneMatch[1] : '';
  const phoneNational = phoneMatch ? phoneMatch[2].replace(/\s+/g, ' ').trim() : '';
  if (phoneCountryCode && phoneNational) {
    addVerified(`Phone: ${phoneCountryCode} ${phoneNational}`);
  } else {
    missingInfo.push('phone_country_code and phone_national (international +CC format)');
  }

  const linkedinMatch = text.match(/https:\/\/(?:[a-z0-9-]+\.)?linkedin\.com\/[^\s)|>,;]+/i);
  const githubMatch = text.match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+(?:\/[^\s)|>,;]*)?/i);
  const allHttps = text.match(/https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]+/g) || [];
  const linkedinUrl = linkedinMatch ? linkedinMatch[0].replace(/[.,;)]+$/, '') : '';
  const githubUrl = githubMatch ? githubMatch[0].replace(/[.,;)]+$/, '') : '';
  const portfolioUrl = (allHttps.find(u => !/linkedin\.com|github\.com|example\.(?:com|org|net)/i.test(u)) || '').replace(/[.,;)]+$/, '');

  if (linkedinUrl) addVerified(`LinkedIn: ${linkedinUrl}`);
  if (githubUrl) addVerified(`GitHub: ${githubUrl}`);
  if (portfolioUrl) addVerified(`Portfolio: ${portfolioUrl}`);

  // Location (explicit "Location: City, Country" or top-line "City, Country")
  let city = '';
  let country = '';
  const locLineMatch = text.match(/^\s*(?:Location|Based\s+in|City)\s*:\s*([^\n|]+)/im);
  if (locLineMatch) {
    const locParts = locLineMatch[1].split(',').map(s => s.trim()).filter(Boolean);
    city = locParts[0] || '';
    country = locParts[1] || '';
  } else {
    for (const hl of sections.header.slice(0, 6)) {
      const m = hl.match(/(?:^|\|\s*)([A-Z][A-Za-z .-]{2,24}),\s*([A-Z][A-Za-z .-]{2,24})(?:\s*\||$)/);
      if (m && !/@|http/i.test(m[0])) {
        city = m[1].trim();
        country = m[2].trim();
        break;
      }
    }
  }
  const cityAutocomplete = [city, country].filter(Boolean).join(', ').slice(0, 80);
  if (cityAutocomplete) {
    addVerified(`Location: ${cityAutocomplete}`);
  } else {
    missingInfo.push('city_autocomplete (city/country location)');
  }

  // Headline & summary
  let headline = '';
  const explicitHeadline = text.match(/^\s*(?:Headline|Title|Target\s+Role)\s*:\s*([^\n]+)/im);
  if (explicitHeadline) {
    headline = explicitHeadline[1].replace(/[*_`]/g, '').trim().slice(0, 120);
  } else {
    for (const hl of sections.header.slice(0, 6)) {
      const clean = hl.replace(/^#+\s*/, '').replace(/[*_`]/g, '').trim();
      if (!clean || (nameObj && clean === nameObj.full_name) || /@|https?:\/\/|\+\d/.test(clean)) continue;
      if (/\b(?:engineer|developer|architect|designer|manager|analyst|scientist|consultant|specialist|lead|director)\b/i.test(clean)) {
        headline = clean.slice(0, 120);
        break;
      }
    }
  }
  if (headline) addVerified(`Headline: ${headline}`);
  const summary = sections.summary.map(l => l.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 500);

  // 2. Work History & Consistency
  const workHistory = parseWorkHistorySection(sections.experience);
  if (workHistory.length > 0) {
    for (const role of workHistory) {
      addVerified(`Role: ${role.title} at ${role.employer} (${role.start_date} to ${role.current ? 'Present' : role.end_date})`);
    }
  } else {
    missingInfo.push('work_history (no dated employment entries detected)');
  }
  const consistency = checkWorkHistoryConsistency(workHistory, { nowIso });
  for (const ce of consistency.errors) {
    proposedImprovements.push({
      field: 'work_history',
      proposal: 'Correct inconsistent employment dates before owner verification.',
      reason: ce,
    });
  }
  for (const cw of consistency.warnings) {
    proposedImprovements.push({
      field: 'work_history',
      proposal: 'Confirm overlapping or unusually long employment dates.',
      reason: cw,
    });
  }

  // 3. Education
  const education = parseEducationSection(sections.education);
  if (education.length > 0) {
    for (const ed of education) {
      addVerified(`Education: ${[ed.degree, ed.field_of_study].filter(Boolean).join(' in ') || 'Study'} at ${ed.institution}${ed.end_date ? ` (${ed.end_date})` : ''}`);
    }
  } else {
    missingInfo.push('education');
  }

  // 4. Skills (verified explicit skills vs. inferred years from work spans)
  const skillsInfo = parseSkillsAndYears(text, sections.skills, workHistory, nowIso);
  if (skillsInfo.all_skill_names.length > 0) {
    addVerified(`Skills listed: ${skillsInfo.all_skill_names.slice(0, 15).join(', ')}`);
  } else {
    missingInfo.push('skills_with_years');
  }
  for (const ve of skillsInfo.verified_skill_entries) {
    addVerified(`Skill duration: ${ve.canonical} (${ve.years} years)`);
  }
  for (const inf of skillsInfo.inferred_skill_years) {
    addInferred(`Estimated ${inf.skill} experience: ${inf.years} years`, inf.basis);
  }

  // 5. Experience years & seniority (explicitly separated into verified vs. inferred)
  if (consistency.total_experience_years > 0) {
    addInferred(
      `Total non-overlapping work experience: ${consistency.total_experience_years} years`,
      `Computed from ${workHistory.length} dated role(s) in work_history (overlapping intervals merged).`,
    );
  }
  const seniority = inferSeniority(headline, workHistory, consistency.total_experience_years);
  if (seniority.level) {
    if (seniority.explicit_in_title) {
      addVerified(`Seniority signal: ${seniority.level} (${seniority.basis})`);
    } else {
      addInferred(`Estimated seniority level: ${seniority.level}`, seniority.basis);
    }
  }

  // 6. Certifications & Languages (only when explicitly present)
  const certifications = sections.certifications
    .map(cleanBulletText)
    .filter(s => s.length >= 3)
    .slice(0, 12);
  for (const c of certifications) addVerified(`Certification: ${c}`);

  const languages = sections.languages
    .flatMap(l => cleanBulletText(l).split(/[,;|]/))
    .map(tok => tok.trim())
    .filter(Boolean)
    .slice(0, 8)
    .map(tok => {
      const m = tok.match(/^([A-Za-z\u0600-\u06FF ]+?)\s*(?:\(([^)]+)\)|[-:]\s*(.+))$/);
      if (m) return { language: m[1].trim(), proficiency: (m[2] || m[3] || '').trim() };
      return { language: tok, proficiency: '' };
    });

  // 7. Build schema-structured object (owner_verified ALWAYS false until human confirms!)
  const resumeData = {
    owner_verified: false,
    verified_at: null,
    source,
    first_name: nameObj?.first_name || '',
    last_name: nameObj?.last_name || '',
    ...(nameObj?.full_name ? { full_name: nameObj.full_name } : {}),
    ...(headline ? { headline } : {}),
    ...(summary ? { summary } : {}),
    email,
    phone_country_code: phoneCountryCode,
    phone_national: phoneNational,
    ...(city ? { city } : {}),
    ...(country ? { country } : {}),
    city_autocomplete: cityAutocomplete,
    linkedin_url: linkedinUrl,
    github_url: githubUrl,
    portfolio_url: portfolioUrl,
    work_history: workHistory,
    education,
    skills_with_years: skillsInfo.skills_with_years,
    ...(skillsInfo.skills_order.length ? { skills_order: skillsInfo.skills_order } : {}),
    ...(languages.length ? { languages } : {}),
    ...(certifications.length ? { certifications } : {}),
    fact_provenance: {
      verified_facts: verifiedFacts,
      user_confirmed_facts: [],
      inferred_info: inferredInfo,
      missing_info: missingInfo,
      proposed_improvements: proposedImprovements,
    },
  };

  const validation = validateResumeData(resumeData, { nowIso });
  return {
    resume_data: resumeData,
    schema_valid: validation.valid,
    schema_errors: validation.errors,
    schema_warnings: validation.warnings,
    experience_summary: {
      total_years: consistency.total_experience_years,
      total_months: consistency.total_experience_months,
      roles_count: workHistory.length,
      education_count: education.length,
      seniority: seniority.level,
      seniority_verified: seniority.explicit_in_title,
      seniority_basis: seniority.basis,
    },
    consistency,
  };
}

// ---------------- Zero-PII Structured Summary for `context/brief.json` ----------------

export function summarizeResumeForBrief(resumeData, { nowIso = new Date().toISOString() } = {}) {
  if (!isObj(resumeData)) return null;
  const workHistory = Array.isArray(resumeData.work_history) ? resumeData.work_history : [];
  const education = Array.isArray(resumeData.education) ? resumeData.education : [];
  const consistency = checkWorkHistoryConsistency(workHistory, { nowIso });
  const seniority = inferSeniority(resumeData.headline || '', workHistory, consistency.total_experience_years);

  const recentRoles = workHistory.slice(0, 3).map(r => ({
    title: String(r.title || '').slice(0, 56),
    employer: String(r.employer || '').slice(0, 44),
    start: r.start_date || null,
    end: r.current ? 'present' : (r.end_date || null),
  })).filter(r => r.title || r.employer);

  const eduSummary = education.slice(0, 2).map(e => ({
    degree: String(e.degree || '').slice(0, 40),
    field: String(e.field_of_study || '').slice(0, 40),
    institution: String(e.institution || '').slice(0, 48),
  })).filter(e => e.institution);

  const skillsWithYears = {};
  if (isObj(resumeData.skills_with_years)) {
    const keys = Array.isArray(resumeData.skills_order) && resumeData.skills_order.length
      ? resumeData.skills_order
      : Object.keys(resumeData.skills_with_years);
    for (const k of keys.slice(0, 10)) {
      const val = resumeData.skills_with_years[k];
      if (typeof val === 'number' && Number.isFinite(val)) {
        skillsWithYears[k] = val;
      }
    }
  }

  const fp = isObj(resumeData.fact_provenance) ? resumeData.fact_provenance : {};
  return {
    owner_verified: Boolean(resumeData.owner_verified),
    experience_years: consistency.total_experience_years,
    seniority: seniority.level,
    seniority_verified: seniority.explicit_in_title,
    ...(recentRoles.length ? { recent_roles: recentRoles } : {}),
    ...(eduSummary.length ? { education: eduSummary } : {}),
    ...(Object.keys(skillsWithYears).length ? { skills_with_years: skillsWithYears } : {}),
    provenance: {
      verified_count: Array.isArray(fp.verified_facts) ? fp.verified_facts.length : 0,
      confirmed_count: Array.isArray(fp.user_confirmed_facts) ? fp.user_confirmed_facts.length : 0,
      inferred_count: Array.isArray(fp.inferred_info) ? fp.inferred_info.length : 0,
      missing_count: Array.isArray(fp.missing_info) ? fp.missing_info.length : 0,
    },
  };
}

// ---------------- Scoped CLI Runner (`veycraft resume extract|validate`) ----------------

export function runResumeDataCli(root, rawArgs = [], { home = os.homedir(), cwd = process.cwd() } = {}) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  let subcommand = null;
  let json = false;
  let help = false;
  let write = false;
  let outPath = null;
  const positionals = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') help = true;
    else if (a === '--write') write = true;
    else if (a === '--out') {
      outPath = args[++i];
      if (!outPath || outPath.startsWith('-')) throw new Error('Option --out requires a workspace file path.');
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown option for \`veycraft resume\`: "${a}".`);
    } else if (!subcommand) {
      subcommand = a.toLowerCase();
    } else {
      positionals.push(a);
    }
  }

  if (help || !subcommand) {
    return {
      json,
      exitCode: 0,
      data: { ok: true, subcommands: ['extract', 'validate'] },
      lines: [
        'Veycraft Local Resume Intelligence CLI (Zero-Dependency · Local-First):',
        '  veycraft resume extract <file> [--write] [--out <path>] [--json]  Extract local PDF/DOCX/MD/TXT/HTML CV into structured resume-data.json (owner_verified: false)',
        '  veycraft resume validate [path] [--json]                          Validate resume-data.json against schemas/resume-data.schema.json + date consistency',
      ],
    };
  }

  const resolvedRoot = path.resolve(root);
  if (subcommand === 'extract') {
    const target = positionals[0];
    if (!target) {
      throw new Error('Usage: veycraft resume extract <file> [--write] [--out <path>] [--json]');
    }
    const srcAbs = path.isAbsolute(target) ? path.resolve(target) : path.resolve(cwd, target);
    const doc = extractCvDocument(srcAbs, { root: resolvedRoot, home });
    if (doc.is_scanned) {
      return {
        json,
        exitCode: 1,
        data: {
          ok: false,
          blocked_by: 'scanned_pdf_requires_ocr',
          format: doc.format,
          pages: doc.pages,
          image_count: doc.image_count,
          is_scanned: true,
          needs_ocr: true,
          guidance: doc.guidance,
          warnings: doc.warnings,
        },
        lines: [
          `Scanned/image-only PDF detected (${doc.pages} page(s), ${doc.image_count} image(s), ${doc.char_count} readable chars).`,
          doc.guidance,
        ],
      };
    }

    const relSource = path.relative(resolvedRoot, srcAbs).replace(/\\/g, '/');
    const extracted = extractStructuredResumeData(doc.text, { source: relSource });

    let writtenPath = null;
    if (write || outPath) {
      const destAbs = outPath
        ? (path.isAbsolute(outPath) ? path.resolve(outPath) : path.resolve(resolvedRoot, outPath))
        : path.join(resolvedRoot, 'context', 'resume-data.json');
      if (!isWithinDir(destAbs, resolvedRoot)) {
        throw new Error(`Refusing to write resume data outside workspace: ${destAbs}`);
      }
      writeAtomic(destAbs, JSON.stringify(extracted.resume_data, null, 2) + '\n', { boundary: resolvedRoot, home });
      writtenPath = path.relative(resolvedRoot, destAbs).replace(/\\/g, '/');
    }

    const data = {
      ok: true,
      format: doc.format,
      source: relSource,
      extraction_quality: doc.extraction_quality,
      is_scanned: false,
      written_path: writtenPath,
      schema_valid: extracted.schema_valid,
      schema_errors: extracted.schema_errors,
      schema_warnings: extracted.schema_warnings,
      experience_summary: extracted.experience_summary,
      resume_data: extracted.resume_data,
    };
    return {
      json,
      exitCode: 0,
      data,
      lines: [
        `Extracted ${doc.format.toUpperCase()} CV (${relSource}) -> ${extracted.experience_summary.roles_count} role(s), ${extracted.experience_summary.education_count} education, ${Object.keys(extracted.resume_data.skills_with_years).length} skill(s) [owner_verified=false]`,
        `Schema valid: ${extracted.schema_valid}${extracted.schema_errors.length ? ` (${extracted.schema_errors.length} missing/invalid field(s) to confirm)` : ''}`,
        ...(writtenPath ? [`Written: ${writtenPath}`] : []),
      ],
    };
  }

  if (subcommand === 'validate') {
    const target = positionals[0] || path.join('context', 'resume-data.json');
    const absPath = path.isAbsolute(target) ? path.resolve(target) : path.resolve(cwd, target);
    if (!isWithinDir(absPath, resolvedRoot)) {
      throw new Error(`Refusing to validate resume data outside workspace: ${target}`);
    }
    refuseSymlink(absPath, resolvedRoot, home);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Resume data file not found: ${absPath}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileBoundedSync(absPath, 2 * 1024 * 1024, 'resume-data.json').toString('utf8'));
    } catch (err) {
      throw new Error(`Invalid JSON in "${absPath}": ${err instanceof Error ? err.message : String(err)}`);
    }
    const res = validateResumeData(parsed);
    const data = {
      ok: res.valid,
      path: path.relative(resolvedRoot, absPath).replace(/\\/g, '/'),
      valid: res.valid,
      owner_verified: Boolean(parsed?.owner_verified),
      errors: res.errors,
      warnings: res.warnings,
      consistency: res.consistency,
    };
    return {
      json,
      exitCode: res.valid ? 0 : 1,
      data,
      lines: res.valid
        ? [`Resume data VALID (${data.path}, owner_verified=${data.owner_verified}, experience=${res.consistency?.total_experience_years ?? 0} yrs)`]
        : [`Resume data INVALID (${data.path}):`, ...res.errors.map(e => `  - ${e}`)],
    };
  }

  throw new Error(`Unknown \`veycraft resume\` subcommand "${subcommand}". Supported: extract, validate.`);
}
