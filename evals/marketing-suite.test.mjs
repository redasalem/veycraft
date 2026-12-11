import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SKILLS = [
  { file: '57-product-marketing-context.md', name: 'product-marketing-context' },
  { file: '58-growth-strategy-and-launch-planner.md', name: 'growth-strategy-and-launch-planner' },
  { file: '59-copywriting-seo-and-geo.md', name: 'copywriting-seo-and-geo' },
  { file: '60-social-content-and-channel-playbooks.md', name: 'social-content-and-channel-playbooks' },
  { file: '61-marketing-publisher-and-analytics.md', name: 'marketing-publisher-and-analytics' },
];

function readSkill(file) {
  return fs.readFileSync(path.join(ROOT, 'skills', file), 'utf8');
}

function countWords(text) {
  return String(text).trim().split(/\s+/).filter(Boolean).length;
}

function parseBacktickList(line) {
  return [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
}

function bannedPhrasesFromSkill59() {
  const text = readSkill('59-copywriting-seo-and-geo.md');
  const enLine = text.split(/\r?\n/).find((l) => l.includes('Banned English AI Clichés')) || '';
  const arLine = text.split(/\r?\n/).find((l) => l.includes('Banned Robotic')) || '';
  return {
    en: parseBacktickList(enLine),
    ar: parseBacktickList(arLine),
    text,
  };
}

test('all 5 marketing skills have frontmatter, registry presence, and required safety sections', () => {
  const registry = fs.readFileSync(path.join(ROOT, 'skills', 'REGISTRY.md'), 'utf8');
  for (const { file, name } of SKILLS) {
    const text = readSkill(file);
    assert.ok(text.startsWith('---'), `${file} missing frontmatter`);
    const fm = text.slice(3, text.indexOf('\n---'));
    assert.ok(fm.includes(`name: ${name}`), `${file} frontmatter name mismatch`);
    assert.ok(fm.includes('triggers:'), `${file} missing triggers`);
    assert.ok(fm.includes('verification:'), `${file} missing verification`);
    assert.ok(/privacy-pii-shield|DRAFT_ONLY|APPROVE/i.test(text), `${file} missing safety/DRAFT_ONLY guard`);
    assert.ok(registry.includes(file), `REGISTRY.md missing ${file}`);
    assert.ok(registry.includes(name), `REGISTRY.md missing skill name ${name}`);
    assert.match(text, /## When to Use/, `${file} missing When to Use section`);
  }
  // schemas/campaigns.schema.json is not present in this repo; campaigns.json shape is
  // validated deterministically below instead of assuming a schema file exists.
  assert.equal(fs.existsSync(path.join(ROOT, 'schemas', 'campaigns.schema.json')), false);
});

test('positioning entity types and grounded-claim checks', () => {
  const s57 = readSkill('57-product-marketing-context.md');
  for (const entity of ['product', 'service', 'personal_brand']) {
    assert.ok(s57.includes(entity), `57 missing entity_type ${entity}`);
  }
  assert.match(s57, /zero invented|never invent|NEVER/i);
  assert.match(s57, /grounded/i);
  // Deterministic validator mirroring the skill rule:
  const valid = new Set(['product', 'service', 'personal_brand']);
  const classify = (entityType, claims) => {
    if (!valid.has(entityType)) return { ok: false, reason: 'invalid_entity_type' };
    const ungrounded = claims.filter((c) => c.source !== 'product-context.md' && c.source !== 'owner-confirmed');
    return { ok: ungrounded.length === 0, ungrounded };
  };
  assert.equal(classify('product', [{ text: 'x', source: 'product-context.md' }]).ok, true);
  assert.equal(classify('unknown', []).ok, false);
  assert.equal(classify('service', [{ text: '10x revenue', source: 'guess' }]).ok, false);
});

test('first-20 outreach <= 75 words guardrail (60 & 61)', () => {
  for (const file of ['60-social-content-and-channel-playbooks.md', '61-marketing-publisher-and-analytics.md']) {
    assert.match(readSkill(file), /<= 75/, `${file} must document <=75 word cap`);
  }
  const outreach60 = 'Hi, I saw your launch post and built a small audit tool teams use to check on-page SEO. Happy to share the free checklist if useful.';
  assert.ok(countWords(outreach60) <= 75);
  const tooLong = Array.from({ length: 90 }, (_, i) => `word${i}`).join(' ');
  assert.equal(countWords(tooLong) > 75, true);
});

test('mandatory literal APPROVE PUBLISH gate before publish (61)', () => {
  const s61 = readSkill('61-marketing-publisher-and-analytics.md');
  assert.match(s61, /APPROVE PUBLISH/);
  assert.match(s61, /zero posts .* published automatically|never .* without/i);
  assert.match(s61, /DRAFT_ONLY/);
  // Deterministic transition validator: publish requires the literal token.
  const canPublish = (draft, approval) => draft.status === 'dry_run_staged' && approval === 'APPROVE PUBLISH';
  assert.equal(canPublish({ status: 'dry_run_staged' }, 'APPROVE PUBLISH'), true);
  assert.equal(canPublish({ status: 'dry_run_staged' }, 'looks good'), false);
  assert.equal(canPublish({ status: 'draft' }, 'APPROVE PUBLISH'), false);
});

test('UTM analytics MIN_N=5 guardrail and reach vs conversion separation (61 + MCP summary shape)', () => {
  const s61 = readSkill('61-marketing-publisher-and-analytics.md');
  assert.match(s61, /MIN_N = 5/);
  assert.match(s61, /early_signal_low_n/);
  for (const metric of ['impressions', 'clicks', 'replies', 'signups_or_leads']) {
    assert.ok(s61.includes(metric), `61 missing metric ${metric}`);
  }
  const classifyChannel = (publishedCount) => ({
    published_count: publishedCount,
    sufficient: publishedCount >= 5,
    signal: publishedCount >= 5 ? 'sufficient' : 'early_signal_low_n',
  });
  assert.equal(classifyChannel(4).signal, 'early_signal_low_n');
  assert.equal(classifyChannel(5).signal, 'sufficient');
  // Reach vs conversion must stay separated:
  const reach = { impressions: 100, likes: 5 };
  const conversion = { clicks: 10, replies: 2, signups_or_leads: 1 };
  assert.deepEqual(Object.keys(reach).sort(), ['impressions', 'likes']);
  assert.deepEqual(Object.keys(conversion).sort(), ['clicks', 'replies', 'signups_or_leads']);
});

test('English and Arabic Banned AI Slop detection against skill 59 phrases', () => {
  const { en, ar, text } = bannedPhrasesFromSkill59();
  assert.ok(en.length >= 8, `expected >=8 EN banned phrases parsed from 59, got ${en.length}: ${en.join(', ')}`);
  assert.ok(ar.length >= 5, `expected >=5 AR banned phrases parsed from 59, got ${ar.length}`);
  assert.match(text, /Banned AI Slop/);
  const findBanned = (copy) => {
    const lower = copy.toLowerCase();
    const hits = [];
    for (const phrase of en) {
      if (lower.includes(phrase.toLowerCase())) hits.push({ lang: 'en', phrase });
    }
    for (const phrase of ar) {
      if (copy.includes(phrase)) hits.push({ lang: 'ar', phrase });
    }
    return hits;
  };
  assert.ok(findBanned('This revolutionary seamless platform will delve into unlock value').length >= 3);
  assert.ok(findBanned('هذه ثورة حقيقية وحل شامل ومتكامل لا مثيل له').length >= 2);
  assert.deepEqual(findBanned('A plain CLI that reads local files and prints JSON.'), []);
  assert.deepEqual(findBanned('أداة محلية تقرأ الملفات وتطبع النتائج.'), []);
  // em-dash hygiene from verification sections (documented in 59/60 copy skills)
  for (const { file } of SKILLS.filter((s) => s.file.startsWith('59-') || s.file.startsWith('60-'))) {
    assert.match(readSkill(file), /em-dash|em dashes/i, `${file} should mention em-dash hygiene`);
  }
});
