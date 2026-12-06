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
].find(p => p && fs.existsSync(p));
assert.ok(CLI_PATH, 'Could not locate bin/cli.mjs');
const BIN_DIR = path.dirname(CLI_PATH);

const {
  parseValidatedHttpUrl,
  matchesAllowedDomain,
  matchesAnyAllowedDomain,
  isBlockedSsrfUrl,
} = await import(pathToFileURL(path.join(BIN_DIR, 'fs-safety.mjs')).href);

const {
  inferPlatformFromUrl,
  isPureLiteralOrArithmeticExpression,
  validateReadOnlyCdpEvalExpression,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cdp-ops.mjs')).href);

const {
  computeJobIdentity,
  extractStableProviderJobId,
  upsertDiscoveredJobs,
} = await import(pathToFileURL(path.join(BIN_DIR, 'job-triage.mjs')).href);

const {
  distillFormInDom,
  batchFillFormInDom,
} = await import(pathToFileURL(path.join(BIN_DIR, 'browser-payloads.mjs')).href);

const {
  extractStructuredResumeData,
} = await import(pathToFileURL(path.join(BIN_DIR, 'resume-data.mjs')).href);

test('1. Strict WHATWG URL & hostname allowlist blocks adversarial spoofs while preserving valid domains and SSRF guards', () => {
  // Valid exact, subdomain, mixed-case, and trailing-dot URLs
  assert.equal(inferPlatformFromUrl('https://linkedin.com/jobs/view/123'), 'linkedin');
  assert.equal(inferPlatformFromUrl('https://www.linkedin.com/jobs/view/123'), 'linkedin');
  assert.equal(inferPlatformFromUrl('HTTPS://Boards.Greenhouse.IO/acme/jobs/42'), 'greenhouse');
  assert.equal(inferPlatformFromUrl('https://linkedin.com./jobs/view/123'), 'linkedin');
  assert.equal(inferPlatformFromUrl('https://acme.wd5.myworkdayjobs.com/en-US/careers/job/R1234'), 'workday');
  assert.equal(inferPlatformFromUrl('https://www.malt.fr/project/999'), 'malt');
  assert.equal(inferPlatformFromUrl('https://de.indeed.com/viewjob?jk=abc'), 'indeed');
  assert.equal(inferPlatformFromUrl('https://www.stepstone.de/stellenangebote--Dev--123.html'), 'stepstone');

  // Adversarial spoofs MUST NOT match any trusted platform
  const adversarialUrls = [
    'https://linkedin.com.evil.com/jobs/1',
    'https://trusted.example.evil.com/',
    'https://evil-linkedin.com/jobs/1',
    'https://evil-greenhouse.io/jobs/1',
    'https://linkedin.com@evil.com/jobs/1',
    'https://user:pass@linkedin.com/jobs/1',
    'https://trusted.example@evil.com/',
    'https://l\u0456nkedin.com/jobs/1', // Cyrillic 'і' -> xn--lnkedin-e6a.com
    'https://linkedin.com:8443/jobs/1',
    'http://greenhouse.io:8080/jobs/1',
    'https://malt.evil.com/project/1',
    'https://indeed.evil.org/viewjob',
    'https://stepstone.attacker.net/jobs',
    '//linkedin.com/jobs/1',
    'javascript:alert("https://linkedin.com")',
    'file:///linkedin.com/jobs/1',
    'data:text/html,https://linkedin.com',
    'https://linkedin..com/jobs/1',
    'https://.linkedin.com/jobs/1',
    'not a url linkedin.com',
  ];
  for (const bad of adversarialUrls) {
    assert.equal(inferPlatformFromUrl(bad), null, `Adversarial URL must not infer a platform: ${bad}`);
  }

  // Unit checks for parseValidatedHttpUrl & matchesAllowedDomain
  assert.equal(matchesAllowedDomain('sub.trusted.example', 'trusted.example'), true);
  assert.equal(matchesAllowedDomain('TRUSTED.EXAMPLE.', 'trusted.example'), true);
  assert.equal(matchesAllowedDomain('trusted.example.evil.com', 'trusted.example'), false);
  assert.equal(matchesAllowedDomain('evil-trusted.example', 'trusted.example'), false);
  assert.equal(matchesAnyAllowedDomain('xn--lnkedin-e6a.com', ['linkedin.com']), false);
  assert.equal(parseValidatedHttpUrl('https://user:secret@trusted.example/path'), null);
  assert.equal(parseValidatedHttpUrl('//trusted.example/path'), null);
  assert.equal(parseValidatedHttpUrl('https://trusted.example:8443/path', { standardPortsOnly: true }), null);

  // Existing SSRF protection remains strictly active
  assert.ok(isBlockedSsrfUrl('http://127.0.0.1:9222/json/version'));
  assert.ok(isBlockedSsrfUrl('http://169.254.169.254/latest/meta-data/'));
  assert.ok(isBlockedSsrfUrl('http://10.0.0.1/internal'));
  assert.ok(isBlockedSsrfUrl('http://[::1]/admin'));
});

test('2. Job Triage platform inference & Workday canonical ID block spoofed myworkdayjobs.com domains', () => {
  const realWorkday = {
    title: 'Backend Engineer',
    company: 'Orbital',
    url: 'https://orbital.wd5.myworkdayjobs.com/en-US/careers/job/Backend-Engineer_R12345',
  };
  const spoofedWorkday = {
    title: 'Backend Engineer',
    company: 'EvilCorp',
    url: 'https://myworkdayjobs.com.evil.example/en-US/careers/job/Backend-Engineer_R12345',
  };
  const spoofedGreenhouse = {
    title: 'Staff Engineer',
    company: 'SpoofCo',
    url: 'https://evil-greenhouse.io/spoof/jobs/999',
  };

  const realId = computeJobIdentity(realWorkday);
  const spoofWdId = computeJobIdentity(spoofedWorkday);
  assert.ok(String(realId.stable_id || '').startsWith('ats:workday:'));
  assert.equal(String(spoofWdId.stable_id || '').startsWith('ats:workday:'), false);
  assert.equal(extractStableProviderJobId(spoofedWorkday, spoofedWorkday.url).stable_id, null);

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-triage-sec-'));
  try {
    const upserted = upsertDiscoveredJobs(ws, [realWorkday, spoofedWorkday, spoofedGreenhouse]);
    assert.equal(upserted.items.length, 3);
    assert.equal(upserted.items.find(j => j.company === 'Orbital').platform, 'workday');
    assert.notEqual(upserted.items.find(j => j.company === 'EvilCorp').platform, 'workday');
    assert.notEqual(upserted.items.find(j => j.company === 'SpoofCo').platform, 'greenhouse');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('3. Linear-time ReDoS remediation in cdp eval handles long adversarial inputs in < 25ms while preserving allowlist semantics', () => {
  // Valid pure literals / arithmetic / comparisons
  assert.equal(validateReadOnlyCdpEvalExpression('1 + 2 * 3').ok, true);
  assert.equal(validateReadOnlyCdpEvalExpression('(10.5 + 2.25) > 5 && true !== false').ok, true);
  assert.equal(validateReadOnlyCdpEvalExpression("'hello' === 'hello'").ok, true);
  assert.equal(validateReadOnlyCdpEvalExpression('document.title').ok, true);

  // Invalid / dangerous expressions remain blocked
  assert.equal(validateReadOnlyCdpEvalExpression('foo + 1').ok, false);
  assert.equal(validateReadOnlyCdpEvalExpression('document.cookie').ok, false);
  assert.equal(validateReadOnlyCdpEvalExpression('1.2.3').ok, false);
  assert.equal(validateReadOnlyCdpEvalExpression('true1').ok, false);
  assert.equal(validateReadOnlyCdpEvalExpression('0.').ok, false);

  // Classic exponential ReDoS payloads must finish in linear time (< 25ms)
  const payloads = [
    `${'0'.repeat(350)}!`,
    `0.${'000.'.repeat(80)}x`,
    `${'1'.repeat(390)}?`,
    `${'000.000'.repeat(55)}!`,
  ];
  for (const p of payloads) {
    const start = performance.now();
    const valid = isPureLiteralOrArithmeticExpression(p);
    const evalRes = validateReadOnlyCdpEvalExpression(p);
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 25, `Expected linear-time evaluation (<25ms) on adversarial payload, took ${elapsedMs.toFixed(2)}ms`);
    if (p.endsWith('x') || p.includes('000.000')) {
      assert.equal(valid, false);
      assert.equal(evalRes.ok, false);
    }
  }
});

test('4. Browser payload label lookup escapes backslashes and quotes in DOM ids without CSS selector breakout or crashes', () => {
  const seenSelectors = [];
  const maliciousId = 'field\\" onclick="alert(1)\n[data-x="';
  const inputEl = {
    tagName: 'INPUT',
    type: 'text',
    id: maliciousId,
    name: 'full_name',
    value: '',
    getAttribute(attr) {
      if (attr === 'id') return maliciousId;
      if (attr === 'name') return 'full_name';
      if (attr === 'type') return 'text';
      return null;
    },
    closest: () => null,
    dispatchEvent: () => {},
  };
  const mockDoc = {
    location: { href: 'https://boards.greenhouse.io/acme/jobs/1' },
    querySelector(sel) {
      if (!sel.startsWith('label[for="')) return null;
      seenSelectors.push(sel);
      // Verify every backslash and double-quote inside the attribute value was escaped
      const inner = sel.slice('label[for="'.length, -2);
      assert.ok(inner.includes('\\\\\\"'), `Expected escaped backslash+quote in selector: ${sel}`);
      assert.equal(inner.includes('\n'), false, `Raw newline must not appear in selector: ${sel}`);
      return { textContent: 'الاسم الكامل / Full Name' };
    },
    querySelectorAll(sel) {
      if (sel === 'iframe' || sel === '*') return [];
      return [inputEl];
    },
  };

  const distilled = distillFormInDom(mockDoc);
  assert.equal(distilled.ok, true);
  assert.equal(distilled.fields[0].label, 'الاسم الكامل / Full Name');

  const filled = batchFillFormInDom(mockDoc, { 'الاسم الكامل / Full Name': 'نادية منصور' });
  assert.equal(filled.ok, true);
  assert.equal(filled.filled.length, 1);
  assert.equal(inputEl.value, 'نادية منصور');
  assert.ok(seenSelectors.length >= 2);
});

test('5. Resume 2-line header date extraction handles Ongoing/Arabic dates safely and preserves Unicode/Arabic CV text', () => {
  const englishOngoingCv = [
    '# Karim Hassan',
    'Email: karim@synthetic.example',
    '',
    '## Experience',
    'Senior Backend Engineer | NileCloud Systems',
    '2022-01 - Ongoing',
    '- Built Node.js and PostgreSQL APIs handling 50k requests/day.',
    '',
  ].join('\n');

  const arabicCv = [
    '# كريم حسن',
    'Email: karim@synthetic.example',
    '',
    '## Experience',
    'مهندس برمجيات | شركة النيل للتقنية',
    '2020-01 - حتى الآن',
    '- تطوير خدمات ويب ثنائية اللغة باستخدام TypeScript و React.',
    '',
  ].join('\n');

  const enExtracted = extractStructuredResumeData(englishOngoingCv, { sourceFile: 'en-cv.md' });
  const enRoles = enExtracted.resume_data?.work_history || [];
  assert.equal(enRoles.length, 1);
  assert.equal(enRoles[0].employer, 'NileCloud Systems');
  assert.equal(enRoles[0].current, true);
  assert.equal(enRoles[0].start_date, '2022-01');

  const arExtracted = extractStructuredResumeData(arabicCv, { sourceFile: 'ar-cv.md' });
  const arRoles = arExtracted.resume_data?.work_history || [];
  assert.equal(arRoles.length, 1);
  assert.equal(arRoles[0].title, 'مهندس برمجيات');
  assert.equal(arRoles[0].employer, 'شركة النيل للتقنية');
  assert.equal(arRoles[0].current, true);
  assert.equal(arRoles[0].start_date, '2020-01');
});
