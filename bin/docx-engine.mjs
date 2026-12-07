// Zero-dependency Native OOXML Word (.docx) Resume Engine for Veycraft.
// Generates genuine Microsoft Word OpenXML (.docx) archives directly from structured resume drafts
// using Node.js built-in modules only (node:crypto, node:fs, node:path, node:zlib).
//
// Critical RTL/LTR Invariant:
//   - Explicitly writes `<w:bidi w:val="0"/>`, `<w:jc w:val="left"/>`, `<w:rtl w:val="0"/>`, and
//     `<w:lang w:val="en-US"/>` on every LTR document/paragraph/run so English CVs ALWAYS render
//     strictly Left-to-Right even on Arabic/Hebrew-locale Microsoft Word installations.
//   - Never writes HTML or fake `.docx` files.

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

export function buildResumeDocxBuffer(draft = {}) {
  if (!isObj(draft)) {
    throw new Error('buildResumeDocxBuffer requires a structured draft object.');
  }
  const isRtl = String(draft.direction || '').toLowerCase() === 'rtl' || String(draft.language || '').toLowerCase() === 'ar';
  const bidiVal = isRtl ? '1' : '0';
  const alignVal = isRtl ? 'right' : 'left';
  const langVal = isRtl ? 'ar-EG' : 'en-US';
  const fontName = isRtl ? 'Arial' : 'Calibri';

  const run = (text, { bold = false, size = 19, color = '1F2937' } = {}) => {
    const safe = escapeXml(text);
    return (
      `<w:r><w:rPr>` +
      `<w:rFonts w:ascii="${fontName}" w:hAnsi="${fontName}" w:cs="${fontName}"/>` +
      `${bold ? '<w:b/><w:bCs/>' : ''}` +
      `<w:rtl w:val="${bidiVal}"/>` +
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
      `<w:bidi w:val="${bidiVal}"/>` +
      `<w:jc w:val="${alignVal}"/>` +
      `<w:spacing w:before="${before}" w:after="${after}" w:line="240" w:lineRule="auto"/>` +
      `${indXml}${borderXml}` +
      `</w:pPr>${runsXml}</w:p>`
    );
  };

  const section = (title) => para(run(title, { bold: true, size: 22, color: '0F172A' }), { before: 140, after: 55, borderBottom: true });
  const bullet = (text) => para(run(`- ${text}`, { size: 19 }), { after: 35, indentLeft: 240 });

  const header = isObj(draft.header) ? draft.header : {};
  const name = String(header.name || draft.full_name || '').trim();
  const headline = String(header.headline || draft.headline || '').trim();
  const links = Array.isArray(header.links) ? header.links : (Array.isArray(draft.links) ? draft.links : []);
  const linkLabels = links.map(l => (typeof l === 'string' ? l : (l?.label || l?.url || ''))).filter(Boolean);
  const contactParts = [
    header.contact_line || [draft.email, draft.phone, draft.location].filter(Boolean).join(' | '),
    ...linkLabels,
  ].filter(Boolean);

  const paragraphs = [];
  if (name) paragraphs.push(para(run(name.toUpperCase(), { bold: true, size: 32, color: '0F172A' }), { after: 25 }));
  if (headline) paragraphs.push(para(run(headline, { bold: true, size: 20, color: '334155' }), { after: 35 }));
  if (contactParts.length) paragraphs.push(para(run(contactParts.join(' | '), { size: 18, color: '475569' }), { after: 70 }));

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
      const meta = [proj.tech, proj.url].filter(Boolean).join(' | ');
      paragraphs.push(para(
        run(proj.name || 'Project', { bold: true, size: 20 }) + (meta ? run(` | ${meta}`, { size: 18, color: '475569' }) : ''),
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
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${paragraphs.join('')}` +
    `<w:sectPr><w:bidi w:val="${bidiVal}"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720"/></w:sectPr>` +
    '</w:body></w:document>';

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docDefaults>' +
    `<w:rPrDefault><w:rPr><w:rFonts w:ascii="${fontName}" w:hAnsi="${fontName}" w:cs="${fontName}"/><w:rtl w:val="${bidiVal}"/><w:sz w:val="19"/><w:szCs w:val="19"/><w:lang w:val="${langVal}" w:bidi="ar-EG"/></w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr><w:bidi w:val="${bidiVal}"/><w:jc w:val="${alignVal}"/></w:pPr></w:pPrDefault>` +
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

export function generateAndValidateResumeDocxSync({
  draft,
  docxPath,
  boundary = null,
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
    direction: (String(draft.direction || '').toLowerCase() === 'rtl' || String(draft.language || '').toLowerCase() === 'ar') ? 'rtl' : 'ltr',
  };
}
