// Zero-dependency Interview Prep Package Generator (RFC 5545 iCalendar + grounded Markdown dossier).
// Local atomic export only; zero network calls; zero auto-send; skills/projects cited
// strictly from supplied resumeFacts / resumeData (never fabricated).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isObj, isWithinDir, refuseSymlink, writeAtomic } from './fs-safety.mjs';
import { normalizeSkillName, findSkillMentionInText } from './job-matching.mjs';

// ---------------- RFC 5545 text escaping & line folding ----------------

export function escapeIcsText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

export function foldIcsLine(line) {
  const text = String(line ?? '');
  if (Buffer.byteLength(text, 'utf8') <= 75) return text;
  const segments = [];
  let current = '';
  let currentBytes = 0;
  let limit = 75; // first line: up to 75 octets; continuation lines: 1 leading space + up to 74 octets of content
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + b > limit) {
      segments.push(current);
      current = ch;
      currentBytes = b;
      limit = 74;
    } else {
      current += ch;
      currentBytes += b;
    }
  }
  segments.push(current);
  return segments.join('\r\n ');
}

// ---------------- iCalendar generation ----------------

function parseInviteDate(value) {
  if (value === undefined || value === null || value === '') return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  return new Date(ms);
}

function formatIcsUtc(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function inviteUid(invite, start) {
  if (typeof invite.uid === 'string' && invite.uid.trim()) return invite.uid.trim();
  const seed = `${invite.company || ''}|${invite.role_title || invite.role || invite.title || ''}|${start.toISOString()}`;
  const hash = crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 16);
  return `interview-${hash}@veycraft.local`;
}

export function generateInterviewIcs(invite) {
  if (!isObj(invite)) throw new Error('generateInterviewIcs requires an invite object with start_at.');
  const start = parseInviteDate(invite.start_at);
  if (!start) throw new Error('generateInterviewIcs requires a valid exact start_at datetime.');
  let end = parseInviteDate(invite.end_at);
  if (!end) {
    let duration = 60;
    if (invite.duration_minutes !== undefined && invite.duration_minutes !== null && invite.duration_minutes !== '') {
      duration = Number(invite.duration_minutes);
      if (!Number.isFinite(duration) || duration <= 0) {
        throw new Error(`Invalid duration_minutes "${invite.duration_minutes}". Must be a positive number.`);
      }
    }
    end = new Date(start.getTime() + duration * 60 * 1000);
  }
  if (end.getTime() <= start.getTime()) throw new Error('Interview end_at must be after start_at.');

  const dtstamp = parseInviteDate(invite.dtstamp) || new Date();
  const company = String(invite.company || '').trim();
  const role = String(invite.role_title || invite.role || '').trim();
  const summaryRaw = String(invite.title || invite.summary || '').trim()
    || [company && `Interview`, role && `${role}`, company && `at ${company}`].filter(Boolean).join(' — ')
    || 'Interview';
  const locationRaw = String(invite.location || invite.interview_platform || invite.platform || '').trim();
  const descriptionRaw = String(invite.description || invite.notes || invite.prep_notes || '').trim()
    || [
      company && `Company: ${company}`,
      role && `Role: ${role}`,
      locationRaw && `Location/Platform: ${locationRaw}`,
    ].filter(Boolean).join('\n');

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Veycraft//Interview Prep//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${inviteUid(invite, start)}`,
    `DTSTAMP:${formatIcsUtc(dtstamp)}`,
    `DTSTART:${formatIcsUtc(start)}`,
    `DTEND:${formatIcsUtc(end)}`,
    `SUMMARY:${escapeIcsText(summaryRaw)}`,
    `LOCATION:${escapeIcsText(locationRaw)}`,
    `DESCRIPTION:${escapeIcsText(descriptionRaw)}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}

// ---------------- Verified-fact extraction (resume-facts.json / resume-data.json) ----------------

function asStringArray(value) {
  if (Array.isArray(value)) return value.map((v) => String(v ?? '').trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return value.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  return [];
}

function collectSkillStrings(facts) {
  const out = [];
  if (!isObj(facts)) return out;
  for (const key of ['core_stack', 'skills', 'technical_skills', 'ai_workflow', 'stack', 'technologies']) {
    out.push(...asStringArray(facts[key]));
  }
  if (Array.isArray(facts.skills_with_years)) {
    for (const s of facts.skills_with_years) {
      if (typeof s === 'string') out.push(s);
      else if (isObj(s)) out.push(String(s.name || s.skill || s.title || '').trim());
    }
  } else if (isObj(facts.skills_with_years)) {
    for (const [skillName, years] of Object.entries(facts.skills_with_years)) {
      const trimmed = String(skillName || '').trim();
      if (!trimmed || years === false) continue;
      if (typeof years === 'number' && (!Number.isFinite(years) || years < 0)) continue;
      out.push(trimmed);
    }
  }
  if (Array.isArray(facts.projects)) {
    for (const p of facts.projects) {
      if (!isObj(p)) continue;
      out.push(...asStringArray(p.stack), ...asStringArray(p.technologies), ...asStringArray(p.tech_stack));
    }
  }
  return out.filter(Boolean);
}

function projectText(p) {
  if (!isObj(p)) return '';
  const parts = [p.name, p.stack, p.technologies, p.tech_stack, p.description, p.metric, p.summary];
  if (Array.isArray(p.bullets)) parts.push(...p.bullets);
  if (Array.isArray(p.highlights)) parts.push(...p.highlights);
  return parts.filter((v) => v !== undefined && v !== null && String(v).trim()).join(' ');
}

function experienceEntries(facts) {
  const entries = [];
  if (!isObj(facts)) return entries;
  const work = facts.work_history || facts.experience || facts.work_experience || [];
  if (Array.isArray(work)) {
    for (const w of work) {
      if (!isObj(w)) continue;
      const bullets = [
        ...(Array.isArray(w.bullets) ? w.bullets : []),
        ...(Array.isArray(w.responsibilities) ? w.responsibilities : []),
        ...(Array.isArray(w.achievements) ? w.achievements : []),
        ...(Array.isArray(w.measurable_impact) ? w.measurable_impact : []),
      ];
      entries.push({
        name: String(w.employer || w.company || w.name || '').trim(),
        title: String(w.title || w.role || '').trim(),
        text: [w.employer, w.company, w.title, w.role, w.description, ...bullets].filter(Boolean).join(' '),
        bullets,
      });
    }
  }
  if (typeof facts.headline === 'string' && facts.headline.trim()) {
    entries.push({ name: '', title: facts.headline.trim(), text: facts.headline, bullets: [] });
  }
  return entries;
}

function normalizedKey(skill) {
  return normalizeSkillName(skill).toLowerCase();
}

export function generateInterviewPrepDossier(invite, resumeFacts) {
  const inv = isObj(invite) ? invite : {};
  const facts = isObj(resumeFacts) ? resumeFacts : {};

  const requirementsRaw = [
    ...asStringArray(inv.technologies),
    ...asStringArray(inv.required_skills),
    ...asStringArray(inv.skills),
    ...asStringArray(inv.requirements),
  ];
  const requirements = [...new Map(requirementsRaw.map((r) => [normalizedKey(r), r.trim()])).values()].filter(Boolean);

  const verifiedSkillsRaw = collectSkillStrings(facts);
  const verifiedByKey = new Map();
  for (const s of verifiedSkillsRaw) {
    const canonical = normalizeSkillName(s);
    if (!canonical) continue;
    const key = canonical.toLowerCase();
    if (!verifiedByKey.has(key)) verifiedByKey.set(key, canonical);
  }

  const projects = Array.isArray(facts.projects) ? facts.projects.filter(isObj) : [];
  const experience = experienceEntries(facts);
  const factsText = [
    JSON.stringify(verifiedSkillsRaw),
    ...projects.map(projectText),
    ...experience.map((e) => e.text),
  ].join(' ');

  const isVerified = (req) => {
    if (verifiedByKey.has(normalizedKey(req))) return true;
    return Boolean(findSkillMentionInText(factsText, req));
  };

  const matched = requirements.filter(isVerified);
  const gaps = requirements.filter((r) => !isVerified(r));

  function citationsFor(skill) {
    const cites = [];
    for (const p of projects) {
      const text = projectText(p);
      if (findSkillMentionInText(text, skill) || verifiedByKey.has(normalizedKey(skill)) && asStringArray(p.stack).some((s) => normalizedKey(s) === normalizedKey(skill))) {
        const name = String(p.name || 'Unnamed project').trim();
        const stack = asStringArray(p.stack).length ? asStringArray(p.stack).join(', ') : (typeof p.stack === 'string' ? p.stack : '');
        cites.push(stack ? `${name} (stack: ${stack})` : name);
      }
    }
    for (const e of experience) {
      if (e.text && findSkillMentionInText(e.text, skill)) {
        const label = [e.name, e.title].filter(Boolean).join(' — ');
        if (label) cites.push(label);
      }
    }
    return [...new Set(cites)];
  }

  const matrixSkills = requirements.length > 0 ? matched : [...verifiedByKey.values()];
  const matrixRows = matrixSkills.map((skill) => {
    const cites = citationsFor(skill);
    const evidence = cites.length ? cites.join('; ') : 'Listed in verified resume facts (core stack/skills field).';
    return `| ${skill} | ${evidence.replace(/\|/g, '/')} |`;
  });

  const relevantProjects = projects.filter((p) => {
    if (requirements.length === 0) return true;
    const text = projectText(p);
    return matched.some((s) => findSkillMentionInText(text, s));
  });
  const relevantExperience = matrixSkills.length > 0
    ? experience.filter((e) => matched.some((s) => findSkillMentionInText(e.text, s)) || requirements.length === 0)
    : [];

  const startLine = inv.start_at ? String(inv.start_at) : 'Not provided (exact datetime required for calendar export; do not assume a date).';
  const endLine = inv.end_at
    ? String(inv.end_at)
    : (inv.duration_minutes ? `${inv.duration_minutes} minutes from start` : 'Not provided (defaults to 60 minutes only when generating a calendar file).');
  const locationLine = String(inv.location || inv.interview_platform || inv.platform || '').trim() || 'Not provided';

  const lines = [
    '# Interview Prep Dossier',
    '',
    '## Interview Summary',
    '',
    `- Company: ${String(inv.company || '').trim() || 'Not provided'}`,
    `- Role: ${String(inv.role_title || inv.role || inv.title || '').trim() || 'Not provided'}`,
    `- Start (exact, as provided): ${startLine}`,
    `- End / Duration: ${endLine}`,
    `- Location / Platform: ${locationLine}`,
    `- Interviewers: ${Array.isArray(inv.interviewers) && inv.interviewers.length ? inv.interviewers.join(', ') : (inv.interviewer ? String(inv.interviewer) : 'Not provided')}`,
    '- Source: local invite data only. Missing fields are listed as "Not provided" and are never fabricated.',
    '',
    '## Verified Skill & Evidence Matrix',
    '',
    'Verified skills only — every row cites a literal project or experience entry from the supplied verified resume facts.',
    '',
    '| Skill | Verified evidence (project / experience citation) |',
    '|---|---|',
    ...(matrixRows.length ? matrixRows : ['| _(none identified)_ | No invite requirement matched verified resume facts; see gaps below. |']),
    '',
    '## Relevant Verified Projects & Experience',
    '',
  ];

  if (relevantProjects.length) {
    for (const p of relevantProjects) {
      const name = String(p.name || 'Unnamed project').trim();
      const stack = (Array.isArray(p.stack) ? p.stack.join(', ') : (p.stack || p.technologies || '')).trim();
      const metric = String(p.metric || p.description || p.summary || '').trim();
      lines.push(`- **${name}**${stack ? ` — stack: ${stack}` : ''}${metric ? ` — ${metric}` : ''}`);
      if (Array.isArray(p.bullets)) {
        for (const b of p.bullets) lines.push(`  - ${String(b).trim()}`);
      }
    }
  } else {
    lines.push('- No verified projects matched the invite requirements.');
  }
  for (const e of relevantExperience) {
    const label = [e.name, e.title].filter(Boolean).join(' — ');
    if (label) lines.push(`- Experience: ${label}`);
    for (const b of e.bullets || []) lines.push(`  - ${String(b).trim()}`);
  }

  lines.push('', '## Unverified / Gap Topics (Do Not Claim)', '');
  if (gaps.length) {
    lines.push('Warning: the following invite requirements were NOT found in verified resume facts. Do not claim them in the interview; learn them or disclose the gap honestly.');
    lines.push('');
    for (const g of gaps) lines.push(`- ${g} — not found in verified resume facts. Do not claim experience with ${g}.`);
  } else {
    lines.push('- None identified based on the explicit invite requirements supplied. Do not claim any skill not listed in the Verified Skill & Evidence Matrix above.');
  }
  lines.push('');
  return lines.join('\n');
}

// ---------------- Local atomic package export ----------------

function hasNullByte(s) { return typeof s === 'string' && s.includes('\0'); }
function isUncPath(s) { const t = String(s || ''); return t.startsWith('\\\\') || t.startsWith('//'); }
function containsAds(s) {
  const t = String(s || '').replace(/^[A-Za-z]:/, '');
  return t.includes(':');
}
function slugifyBase(v) {
  return String(v || '').trim().toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, '-').replace(/^-+|-+$/g, '');
}

export function exportInterviewPackage(invite, options = {}) {
  if (!isObj(invite)) throw new Error('exportInterviewPackage requires an invite object.');
  const opts = isObj(options) ? options : {};
  const home = opts.home || os.homedir();
  const outputDirRaw = opts.outputDir || opts.output_dir || null;
  if (!outputDirRaw || typeof outputDirRaw !== 'string') {
    throw new Error('exportInterviewPackage requires options.outputDir.');
  }
  const filenameBaseRaw = opts.filenameBase || opts.filename_base
    || slugifyBase(`${invite.company || 'interview'} ${invite.role_title || invite.role || invite.title || ''}`)
    || 'interview-prep';
  const filenameBase = String(filenameBaseRaw);

  if (hasNullByte(outputDirRaw) || hasNullByte(filenameBase) || hasNullByte(opts.boundary || '')) {
    throw new Error('Refusing interview package path containing a null byte.');
  }
  if (isUncPath(outputDirRaw) || isUncPath(filenameBase)) {
    throw new Error('Refusing UNC path for interview package.');
  }
  if (containsAds(filenameBase) || containsAds(outputDirRaw)) {
    throw new Error('Refusing Windows ADS (alternate data stream) path for interview package.');
  }
  if (filenameBase.includes('/') || filenameBase.includes('\\') || filenameBase === '.' || filenameBase === '..' || filenameBase.split(/[\\/]/).includes('..')) {
    throw new Error('Refusing interview package filenameBase containing path separators or traversal ("..").');
  }
  if (!filenameBase.trim() || filenameBase.includes(':')) {
    throw new Error('Invalid interview package filenameBase.');
  }

  const outputDir = path.resolve(outputDirRaw);
  const boundary = path.resolve(opts.boundary || path.dirname(outputDir));
  const icsTarget = path.join(outputDir, `${filenameBase}.ics`);
  const dossierTarget = path.join(outputDir, 'prep-dossier.md');

  if (!isWithinDir(outputDir, boundary) || !isWithinDir(icsTarget, boundary) || !isWithinDir(dossierTarget, boundary)) {
    throw new Error('Refusing interview package export outside the allowed boundary.');
  }
  refuseSymlink(outputDir, boundary, home);
  refuseSymlink(icsTarget, boundary, home);
  refuseSymlink(dossierTarget, boundary, home);

  fs.mkdirSync(outputDir, { recursive: true });
  // Re-check after creation (a just-created dir must not have replaced a symlink racing us).
  refuseSymlink(outputDir, boundary, home);

  const resumeFacts = opts.resumeFacts || opts.resumeData || opts.resume_facts || {};
  const dossier = generateInterviewPrepDossier(invite, resumeFacts);
  writeAtomic(dossierTarget, dossier.endsWith('\n') ? dossier : `${dossier}\n`, { boundary, home });

  let ics = null;
  let icsPath = null;
  let icsReason = null;
  if (parseInviteDate(invite.start_at)) {
    ics = generateInterviewIcs(invite);
    writeAtomic(icsTarget, ics, { boundary, home });
    icsPath = icsTarget;
  } else {
    icsReason = 'missing_exact_start_datetime';
  }

  return {
    external_send: false,
    local_only: true,
    output_dir: outputDir,
    filename_base: filenameBase,
    ics_path: icsPath,
    dossier_path: dossierTarget,
    ics,
    ics_reason: icsReason,
    dossier,
  };
}
