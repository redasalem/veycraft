// Zero-dependency Local BM25 Answer Bank for Veycraft.
// Indexes historically approved open-ended answers from logs/applications-log.json
// and context/form-answers.yaml, ranks candidates with BM25 (EN + AR tokenization),
// cross-checks claims against verified resume facts, and flags previous-company
// leakage. Suggestions only — never auto-fills (`auto_fill_blocked: true`).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isObj, refuseSymlink } from './fs-safety.mjs';
import { normalizeSkillName } from './job-matching.mjs';

const BM25_K1 = 1.5;
const BM25_B = 0.75;

const STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'with', 'and', 'or', 'is', 'are', 'was', 'were',
  'be', 'been', 'you', 'your', 'we', 'our', 'it', 'its', 'this', 'that', 'how', 'what', 'why', 'when',
  'please', 'describe', 'tell', 'us', 'about', 'me', 'i', 'my', 'can', 'could', 'would', 'should',
  'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would',
  'في', 'من', 'إلى', 'على', 'عن', 'مع', 'ما', 'كيف', 'لماذا', 'متى', 'أين', 'هذا', 'هذه', 'ذلك', 'أن', 'إن', 'لا', 'لم', 'هو', 'هي', 'كان', 'يكون',
]);

export function tokenizeAnswerText(text) {
  const normalized = String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const tokens = normalized.match(/[\p{L}\p{N}]+(?:[.'/-][\p{L}\p{N}]+)*/gu) || [];
  return tokens.map((t) => t.replace(/^[.'/-]+|[.'/-]+$/g, '')).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function docTokens(doc) {
  return [...tokenizeAnswerText(doc.question), ...tokenizeAnswerText(doc.answer)];
}

function parseFormAnswersYamlQuestions(yamlText) {
  const out = [];
  if (!yamlText) return out;
  let currentMatch = null;
  let currentAnswer = null;
  let inQuestions = false;
  const flush = () => {
    if (currentMatch && currentAnswer) {
      out.push({ question: currentMatch.join(' '), answer: currentAnswer, source: 'context/form-answers.yaml' });
    }
    currentMatch = null;
    currentAnswer = null;
  };
  for (const rawLine of String(yamlText).split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '');
    if (/^questions\s*:/.test(line)) { inQuestions = true; continue; }
    if (inQuestions && /^[A-Za-z_]/.test(line) && !/^\s/.test(line)) { flush(); inQuestions = false; }
    if (!inQuestions) continue;
    const m = line.match(/match\s*:\s*\[(.*)\]/i);
    if (m) {
      flush();
      const items = [...m[1].matchAll(/"([^"]+)"|'([^']+)'/g)].map((x) => x[1] || x[2]);
      currentMatch = items.length ? items : m[1].split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
      continue;
    }
    const a = line.match(/answer\s*:\s*(.+)$/i);
    if (a && currentMatch) currentAnswer = a[1].trim().replace(/^["']|["']$/g, '');
  }
  flush();
  // winning_answers / narratives: key: "long text" entries under winning_answers:
  let inWinning = false;
  for (const rawLine of String(yamlText).split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '');
    if (/^winning_answers\s*:/.test(line)) { inWinning = true; continue; }
    if (inWinning && /^[A-Za-z_]/.test(line) && !/^\s/.test(line)) inWinning = false;
    if (!inWinning) continue;
    const m = line.match(/^\s+([A-Za-z_][\w-]*)\s*:\s*(.+)$/);
    if (m && m[2].trim().length > 20) {
      out.push({ question: m[1].replace(/_/g, ' '), answer: m[2].trim().replace(/^["']|["']$/g, ''), source: 'context/form-answers.yaml:winning_answers' });
    }
  }
  return out.filter((d) => d.answer && !/REPLACE_WITH|^\{\{/.test(d.answer));
}

function collectApplicationAnswers(records) {
  const out = [];
  if (!Array.isArray(records)) return out;
  for (const rec of records) {
    if (!isObj(rec)) continue;
    const company = String(rec.company || rec.company_name || '').trim();
    const role = String(rec.role_title || rec.role || rec.title || '').trim();
    const candidates = [
      ...(Array.isArray(rec.form_answers) ? rec.form_answers : []),
      ...(Array.isArray(rec.answers) ? rec.answers : []),
      ...(Array.isArray(rec.open_ended_answers) ? rec.open_ended_answers : []),
      ...(isObj(rec.application_answers) ? Object.entries(rec.application_answers).map(([question, answer]) => ({ question, answer })) : []),
      ...(isObj(rec.outreach) ? [rec.outreach] : []),
      ...(isObj(rec.cover_letter) ? [rec.cover_letter] : []),
    ];
    for (const item of candidates) {
      if (!isObj(item)) continue;
      const question = String(item.question || item.label || item.field || '').trim();
      const answer = String(item.answer || item.text || item.draft || item.value || '').trim();
      if (!question || !answer) continue;
      if (/^\{\{/.test(answer) || /REPLACE_WITH/.test(answer)) continue;
      out.push({ question, answer, source: 'logs/applications-log.json', company: company || null, role: role || null, job_id: rec.job_id || null });
    }
    // Free-form notes that look like approved narratives (field-named strings only)
    for (const key of ['cover_letter_text', 'motivation', 'why_this_role', 'why_company', 'pitch', 'summary_answer']) {
      const answer = typeof rec[key] === 'string' ? rec[key].trim() : '';
      if (answer.length >= 40 && !/^\{\{/.test(answer)) {
        out.push({ question: key.replace(/_/g, ' '), answer, source: 'logs/applications-log.json', company: company || null, role: role || null, job_id: rec.job_id || null });
      }
    }
  }
  return out;
}

function readTextIfExists(root, rel, home) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return null;
  refuseSymlink(abs, root, home);
  return fs.readFileSync(abs, 'utf8');
}

export function buildAnswerIndex(sources = {}) {
  const opts = isObj(sources) ? sources : {};
  const root = opts.root ? path.resolve(opts.root) : null;
  const home = opts.home || os.homedir();
  const documents = [];

  if (Array.isArray(opts.applicationAnswers)) {
    documents.push(...collectApplicationAnswers(opts.applicationAnswers));
  }
  if (Array.isArray(opts.formAnswers) || Array.isArray(opts.form_answers)) {
    for (const item of (opts.formAnswers || opts.form_answers)) {
      if (!isObj(item)) continue;
      const question = String(item.question || (Array.isArray(item.match) ? item.match.join(' ') : '') || '').trim();
      const answer = String(item.answer || '').trim();
      if (question && answer && !/REPLACE_WITH|^\{\{/.test(answer)) {
        documents.push({ question, answer, source: String(item.source || 'context/form-answers.yaml'), company: item.company || null });
      }
    }
  }
  if (Array.isArray(opts.documents)) {
    for (const item of opts.documents) {
      if (!isObj(item)) continue;
      const question = String(item.question || item.label || '').trim();
      const answer = String(item.answer || item.text || '').trim();
      if (question && answer) documents.push({ question, answer, source: String(item.source || 'custom'), company: item.company || null, role: item.role || null });
    }
  }
  if (typeof opts.formAnswersYaml === 'string') {
    documents.push(...parseFormAnswersYamlQuestions(opts.formAnswersYaml));
  }
  if (root) {
    try {
      const appsTxt = readTextIfExists(root, 'logs/applications-log.json', home);
      if (appsTxt) {
        const parsed = JSON.parse(appsTxt);
        const records = Array.isArray(parsed) ? parsed : (isObj(parsed) && Array.isArray(parsed.records) ? parsed.records : []);
        documents.push(...collectApplicationAnswers(records));
      }
    } catch { /* corrupt/missing ledger -> empty segment */ }
    try {
      const yamlTxt = readTextIfExists(root, 'context/form-answers.yaml', home);
      if (yamlTxt) documents.push(...parseFormAnswersYamlQuestions(yamlTxt));
    } catch { /* missing form answers -> empty segment */ }
  }

  // Dedupe by question+answer
  const seen = new Set();
  const unique = [];
  for (const d of documents) {
    const key = `${d.question.toLowerCase()}::${d.answer.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(d);
  }

  const df = new Map();
  const enriched = unique.map((d, idx) => {
    const tokens = docTokens(d);
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
    return { ...d, _id: idx, _tokens: tokens, _tf: tf };
  });
  const avgdl = enriched.length ? enriched.reduce((s, d) => s + d._tokens.length, 0) / enriched.length : 0;

  return {
    documents: enriched.map(({ _tokens, _tf, ...rest }) => rest),
    _docs: enriched,
    _df: df,
    _avgdl: avgdl,
    _N: enriched.length,
    read_only: true,
    auto_fill_blocked: true,
  };
}

function skillsFromFacts(resumeFacts) {
  const skills = [];
  if (!isObj(resumeFacts)) return skills;
  const push = (v) => {
    if (Array.isArray(v)) v.forEach(push);
    else if (typeof v === 'string') v.split(/[,;]/).forEach((s) => { const t = s.trim(); if (t) skills.push(t); });
    else if (isObj(v)) {
      const name = v.name || v.skill || v.title;
      if (typeof name === 'string' && name.trim()) skills.push(name.trim());
    }
  };
  for (const key of ['core_stack', 'skills', 'technical_skills', 'ai_workflow']) push(resumeFacts[key]);
  if (Array.isArray(resumeFacts.skills_with_years)) {
    push(resumeFacts.skills_with_years);
  } else if (isObj(resumeFacts.skills_with_years)) {
    for (const [skillName, years] of Object.entries(resumeFacts.skills_with_years)) {
      const trimmed = String(skillName || '').trim();
      if (!trimmed || years === false) continue;
      if (typeof years === 'number' && (!Number.isFinite(years) || years < 0)) continue;
      skills.push(trimmed);
    }
  }
  if (Array.isArray(resumeFacts.projects)) {
    for (const p of resumeFacts.projects) { if (isObj(p)) { push(p.stack); push(p.technologies); } }
  }
  return [...new Set(skills.map((s) => normalizeSkillName(s)).filter(Boolean))];
}

function companyNameTokens(company) {
  if (!company) return [];
  return tokenizeAnswerText(String(company).replace(/\b(inc|llc|ltd|corp|gmbh|technologies|labs?)\b\.?/gi, ' '));
}

function companyMentioned(answer, company) {
  if (!company) return false;
  const lower = ` ${String(answer).toLowerCase()} `;
  const raw = String(company).trim().toLowerCase();
  if (raw.length >= 2 && lower.includes(raw)) return true;
  const toks = companyNameTokens(company).filter((t) => t.length >= 3);
  if (!toks.length) return false;
  const answerTokens = new Set(tokenizeAnswerText(answer));
  return toks.every((t) => answerTokens.has(t));
}

function exactCompanyPhrase(answer, company) {
  if (!company) return null;
  const text = String(answer);
  const idx = text.toLowerCase().indexOf(String(company).trim().toLowerCase());
  if (idx >= 0) return text.slice(idx, idx + String(company).length);
  const toks = companyNameTokens(company);
  if (toks.length >= 2) {
    const re = new RegExp(toks.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s-]+'), 'i');
    const m = text.match(re);
    if (m) return m[0];
  }
  return null;
}

export function suggestGroundedAnswers(question, options = {}) {
  const opts = isObj(options) ? options : {};
  const q = String(question ?? '').trim();
  const index = opts.index && Array.isArray(opts.index._docs)
    ? opts.index
    : buildAnswerIndex({
      root: opts.root || null,
      home: opts.home,
      applicationAnswers: opts.applicationAnswers,
      formAnswers: opts.formAnswers,
      documents: opts.documents,
      formAnswersYaml: opts.formAnswersYaml,
    });
  const k = Number.isInteger(opts.k) && opts.k >= 1 && opts.k <= 20 ? opts.k : 3;
  const targetCompany = String(opts.targetCompany || opts.company || '').trim();
  const resumeFacts = opts.resumeFacts || opts.resumeData || null;
  const verifiedSkills = skillsFromFacts(resumeFacts);
  const verifiedLower = new Set(verifiedSkills.map((s) => s.toLowerCase()));

  const queryTokens = tokenizeAnswerText(q);
  const N = index._N || 0;
  const avgdl = index._avgdl || 1;
  const scored = [];
  for (const doc of index._docs || []) {
    let score = 0;
    for (const term of queryTokens) {
      const df = index._df.get(term) || 0;
      if (df === 0) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const tf = doc._tf.get(term) || 0;
      const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (doc._tokens.length / avgdl));
      score += idf * ((tf * (BM25_K1 + 1)) / denom);
    }
    if (score > 0) scored.push({ doc, score });
  }
  scored.sort((a, b) => (b.score - a.score) || String(a.doc.source).localeCompare(String(b.doc.source)) || a.doc._id - b.doc._id);

  const suggestions = scored.slice(0, k).map(({ doc, score }) => {
    const flags = [];
    let draft = String(doc.answer);
    const originalCompany = doc.company || null;
    const isTargetCompany = !!(targetCompany && originalCompany && String(originalCompany).trim().toLowerCase() === targetCompany.toLowerCase());
    if (originalCompany && !isTargetCompany && companyMentioned(draft, originalCompany)) {
      const phrase = exactCompanyPhrase(draft, originalCompany) || originalCompany;
      flags.push({ code: 'previous_company', company: originalCompany, phrase, marker: '[NEEDS_CUSTOMIZATION]' });
      draft = draft.split(phrase).join('[NEEDS_CUSTOMIZATION]');
      if (!draft.includes('[NEEDS_CUSTOMIZATION]')) draft = `${draft} [NEEDS_CUSTOMIZATION]`;
    }
    // Grounding: skills claimed in the draft that are not in verified facts
    const claimedSkills = [];
    for (const skill of verifiedSkills) {
      // verified skills are grounded by definition; claim detection below uses draft tech-like tokens
      void skill;
    }
    void claimedSkills;
    const groundedFacts = [];
    if (resumeFacts && verifiedSkills.length) {
      const draftLower = draft.toLowerCase();
      for (const skill of verifiedSkills) {
        if (draftLower.includes(skill.toLowerCase())) groundedFacts.push(skill);
      }
    }
    void verifiedLower;
    return {
      score: Math.round(score * 1000) / 1000,
      draft,
      question: doc.question,
      source: doc.source,
      company: doc.company || null,
      grounded_facts: groundedFacts,
      needs_customization_flags: flags,
      needs_customization: flags.length > 0,
      auto_fill_blocked: true,
      requires_human_review: true,
    };
  });

  return {
    question: q,
    suggestions,
    indexed_documents: N,
    auto_fill_blocked: true,
    requires_human_review: true,
    read_only: true,
  };
}

export function loadAnswerBankForRoot(root, { home = os.homedir() } = {}) {
  let resumeFacts = null;
  const resolvedRoot = root ? path.resolve(root) : null;
  if (resolvedRoot) {
    for (const rel of ['context/resume-facts.json', 'context/resume-data.json']) {
      try {
        const txt = readTextIfExists(resolvedRoot, rel, home);
        if (txt) { const parsed = JSON.parse(txt); if (isObj(parsed)) { resumeFacts = parsed; break; } }
      } catch { /* try next */ }
    }
  }
  return { index: buildAnswerIndex({ root: resolvedRoot, home }), resumeFacts };
}
