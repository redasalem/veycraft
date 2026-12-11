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

const { computeOutcomeCalibration, MIN_SAMPLE_SIZE } = await import(
  pathToFileURL(path.join(BIN_DIR, 'outcome-calibration.mjs')).href
);

function tmpWs() { return fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-calibration-')); }

test('missing files return empty/zeroed segments without creating files', () => {
  const ws = tmpWs();
  const home = tmpWs();
  const cal = computeOutcomeCalibration({ root: ws, home });
  assert.equal(cal.read_only, true);
  assert.equal(cal.auto_weight_mutation, false);
  assert.equal(cal.min_sample_size, 5);
  assert.equal(MIN_SAMPLE_SIZE, 5);
  for (const domain of ['jobs', 'freelance', 'marketing']) {
    const seg = cal.domains[domain];
    assert.equal(seg.exists, false, domain);
    assert.equal(seg.sample_size, 0, domain);
    assert.equal(seg.sufficient, false, domain);
    assert.equal(seg.status, 'early_signal_low_n', domain);
    assert.equal(seg.response_rate.rate_pct, null, domain);
    assert.equal(seg.conversion_rate.rate_pct, null, domain);
  }
  assert.equal(fs.existsSync(path.join(ws, 'logs')), false, 'must not create logs/');
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('MIN_N=5 threshold across jobs/freelance/marketing with per-segment flags', () => {
  const ws = tmpWs();
  const home = tmpWs();
  fs.mkdirSync(path.join(ws, 'logs', 'freelance'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'logs', 'marketing', 'acme'), { recursive: true });

  // Jobs: 6 submitted (sufficient), 2 interview (response) — platform split
  const jobs = [
    ...Array.from({ length: 4 }, (_, i) => ({ job_id: `gh-${i}`, platform: 'greenhouse', status: 'applied' })),
    { job_id: 'gh-9', platform: 'greenhouse', status: 'interview' },
    { job_id: 'lv-1', platform: 'lever', status: 'applied' },
  ];
  fs.writeFileSync(path.join(ws, 'logs', 'applications-log.json'), JSON.stringify(jobs));

  // Freelance: 5 submitted proposals, 1 accepted
  const ts = '2026-12-01T00:00:00.000Z';
  const mkProposal = (n, status) => ({
    id: `fprp_${String(n).repeat(12).slice(0, 12)}`, opportunity_id: 'fopp_111111111111', client_id: null, status,
    currency: 'USD', versions: [{ version: 1 }], approval: { required: true, approved: false, approval_payload_sha256: null },
    offered_price: 100, deliverables: [], exclusions: [], pricing_model: 'fixed', expected_delivery_days: null, expected_delivery_at: null,
  });
  fs.writeFileSync(path.join(ws, 'logs', 'freelance', 'mission-control.json'), JSON.stringify({
    schema_version: '1.0', owner_scope: 'owner', created_at: ts, updated_at: ts,
    opportunities: [{ id: 'fopp_111111111111', source_key: 'a', fingerprint: 'upwork::a', title: 'T', platform: 'upwork', url: null, category: 'web', description: '', required_skills: [], budget: { type: 'fixed', min: 100, max: 100, currency: 'USD', period: 'project' }, deadline_days: null, deadline_at: null, client_id: null, status: 'shortlisted', rejection_reason: null, lost_reason: null, intelligence: null, status_history: [], provenance: { created_at: ts, updated_at: ts, source: 'test', migrated_from_legacy: false }, notes: '' }],
    clients: [],
    proposals: [mkProposal(1, 'accepted'), mkProposal(2, 'submitted'), mkProposal(3, 'submitted'), mkProposal(4, 'shortlisted'), mkProposal(5, 'submitted')],
    conversations: [], projects: [], payments: [],
  }));

  // Marketing: 2 published on x (early), 6 published on linkedin (sufficient)
  const campaigns = [
    ...Array.from({ length: 2 }, (_, i) => ({ id: `x-${i}`, platform: 'x', status: 'published', metrics: { impressions: 10, clicks: 1, replies: 0, signups_or_leads: 0 } })),
    ...Array.from({ length: 6 }, (_, i) => ({ id: `li-${i}`, platform: 'linkedin', status: 'published', metrics: { impressions: 20, clicks: 2, replies: 1, signups_or_leads: 1 } })),
  ];
  fs.writeFileSync(path.join(ws, 'logs', 'marketing', 'acme', 'campaigns.json'), JSON.stringify({ campaigns }));

  const cal = computeOutcomeCalibration({ root: ws, home, nowIso: ts });
  assert.equal(cal.auto_weight_mutation, false);
  assert.equal(cal.domains.jobs.sample_size, 6);
  assert.equal(cal.domains.jobs.sufficient, true);
  assert.equal(cal.domains.jobs.status, 'sufficient');
  assert.notEqual(cal.domains.jobs.response_rate.rate_pct, null);
  assert.equal(cal.domains.jobs.by_platform.greenhouse.status, 'sufficient');
  assert.equal(cal.domains.jobs.by_platform.lever.sample_size, 1);

  assert.equal(cal.domains.freelance.sample_size, 5);
  assert.equal(cal.domains.freelance.sufficient, true);
  assert.equal(cal.domains.freelance.bookkeeping_only, true);
  assert.equal(cal.domains.freelance.conversion_rate.rate_pct, 20);

  assert.equal(cal.domains.marketing.sample_size, 8);
  assert.equal(cal.domains.marketing.by_platform.x.status, 'early_signal_low_n');
  assert.equal(cal.domains.marketing.by_platform.x.sufficient, false);
  assert.equal(cal.domains.marketing.by_platform.linkedin.status, 'sufficient');
  assert.equal(cal.domains.marketing.totals.published, 8);
  assert.equal(cal.domains.marketing.totals.impressions, 140);
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('below-threshold segments suppress rates (no auto weight mutation)', () => {
  const ws = tmpWs();
  const home = tmpWs();
  fs.mkdirSync(path.join(ws, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'logs', 'applications-log.json'), JSON.stringify([
    { job_id: 'a-1', platform: 'lever', status: 'interview' },
  ]));
  const cal = computeOutcomeCalibration({ root: ws, home });
  assert.equal(cal.domains.jobs.sample_size, 1);
  assert.equal(cal.domains.jobs.response_rate.rate_pct, null);
  assert.equal(cal.domains.jobs.response_rate.status, 'early_signal_low_n');
  assert.equal(cal.auto_weight_mutation, false);
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});
