// Zero-dependency Native OOXML Word (.docx) Resume Engine for Veycraft.
// Generates genuine Microsoft Word OpenXML (.docx) archives directly from structured resume drafts
// using Node.js built-in modules only (node:crypto, node:fs, node:path, node:zlib).
//
// Critical RTL/LTR Invariant:
//   - Explicitly writes `<w:bidi w:val="0"/>`, `<w:jc w:val="left"/>`, `<w:rtl w:val="0"/>`, and
//     `<w:lang w:val="en-US"/>` on every LTR document/paragraph/run so English CVs ALWAYS render
//     strictly Left-to-Right even on Arabic/Hebrew-locale Microsoft Word installations.
//   - RTL documents (lang "ar", direction "rtl", or Arabic-dominant content) emit bare
//     `<w:bidi/>` in paragraph/section properties, bare `<w:rtl/>` in run properties,
//     right alignment, and `IBM Plex Sans Arabic` for ascii/hAnsi/eastAsia/cs fonts.
//   - Never writes HTML or fake `.docx` files.

export const ARABIC_FONT_NAME = 'IBM Plex Sans Arabic';

export function draftHasArabicDominance(draft) {
  if (!isObj(draft)) return false;
  const parts = [];
  const walk = (v) => {
    if (typeof v === 'string') parts.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (isObj(v)) Object.values(v).forEach(walk);
  };
  walk(draft);
  const text = parts.join(' ');
  const arabic = (text.match(/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g) || []).length;
  if (arabic === 0) return false;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  return arabic > 0 && arabic * 2 >= Math.max(1, latin);
}

export function resolveDocxDirection(draft) {
  const d = isObj(draft) ? draft : {};
  const lang = String(d.language || d.lang || '').trim().toLowerCase();
  const direction = String(d.direction || '').trim().toLowerCase();
  if (lang === 'ar' || lang.startsWith('ar-') || direction === 'rtl') return 'rtl';
  if (lang === 'en' || lang.startsWith('en-') || direction === 'ltr') return 'ltr';
  return draftHasArabicDominance(d) ? 'rtl' : 'ltr';
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { isObj, refuseSymlink, writeAtomic } from './fs-safety.mjs';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildOoxmlZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }

  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cd, eocd]);
}

function escapeXml(val) {
  return String(val ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalizeHyperlinkUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^mailto:/i.test(s)) return s;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(s)) return `https://${s}`;
  return null;
}

export function buildResumeDocxBuffer(draft = {}) {
  if (!isObj(draft)) {
    throw new Error('buildResumeDocxBuffer requires a structured draft object.');
  }
  const hyperlinkRels = [];
  const relIdFor = (url) => {
    const existing = hyperlinkRels.find(r => r.url === url);
    if (existing) return existing.id;
    const id = `rIdLink${hyperlinkRels.length + 1}`;
    hyperlinkRels.push({ id, url });
    return id;
  };
  const resolvedDirection = resolveDocxDirection(draft);
  const isRtl = resolvedDirection === 'rtl';
  const bidiVal = isRtl ? '1' : '0';
  const alignVal = isRtl ? 'right' : 'left';
  const langVal = isRtl ? 'ar-EG' : 'en-US';
  const fontName = isRtl ? ARABIC_FONT_NAME : 'Calibri';
  // RTL: bare <w:bidi/> (paragraph/section) + bare <w:rtl/> (runs). LTR: explicit val="0" (unchanged).
  const bidiXml = isRtl ? '<w:bidi/>' : `<w:bidi w:val="${bidiVal}"/>`;
  const rtlXml = isRtl ? '<w:rtl/>' : `<w:rtl w:val="${bidiVal}"/>`;
  const rFontsXml = isRtl
    ? `<w:rFonts w:ascii="${fontName}" w:hAnsi="${fontName}" w:eastAsia="${fontName}" w:cs="${fontName}"/>`
    : `<w:rFonts w:ascii="${fontName}" w:hAnsi="${fontName}" w:cs="${fontName}"/>`;

  const run = (text, { bold = false, size = 19, color = '1F2937' } = {}) => {
    const safe = escapeXml(text);
    return (
      `<w:r><w:rPr>` +
      rFontsXml +
      `${bold ? '<w:b/><w:bCs/>' : ''}` +
      rtlXml +
      `<w:color w:val="${color}"/>` +
      `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>` +
      `<w:lang w:val="${langVal}" w:bidi="ar-EG"/>` +
      `</w:rPr><w:t xml:space="preserve">${safe}</w:t></w:r>`
    );
  };

  const para = (runsXml, { before = 0, after = 50, borderBottom = false, indentLeft = 0 } = {}) => {
    const indXml = indentLeft
      ? (isRtl ? `<w:ind w:right="${indentLeft}"/>` : `<w:ind w:left="${indentLeft}"/>`)
      : '';
    const borderXml = borderBottom
      ? '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="2" w:color="0F172A"/></w:pBdr>'
      : '';
    return (
      `<w:p><w:pPr>` +
      bidiXml +
      `<w:jc w:val="${alignVal}"/>` +
      `<w:spacing w:before="${before}" w:after="${after}" w:line="240" w:lineRule="auto"/>` +
      `${indXml}${borderXml}` +
      `</w:pPr>${runsXml}</w:p>`
    );
  };

  const linkRun = (label, url, opts = {}) => {
    const href = normalizeHyperlinkUrl(url);
    if (!href) return run(label, opts);
    const rid = relIdFor(href);
    return `<w:hyperlink r:id="${rid}" w:history="1">${run(label, { ...opts, color: '1D4ED8' })}</w:hyperlink>`;
  };

  const section = (title) => para(run(title, { bold: true, size: 22, color: '0F172A' }), { before: 140, after: 55, borderBottom: true });
  const bullet = (text) => para(run(`- ${text}`, { size: 19 }), { after: 35, indentLeft: 240 });

  const header = isObj(draft.header) ? draft.header : {};
  const name = String(header.name || draft.full_name || '').trim();
  const headline = String(header.headline || draft.headline || '').trim();
  const links = Array.isArray(header.links) ? header.links : (Array.isArray(draft.links) ? draft.links : []);
  const linkItems = links
    .map(l => (typeof l === 'string' ? { label: l, url: l } : { label: l?.label || l?.url || '', url: l?.url || l?.label || '' }))
    .filter(l => l.label);
  const contactLine = header.contact_line || [draft.email, draft.phone, draft.location].filter(Boolean).join(' | ');

  const paragraphs = [];
  if (name) paragraphs.push(para(run(name.toUpperCase(), { bold: true, size: 32, color: '0F172A' }), { after: 25 }));
  if (headline) paragraphs.push(para(run(headline, { bold: true, size: 20, color: '334155' }), { after: 35 }));
  if (contactLine || linkItems.length) {
    const pieces = [];
    if (contactLine) pieces.push(run(contactLine, { size: 18, color: '475569' }));
    for (const li of linkItems) {
      if (pieces.length) pieces.push(run(' | ', { size: 18, color: '475569' }));
      pieces.push(linkRun(li.label, li.url, { size: 18, color: '475569' }));
    }
    paragraphs.push(para(pieces.join(''), { after: 70 }));
  }

  if (draft.summary) {
    paragraphs.push(section(isRtl ? 'الملخص المهني' : 'SUMMARY'));
    paragraphs.push(para(run(draft.summary, { size: 19 }), { after: 55 }));
  }

  if (Array.isArray(draft.skills) && draft.skills.length) {
    paragraphs.push(section(isRtl ? 'المهارات التقنية' : 'TECHNICAL SKILLS'));
    for (const grp of draft.skills) {
      if (isObj(grp) && grp.group && Array.isArray(grp.items)) {
        paragraphs.push(para(run(`${grp.group}: `, { bold: true, size: 19 }) + run(grp.items.join(', '), { size: 19 }), { after: 30 }));
      } else if (typeof grp === 'string' && grp.trim()) {
        paragraphs.push(para(run(grp.trim(), { size: 19 }), { after: 30 }));
      }
    }
  }

  if (Array.isArray(draft.experience) && draft.experience.length) {
    paragraphs.push(section(isRtl ? 'الخبرة العملية' : 'PROFESSIONAL EXPERIENCE'));
    draft.experience.forEach((exp, idx) => {
      if (!isObj(exp)) return;
      const titleLine = [exp.role || exp.title, exp.company, exp.location].filter(Boolean).join(' | ');
      const dateSuffix = exp.dates ? `  (${exp.dates})` : '';
      paragraphs.push(para(
        run(titleLine, { bold: true, size: 20 }) + (dateSuffix ? run(dateSuffix, { size: 18, color: '475569' }) : ''),
        { before: idx === 0 ? 0 : 75, after: 30 },
      ));
      for (const b of (Array.isArray(exp.bullets) ? exp.bullets : [])) {
        if (typeof b === 'string' && b.trim()) paragraphs.push(bullet(b.trim()));
      }
    });
  }

  if (Array.isArray(draft.projects) && draft.projects.length) {
    paragraphs.push(section(isRtl ? 'المشاريع الرئيسية' : 'KEY PROJECTS'));
    draft.projects.forEach((proj, idx) => {
      if (!isObj(proj)) return;
      const techPart = proj.tech ? run(` | ${proj.tech}`, { size: 18, color: '475569' }) : '';
      const urlPart = proj.url ? run(' | ', { size: 18, color: '475569' }) + linkRun(proj.url, proj.url, { size: 18, color: '475569' }) : '';
      paragraphs.push(para(
        run(proj.name || 'Project', { bold: true, size: 20 }) + techPart + urlPart,
        { before: idx === 0 ? 0 : 65, after: 30 },
      ));
      for (const b of (Array.isArray(proj.bullets) ? proj.bullets : [])) {
        if (typeof b === 'string' && b.trim()) paragraphs.push(bullet(b.trim()));
      }
    });
  }

  const hasEdu = Array.isArray(draft.education) && draft.education.length > 0;
  const hasCerts = Array.isArray(draft.certifications) && draft.certifications.length > 0;
  const hasLangs = Array.isArray(draft.languages) && draft.languages.length > 0;
  if (hasEdu || hasCerts || hasLangs) {
    paragraphs.push(section(isRtl ? 'التعليم والشهادات واللغات' : 'EDUCATION, CERTIFICATIONS & LANGUAGES'));
    if (hasEdu) {
      for (const edu of draft.education) {
        if (typeof edu === 'string') {
          paragraphs.push(para(run(edu, { size: 19 }), { after: 30 }));
        } else if (isObj(edu)) {
          const rest = [edu.school, edu.dates ? `(${edu.dates})` : ''].filter(Boolean).join(' ');
          paragraphs.push(para(
            run(edu.degree || '', { bold: true, size: 19 }) + (rest ? run(` | ${rest}`, { size: 19 }) : ''),
            { after: 30 },
          ));
        }
      }
    }
    if (hasCerts) {
      paragraphs.push(para(
        run(isRtl ? 'الشهادات: ' : 'Certifications: ', { bold: true, size: 19 }) + run(draft.certifications.join(' | '), { size: 19 }),
        { after: 30 },
      ));
    }
    if (hasLangs) {
      paragraphs.push(para(
        run(isRtl ? 'اللغات: ' : 'Languages: ', { bold: true, size: 19 }) + run(draft.languages.join(' | '), { size: 19 }),
        { after: 30 },
      ));
    }
  }

  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<w:body>${paragraphs.join('')}` +
    `<w:sectPr>${bidiXml}<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720"/></w:sectPr>` +
    '</w:body></w:document>';

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docDefaults>' +
    `<w:rPrDefault><w:rPr>${rFontsXml}${rtlXml}<w:sz w:val="19"/><w:szCs w:val="19"/><w:lang w:val="${langVal}" w:bidi="ar-EG"/></w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr>${bidiXml}<w:jc w:val="${alignVal}"/></w:pPr></w:pPrDefault>` +
    '</w:docDefaults>' +
    '</w:styles>';

  const settingsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>' +
    `<w:themeFontLang w:val="${langVal}" w:bidi="ar-EG"/>` +
    '</w:settings>';

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
    '</Types>';

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';

  const docRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
    hyperlinkRels.map(r => `<Relationship Id="${r.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(r.url)}" TargetMode="External"/>`).join('') +
    '</Relationships>';

  return buildOoxmlZip([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/settings.xml', data: settingsXml },
    { name: 'word/_rels/document.xml.rels', data: docRelsXml },
  ]);
}

const DOCX_VALIDATE_MAX_BYTES = 10 * 1024 * 1024;
const DOCX_VALIDATE_MAX_ENTRY_BYTES = 20 * 1024 * 1024;

export function readDocxZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('Invalid DOCX buffer.');
  if (buf.length > DOCX_VALIDATE_MAX_BYTES) throw new Error('DOCX exceeds validation size limit.');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('DOCX ZIP end-of-central-directory not found.');
  const count = buf.readUInt16LE(eocd + 10);
  let cd = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (cd + 46 > buf.length || buf.readUInt32LE(cd) !== 0x02014b50) throw new Error('Corrupt DOCX central directory.');
    const method = buf.readUInt16LE(cd + 10);
    const compSize = buf.readUInt32LE(cd + 20);
    const rawSize = buf.readUInt32LE(cd + 24);
    const nameLen = buf.readUInt16LE(cd + 28);
    const extraLen = buf.readUInt16LE(cd + 30);
    const commentLen = buf.readUInt16LE(cd + 32);
    const localOff = buf.readUInt32LE(cd + 42);
    const name = buf.subarray(cd + 46, cd + 46 + nameLen).toString('utf8');
    if (name.includes('..') || name.startsWith('/') || name.includes('\\')) throw new Error(`Unsafe DOCX entry name: ${name}`);
    if (rawSize > DOCX_VALIDATE_MAX_ENTRY_BYTES) throw new Error(`DOCX entry too large: ${name}`);
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('Corrupt DOCX local header.');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(start, start + compSize);
    let data;
    if (method === 0) data = comp;
    else if (method === 8) data = zlib.inflateRawSync(comp, { maxOutputLength: DOCX_VALIDATE_MAX_ENTRY_BYTES });
    else throw new Error(`Unsupported DOCX compression method ${method} for ${name}`);
    if (crc32(data) !== buf.readUInt32LE(cd + 16)) throw new Error(`DOCX CRC mismatch for ${name}`);
    entries.set(name, data);
    cd += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function xmlToPlainText(xml) {
  return String(xml)
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

export function validateResumeDocxBuffer(buf, expected = {}) {
  const errors = [];
  const warnings = [];
  let entries;
  try {
    entries = readDocxZipEntries(buf);
  } catch (err) {
    return { ok: false, errors: [err.message], warnings, hyperlinks: [], text: '' };
  }
  for (const req of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/_rels/document.xml.rels']) {
    if (!entries.has(req)) errors.push(`Missing required OOXML part: ${req}`);
  }
  const docXml = entries.get('word/document.xml')?.toString('utf8') || '';
  const relsXml = entries.get('word/_rels/document.xml.rels')?.toString('utf8') || '';
  if (/<html|<body|<script/i.test(docXml)) errors.push('document.xml contains HTML/script markup.');
  if (/<!DOCTYPE|<!ENTITY/i.test(docXml + relsXml)) errors.push('DOCX contains DOCTYPE/ENTITY declarations.');
  const text = xmlToPlainText(docXml);
  if (/\{\{[^}]*\}\}/.test(text)) errors.push('Unrendered {{placeholder}} found in DOCX text.');
  const expectRtl = String(expected.direction || '').toLowerCase() === 'rtl'
    || String(expected.language || expected.lang || '').trim().toLowerCase().startsWith('ar');
  const stylesRtXml = entries.get('word/styles.xml')?.toString('utf8') || '';
  if (expectRtl) {
    if (!/<w:bidi(?:\s+w:val="1")?\s*\/>/.test(docXml)) errors.push('RTL resume missing <w:bidi/> in paragraph properties.');
    if (!/<w:rtl(?:\s+w:val="1")?\s*\/>/.test(docXml)) errors.push('RTL resume missing <w:rtl/> in run properties.');
    if (!docXml.includes('IBM Plex Sans Arabic') && !stylesRtXml.includes('IBM Plex Sans Arabic')) {
      errors.push('RTL resume missing IBM Plex Sans Arabic complex-script font.');
    }
  } else {
    if (/<w:bidi(?:\s+w:val="1")?\s*\/>/.test(docXml) || /<w:rtl\s+w:val="1"\/>/.test(docXml)) errors.push('LTR resume contains RTL bidi/rtl flags.');
    if (!docXml.includes('<w:bidi w:val="0"/>')) errors.push('LTR resume missing explicit <w:bidi w:val="0"/>.');
  }
  const relTargets = new Map();
  for (const m of relsXml.matchAll(/<Relationship\s+Id="([^"]+)"\s+Type="[^"]*\/hyperlink"\s+Target="([^"]+)"\s+TargetMode="External"\s*\/>/g)) {
    relTargets.set(m[1], m[2].replace(/&amp;/g, '&'));
  }
  const hyperlinks = [];
  for (const m of docXml.matchAll(/<w:hyperlink r:id="([^"]+)"/g)) {
    const url = relTargets.get(m[1]);
    if (!url) errors.push(`Hyperlink ${m[1]} has no external relationship.`);
    else if (!/^(https?:|mailto:)/i.test(url)) errors.push(`Hyperlink ${m[1]} uses disallowed scheme.`);
    else hyperlinks.push(url);
  }
  for (const field of ['name', 'email', 'phone']) {
    if (expected[field] && !text.toLowerCase().includes(String(expected[field]).toLowerCase())) {
      errors.push(`Expected ${field} "${expected[field]}" missing from DOCX text.`);
    }
  }
  for (const link of (Array.isArray(expected.links) ? expected.links : [])) {
    const norm = normalizeHyperlinkUrl(link);
    if (norm && !hyperlinks.includes(norm)) errors.push(`Expected clickable hyperlink missing: ${norm}`);
  }
  return { ok: errors.length === 0, errors, warnings, hyperlinks, text };
}

export function validateResumeDocx(docxPath, expected = {}) {
  const buf = fs.readFileSync(docxPath);
  return validateResumeDocxBuffer(buf, expected);
}

export function generateAndValidateResumeDocxSync({
  draft,
  docxPath,
  boundary = null,
  expected = {},
} = {}) {
  if (!isObj(draft)) {
    return { ok: false, state: 'docx_generation_failed', error: 'generateAndValidateResumeDocxSync requires a draft object.' };
  }
  if (!docxPath || typeof docxPath !== 'string') {
    return { ok: false, state: 'docx_generation_failed', error: 'generateAndValidateResumeDocxSync requires a valid docxPath.' };
  }
  const absPath = path.resolve(docxPath);
  const effectiveBoundary = boundary ? path.resolve(boundary) : path.dirname(absPath);
  const buf = buildResumeDocxBuffer(draft);
  if (buf.length < 100 || buf.subarray(0, 2).toString('utf8') !== 'PK') {
    return { ok: false, state: 'docx_generation_failed', error: 'Generated DOCX failed PK ZIP signature validation.' };
  }
  const isRtlDraft = resolveDocxDirection(draft) === 'rtl';
  const validation = validateResumeDocxBuffer(buf, { ...expected, direction: isRtlDraft ? 'rtl' : 'ltr' });
  if (!validation.ok) {
    return { ok: false, state: 'docx_validation_failed', error: `DOCX validation failed: ${validation.errors.join('; ')}`, validation };
  }
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  refuseSymlink(absPath, effectiveBoundary);
  writeAtomic(absPath, buf, { boundary: effectiveBoundary });
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    ok: true,
    state: 'docx_ready',
    docxPath: absPath,
    bytes: buf.length,
    sha256,
    direction: isRtlDraft ? 'rtl' : 'ltr',
    hyperlinks: validation.hyperlinks,
    validation,
  };
}
