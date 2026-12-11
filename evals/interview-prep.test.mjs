import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOCAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = [
  process.env.JHO_CLI_PATH,
  path.join(LOCAL_ROOT, 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.veycraft', 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.job-hunter-os', 'bin', 'cli.mjs'),
].find((p) => p && fs.existsSync(p));
assert.ok(CLI_PATH, 'Could not locate bin/cli.mjs');
const BIN_DIR = path.dirname(CLI_PATH);

const {
  escapeIcsText,
  foldIcsLine,
  generateInterviewIcs,
  generateInterviewPrepDossier,
  exportInterviewPackage,
} = await import(pathToFileURL(path.join(BIN_DIR, 'interview-prep.mjs')).href);
const { prepareInterviewFromEmail } = await import(pathToFileURL(path.join(BIN_DIR, 'gmail-intel.mjs')).href);

const ROOT = LOCAL_ROOT;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-interview-prep-'));
}

const resumeFacts = {
  name: 'Test Engineer',
  core_stack: ['React', 'Node.js', 'TypeScript', 'PostgreSQL'],
  projects: [
    { name: 'Alpha App', stack: 'React, Node.js, PostgreSQL', metric: 'Handled bookings', bullets: ['Built React frontend'] },
    { name: 'Beta API', stack: 'Node.js, TypeScript', metric: 'REST API', bullets: [] },
  ],
  work_history: [
    { employer: 'Acme', title: 'Engineer', start_date: '2024-01', end_date: null, current: true, bullets: ['Used React and Node.js daily'] },
  ],
};

test('RFC 5545 structure, CRLF endings, and UTC timestamps', () => {
  const ics = generateInterviewIcs({
    company: 'Acme',
    role_title: 'Frontend Engineer',
    start_at: '2026-12-20T10:00:00.000Z',
    duration_minutes: 45,
    location: 'Zoom',
    dtstamp: '2026-12-01T00:00:00.000Z',
  });
  assert.ok(ics.endsWith('\r\n'));
  assert.ok(!/(?<!\r)\n/.test(ics), 'all line endings must be CRLF');
  for (const needle of ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Veycraft//Interview Prep//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'BEGIN:VEVENT', 'UID:', 'DTSTAMP:20261201T000000Z', 'DTSTART:20261220T100000Z', 'DTEND:20261220T104500Z', 'SUMMARY:', 'LOCATION:Zoom', 'DESCRIPTION:', 'END:VEVENT', 'END:VCALENDAR']) {
    assert.ok(ics.includes(needle), `ICS missing ${needle}`);
  }
  // default 60-minute duration when end/duration absent
  const ics2 = generateInterviewIcs({ start_at: '2026-12-20T10:00:00Z', company: 'X' });
  assert.ok(ics2.includes('DTEND:20261220T110000Z'));
});

test('special-character escaping (backslash, semicolon, comma, newline)', () => {
  assert.equal(escapeIcsText('a\\b;c,d\ne\r\nf\rg'), 'a\\\\b\\;c\\,d\\ne\\nf\\ng');
  const ics = generateInterviewIcs({
    company: 'A;B, Inc\\Test',
    role_title: 'Dev\nSenior',
    start_at: '2026-12-20T10:00:00Z',
    location: 'Room 1, Floor; 2',
  });
  assert.ok(ics.includes('\\;'));
  assert.ok(ics.includes('\\,'));
  assert.ok(ics.includes('\\\\'));
  assert.ok(ics.includes('\\n'));
  assert.ok(!ics.includes('Inc\\Test'));
});

test('75-octet UTF-8 safe line folding incl. Arabic (no split codepoint)', () => {
  const longArabic = `DESCRIPTION:${'مقابلة تقنية مطولة جدا '.repeat(8)}نهاية`;
  const folded = foldIcsLine(longArabic);
  const physical = folded.split('\r\n ');
  assert.ok(physical.length > 1, 'long line must fold');
  for (const line of folded.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `line exceeds 75 octets: ${Buffer.byteLength(line, 'utf8')}`);
  }
  assert.equal(folded.replace(/\r\n /g, ''), longArabic, 'unfolding must restore original');
  // emoji (4-byte) straddling boundary must not split
  const withEmoji = `SUMMARY:${'x'.repeat(64)}🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀 tail`;
  const f2 = foldIcsLine(withEmoji);
  for (const line of f2.split('\r\n')) assert.ok(Buffer.byteLength(line, 'utf8') <= 75);
  assert.equal(f2.replace(/\r\n /g, ''), withEmoji);
  // short line unchanged
  assert.equal(foldIcsLine('BEGIN:VCALENDAR'), 'BEGIN:VCALENDAR');
});

test('strict fact-grounding: verified matched, unverified isolated under Do Not Claim', () => {
  const dossier = generateInterviewPrepDossier({
    company: 'Acme',
    role_title: 'Engineer',
    start_at: '2026-12-20T10:00:00Z',
    technologies: ['React', 'Kubernetes', 'Node.js'],
    required_skills: ['GraphQL'],
  }, resumeFacts);
  assert.ok(dossier.includes('## Verified Skill & Evidence Matrix'));
  assert.ok(dossier.includes('## Relevant Verified Projects & Experience'));
  assert.match(dossier, /## Unverified \/ Gap Topics \(Do Not Claim\)/);
  const matrix = dossier.slice(dossier.indexOf('## Verified Skill'), dossier.indexOf('## Relevant'));
  assert.match(matrix, /React/);
  assert.match(matrix, /Alpha App|Acme/);
  assert.match(matrix, /Node\.js/);
  assert.doesNotMatch(matrix, /Kubernetes/);
  const gaps = dossier.slice(dossier.indexOf('## Unverified'));
  assert.match(gaps, /Kubernetes/);
  assert.match(gaps, /GraphQL/);
  assert.match(gaps, /Do not claim/i);
  assert.match(dossier, /Interview Summary/);
  assert.match(dossier, /Acme/);

  // resume-data.json shape also supported
  const rdDossier = generateInterviewPrepDossier(
    { company: 'Acme', role_title: 'Engineer', technologies: ['TypeScript', 'Rust'] },
    {
      owner_verified: true, first_name: 'Test', last_name: 'Engineer', email: 't@example.com',
      phone_country_code: '+20', phone_national: '1000000000', city_autocomplete: 'Cairo',
      linkedin_url: '', github_url: '', portfolio_url: '',
      work_history: [{ employer: 'Acme', title: 'Engineer', start_date: '2024-01', end_date: null, current: true, bullets: ['Built TypeScript services'] }],
      education: [], skills_with_years: [{ name: 'TypeScript', years: 3 }],
      projects: [{ name: 'Gamma', bullets: ['TypeScript API'] }],
    },
  );
  const rdMatrix = rdDossier.slice(rdDossier.indexOf('## Verified Skill'), rdDossier.indexOf('## Relevant'));
  assert.match(rdMatrix, /TypeScript/);
  assert.match(rdDossier.slice(rdDossier.indexOf('## Unverified')), /Rust/);
});

test('exportInterviewPackage rejects traversal, UNC, ADS, null bytes, symlinks; accepts safe local export', () => {
  const base = tmpDir();
  const invite = { company: 'Acme', role_title: 'Engineer', start_at: '2026-12-20T10:00:00Z', technologies: ['React'] };
  assert.throws(() => exportInterviewPackage(invite, { outputDir: path.join(base, 'out'), boundary: base, filenameBase: '../evil' }), /\.\.|traversal|separator/i);
  assert.throws(() => exportInterviewPackage(invite, { outputDir: path.join(base, 'out'), boundary: base, filenameBase: 'a\0b' }), /null byte/i);
  assert.throws(() => exportInterviewPackage(invite, { outputDir: '\\\\server\\share\\out', boundary: base, filenameBase: 'prep' }), /UNC/i);
  assert.throws(() => exportInterviewPackage(invite, { outputDir: path.join(base, 'out'), boundary: base, filenameBase: 'prep:stream' }), /ADS/i);
  assert.throws(() => exportInterviewPackage(invite, { outputDir: path.join(base, 'out'), boundary: path.join(base, 'sub'), filenameBase: 'prep' }), /boundary/i);
  assert.throws(() => exportInterviewPackage(invite, { outputDir: path.join(base, '..', 'escape'), boundary: base, filenameBase: 'prep' }), /boundary/i);

  // symlink inside boundary pointing outside must be refused (skip if platform forbids symlink creation)
  let symlinkMade = false;
  try {
    const realTarget = path.join(base, 'real-out');
    fs.mkdirSync(realTarget, { recursive: true });
    const linkPath = path.join(base, 'linked-out');
    fs.symlinkSync(realTarget, linkPath, 'junction');
    symlinkMade = true;
    assert.throws(() => exportInterviewPackage(invite, { outputDir: linkPath, boundary: base, filenameBase: 'prep', resumeFacts }), /symbolic-link/i);
  } catch (err) {
    if (symlinkMade) throw err;
    // EPERM on unprivileged Windows: symlink case not exercisable here; null/UNC/ADS/traversal above still cover the gate.
  }

  const outDir = path.join(base, 'pkg');
  const result = exportInterviewPackage(invite, { outputDir: outDir, boundary: base, filenameBase: 'acme-prep', resumeFacts });
  assert.equal(result.external_send, false);
  assert.ok(fs.existsSync(result.dossier_path));
  assert.ok(fs.existsSync(result.ics_path));
  const dossier = fs.readFileSync(result.dossier_path, 'utf8');
  assert.match(dossier, /Verified Skill & Evidence Matrix/);
  const ics = fs.readFileSync(result.ics_path, 'utf8');
  assert.ok(ics.includes('BEGIN:VCALENDAR'));

  // missing start_at: dossier written, ics null with reason (no fabricated date)
  const noDate = exportInterviewPackage({ company: 'Acme', role_title: 'Engineer' }, { outputDir: path.join(base, 'pkg2'), boundary: base, filenameBase: 'no-date', resumeFacts });
  assert.equal(noDate.ics, null);
  assert.equal(noDate.ics_reason, 'missing_exact_start_datetime');
  assert.equal(noDate.external_send, false);
});

test('prepareInterviewFromEmail: missing datetime, PRIVACY_REVIEW_GATE, auto_send_blocked', () => {
  const rawNoDate = {
    id: 'msg-interview-1', thread_id: 'thr-1', sender_domain: 'acme.example.com',
    received_at: '2026-12-01T00:00:00.000Z',
    subject: 'Interview invitation — Acme Backend Engineer',
    plain_text: 'We invite you to an interview for the Backend Engineer role. Please pick a time slot that suits you.',
    auth_signals: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
  };
  const res = prepareInterviewFromEmail(rawNoDate);
  assert.equal(res.auto_send_blocked, true);
  assert.equal(res.requires_human_review, true);
  assert.equal(res.privacy_review_status, 'pending_review');
  assert.equal(res.ics, null);
  assert.equal(res.ics_reason, 'missing_exact_start_datetime');

  assert.throws(() => prepareInterviewFromEmail(rawNoDate, { persistGmailEvent: true }), /GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW/);
  assert.throws(
    () => prepareInterviewFromEmail(rawNoDate, { outputDir: path.join(ROOT, 'logs', 'gmail', 'out'), root: ROOT }),
    /GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW/,
  );

  const rawWithDate = {
    ...rawNoDate,
    id: 'msg-interview-2', thread_id: 'thr-2',
    plain_text: 'We invite you to an interview on 2026-12-20 at 10:00 AM UTC via Zoom for the Backend Engineer role.',
  };
  const res2 = prepareInterviewFromEmail(rawWithDate, { resumeFacts });
  assert.equal(res2.auto_send_blocked, true);
  assert.equal(res2.requires_human_review, true);
  assert.ok(res2.ics && res2.ics.includes('DTSTART:20261220T100000Z'), `expected parsed exact start, got ics=${res2.ics}`);

  // quarantined / spoofed / non-interview rejected
  assert.throws(() => prepareInterviewFromEmail({ ...rawNoDate, id: 'msg-spoof', auth_signals: { spf: 'fail', dkim: 'pass', dmarc: 'pass' } }), /spoofed|quarantined/i);
  assert.throws(() => prepareInterviewFromEmail({ id: 'msg-x', thread_id: 't', sender_domain: 'acme.com', subject: 'Newsletter', plain_text: 'Weekly digest of posts' }), /interview_invitation/);

  // already-classified event accepted without persisting body
  const classified = {
    event_id: 'gev_test', category: 'interview_invitation', track: 'employer_response',
    security: { quarantined: false, security_flags: [] },
    derived: { company: 'Acme', role_title: 'Backend Engineer', dates: ['2026-12-20'], times: ['10:00 AM'], timezone: 'UTC', interview_platform: 'Zoom' },
  };
  const res3 = prepareInterviewFromEmail(classified);
  assert.equal(res3.auto_send_blocked, true);
  assert.ok(res3.ics.includes('DTSTART:20261220T100000Z'));
});

test('generateInterviewPrepDossier supports object-map and array skills_with_years from resume-data schema', () => {
  const objectMapFacts = {
    owner_verified: true,
    skills_with_years: { TypeScript: 5, 'Node.js': 4, PostgreSQL: 3 },
    projects: [],
    work_history: [],
  };
  const dossierObj = generateInterviewPrepDossier(
    { company: 'Acme', role_title: 'Backend Engineer', required_skills: ['TypeScript', 'Node.js', 'Rust'] },
    objectMapFacts,
  );
  const [matrixObj, gapsObj] = dossierObj.split('## Unverified / Gap Topics (Do Not Claim)');
  assert.ok(matrixObj.includes('| TypeScript |'), 'TypeScript from object-map skills_with_years must match');
  assert.ok(matrixObj.includes('| Node.js |'), 'Node.js from object-map skills_with_years must match');
  assert.ok(!matrixObj.includes('| Rust |'), 'Unverified Rust must not appear in verified matrix');
  assert.ok(gapsObj.includes('Rust'), 'Unverified Rust must be isolated in gaps');

  const arrayFacts = {
    owner_verified: true,
    skills_with_years: [{ name: 'PostgreSQL', years: 3 }, 'TypeScript'],
    projects: [],
  };
  const dossierArr = generateInterviewPrepDossier(
    { company: 'Acme', role_title: 'Backend Engineer', required_skills: ['PostgreSQL', 'TypeScript', 'Go'] },
    arrayFacts,
  );
  const [matrixArr, gapsArr] = dossierArr.split('## Unverified / Gap Topics (Do Not Claim)');
  assert.ok(matrixArr.includes('| PostgreSQL |') && matrixArr.includes('| TypeScript |'));
  assert.ok(gapsArr.includes('Go'));
});
