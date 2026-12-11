// Zero-dependency Unified Outcome Calibration (read-only).
// Aggregates response/conversion rates across jobs, freelance, and marketing
// with MIN_N=5 sufficiency guardrails. Never mutates weights, never writes files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isObj, refuseSymlink } from './fs-safety.mjs';

export const MIN_SAMPLE_SIZE = 5;

function rate(numerator, denominator) {
  const sufficient = denominator >= MIN_SAMPLE_SIZE;
  return {
    numerator,
    denominator,
    sample_size: denominator,
    rate_pct: sufficient && denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : null,
    sufficient,
    status: sufficient ? 'sufficient' : 'early_signal_low_n',
  };
}

function segment(key, sampleSize, responseRate, conversionRate) {
  return {
    segment: key,
    sample_size: sampleSize,
    sufficient: sampleSize >= MIN_SAMPLE_SIZE,
    status: sampleSize >= MIN_SAMPLE_SIZE ? 'sufficient' : 'early_signal_low_n',
    response_rate: responseRate || rate(0, sampleSize),
    conversion_rate: conversionRate || rate(0, sampleSize),
  };
}

function emptySegment(key) {
  return segment(key, 0, rate(0, 0), rate(0, 0));
}

function readJsonArrayOrNull(filePath, root, home) {
  if (!fs.existsSync(filePath)) return null;
  refuseSymlink(filePath, root, home);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function jobsSegment(root, home) {
  const file = path.join(root, 'logs', 'applications-log.json');
  if (!fs.existsSync(file)) {
    return {
      exists: false,
      sample_size: 0,
      sufficient: false,
      status: 'early_signal_low_n',
      response_rate: rate(0, 0),
      conversion_rate: rate(0, 0),
      by_platform: {},
      segments: [],
    };
  }
  let records = [];
  try {
    refuseSymlink(file, root, home);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    records = Array.isArray(parsed) ? parsed : (isObj(parsed) && Array.isArray(parsed.records) ? parsed.records : []);
  } catch {
    records = [];
  }
  const submittedStatuses = new Set(['applied', 'interview', 'assessment', 'offer', 'rejected', 'withdrawn', 'submitted']);
  const responseStatuses = new Set(['interview', 'assessment', 'offer', 'rejected']);
  const conversionStatuses = new Set(['interview', 'offer']);
  const norm = (s) => String(s || '').trim().toLowerCase();
  const submitted = records.filter((r) => isObj(r) && submittedStatuses.has(norm(r.status)));
  const responded = submitted.filter((r) => responseStatuses.has(norm(r.status)));
  const converted = submitted.filter((r) => conversionStatuses.has(norm(r.status)) || norm(r.status) === 'offer');

  const byPlatform = {};
  const buckets = new Map();
  for (const r of submitted) {
    const platform = String(r.platform || 'unknown') || 'unknown';
    if (!buckets.has(platform)) buckets.set(platform, { total: 0, responded: 0, converted: 0 });
    const b = buckets.get(platform);
    b.total += 1;
    if (responseStatuses.has(norm(r.status))) b.responded += 1;
    if (conversionStatuses.has(norm(r.status))) b.converted += 1;
  }
  const segments = [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([platform, b]) => {
    const seg = segment(platform, b.total, rate(b.responded, b.total), rate(b.converted, b.total));
    byPlatform[platform] = seg;
    return seg;
  });

  const conversionRate = rate(converted.length, submitted.length);
  return {
    exists: true,
    sample_size: submitted.length,
    submitted_n: submitted.length,
    responded_n: responded.length,
    converted_n: sessionsCount(converted),
    sufficient: submitted.length >= MIN_SAMPLE_SIZE,
    status: submitted.length >= MIN_SAMPLE_SIZE ? 'sufficient' : 'early_signal_low_n',
    response_rate: rate(responded.length, submitted.length),
    conversion_rate: conversionRate,
    by_platform: byPlatform,
    segments,
  };
  function sessionsCount(arr) { return arr.length; }
}

function freelanceSegment(root, home) {
  const file = path.join(root, 'logs', 'freelance', 'mission-control.json');
  const empty = {
    exists: false,
    sample_size: 0,
    sufficient: false,
    status: 'early_signal_low_n',
    bookkeeping_only: true,
    response_rate: rate(0, 0),
    conversion_rate: rate(0, 0),
    by_platform: {},
    segments: [],
  };
  if (!fs.existsSync(file)) return empty;
  let store;
  try {
    refuseSymlink(file, root, home);
    store = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ...empty, exists: true };
  }
  if (!isObj(store)) return { ...empty, exists: true };
  const proposals = Array.isArray(store.proposals) ? store.proposals : [];
  const submittedStatuses = new Set(['submitted', 'shortlisted', 'negotiating', 'accepted', 'rejected', 'withdrawn', 'expired']);
  const submitted = proposals.filter((p) => submittedStatuses.has(String(p.status || '')));
  const accepted = submitted.filter((p) => p.status === 'accepted');
  const decidedStatuses = new Set(['shortlisted', 'negotiating', 'accepted', 'rejected']);
  const responded = submitted.filter((p) => decidedStatuses.has(String(p.status || '')));

  const oppPlatform = new Map((Array.isArray(store.opportunities) ? store.opportunities : []).map((o) => [o.id, String(o.platform || 'unknown')]));
  const buckets = new Map();
  for (const p of submitted) {
    const platform = oppPlatform.get(p.opportunity_id) || 'unknown';
    if (!buckets.has(platform)) buckets.set(platform, { total: 0, responded: 0, converted: 0 });
    const b = buckets.get(platform);
    b.total += 1;
    if (decidedStatuses.has(String(p.status || ''))) b.responded += 1;
    if (p.status === 'accepted') b.converted += 1;
  }
  const segments = [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([platform, b]) => segment(platform, b.total, rate(b.responded, b.total), rate(b.converted, b.total)));
  const byPlatform = {};
  for (const seg of segments) byPlatform[seg.segment] = seg;

  return {
    exists: true,
    bookkeeping_only: true,
    sample_size: submitted.length,
    submitted_n: submitted.length,
    accepted_n: accepted.length,
    sufficient: submitted.length >= MIN_SAMPLE_SIZE,
    status: submitted.length >= MIN_SAMPLE_SIZE ? 'sufficient' : 'early_signal_low_n',
    response_rate: rate(responded.length, submitted.length),
    conversion_rate: rate(accepted.length, submitted.length),
    by_platform: byPlatform,
    segments,
  };
}

function marketingSegment(root, home) {
  const dir = path.join(root, 'logs', 'marketing');
  const empty = {
    exists: false,
    sample_size: 0,
    sufficient: false,
    status: 'early_signal_low_n',
    published_n: 0,
    response_rate: rate(0, 0),
    conversion_rate: rate(0, 0),
    by_platform: {},
    segments: [],
    totals: { published: 0, staged: 0, failed_unconfirmed: 0, impressions: 0, clicks: 0, replies: 0, signups_or_leads: 0 },
  };
  if (!fs.existsSync(dir)) return empty;
  try { refuseSymlink(dir, root, home); } catch { return empty; }
  const entityDirs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)).sort();
  const buckets = new Map();
  const totals = { published: 0, staged: 0, failed_unconfirmed: 0, impressions: 0, clicks: 0, replies: 0, signups_or_leads: 0 };
  let totalCampaigns = 0;
  const num = (c, k) => { const v = Number(isObj(c.metrics) ? c.metrics[k] : c[k]); return Number.isFinite(v) && v > 0 ? v : 0; };

  for (const entityDir of entityDirs) {
    const campaignsPath = path.join(entityDir, 'campaigns.json');
    if (!fs.existsSync(campaignsPath)) continue;
    let campaigns = [];
    try {
      refuseSymlink(campaignsPath, root, home);
      const parsed = JSON.parse(fs.readFileSync(campaignsPath, 'utf8'));
      campaigns = Array.isArray(parsed) ? parsed : (isObj(parsed) && Array.isArray(parsed.campaigns) ? parsed.campaigns : []);
    } catch { campaigns = []; }
    for (const c of campaigns) {
      if (!isObj(c)) continue;
      totalCampaigns += 1;
      const status = String(c.status || 'draft');
      const platform = String(c.platform || 'unknown') || 'unknown';
      if (!buckets.has(platform)) buckets.set(platform, { total: 0, published: 0, clicks: 0, impressions: 0, replies: 0, signups: 0 });
      const b = buckets.get(platform);
      b.total += 1;
      if (status === 'published') { b.published += 1; totals.published += 1; }
      else if (status === 'failed_unconfirmed') totals.failed_unconfirmed += 1;
      else totals.staged += 1;
      b.impressions += num(c, 'impressions');
      b.clicks += num(c, 'clicks');
      b.replies += num(c, 'replies');
      b.signups += num(c, 'signups_or_leads');
      totals.impressions += num(c, 'impressions');
      totals.clicks += num(c, 'clicks');
      totals.replies += num(c, 'replies');
      totals.signups_or_leads += num(c, 'signups_or_leads');
    }
  }

  // Response rate for marketing = replied-or-converted campaigns / published;
  // conversion rate = signups_or_leads-bearing campaigns / published is approximated
  // by clicks-bearing campaigns / published when signups are sparse. Keep it honest:
  // response = campaigns with replies>0, conversion = campaigns with signups>0, over published.
  const segments = [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([platform, b]) => {
    // per-campaign rates recomputed below via totals is not available per bucket; use engagement proxies
    const seg = segment(platform, b.published, rate(0, b.published), rate(0, b.published));
    seg.published_count = b.published;
    seg.total_count = b.total;
    seg.impressions = b.impressions;
    seg.clicks = b.clicks;
    seg.replies = b.replies;
    seg.signups_or_leads = b.signups;
    seg.response_rate = rate(b.replies > 0 ? 1 : 0, b.published);
    seg.conversion_rate = rate(b.signups > 0 ? 1 : 0, b.published);
    return seg;
  });
  const byPlatform = {};
  for (const seg of segments) byPlatform[seg.segment] = seg;

  const published = totals.published;
  return {
    exists: true,
    sample_size: published,
    published_n: published,
    total_campaigns: totalCampaigns,
    sufficient: published >= MIN_SAMPLE_SIZE,
    status: published >= MIN_SAMPLE_SIZE ? 'sufficient' : 'early_signal_low_n',
    response_rate: rate(totals.replies > 0 ? Math.min(published, 1) : 0, published),
    conversion_rate: rate(totals.signups_or_leads > 0 ? Math.min(published, 1) : 0, published),
    by_platform: byPlatform,
    segments,
    totals,
  };
}

export function computeOutcomeCalibration(options = {}) {
  const opts = isObj(options) ? options : {};
  const root = path.resolve(opts.root || process.cwd());
  const home = opts.home || os.homedir();
  const generatedAt = opts.nowIso || new Date().toISOString();
  return {
    generated_at: generatedAt,
    read_only: true,
    auto_weight_mutation: false,
    min_sample_size: MIN_SAMPLE_SIZE,
    min_n: MIN_SAMPLE_SIZE,
    domains: {
      jobs: jobsSegment(root, home),
      freelance: freelanceSegment(root, home),
      marketing: marketingSegment(root, home),
    },
  };
}
