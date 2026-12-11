import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOCAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = [
  process.env.JHO_CLI_PATH,
  path.join(LOCAL_ROOT, 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.veycraft', 'bin', 'cli.mjs'),
].find(p => p && fs.existsSync(p));
assert.ok(CLI_PATH, 'Could not locate bin/cli.mjs');
const BIN_DIR = path.dirname(CLI_PATH);

const { buildResumeDocxBuffer, generateAndValidateResumeDocxSync, validateResumeDocxBuffer, readDocxZipEntries, resolveDocxDirection, draftHasArabicDominance } = await import(
  pathToFileURL(path.join(BIN_DIR, 'docx-engine.mjs')).href
);
const { auditCvFile } = await import(
  pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href
);

function extractZipEntryText(zipBuf, entryName) {
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    if (zipBuf.readUInt32LE(offset) !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const comp = zipBuf.subarray(dataStart, dataStart + compSize);
    if (name === entryName) {
      return (method === 8 ? zlib.inflateRawSync(comp) : comp).toString('utf8');
    }
    offset = dataStart + compSize;
  }
  return null;
}

const SAMPLE_DRAFT = {
  language: 'en',
  direction: 'ltr',
  header: {
    name: 'Test Candidate',
    headline: 'Full-Stack Software Engineer | TypeScript, Node.js, React',
    contact_line: 'candidate@example.com | Remote',
    links: [{ label: 'github.com/example', url: 'https://github.com/example' }],
  },
  summary: 'Full-Stack Engineer with 3+ years delivering production TypeScript and Node.js systems with automated CI.',
  skills: [{ group: 'Core Stack', items: ['TypeScript', 'Node.js', 'React', 'PostgreSQL'] }],
  experience: [
    {
      role: 'Software Engineer',
      company: 'Acme Corp',
      location: 'Remote',
      dates: '2023 - Present',
      bullets: ['Built REST APIs and automated 50+ integration tests in GitHub Actions CI.'],
    },
  ],
  projects: [
    {
      name: 'OpenTool CLI',
      tech: 'Node.js, TypeScript',
      bullets: ['Shipped zero-dependency CLI with 100% unit test coverage.'],
    },
  ],
  education: [{ degree: 'B.Sc. Computer Science', school: 'State University', dates: '2019 - 2023' }],
  languages: ['English (Fluent)'],
};

test('docx-engine generates genuine OOXML .docx with explicit LTR enforcement (immune to Arabic-locale Word)', () => {
  const buf = buildResumeDocxBuffer(SAMPLE_DRAFT);
  assert.equal(buf.subarray(0, 2).toString('utf8'), 'PK');

  const docXml = extractZipEntryText(buf, 'word/document.xml');
  const stylesXml = extractZipEntryText(buf, 'word/styles.xml');
  const settingsXml = extractZipEntryText(buf, 'word/settings.xml');

  assert.ok(docXml && docXml.includes('<w:bidi w:val="0"/>'), 'Must enforce LTR bidi=0 on paragraphs/section');
  assert.ok(docXml.includes('<w:jc w:val="left"/>'), 'Must enforce left alignment for LTR CVs');
  assert.ok(docXml.includes('<w:rtl w:val="0"/>'), 'Must enforce rtl=0 on runs');
  assert.ok(stylesXml && stylesXml.includes('<w:bidi w:val="0"/>'), 'styles.xml must default to LTR');
  assert.ok(settingsXml && settingsXml.includes('w:val="15"'), 'settings.xml must target modern Word compatibilityMode 15');
  assert.equal(docXml.includes('<html'), false, 'Must never embed HTML');
});

test('docx-engine writes validated .docx to disk and passes Veycraft auditCvFile round-trip', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-docx-'));
  try {
    const outPath = path.join(tmpDir, 'Candidate-Resume.docx');
    const res = generateAndValidateResumeDocxSync({ draft: SAMPLE_DRAFT, docxPath: outPath, boundary: tmpDir });
    assert.equal(res.ok, true);
    assert.equal(res.state, 'docx_ready');
    assert.equal(res.direction, 'ltr');
    assert.ok(res.bytes > 500);
    assert.equal(res.sha256.length, 64);

    const audit = auditCvFile(outPath, { root: tmpDir, source: tmpDir, cwd: tmpDir });
    assert.equal(audit.cliches_found.length, 0);
    assert.equal(audit.em_dash_count, 0);
    assert.ok(audit.total_score >= 60);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('docx-engine emits clickable external hyperlinks with valid relationships', () => {
  const draft = {
    ...SAMPLE_DRAFT,
    header: {
      ...SAMPLE_DRAFT.header,
      links: [
        { label: 'linkedin.com/in/example', url: 'https://www.linkedin.com/in/example' },
        'github.com/example',
      ],
    },
    projects: [{ name: 'OpenTool CLI', tech: 'Node.js', url: 'https://github.com/example/opentool', bullets: ['Shipped CLI.'] }],
  };
  const buf = buildResumeDocxBuffer(draft);
  const docXml = extractZipEntryText(buf, 'word/document.xml');
  const relsXml = extractZipEntryText(buf, 'word/_rels/document.xml.rels');
  assert.ok(docXml.includes('xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'));
  assert.ok(/<w:hyperlink r:id="rIdLink\d+"/.test(docXml));
  assert.ok(relsXml.includes('TargetMode="External"'));
  assert.ok(relsXml.includes('https://www.linkedin.com/in/example'));
  assert.ok(relsXml.includes('https://github.com/example'));

  const v = validateResumeDocxBuffer(buf, {
    name: 'Test Candidate',
    email: 'candidate@example.com',
    links: ['https://www.linkedin.com/in/example', 'https://github.com/example/opentool'],
  });
  assert.equal(v.ok, true, v.errors.join('; '));
  assert.ok(v.hyperlinks.length >= 3);
});

test('docx validator round-trips ZIP with CRC checks and rejects placeholders, RTL drift, and missing contacts', () => {
  const okBuf = buildResumeDocxBuffer(SAMPLE_DRAFT);
  const entries = readDocxZipEntries(okBuf);
  assert.ok(entries.has('word/document.xml'));

  const placeholder = buildResumeDocxBuffer({ ...SAMPLE_DRAFT, summary: 'Engineer {{CANDIDATE_NAME}} summary.' });
  const pRes = validateResumeDocxBuffer(placeholder);
  assert.equal(pRes.ok, false);
  assert.ok(pRes.errors.some(e => /placeholder/i.test(e)));

  const rtlBuf = buildResumeDocxBuffer({ ...SAMPLE_DRAFT, direction: 'rtl' });
  const rtlAsLtr = validateResumeDocxBuffer(rtlBuf, { direction: 'ltr' });
  assert.equal(rtlAsLtr.ok, false);
  assert.ok(rtlAsLtr.errors.some(e => /RTL/i.test(e)));

  const missing = validateResumeDocxBuffer(okBuf, { email: 'other@example.com' });
  assert.equal(missing.ok, false);

  const corrupt = Buffer.from(okBuf);
  corrupt[60] ^= 0xff;
  const cRes = validateResumeDocxBuffer(corrupt);
  assert.equal(cRes.ok, false);

  assert.equal(validateResumeDocxBuffer(Buffer.from('not a zip at all, definitely not')).ok, false);
});

const ARABIC_DRAFT = {
  language: 'ar',
  header: {
    name: 'مهندس برمجيات',
    headline: 'مهندس برمجيات متكامل',
    contact_line: 'candidate@example.com | عن بُعد',
    links: [{ label: 'github.com/example', url: 'https://github.com/example' }],
  },
  summary: 'مهندس برمجيات بخبرة ثلاث سنوات في بناء أنظمة TypeScript و Node.js مع اختبارات آلية.',
  skills: [{ group: 'المهارات التقنية', items: ['TypeScript', 'Node.js'] }],
  experience: [{ role: 'مهندس برمجيات', company: 'شركة تقنية', location: 'عن بُعد', dates: '2023 - الحاضر', bullets: ['بنى واجهات برمجة REST مع اختبارات تكامل آلية.'] }],
  projects: [{ name: 'أداة CLI', tech: 'Node.js, TypeScript', url: 'https://github.com/example/opentool', bullets: ['أطلق أداة بدون تبعيات.'] }],
  education: [{ degree: 'بكالوريوس علوم الحاسب', school: 'جامعة حكومية', dates: '2019 - 2023' }],
  languages: ['العربية (أم)', 'English (Fluent)'],
};

test('docx-engine Arabic RTL: bare bidi/rtl, IBM Plex Sans Arabic fonts, right alignment', () => {
  assert.equal(resolveDocxDirection(ARABIC_DRAFT), 'rtl');
  assert.equal(resolveDocxDirection(SAMPLE_DRAFT), 'ltr');
  assert.equal(draftHasArabicDominance(ARABIC_DRAFT), true);
  const buf = buildResumeDocxBuffer(ARABIC_DRAFT);
  const docXml = extractZipEntryText(buf, 'word/document.xml');
  const stylesXml = extractZipEntryText(buf, 'word/styles.xml');
  assert.ok(docXml.includes('<w:bidi/>'), 'RTL paragraphs must emit bare <w:bidi/>');
  assert.ok(docXml.includes('<w:rtl/>'), 'RTL runs must emit bare <w:rtl/>');
  assert.ok(docXml.includes('<w:jc w:val="right"/>'), 'RTL must right-align');
  assert.ok(docXml.includes('IBM Plex Sans Arabic'), 'RTL runs must use IBM Plex Sans Arabic');
  assert.ok(docXml.includes('w:eastAsia="IBM Plex Sans Arabic"'), 'RTL rFonts must set eastAsia');
  assert.ok(docXml.includes('w:cs="IBM Plex Sans Arabic"'), 'RTL rFonts must set cs');
  assert.ok(!docXml.includes('<w:bidi w:val="0"/>'), 'RTL must not leak LTR bidi=0');
  assert.ok(stylesXml.includes('<w:bidi/>'), 'styles.xml must default RTL');
  const v = validateResumeDocxBuffer(buf, { direction: 'rtl' });
  assert.equal(v.ok, true, v.errors.join('; '));
  const asLtr = validateResumeDocxBuffer(buf, { direction: 'ltr' });
  assert.equal(asLtr.ok, false);
  assert.ok(asLtr.errors.some(e => /RTL/i.test(e)));
});

test('docx-engine auto-detects Arabic dominance when lang omitted; explicit en stays LTR', () => {
  const { language, ...noLang } = ARABIC_DRAFT;
  assert.equal(resolveDocxDirection(noLang), 'rtl');
  const autoBuf = buildResumeDocxBuffer(noLang);
  const autoXml = extractZipEntryText(autoBuf, 'word/document.xml');
  assert.ok(autoXml.includes('<w:bidi/>'));
  assert.equal(validateResumeDocxBuffer(autoBuf, { direction: 'rtl' }).ok, true);
  // Explicit en with mostly-Latin content stays LTR even with some Arabic words
  assert.equal(resolveDocxDirection({ ...SAMPLE_DRAFT, summary: 'Engineer with a little Arabic تجربة sprinkled in.' }), 'ltr');
  // lang alias
  assert.equal(resolveDocxDirection({ lang: 'ar', summary: 'x' }), 'rtl');
  assert.equal(resolveDocxDirection({ lang: 'en', summary: 'مهندس برمجيات بخبرة طويلة جدا في بناء الأنظمة' }), 'ltr');
});

test('docx-engine RTL hyperlinks remain clickable and validate', () => {
  const buf = buildResumeDocxBuffer(ARABIC_DRAFT);
  const docXml = extractZipEntryText(buf, 'word/document.xml');
  const relsXml = extractZipEntryText(buf, 'word/_rels/document.xml.rels');
  assert.ok(/<w:hyperlink r:id="rIdLink\d+"/.test(docXml));
  assert.ok(relsXml.includes('https://github.com/example'));
  const v = validateResumeDocxBuffer(buf, { direction: 'rtl', links: ['https://github.com/example'] });
  assert.equal(v.ok, true, v.errors.join('; '));
  assert.ok(v.hyperlinks.length >= 1);
});

test('generateAndValidateResumeDocxSync writes RTL Arabic docx', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-docx-rtl-'));
  try {
    const res = generateAndValidateResumeDocxSync({ draft: ARABIC_DRAFT, docxPath: path.join(tmpDir, 'rtl.docx'), boundary: tmpDir });
    assert.equal(res.ok, true, res.error || '');
    assert.equal(res.direction, 'rtl');
    assert.ok(fs.existsSync(path.join(tmpDir, 'rtl.docx')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generateAndValidateResumeDocxSync fails closed on unrendered placeholders', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-docx-bad-'));
  try {
    const res = generateAndValidateResumeDocxSync({
      draft: { ...SAMPLE_DRAFT, summary: 'Hello {{X}}' },
      docxPath: path.join(tmpDir, 'bad.docx'),
      boundary: tmpDir,
    });
    assert.equal(res.ok, false);
    assert.equal(res.state, 'docx_validation_failed');
    assert.equal(fs.existsSync(path.join(tmpDir, 'bad.docx')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
