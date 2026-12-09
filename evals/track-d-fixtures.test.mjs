import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Workable and Keka ATS playbooks exist with valid frontmatter and mandatory CAPTCHA/Submit gates', () => {
  for (const ats of ['workable', 'keka']) {
    const filePath = path.join(ROOT, 'skills', 'ats', `${ats}.md`);
    assert.ok(fs.existsSync(filePath), `Missing ATS playbook: ${filePath}`);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(content.startsWith('---\n') || content.startsWith('---\r\n'), `${ats}.md must have YAML frontmatter`);
    assert.ok(content.includes(`name: ${ats}`), `${ats}.md frontmatter must declare name: ${ats}`);
    assert.ok(/CAPTCHA/i.test(content), `${ats}.md must document mandatory CAPTCHA pause`);
    assert.ok(/Submit|Apply Now/i.test(content), `${ats}.md must document final Submit gate`);
    assert.equal(/\{\{[^}]+\}\}/.test(content), false, `${ats}.md must not contain unrendered placeholders`);
  }
});

test('Track D offline ATS form fixtures (Workable & Keka) are deterministic and synthetic-host only', () => {
  const wkHtml = fs.readFileSync(path.join(ROOT, 'evals', 'fixtures', 'forms', 'workable-mock.html'), 'utf8');
  assert.ok(wkHtml.includes('data-platform="workable"'));
  assert.ok(wkHtml.includes('apply.workable.example'));
  assert.ok(wkHtml.includes('name="resume"') && wkHtml.includes('type="file"'));
  assert.ok(wkHtml.includes('name="visa_sponsorship"'));
  assert.ok(wkHtml.includes('Submit application'));

  const kekaHtml = fs.readFileSync(path.join(ROOT, 'evals', 'fixtures', 'forms', 'keka-mock.html'), 'utf8');
  assert.ok(kekaHtml.includes('data-platform="keka"'));
  assert.ok(kekaHtml.includes('gulfexpress.keka.example'));
  assert.ok(kekaHtml.includes('id="resume-upload"'));
  assert.ok(kekaHtml.includes('id="captcha"') && kekaHtml.includes('data-captcha-gate="true"'));
  assert.ok(kekaHtml.includes('Apply Now'));
});

test('Track D offline freelance board fixtures (Mostaql & Upwork) cover RTL Arabic and budget filtering', () => {
  const mostaqlHtml = fs.readFileSync(path.join(ROOT, 'evals', 'fixtures', 'boards', 'mostaql-mock.html'), 'utf8');
  assert.ok(mostaqlHtml.includes('dir="rtl"') && mostaqlHtml.includes('data-platform="mostaql"'));
  assert.ok(mostaqlHtml.includes('mostaql.example'));
  assert.ok(mostaqlHtml.includes('data-project-id="mostaql:90101"'));
  assert.ok(mostaqlHtml.includes('data-project-id="mostaql:90102"'));

  const upworkHtml = fs.readFileSync(path.join(ROOT, 'evals', 'fixtures', 'boards', 'upwork-mock.html'), 'utf8');
  assert.ok(upworkHtml.includes('data-platform="upwork"'));
  assert.ok(upworkHtml.includes('www.upwork.example'));
  assert.ok(upworkHtml.includes('data-payment-verified="true"'));
  assert.ok(upworkHtml.includes('data-payment-verified="false"'));
});
