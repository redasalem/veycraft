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
  generateFreelanceInvoiceData,
  exportFreelanceInvoice,
  generateFreelanceCaseStudy,
  exportFreelanceCaseStudy,
} = await import(pathToFileURL(path.join(BIN_DIR, 'freelance-delivery.mjs')).href);
const { runFreelanceCli } = await import(pathToFileURL(path.join(BIN_DIR, 'freelance-cli.mjs')).href);
const { loadFreelanceStore, saveFreelanceStore, createEmptyFreelanceStore } = await import(
  pathToFileURL(path.join(BIN_DIR, 'freelance-store.mjs')).href
);

function tmpWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-freelance-docs-'));
}

function fixtureStore() {
  const ts = '2026-12-01T00:00:00.000Z';
  const store = createEmptyFreelanceStore(ts);
  store.opportunities.push({
    id: 'fopp_111111111111', source_key: 'a', fingerprint: 'upwork::a', title: 'Landing Page', platform: 'upwork',
    url: null, category: 'web', description: 'Build landing', required_skills: [],
    budget: { type: 'fixed', min: 500, max: 500, currency: 'EUR', period: 'project' },
    deadline_days: null, deadline_at: null, client_id: 'fcli_999999999999', status: 'won',
    rejection_reason: null, lost_reason: null, intelligence: null, status_history: [],
    provenance: { created_at: ts, updated_at: ts, source: 'test', migrated_from_legacy: false }, notes: '',
  });
  store.clients.push({
    id: 'fcli_999999999999', name: 'Acme Client', platform: 'upwork', profile_url: null, country: null,
    communication_channel: 'on_platform',
    evidence: { payment_verified: true, hire_rate_pct: null, total_spent: null, total_spent_currency: null, past_hires: null, rating: null, review_count: null, account_created_at: null, verified_signals: [], risk_flags: [] },
    notes: '', created_at: ts, updated_at: ts,
  });
  store.proposals.push({
    id: 'fprp_222222222222', opportunity_id: 'fopp_111111111111', client_id: 'fcli_999999999999', status: 'accepted',
    currency: 'EUR', versions: [{ version: 1 }], approval: { required: true, approved: true, approval_payload_sha256: 'a'.repeat(64) },
    offered_price: 500, deliverables: ['Landing page v1'], exclusions: [], pricing_model: 'fixed',
    expected_delivery_days: null, expected_delivery_at: null,
  });
  store.projects.push({
    id: 'fproj_333333333333', opportunity_id: 'fopp_111111111111', proposal_id: 'fprp_222222222222',
    client_id: 'fcli_999999999999', title: 'Landing Page', platform: 'upwork', category: 'web', status: 'completed',
    agreement: {
      scope_summary: 'Build a fast landing page', deliverables: ['Landing page v1', 'SEO tags'], exclusions: [],
      agreed_price: 500, currency: 'EUR', pricing_model: 'fixed', start_at: ts,
      estimated_delivery_at: null, actual_delivery_at: ts, revision_limit: 2, terms_notes: '',
    },
    milestones: [{ id: 'ms_1_abc123', title: 'Design', due_at: null, amount: 200, currency: 'EUR', status: 'paid', completed_at: ts, notes: '' }],
    tasks: [], revisions: [],
    completion_evidence: [
      { id: 'evd_1_abc123', type: 'deliverable_file', reference: 's3://example/landing-v1.zip', summary: 'Delivered landing page archive', verified_at: ts },
    ],
    status_history: [], closure: { closed_at: ts, outcome: 'completed', client_satisfaction_note: '', lessons_learned: '' },
    created_at: ts, updated_at: ts,
  });
  store.payments.push(
    { id: 'fpay_444444444444', project_id: 'fproj_333333333333', milestone_id: 'ms_1_abc123', amount: 200, amount_paid: 200, currency: 'EUR', status: 'paid', bookkeeping_only: true, invoiced_at: ts, due_at: ts, paid_at: ts, method_note: '', reference_note: '', created_at: ts, updated_at: ts },
    { id: 'fpay_555555555555', project_id: 'fproj_333333333333', milestone_id: null, amount: 300, amount_paid: 0, currency: 'USD', status: 'scheduled', bookkeeping_only: true, invoiced_at: null, due_at: '2026-12-10T00:00:00.000Z', paid_at: null, method_note: '', reference_note: '', created_at: ts, updated_at: ts },
  );
  return store;
}

test('invoice data: bookkeeping_only, per-currency isolation, deterministic totals', () => {
  const store = fixtureStore();
  const inv = generateFreelanceInvoiceData(store, { id: 'fproj_333333333333' });
  assert.equal(inv.bookkeeping_only, true);
  assert.equal(inv.external_send, false);
  assert.match(inv.note, /Bookkeeping record only/);
  assert.match(inv.note, /Not a tax filing/);
  assert.equal(inv.currency, 'EUR');
  assert.equal(inv.totals_by_currency.EUR.total_billed, 200);
  assert.equal(inv.totals_by_currency.EUR.paid, 200);
  assert.equal(inv.totals_by_currency.USD.total_billed, 300);
  assert.equal(inv.totals_by_currency.USD.outstanding, 300);
  assert.ok(inv.line_items.length >= 1);
  assert.equal(inv.project_id, 'fproj_333333333333');
  // selector by payment id
  const byPayment = generateFreelanceInvoiceData(store, { id: 'fpay_555555555555' });
  assert.equal(byPayment.currency, 'USD');
  assert.equal(byPayment.payment_id, 'fpay_555555555555');
  assert.equal(byPayment.bookkeeping_only, true);
  assert.throws(() => generateFreelanceInvoiceData(store, { id: 'nope' }), /No project, payment/);
});

test('invoice export: md/pdf/docx written locally with safe paths', () => {
  const store = fixtureStore();
  const base = tmpWorkspace();
  const out = exportFreelanceInvoice(store, { id: 'fproj_333333333333' }, { outputDir: path.join(base, 'inv'), boundary: base, formats: ['md', 'pdf', 'docx'] });
  assert.equal(out.bookkeeping_only, true);
  assert.equal(out.external_send, false);
  assert.ok(fs.existsSync(out.markdown_path));
  assert.ok(fs.existsSync(out.pdf));
  assert.ok(fs.existsSync(out.docx));
  assert.match(fs.readFileSync(out.markdown_path, 'utf8'), /Bookkeeping Invoice/);
  assert.equal(fs.readFileSync(out.pdf).subarray(0, 4).toString('latin1'), '%PDF');
  assert.equal(fs.readFileSync(out.docx).subarray(0, 2).toString('utf8'), 'PK');
  fs.rmSync(base, { recursive: true, force: true });
});

test('document export rejects traversal, null, UNC, ADS, outside-boundary', () => {
  const store = fixtureStore();
  const base = tmpWorkspace();
  const opts = { outputDir: path.join(base, 'x'), boundary: base };
  assert.throws(() => exportFreelanceInvoice(store, { id: 'fproj_333333333333' }, { ...opts, outputDir: path.join(base, '..', 'escape') }), /traversal|boundary/i);
  assert.throws(() => exportFreelanceInvoice(store, { id: 'fproj_333333333333' }, { ...opts, outputDir: `${base}\0evil` }), /null byte/i);
  assert.throws(() => exportFreelanceInvoice(store, { id: 'fproj_333333333333' }, { outputDir: '\\\\server\\share\\x', boundary: base }), /UNC/i);
  assert.throws(() => exportFreelanceInvoice(store, { id: 'fproj_333333333333' }, { ...opts, outputDir: path.join(base, 'x:stream') }), /ADS/i);
  assert.throws(() => exportFreelanceInvoice(store, { id: 'fproj_333333333333' }, { outputDir: path.join(base, 'x'), boundary: path.join(base, 'sub') }), /boundary/i);
  assert.throws(() => exportFreelanceInvoice(store, { id: 'fproj_333333333333' }, { ...opts, filenameBase: '../evil' }), /separator|traversal/i);
  fs.rmSync(base, { recursive: true, force: true });
});

test('symlink output dir is refused', () => {
  const store = fixtureStore();
  const base = tmpWorkspace();
  const real = path.join(base, 'real');
  fs.mkdirSync(real, { recursive: true });
  const link = path.join(base, 'link-out');
  let made = false;
  try {
    fs.symlinkSync(real, link, 'junction');
    made = true;
  } catch { /* unprivileged Windows may refuse */ }
  if (made) {
    assert.throws(() => exportFreelanceInvoice(store, { id: 'fproj_333333333333' }, { outputDir: link, boundary: base }), /symbolic-link/i);
  }
  fs.rmSync(base, { recursive: true, force: true });
});

test('case study is grounded in verified evidence; missing metrics marked [NOT_RECORDED]', () => {
  const store = fixtureStore();
  const md = generateFreelanceCaseStudy(store, { id: 'fproj_333333333333' });
  assert.match(md, /Case Study/);
  assert.match(md, /Landing Page/);
  assert.match(md, /Build a fast landing page/);
  assert.match(md, /SEO tags/);
  assert.match(md, /s3:\/\/example\/landing-v1\.zip/);
  assert.match(md, /Delivered landing page archive/);
  assert.match(md, /\[NOT_RECORDED\]/);
  // must not fabricate satisfaction outcomes
  assert.doesNotMatch(md, /100% (satisfied|happy)/i);
  assert.match(md, /mission-control\.json/);

  const base = tmpWorkspace();
  const out = exportFreelanceCaseStudy(store, { id: 'fproj_333333333333' }, { outputDir: path.join(base, 'cs'), boundary: base, formats: ['md', 'pdf'] });
  assert.equal(out.external_send, false);
  assert.ok(fs.existsSync(out.markdown_path));
  assert.equal(path.basename(out.markdown_path), 'case-study.md');
  assert.ok(fs.existsSync(out.pdf));
  fs.rmSync(base, { recursive: true, force: true });
});

test('CLI: freelance invoice and case-study preview + export', async () => {
  const ws = tmpWorkspace();
  const home = tmpWorkspace();
  const store = fixtureStore();
  fs.mkdirSync(path.join(ws, 'logs', 'freelance'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'config'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'config', 'guardrails.yaml'), 'dry_run: true\napproval_mode: approve_before_submit\nmax_applications_per_day: 10\n');
  saveFreelanceStore(ws, store, { home, nowIso: '2026-12-01T00:00:00.000Z' });
  const loaded = loadFreelanceStore(ws, { home, allowEmpty: true });
  assert.equal(loaded.store.projects.length, 1);

  const preview = runFreelanceCli(ws, ['invoice', '--id', 'fproj_333333333333', '--json'], { home, cwd: ws });
  assert.equal(preview.exitCode, 0);
  assert.equal(preview.data.bookkeeping_only, true);
  assert.equal(preview.data.currency, 'EUR');

  const outDir = path.join(ws, 'exports');
  const exported = runFreelanceCli(ws, ['invoice', '--id', 'fproj_333333333333', '--format', 'pdf', '--out-dir', outDir, '--json'], { home, cwd: ws });
  assert.equal(exported.exitCode, 0);
  assert.ok(exported.data.pdf && fs.existsSync(exported.data.pdf));

  const csPreview = runFreelanceCli(ws, ['case-study', '--id', 'fproj_333333333333', '--json'], { home, cwd: ws });
  assert.equal(csPreview.exitCode, 0);
  assert.match(csPreview.data.markdown, /\[NOT_RECORDED\]/);

  const csExport = runFreelanceCli(ws, ['case-study', '--id', 'fproj_333333333333', '--format', 'md', '--out-dir', outDir, '--json'], { home, cwd: ws });
  assert.equal(csExport.exitCode, 0);
  assert.ok(fs.existsSync(path.join(outDir, 'case-study.md')));
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});
