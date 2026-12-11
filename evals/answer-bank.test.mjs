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
  tokenizeAnswerText,
  buildAnswerIndex,
  suggestGroundedAnswers,
  loadAnswerBankForRoot,
} = await import(pathToFileURL(path.join(BIN_DIR, 'answer-bank.mjs')).href);
const { suggestGuidedFillAnswers } = await import(pathToFileURL(path.join(BIN_DIR, 'guided-fill.mjs')).href);

const DOCS = [
  { question: 'Why do you want to join Acme?', answer: 'I built React dashboards at Acme-scale teams and want to grow TypeScript systems.', company: 'Acme' },
  { question: 'Describe a challenging technical project you led', answer: 'I led a Node.js migration with PostgreSQL, cutting p95 latency by 38% across services.', company: 'BetaCorp' },
  { question: 'What is your experience with CI pipelines?', answer: 'I set up GitHub Actions CI with automated tests and deterministic validators.', company: 'Gamma LLC' },
  { question: 'ما هي خبرتك في تطوير الواجهات؟', answer: 'طورت واجهات React و TypeScript مع اختبارات آلية ونشر تلقائي.', company: 'BetaCorp' },
];

const resumeFacts = { core_stack: ['React', 'TypeScript', 'Node.js', 'PostgreSQL'] };

test('tokenization handles English and Arabic', () => {
  const en = tokenizeAnswerText('Describe your React and Node.js experience!');
  assert.ok(en.includes('react'));
  assert.ok(en.includes('node.js'));
  const ar = tokenizeAnswerText('ما هي خبرتك في تطوير الواجهات؟');
  assert.ok(ar.includes('خبرتك'));
  assert.ok(ar.includes('تطوير'));
  assert.ok(ar.includes('الواجهات'));
});

test('BM25 ranks most relevant answer first', () => {
  const index = buildAnswerIndex({ documents: DOCS });
  assert.equal(index._N, 4);
  const res = suggestGroundedAnswers('Describe a challenging technical project you led with Node.js', { index, resumeFacts, k: 3 });
  assert.ok(res.suggestions.length >= 1);
  assert.match(res.suggestions[0].draft, /Node\.js migration/);
  assert.ok(res.suggestions[0].score > 0);
  // scores are non-increasing in ranked order
  for (let i = 1; i < res.suggestions.length; i++) {
    assert.ok(res.suggestions[i - 1].score >= res.suggestions[i].score);
  }
  // Arabic query ranks Arabic doc first
  const arRes = suggestGroundedAnswers('ما هي خبرتك في تطوير الواجهات React', { index, k: 3 });
  assert.match(arRes.suggestions[0].draft, /React/);
});

test('previous-company leakage flagged [NEEDS_CUSTOMIZATION] and never auto-fills', () => {
  const index = buildAnswerIndex({ documents: DOCS });
  // Target is a different company: BetaCorp-origin answer mentioning BetaCorp context
  const docs = [
    ...DOCS,
    { question: 'Why should we hire you for this frontend role?', answer: 'At BetaCorp I shipped React features used daily, and I would bring the same craft to your team.', company: 'BetaCorp' },
  ];
  const idx2 = buildAnswerIndex({ documents: docs });
  const res = suggestGroundedAnswers('Why should we hire you for this frontend role?', { index: idx2, targetCompany: 'NewCo', resumeFacts, k: 3 });
  assert.equal(res.auto_fill_blocked, true);
  const flagged = res.suggestions.find((s) => s.needs_customization_flags.length > 0);
  assert.ok(flagged, 'expected a previous-company flagged suggestion');
  assert.ok(flagged.draft.includes('[NEEDS_CUSTOMIZATION]'));
  assert.equal(flagged.needs_customization, true);
  assert.equal(flagged.auto_fill_blocked, true);
  assert.equal(flagged.requires_human_review, true);
  assert.ok(flagged.needs_customization_flags[0].company === 'BetaCorp');
  // When target IS the source company, no leakage flag for own mention
  const own = suggestGroundedAnswers('Why should we hire you for this frontend role?', { index: idx2, targetCompany: 'BetaCorp', k: 3 });
  const ownTop = own.suggestions[0];
  assert.equal(ownTop.auto_fill_blocked, true);
});

test('grounded_facts cite verified resume skills only', () => {
  const index = buildAnswerIndex({ documents: DOCS });
  const res = suggestGroundedAnswers('Describe a challenging technical project you led', { index, resumeFacts, k: 3 });
  const grounded = res.suggestions.flatMap((s) => s.grounded_facts);
  assert.ok(grounded.length >= 1);
  for (const g of grounded) {
    assert.ok(['React', 'TypeScript', 'Node.js', 'PostgreSQL'].includes(g), `unexpected grounded fact ${g}`);
  }
});

test('missing files return empty index and no suggestions (no crash, no writes)', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-answer-bank-empty-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-answer-bank-home-'));
  const loaded = loadAnswerBankForRoot(ws, { home });
  assert.equal(loaded.index._N, 0);
  assert.equal(loaded.resumeFacts, null);
  const res = suggestGroundedAnswers('Tell me about yourself', { root: ws, home });
  assert.equal(res.auto_fill_blocked, true);
  assert.deepEqual(res.suggestions, []);
  assert.equal(fs.existsSync(path.join(ws, 'logs')), false);
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('indexes applications-log + form-answers.yaml from disk; guided-fill helper blocks auto-fill', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-answer-bank-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-answer-bank-home-'));
  fs.mkdirSync(path.join(ws, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'context'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'logs', 'applications-log.json'), JSON.stringify([
    { job_id: 'gh-1', company: 'BetaCorp', role_title: 'Engineer', status: 'applied', form_answers: [{ question: 'Describe a hard project', answer: 'At BetaCorp I migrated Node.js services to PostgreSQL with zero downtime.' }] },
  ]));
  fs.writeFileSync(path.join(ws, 'context', 'form-answers.yaml'), [
    'owner_verified: true',
    'questions:',
    '  - match: ["notice period", "when can you start"]',
    '    answer: "Immediate to 1 week (flexible)"',
    'winning_answers:',
    '  hardest_project: "I migrated eight PostgreSQL clusters with zero downtime using expand-contract migrations and automated rollback checks."',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(ws, 'context', 'resume-facts.json'), JSON.stringify({ core_stack: ['Node.js', 'PostgreSQL'] }));

  const loaded = loadAnswerBankForRoot(ws, { home });
  assert.ok(loaded.index._N >= 3, `expected >=3 indexed docs, got ${loaded.index._N}`);
  const res = suggestGroundedAnswers('Describe a hard project migration', { index: loaded.index, resumeFacts: loaded.resumeFacts, targetCompany: 'NewCo', k: 3 });
  assert.ok(res.suggestions.length >= 1);
  assert.equal(res.auto_fill_blocked, true);

  const guided = suggestGuidedFillAnswers(ws, 'Describe a hard project migration', { home, targetCompany: 'NewCo' });
  assert.equal(guided.auto_fill_blocked, true);
  assert.equal(guided.requires_human_review, true);
  assert.ok(guided.suggestions.length >= 1);
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('grounded_facts supports object-map and array skills_with_years', () => {
  const index = buildAnswerIndex({ documents: DOCS });
  const objFacts = { skills_with_years: { 'Node.js': 5, PostgreSQL: 4 } };
  const resObj = suggestGroundedAnswers('Describe a challenging technical project you led with Node.js', {
    index,
    resumeFacts: objFacts,
    k: 3,
  });
  const groundedObj = resObj.suggestions[0].grounded_facts;
  assert.ok(groundedObj.includes('Node.js'), 'Node.js from object-map skills_with_years must ground');
  assert.ok(groundedObj.includes('PostgreSQL'), 'PostgreSQL from object-map skills_with_years must ground');
  assert.ok(!groundedObj.includes('Kubernetes'), 'Unverified skill must never appear in grounded_facts');

  const arrFacts = { skills_with_years: [{ skill: 'React', years: 4 }, 'TypeScript'] };
  const resArr = suggestGroundedAnswers('Why do you want to join Acme?', {
    index,
    resumeFacts: arrFacts,
    k: 3,
  });
  const groundedArr = resArr.suggestions[0].grounded_facts;
  assert.ok(groundedArr.includes('React') && groundedArr.includes('TypeScript'));
});
