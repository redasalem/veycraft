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

const { buildResumeDocxBuffer, generateAndValidateResumeDocxSync } = await import(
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
