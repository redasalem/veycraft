// Zero-dependency Offline Gmail Career Intelligence Engine (Phase 4, Stage 2A).
// STRICT BOUNDARIES (Stage 2A — Offline-Only):
// - Processes synthetic/mock messages strictly in memory; NEVER writes logs/gmail/events.json.
// - Never connects to real Gmail, never runs OAuth, never reads an actual mailbox.
// - Never stores raw email body, HTML, snippets, excerpts, attachments, or full personal email addresses.
// - Separates Track A (Job Opportunity Discovery) and Track B (Employer Response Intelligence).
// - Enforces capability-aware correlation (RFC headers used ONLY when active provider declares support).
// - Enforces 4-state event lifecycle (observed -> proposed -> confirmed | dismissed);
//   observations and proposals NEVER mutate any application ledger; confirmation operates ONLY on
//   in-memory synthetic test ledgers and preserves immutable applied_at & original receipts.
import crypto from 'node:crypto';
import path from 'node:path';
import { isBlockedSsrfUrl, isObj, isWithinDir, parseValidatedHttpUrl } from './fs-safety.mjs';
import {
  generateInterviewIcs,
  generateInterviewPrepDossier,
  exportInterviewPackage,
} from './interview-prep.mjs';
import { normalizeCanonicalPostingUrl } from './job-triage.mjs';
import { matchCandidateToJob } from './job-matching.mjs';
import { sanitizeTransientEmailContent } from './gmail-sanitizer.mjs';

export const OPPORTUNITY_CATEGORIES = Object.freeze([
  'job_alert',
  'recruiter_outreach',
  'referral_opportunity',
  'job_announcement',
  'application_invitation',
  'non_job_promo',
  'unrelated',
]);

export const EMPLOYER_RESPONSE_CATEGORIES = Object.freeze([
  'application_received',
  'recruiter_response',
  'interview_invitation',
  'technical_assessment',
  'info_request',
  'rejection',
  'offer',
  'follow_up',
  'unrelated_or_uncertain',
]);

export const EVENT_LIFECYCLE_STATES = Object.freeze([
  'observed',
  'proposed',
  'confirmed',
  'dismissed',
]);

const RESPONSE_TO_LEDGER_STATUS = Object.freeze({
  interview_invitation: 'interview',
  technical_assessment: 'assessment',
  offer: 'offer',
  rejection: 'rejected',
});

const KNOWN_JOB_ALERT_DOMAINS = new Set([
  'linkedin.com', 'jobalerts-noreply.linkedin.com', 'indeed.com', 'wellfound.com',
  'otta.com', 'welcome.tt', 'welcometothejungle.com', 'remotive.com', 'weworkremotely.com',
  'wuzzuf.net', 'glassdoor.com', 'ziprecruiter.com', 'dice.com', 'arbeitnow.com', 'stepstone.de',
]);

const KNOWN_ATS_DOMAINS = new Set([
  'greenhouse.io', 'boards.greenhouse.io', 'lever.co', 'jobs.lever.co', 'ashbyhq.com',
  'jobs.ashbyhq.com', 'workable.com', 'smartrecruiters.com', 'myworkdayjobs.com', 'breezy.hr',
]);

const KNOWN_SKILL_LEXICON = Object.freeze([
  'TypeScript', 'JavaScript', 'React', 'Next.js', 'Node.js', 'Python', 'FastAPI', 'Django',
  'Go', 'Golang', 'Rust', 'Java', 'Spring Boot', 'PostgreSQL', 'MySQL', 'MongoDB', 'Redis',
  'Docker', 'Kubernetes', 'AWS', 'GCP', 'Azure', 'GraphQL', 'REST', 'Playwright', 'Kafka',
  'Terraform', 'PyTorch', 'LLM', 'RAG', 'SQL', 'CI/CD', 'Git', 'Tailwind CSS', 'Vue', 'Angular',
]);

const COMPANY_SUFFIX_RE = /\b(?:incorporated|inc|llc|l\.l\.c|ltd|limited|corp|corporation|gmbh|ag|plc|co|company|bv|sarl|sas|sa|pte|pty|technologies|labs)\b\.?/gi;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const NON_JOB_NOISE_PATTERNS = Object.freeze([
  /\b(?:cron\s+job|ci\s+job|build\s+job|github\s+actions?\s+job|backup\s+job|batch\s+job|print\s+job|jenkins\s+job|pipeline\s+job)\b/i,
  /\b(?:great\s+job|good\s+job|nice\s+job|awesome\s+job|amazing\s+job|well\s+done)\s+(?:on|with)\b/i,
  /\b(?:bootcamp|masterclass|webinar|course\s+discount|% off|black\s+friday|flash\s+sale|subscribe\s+now|upgrade\s+your\s+plan|career\s+coaching\s+package|resume\s+writing\s+service)\b/i,
  /\b(?:weekly\s+digest|blog\s+post|read\s+our\s+article|how\s+to\s+love\s+your\s+job|tips\s+for\s+your\s+day\s+job)\b/i,
]);

function sha256Short(str, len = 12) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex').slice(0, len);
}

export function normalizeCompanyName(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .toLowerCase()
    .replace(COMPANY_SUFFIX_RE, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeRoleTitle(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .toLowerCase()
    .replace(/\bsr\.?\b/g, 'senior')
    .replace(/\bjr\.?\b/g, 'junior')
    .replace(/\beng\.?\b/g, 'engineer')
    .replace(/\bfull\s*stack\b/g, 'full-stack')
    .replace(/\((?:remote|hybrid|onsite|m\/f\/d|f\/m\/d|emea|us|eu)\)/gi, ' ')
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeSenderDomain(rawDomain) {
  if (typeof rawDomain !== 'string') return null;
  const cleaned = rawDomain.trim().toLowerCase().replace(/^.*@/, '').replace(/[<>]/g, '').trim();
  return DOMAIN_RE.test(cleaned) ? cleaned : null;
}

function domainMatchesSet(domain, set) {
  if (!domain) return false;
  if (set.has(domain)) return true;
  for (const d of set) {
    if (domain.endsWith(`.${d}`)) return true;
  }
  return false;
}

function extractUrlsAndValidate(text) {
  const safeUrls = [];
  const blockedUrls = [];
  if (typeof text !== 'string' || !text) return { safeUrls, blockedUrls };

  // Detect dangerous non-http schemes explicitly
  const badSchemeMatches = text.match(/\b(?:javascript|data|file|vbscript):[^\s<>'")]+/gi) || [];
  for (const bad of badSchemeMatches) {
    blockedUrls.push({ reason: 'disallowed_scheme', scheme: bad.split(':')[0].toLowerCase() });
  }

  const httpMatches = text.match(/https?:\/\/[^\s<>'")\]]+/gi) || [];
  const seen = new Set();
  for (const raw of httpMatches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '');
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    const parsed = parseValidatedHttpUrl(cleaned, { allowCredentials: false, standardPortsOnly: false });
    if (!parsed || isBlockedSsrfUrl(cleaned)) {
      blockedUrls.push({ reason: 'ssrf_or_invalid_url', host_redacted: true });
      continue;
    }
    const canonical = normalizeCanonicalPostingUrl(cleaned) || cleaned;
    safeUrls.push(canonical);
  }
  return { safeUrls, blockedUrls };
}

function extractSkillsFromText(text) {
  if (!text) return { required: [], preferred: [] };
  const required = [];
  const preferred = [];
  const prefSplit = text.split(/\b(?:preferred|nice\s+to\s+have|bonus|plus|يفضل|مزیت)\b/i);
  const reqPart = prefSplit[0] || text;
  const prefPart = prefSplit.slice(1).join(' ');

  for (const skill of KNOWN_SKILL_LEXICON) {
    const escaped = skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'i');
    if (re.test(reqPart)) required.push(skill);
    else if (prefPart && re.test(prefPart)) preferred.push(skill);
  }
  return { required, preferred };
}

function extractWorkMode(text) {
  if (/\b(?:fully\s+remote|100%\s+remote|remote\s*(?:first|only|role|position|work)?|عن\s*ب[عُ]?د|دورکاری)\b/i.test(text)) return 'remote';
  if (/\b(?:hybrid|هجين|ترکیبی)\b/i.test(text)) return 'hybrid';
  if (/\b(?:on[-\s]?site|in[-\s]?office|حضوري|حضوری)\b/i.test(text)) return 'onsite';
  return null;
}

function extractSalary(text) {
  const m = text.match(/(?:(?:\$|€|£|USD|EUR|GBP|AED|SAR|EGP)\s?\d{2,3}(?:,\d{3})*(?:\s?(?:k|K))?(?:\s?(?:-|–|to)\s?(?:\$|€|£|USD|EUR|GBP|AED|SAR|EGP)?\s?\d{2,3}(?:,\d{3})*(?:\s?(?:k|K))?)?(?:\s?\/?\s?(?:yr|year|annum|month|mo|hr|hour))?)/);
  return m ? m[0].trim() : null;
}

function extractExperience(text) {
  const m = text.match(/\b(\d{1,2}\+?(?:\s*(?:-|–|to)\s*\d{1,2})?\s+years?(?:\s+of\s+[a-z\s]{2,25})?)\b/i)
    || text.match(/(\d{1,2}\+?\s*(?:سنوات|سنة)\s*(?:خبرة)?)/);
  return m ? m[1].trim() : null;
}

function extractLocation(text) {
  const labeled = text.match(/\b(?:Location|الموقع|موقعیت)\s*[:\-]\s*([^\n|;]{2,60})/i);
  if (labeled) return labeled[1].trim();
  const city = text.match(/\b(Cairo,?\s*Egypt|Dubai,?\s*UAE|Riyadh,?\s*Saudi Arabia|Berlin,?\s*Germany|London,?\s*UK|Amsterdam,?\s*Netherlands|New York,?\s*NY|San Francisco,?\s*CA|Toronto,?\s*Canada|Remote\s*\(EMEA\)|Remote\s*\(EU\)|Remote\s*\(US\)|القاهرة|دبي|الرياض|تهران)\b/i);
  return city ? city[1].trim() : null;
}

function extractCompanyAndRole(subject, body, senderDomain) {
  const combined = `${subject}\n${body}`;
  let company = null;
  let role = null;

  // Explicit labeled fields first
  const compLabel = combined.match(/(?:^|\n)\s*(?:Company|Employer|Organization|الشركة|شرکت)\s*[:\-]\s*([^\n|]{2,70})/i);
  if (compLabel) company = compLabel[1].trim();

  const roleLabel = combined.match(/(?:^|\n)\s*(?:Role|Position|Job\s+Title|Title|المسمى\s+الوظيفي|الوظيفة|عنوان\s+شغلی)\s*[:\-]\s*([^\n|]{2,90})/i);
  if (roleLabel) role = roleLabel[1].trim();

  // Common subject patterns: "Role at Company", "Company - Role", "Interview for Role at Company"
  if (!role || !company) {
    const atMatch = subject.match(/(?:for\s+(?:the\s+)?|hiring\s+(?:a\s+)?|alert:\s*|opportunity:\s*|referral:\s*|invitation:\s*)?([A-Za-z0-9\s./+#&-]{4,70}?)\s+(?:at|@)\s+([A-Z][A-Za-z0-9\s.&-]{1,45}?)(?:\s*[-–|:(]|$)/i);
    if (atMatch) {
      if (!role) role = atMatch[1].replace(/^(?:re|fwd|fw)\s*:\s*/i, '').trim();
      if (!company) company = atMatch[2].trim();
    }
  }
  if (!role || !company) {
    const dashMatch = subject.match(/(?:Interview|Assessment|Offer|Application|Update|Invitation|دعوة|مقابلة|اختبار|عرض|پیشنهاد|مصاحبه)[^:\-–]*[:\-–]\s*([^\-–|]{3,75}?)(?:\s*[-–|]\s*([^\-–|]{2,50}))?$/i);
    if (dashMatch) {
      if (!role && dashMatch[1]) role = dashMatch[1].trim();
      if (!company && dashMatch[2]) company = dashMatch[2].trim();
    }
  }
  if (!role) {
    const rolePattern = combined.match(/\b((?:Senior|Staff|Lead|Principal|Mid-Level|Junior)?\s*(?:Full[-\s]?Stack|Backend|Frontend|Software|Platform|AI\/ML|ML|Machine\s+Learning|Data|DevOps|Cloud|Systems|Security|Mobile)\s+(?:Software\s+)?(?:Engineer|Developer|Architect|Specialist|Scientist))\b/i)
      || combined.match(/(مهندس\s+(?:برمجيات|نظم|تطوير|ذكاء\s+اصطناعي|خلفية|واجهات)[^\n,.،]{0,35})/)
      || combined.match(/(مهندس\s+نرم\u200Cافزار[^\n,.،]{0,35}|توسعه\u200Cدهنده\s+[^\n,.،]{0,35})/);
    if (rolePattern) role = rolePattern[1].trim();
  }
  if (!company) {
    const arabicComp = combined.match(/(?:شركة|لدى|في)\s+([\p{L}\p{N}\s.&()-]{2,45})/u);
    if (arabicComp) company = arabicComp[1].trim();
  }
  if (!company && senderDomain && !domainMatchesSet(senderDomain, KNOWN_JOB_ALERT_DOMAINS) && !domainMatchesSet(senderDomain, KNOWN_ATS_DOMAINS)) {
    const base = senderDomain.split('.')[0];
    if (base && !['gmail', 'yahoo', 'outlook', 'hotmail', 'icloud', 'proton', 'mail', 'noreply', 'notifications'].includes(base)) {
      company = base.charAt(0).toUpperCase() + base.slice(1);
    }
  }

  // Clean noise prefixes on role
  if (role) {
    role = role.replace(/^(?:re|fwd|fw)\s*:\s*/i, '').replace(/^(?:application\s+for|your\s+application\s+to|interview\s+for)\s+/i, '').trim();
    if (role.length < 3 || /^(?:your\s+application|our\s+team|the\s+role|a\s+position)$/i.test(role)) {
      role = null;
    }
  }
  return { company: company || null, role_title: role || null };
}

function extractMeetingAndDeadlineDetails(text) {
  // Never infer missing details — return only explicitly stated values
  const dates = [...new Set((text.match(/\b(?:\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2})\b/gi) || []).map(d => d.trim()))];
  const times = [...new Set((text.match(/\b(?:\d{1,2}:\d{2}\s*(?:AM|PM|am|pm)?|\d{1,2}\s*(?:AM|PM))\b/g) || []).map(t => t.trim()))];
  const tzMatch = text.match(/\b(UTC(?:[+-]\d{1,2})?|GMT(?:[+-]\d{1,2})?|CET|CEST|EET|EEST|EST|EDT|PST|PDT|CST|MST|GST|AST|IRST|Africa\/Cairo|Europe\/Berlin|Europe\/London|America\/New_York|Asia\/Dubai)\b/);
  const deadlineMatch = text.match(/\b(?:due\s+(?:by|on|before)|deadline\s*[:\-]?|submit\s+(?:by|before)|complete\s+(?:by|within))\s*([^\n.;]{3,55})/i)
    || text.match(/(?:الموعد\s+النهائي|آخر\s+موعد|مهلت\s+ارسال)\s*[:\-]?\s*([^\n.،;]{3,55})/);
  const platformMatch = text.match(/\b(Zoom|Google\s+Meet|Microsoft\s+Teams|MS\s+Teams|Webex|HackerRank|Codility|CoderPad|TestGorilla|Qualified\.io|GitHub\s+Classroom)\b/i);

  return {
    dates,
    times,
    timezone: tzMatch ? tzMatch[1] : null,
    assessment_deadline: deadlineMatch ? deadlineMatch[1].trim() : null,
    interview_platform: platformMatch ? platformMatch[1].trim() : null,
  };
}

/**
 * Track B Classifier: Employer Response Intelligence (9 exact categories).
 */
export function classifyEmployerResponse({ subject = '', body = '', senderDomain = null, spoofed = false } = {}) {
  const combined = `${subject}\n${body}`;
  const details = extractMeetingAndDeadlineDetails(combined);

  // Order matters: more specific lifecycle states first
  const patterns = [
    {
      category: 'offer',
      re: /\b(?:formal\s+offer|job\s+offer|offer\s+letter|pleased\s+to\s+offer\s+you|excited\s+to\s+extend\s+an\s+offer|compensation\s+package|base\s+salary\s+offer)\b|(?:عرض\s+عمل\s+رسمي|يسعدنا\s+تقديم\s+عرض\s+عمل|پیشنهاد\s+شغلی\s+رسمی|پیشنهاد\s+همکاری\s+رسمی)/i,
      confidence: 0.94,
    },
    {
      category: 'technical_assessment',
      re: /\b(?:technical\s+assessment|coding\s+challenge|take[-\s]?home\s+(?:assignment|project|exercise|test)|hackerrank|codility|coderpad|testgorilla|system\s+design\s+exercise|online\s+assessment)\b|(?:اختبار\s+تقني|تقييم\s+فني|مهمة\s+عملية|آزمون\s+فنی|چالش\s+کدنویسی)/i,
      confidence: 0.92,
    },
    {
      category: 'interview_invitation',
      re: /\b(?:interview\s+invitation|invite\s+you\s+to\s+(?:an?\s+)?(?:interview|technical\s+screen|recruiter\s+call|panel|chat\s+with\s+our\s+hiring)|schedule\s+(?:your|an?)\s+(?:interview|technical\s+screen|call)|select\s+a\s+time\s+(?:slot\s+)?for\s+(?:your|an?)\s+interview)\b|(?:دعوة\s+لمقابلة|نود\s+دعوتك\s+لمقابلة|مقابلة\s+عمل|دعوت\s+به\s+مصاحبه|مصاحبه\s+فنی)/i,
      confidence: 0.92,
    },
    {
      category: 'rejection',
      re: /\b(?:not\s+(?:be\s+)?moving\s+forward|decided\s+not\s+to\s+proceed|unfortunately\s+we\s+(?:will\s+not|cannot|won't)|pursue\s+other\s+candidates|position\s+has\s+been\s+filled|regret\s+to\s+inform\s+you|not\s+selected\s+for\s+this\s+role)\b|(?:نعتذر\s+عن\s+عدم\s+استكمال|لم\s+يقع\s+الاختيار|متأسفانه\s+امکان\s+ادامه\s+همکاری)/i,
      confidence: 0.93,
    },
    {
      category: 'application_received',
      re: /\b(?:thank\s+you\s+for\s+applying|we\s+(?:have\s+)?received\s+your\s+application|application\s+(?:received|confirmed|submitted)|thanks\s+for\s+your\s+interest\s+in\s+joining)\b|(?:تم\s+استلام\s+طلبك|شكراً\s+لتقديمك|درخواست\s+شما\s+دریافت\s+شد)/i,
      confidence: 0.91,
    },
    {
      category: 'info_request',
      re: /\b(?:before\s+we\s+proceed|could\s+you\s+(?:please\s+)?(?:share|confirm|provide)|what\s+is\s+your\s+(?:notice\s+period|expected\s+salary|salary\s+expectation|work\s+authorization|visa\s+status|availability)|please\s+send\s+(?:your\s+)?updated\s+(?:cv|resume))\b|(?:يرجى\s+تزويدنا\s+بـ|الراتب\s+المتوقع|فترة\s+الإشعار|لطفاً\s+اطلاعات\s+تکمیلی)/i,
      confidence: 0.86,
    },
    {
      category: 'follow_up',
      re: /\b(?:following\s+up\s+on\s+(?:your|our)|just\s+checking\s+in\s+on\s+(?:your\s+application|our\s+conversation)|quick\s+update\s+on\s+your\s+application|wanted\s+to\s+follow\s+up|still\s+reviewing\s+your\s+application)\b|(?:متابعة\s+بخصوص\s+طلبك|تحديث\s+بخصوص\s+طلب\s+التوظيف|پیگیری\s+درخواست)/i,
      confidence: 0.84,
    },
    {
      category: 'recruiter_response',
      re: /\b(?:thanks\s+for\s+(?:getting\s+back|replying|your\s+note)|reviewed\s+your\s+(?:profile|application|resume)\s+and\s+would\s+love\s+to\s+connect|happy\s+to\s+answer\s+your\s+questions\s+about\s+the\s+role)\b/i,
      confidence: 0.8,
    },
  ];

  for (const p of patterns) {
    if (p.re.test(combined)) {
      const conf = spoofed ? Math.min(0.4, p.confidence - 0.5) : p.confidence;
      return {
        matched: true,
        category: spoofed ? 'unrelated_or_uncertain' : p.category,
        raw_detected_category: p.category,
        confidence: Number(conf.toFixed(2)),
        details,
        spoofed,
      };
    }
  }

  return {
    matched: false,
    category: 'unrelated_or_uncertain',
    raw_detected_category: null,
    confidence: 0,
    details,
    spoofed,
  };
}

/**
 * Track A Classifier & Structured Extractor: Job Opportunity Discovery.
 * Never treats the word "job" alone as a legitimate opportunity.
 */
export function classifyAndExtractOpportunity({
  messageId = null,
  threadId = null,
  subject = '',
  body = '',
  senderDomain = null,
  spoofed = false,
  candidateProfile = null,
} = {}) {
  const combined = `${subject}\n${body}`;
  const { safeUrls, blockedUrls } = extractUrlsAndValidate(combined);
  const { company, role_title } = extractCompanyAndRole(subject, body, senderDomain);
  const skills = extractSkillsFromText(combined);
  const work_mode = extractWorkMode(combined);
  const salary = extractSalary(combined);
  const experience_requirements = extractExperience(combined);
  const location = extractLocation(combined);

  // Explicit noise / promotional / non-job guard
  const hasNoisePattern = NON_JOB_NOISE_PATTERNS.some(re => re.test(combined));
  const isPromo = /\b(?:bootcamp|masterclass|webinar|course\s+discount|% off|black\s+friday|flash\s+sale|subscribe\s+now|upgrade\s+your\s+plan|career\s+coaching\s+package|resume\s+writing\s+service)\b/i.test(combined);
  if (isPromo && !domainMatchesSet(senderDomain, KNOWN_ATS_DOMAINS)) {
    return {
      is_opportunity: false,
      category: 'non_job_promo',
      confidence: 0.9,
      relevance_signals: ['promotional_pattern_rejected'],
      blocked_urls: blockedUrls,
      extracted: null,
      match_result: null,
    };
  }
  if (hasNoisePattern) {
    return {
      is_opportunity: false,
      category: 'unrelated',
      confidence: 0.92,
      relevance_signals: ['non_job_keyword_noise_rejected'],
      blocked_urls: blockedUrls,
      extracted: null,
      match_result: null,
    };
  }

  if (spoofed) {
    return {
      is_opportunity: false,
      category: 'unrelated',
      confidence: 0.2,
      relevance_signals: ['spoofed_sender_rejected'],
      blocked_urls: blockedUrls,
      extracted: null,
      match_result: null,
    };
  }

  // Multi-signal opportunity classification
  const signals = [];
  let category = 'unrelated';
  let score = 0;

  const isAlertDomain = domainMatchesSet(senderDomain, KNOWN_JOB_ALERT_DOMAINS);
  const isAtsDomain = domainMatchesSet(senderDomain, KNOWN_ATS_DOMAINS);
  const hasPostingUrl = safeUrls.length > 0;
  const hasStructuredRole = Boolean(role_title);
  const hasHiringCue = /\b(?:we\s+are\s+hiring|we're\s+hiring|open\s+role|new\s+jobs?\s+matching|job\s+alert|jobs?\s+for\s+you|apply\s+now|invite\s+you\s+to\s+apply|referred\s+you|referral\s+for|reaching\s+out\s+about\s+(?:a|an|our)|opportunity\s+for\s+(?:a|an))\b|(?:نبحث\s+عن|فرصة\s+عمل|تنبيه\s+وظائف|دعوة\s+للتقديم|إحالة\s+وظيفية|فرصت\s+شغلی|استخدام)/i.test(combined);

  if (isAlertDomain) { signals.push('known_job_board_domain'); score += 0.35; }
  if (isAtsDomain) { signals.push('known_ats_domain'); score += 0.3; }
  if (hasPostingUrl) { signals.push('verified_safe_posting_url'); score += 0.25; }
  if (hasStructuredRole) { signals.push('concrete_role_title'); score += 0.25; }
  if (company) { signals.push('company_identified'); score += 0.15; }
  if (skills.required.length > 0) { signals.push('technical_skills_present'); score += 0.15; }
  if (hasHiringCue) { signals.push('explicit_hiring_cue'); score += 0.25; }

  // Require multi-signal evidence (score >= 0.55 AND hiring cue or job-board domain + role/url)
  const qualifies = score >= 0.55 && (hasHiringCue || isAlertDomain || isAtsDomain) && (hasStructuredRole || hasPostingUrl);

  if (qualifies) {
    if (/\b(?:referred\s+you|referral\s+(?:for|opportunity|link)|i'd\s+like\s+to\s+refer\s+you)\b|(?:إحالة\s+وظيفية|رشحتك)/i.test(combined)) {
      category = 'referral_opportunity';
    } else if (/\b(?:invite\s+you\s+to\s+apply|invited\s+to\s+apply|application\s+invitation|encouraged\s+to\s+apply)\b|(?:دعوة\s+للتقديم|ندعوك\s+للتقديم)/i.test(combined)) {
      category = 'application_invitation';
    } else if (isAlertDomain || /\b(?:job\s+alert|new\s+jobs?\s+matching|jobs?\s+recommended\s+for\s+you|daily\s+job\s+digest)\b|(?:تنبيه\s+وظائف)/i.test(combined)) {
      category = 'job_alert';
    } else if (/\b(?:reaching\s+out|came\s+across\s+your\s+profile|saw\s+your\s+(?:github|linkedin|profile)|are\s+you\s+open\s+to\s+a\s+new\s+role|recruiter|talent\s+acquisition)\b|(?:اطلعت\s+على\s+ملفك)/i.test(combined)) {
      category = 'recruiter_outreach';
    } else {
      category = 'job_announcement';
    }
  } else {
    return {
      is_opportunity: false,
      category: 'unrelated',
      confidence: Number(Math.max(0.1, 1 - score).toFixed(2)),
      relevance_signals: signals.length ? signals : ['insufficient_opportunity_signals'],
      blocked_urls: blockedUrls,
      extracted: null,
      match_result: null,
    };
  }

  const primaryUrl = safeUrls[0] || null;
  // Structured non-verbatim requirements summary (zero raw body/snippet/excerpt copy)
  const summaryParts = [];
  if (role_title) summaryParts.push(`Role: ${role_title}`);
  if (company) summaryParts.push(`Company: ${company}`);
  if (work_mode) summaryParts.push(`Work mode: ${work_mode}`);
  if (location) summaryParts.push(`Location: ${location}`);
  if (experience_requirements) summaryParts.push(`Experience: ${experience_requirements}`);
  if (skills.required.length > 0) summaryParts.push(`Required skills: ${skills.required.join(', ')}`);
  if (salary) summaryParts.push(`Salary: ${salary}`);

  const extracted = {
    company,
    role_title,
    description_summary: summaryParts.length > 0 ? summaryParts.join(' | ') : null,
    location,
    work_mode,
    required_skills: skills.required,
    preferred_skills: skills.preferred,
    experience_requirements,
    salary,
    posting_url: primaryUrl,
    source_type: category,
    gmail_message_id: messageId || null,
    gmail_thread_id: threadId || null,
    canonical_fingerprint: (company && role_title)
      ? `${normalizeCompanyName(company)}::${normalizeRoleTitle(role_title)}`
      : null,
  };

  let matchResult = null;
  if (isObj(candidateProfile)) {
    const m = matchCandidateToJob(candidateProfile, {
      title: role_title || '',
      company: company || '',
      location: location || '',
      work_mode: work_mode || '',
      tags: [...skills.required, ...skills.preferred],
      description: summaryParts.join('. '),
      url: primaryUrl || '',
    });
    matchResult = {
      match_score_10: m.match_score,
      match_pct: Math.round((Number(m.match_score || 0) / 10) * 100),
      matched_skills: m.matched_skills || [],
      missing_skills: m.missing_skills || [],
      cv_recommended: Number(m.match_score || 0) < 8.5 || (m.missing_skills || []).length > 0,
    };
  }

  return {
    is_opportunity: true,
    category,
    confidence: Number(Math.min(0.98, score).toFixed(2)),
    relevance_signals: signals,
    blocked_urls: blockedUrls,
    extracted,
    match_result: matchResult,
  };
}

/**
 * Capability-aware correlation of an employer response to synthetic application records.
 * Uses RFC 5322 headers ONLY when active provider capabilities explicitly declare support.
 * Ambiguous multi-application matches stay unconfirmed (`status: "ambiguous"`).
 */
export function correlateResponseToApplications({
  message = {},
  extractedCompany = null,
  extractedRole = null,
  capabilities = {},
  applications = [],
} = {}) {
  const apps = Array.isArray(applications) ? applications : [];
  const rfcAllowed = Boolean(capabilities?.supports_rfc_message_id && (capabilities?.supports_in_reply_to || capabilities?.supports_references));
  const msgDomain = normalizeSenderDomain(message.sender_domain);
  const msgReceivedMs = message.received_at ? Date.parse(message.received_at) : NaN;
  const normComp = normalizeCompanyName(extractedCompany || '');
  const normRole = normalizeRoleTitle(extractedRole || '');
  const roleTokens = new Set(normRole.split(/\s+/).filter(t => t.length >= 3));

  const candidates = [];

  for (const app of apps) {
    if (!isObj(app) || !app.application_id) continue;
    const evidence = [];
    let score = 0;

    // 1. Primary Gmail API identifiers (threadId / messageId)
    if (message.thread_id && app.gmail_thread_id && String(message.thread_id) === String(app.gmail_thread_id)) {
      evidence.push('gmail_thread_id_exact');
      score += 0.95;
    }
    if (message.id && app.provenance?.email_message_id && String(message.id) === String(app.provenance.email_message_id)) {
      evidence.push('gmail_message_id_exact');
      score += 0.95;
    }

    // 2. Conditional RFC 5322 headers ONLY when provider declares support
    if (rfcAllowed) {
      const appRfcId = app.rfc_message_id || null;
      const refs = Array.isArray(message.rfc_references) ? message.rfc_references : [];
      if (appRfcId && (message.rfc_in_reply_to === appRfcId || refs.includes(appRfcId))) {
        evidence.push('rfc_reply_chain_match');
        score += 0.85;
      }
    }

    // 3. Domain + company + role + date window fallback
    const appComp = normalizeCompanyName(app.company || '');
    const appRole = normalizeRoleTitle(app.title || app.role || '');
    let appDomain = null;
    if (app.url) {
      const parsed = parseValidatedHttpUrl(app.url, { allowCredentials: false });
      if (parsed) appDomain = parsed.hostname.toLowerCase().replace(/^www\./, '');
    }
    if (!appDomain && app.company_domain) {
      appDomain = normalizeSenderDomain(app.company_domain);
    }

    let companyMatched = false;
    if (normComp && appComp && (normComp === appComp || appComp.includes(normComp) || normComp.includes(appComp))) {
      evidence.push('company_name_match');
      score += 0.4;
      companyMatched = true;
    }
    if (msgDomain && appDomain && (msgDomain === appDomain || msgDomain.endsWith(`.${appDomain}`) || appDomain.endsWith(`.${msgDomain}`))) {
      evidence.push('sender_domain_match');
      score += 0.35;
      companyMatched = true;
    }

    if (companyMatched && roleTokens.size > 0 && appRole) {
      const appRoleTokens = new Set(appRole.split(/\s+/).filter(t => t.length >= 3));
      let overlap = 0;
      for (const tok of roleTokens) {
        if (appRoleTokens.has(tok)) overlap += 1;
      }
      const ratio = overlap / Math.max(1, Math.min(roleTokens.size, appRoleTokens.size));
      if (ratio >= 0.5) {
        evidence.push(`role_token_overlap:${Math.round(ratio * 100)}%`);
        score += 0.35 * ratio;
      } else {
        evidence.push('role_mismatch_penalty');
        score -= 0.15;
      }
    }

    if (companyMatched && Number.isFinite(msgReceivedMs) && app.applied_at) {
      const appliedMs = Date.parse(app.applied_at);
      if (Number.isFinite(appliedMs)) {
        const deltaMs = msgReceivedMs - appliedMs;
        if (deltaMs >= -3600_000 && deltaMs <= 120 * 86400_000) {
          evidence.push('within_applied_date_window');
          score += 0.1;
        } else if (deltaMs < -3600_000) {
          evidence.push('before_applied_at_penalty');
          score -= 0.4;
        }
      }
    }

    if (score >= 0.35 && evidence.length > 0) {
      candidates.push({
        application_id: app.application_id,
        company: app.company || null,
        title: app.title || app.role || null,
        confidence: Number(Math.min(0.99, Math.max(0, score)).toFixed(2)),
        evidence,
      });
    }
  }

  candidates.sort((a, b) => b.confidence - a.confidence);

  if (candidates.length === 0) {
    return {
      status: 'unmatched',
      matched_application_id: null,
      confidence: 0,
      rfc_headers_used: rfcAllowed,
      candidate_matches: [],
      rationale: 'No application matched message identifiers, domain, company, or role.',
    };
  }

  const top = candidates[0];
  const second = candidates[1] || null;
  const isAmbiguous = Boolean(second && (top.confidence - second.confidence) < 0.15 && top.confidence < 0.95);

  if (isAmbiguous) {
    return {
      status: 'ambiguous',
      matched_application_id: null,
      confidence: top.confidence,
      rfc_headers_used: rfcAllowed,
      candidate_matches: candidates.slice(0, 3),
      rationale: `Ambiguous match across ${candidates.length} applications (${candidates.slice(0, 2).map(c => c.application_id).join(', ')}); user confirmation required.`,
    };
  }

  if (top.confidence >= 0.75) {
    return {
      status: 'matched',
      matched_application_id: top.application_id,
      confidence: top.confidence,
      rfc_headers_used: rfcAllowed,
      candidate_matches: candidates.slice(0, 3),
      rationale: `Matched ${top.application_id} via ${top.evidence.join(', ')}.`,
    };
  }

  return {
    status: 'uncertain',
    matched_application_id: null,
    confidence: top.confidence,
    rfc_headers_used: rfcAllowed,
    candidate_matches: candidates.slice(0, 3),
    rationale: `Low-confidence match (${top.confidence}) for ${top.application_id}; remains unconfirmed.`,
  };
}

/**
 * Process a single synthetic/mock message strictly in memory.
 * Never persists raw email body, HTML, snippets, excerpts, attachments, or full personal email addresses.
 */
export function processEmailMessageInMemory(rawMessage, {
  capabilities = {},
  applications = [],
  candidateProfile = null,
  policyVersion = '2026-12-stage1',
} = {}) {
  if (!isObj(rawMessage)) {
    throw new Error('MALFORMED_MESSAGE: Email message must be a JSON object.');
  }
  const messageId = typeof rawMessage.id === 'string' ? rawMessage.id.trim() : '';
  const threadId = typeof rawMessage.thread_id === 'string' ? rawMessage.thread_id.trim() : '';
  if (!messageId || !SAFE_ID_RE.test(messageId)) {
    throw new Error(`INVALID_IDENTIFIER: Invalid or missing gmail message id "${String(rawMessage.id)}".`);
  }
  if (threadId && !SAFE_ID_RE.test(threadId)) {
    throw new Error(`INVALID_IDENTIFIER: Invalid gmail thread_id "${String(rawMessage.thread_id)}".`);
  }

  const senderDomain = normalizeSenderDomain(rawMessage.sender_domain);
  const authSignals = isObj(rawMessage.auth_signals) ? rawMessage.auth_signals : {};
  const spoofed = authSignals.spf === 'fail' || authSignals.dkim === 'fail' || authSignals.dmarc === 'fail';

  const sanitized = sanitizeTransientEmailContent({
    subject: rawMessage.subject || '',
    textBody: rawMessage.plain_text || '',
    htmlBody: rawMessage.html_body || '',
    attachments: rawMessage.attachments || [],
  });

  const securityFlags = [...sanitized.security_flags];
  if (spoofed) securityFlags.push('spoofed_sender');

  const eventId = `gev_${sha256Short(`${messageId}:${threadId}`)}`;

  if (sanitized.quarantined) {
    return {
      event_id: eventId,
      state: 'observed',
      track: 'quarantined',
      category: 'quarantined_security',
      confidence: 1.0,
      received_at: rawMessage.received_at || null,
      identifiers: {
        gmail_message_id: messageId,
        gmail_thread_id: threadId || null,
      },
      sender_domain: senderDomain,
      security: {
        quarantined: true,
        quarantine_reasons: sanitized.quarantine_reasons,
        security_flags: securityFlags,
        blocked_urls: [],
      },
      derived: null,
      matching: null,
      proposed_to_status: null,
      provenance: {
        source: 'gmail_stage2a_mock',
        policy_version: policyVersion,
        privacy_review_status: 'pending_review',
      },
    };
  }

  const subj = sanitized.subject_transient;
  const body = sanitized.text_transient;
  const { company, role_title } = extractCompanyAndRole(subj, body, senderDomain);

  // Evaluate Track B (Employer Response) and Track A (Opportunity Discovery)
  const resp = classifyEmployerResponse({ subject: subj, body, senderDomain, spoofed });
  const opp = classifyAndExtractOpportunity({
    messageId,
    threadId: threadId || null,
    subject: subj,
    body,
    senderDomain,
    spoofed,
    candidateProfile,
  });

  const blockedUrls = opp.blocked_urls || [];
  if (blockedUrls.length > 0) securityFlags.push('malicious_url_blocked');

  // Decide winning track: Track B wins when an employer response pattern matched cleanly
  // (or when spoofed employer response should be held as unrelated_or_uncertain)
  if (resp.matched && (!opp.is_opportunity || resp.confidence >= opp.confidence || spoofed)) {
    const correlation = correlateResponseToApplications({
      message: {
        id: messageId,
        thread_id: threadId || null,
        sender_domain: senderDomain,
        received_at: rawMessage.received_at || null,
        rfc_in_reply_to: rawMessage.rfc_in_reply_to || null,
        rfc_references: rawMessage.rfc_references || [],
      },
      extractedCompany: company,
      extractedRole: role_title,
      capabilities,
      applications,
    });

    const proposedStatus = (!spoofed && correlation.status === 'matched')
      ? (RESPONSE_TO_LEDGER_STATUS[resp.category] || null)
      : null;

    const state = (proposedStatus && correlation.status === 'matched') ? 'proposed' : 'observed';

    return {
      event_id: eventId,
      state,
      track: 'employer_response',
      category: resp.category,
      confidence: resp.confidence,
      received_at: rawMessage.received_at || null,
      identifiers: {
        gmail_message_id: messageId,
        gmail_thread_id: threadId || null,
      },
      sender_domain: senderDomain,
      security: {
        quarantined: false,
        quarantine_reasons: [],
        security_flags: securityFlags,
        blocked_urls: blockedUrls,
      },
      derived: {
        company,
        role_title,
        dates: resp.details.dates,
        times: resp.details.times,
        timezone: resp.details.timezone,
        assessment_deadline: resp.details.assessment_deadline,
        interview_platform: resp.details.interview_platform,
      },
      matching: correlation,
      proposed_to_status: proposedStatus,
      provenance: {
        source: 'gmail_stage2a_mock',
        policy_version: policyVersion,
        privacy_review_status: 'pending_review',
      },
    };
  }

  // Track A (Job Opportunity Discovery or non_job_promo / unrelated)
  const state = opp.is_opportunity ? 'proposed' : 'observed';
  return {
    event_id: eventId,
    state,
    track: 'opportunity_discovery',
    category: opp.category,
    confidence: opp.confidence,
    received_at: rawMessage.received_at || null,
    identifiers: {
      gmail_message_id: messageId,
      gmail_thread_id: threadId || null,
    },
    sender_domain: senderDomain,
    security: {
      quarantined: false,
      quarantine_reasons: [],
      security_flags: securityFlags,
      blocked_urls: blockedUrls,
    },
    derived: opp.extracted,
    match_result: opp.match_result,
    relevance_signals: opp.relevance_signals,
    matching: null,
    proposed_to_status: null,
    provenance: {
      source: 'gmail_stage2a_mock',
      policy_version: policyVersion,
      privacy_review_status: 'pending_review',
    },
  };
}

/**
 * Deduplicate opportunity events across multiple job alerts / newsletters
 * using canonical posting URL and normalize(company)::normalize(role_title).
 */
export function deduplicateDiscoveredOpportunities(events = []) {
  const byUrl = new Map();
  const byFingerprint = new Map();
  const unique = [];
  let duplicateCount = 0;

  for (const ev of events) {
    if (!isObj(ev) || ev.track !== 'opportunity_discovery' || !isObj(ev.derived)) continue;
    const url = ev.derived.posting_url || null;
    const fp = ev.derived.canonical_fingerprint || null;

    const existing = (url && byUrl.get(url)) || (fp && byFingerprint.get(fp)) || null;
    if (existing) {
      duplicateCount += 1;
      const msgId = ev.identifiers?.gmail_message_id;
      if (msgId && !existing.source_message_ids.includes(msgId)) {
        existing.source_message_ids.push(msgId);
      }
      continue;
    }
    const entry = {
      primary_event_id: ev.event_id,
      category: ev.category,
      derived: { ...ev.derived },
      source_message_ids: ev.identifiers?.gmail_message_id ? [ev.identifiers.gmail_message_id] : [],
    };
    unique.push(entry);
    if (url) byUrl.set(url, entry);
    if (fp) byFingerprint.set(fp, entry);
  }

  return { unique, duplicate_count: duplicateCount };
}

/**
 * Four-state in-memory event lifecycle store (observed -> proposed -> confirmed | dismissed).
 * Strictly offline test store — NEVER touches logs/gmail/events.json or real logs/applications-log.json.
 */
export function createInMemoryEventStore() {
  const eventsById = new Map();
  const eventIdByGmailMsgId = new Map();

  return {
    ingest(event) {
      if (!isObj(event) || !event.event_id || !event.identifiers?.gmail_message_id) {
        throw new Error('INVALID_EVENT: Event must contain event_id and identifiers.gmail_message_id.');
      }
      const msgId = event.identifiers.gmail_message_id;
      if (eventIdByGmailMsgId.has(msgId)) {
        const existing = eventsById.get(eventIdByGmailMsgId.get(msgId));
        return { action: 'duplicate_ignored', event: existing };
      }
      const stored = structuredClone(event);
      eventsById.set(stored.event_id, stored);
      eventIdByGmailMsgId.set(msgId, stored.event_id);
      return { action: 'ingested', event: stored };
    },

    get(eventId) {
      return eventsById.get(eventId) || null;
    },

    list() {
      return [...eventsById.values()];
    },

    dismiss({ eventId, reason = 'user_dismissed' } = {}) {
      const ev = eventsById.get(eventId);
      if (!ev) throw new Error(`EVENT_NOT_FOUND: ${String(eventId)}`);
      if (ev.state === 'confirmed') {
        throw new Error(`INVALID_STATE_TRANSITION: Cannot dismiss already confirmed event "${eventId}".`);
      }
      ev.state = 'dismissed';
      ev.dismiss_reason = String(reason || 'user_dismissed');
      return ev;
    },

    /**
     * Explicit confirmation against an in-memory synthetic test ledger ONLY.
     * Validates exact eventId, proposed state, applicationId, and target status.
     * Preserves immutable applied_at and original submission receipt.
     */
    confirm({
      eventId,
      expectedApplicationId,
      expectedToStatus,
      syntheticLedger,
      confirmedAt = new Date().toISOString(),
    } = {}) {
      const ev = eventsById.get(eventId);
      if (!ev) throw new Error(`EVENT_NOT_FOUND: ${String(eventId)}`);
      if (ev.state !== 'proposed') {
        throw new Error(`UNAUTHORIZED_CONFIRMATION: Event "${eventId}" is in state "${ev.state}"; only "proposed" events can be confirmed.`);
      }
      if (!ev.matching || ev.matching.status !== 'matched' || !ev.matching.matched_application_id) {
        throw new Error(`UNAUTHORIZED_CONFIRMATION: Event "${eventId}" does not have a verified unambiguous application match.`);
      }
      if (String(expectedApplicationId || '') !== String(ev.matching.matched_application_id)) {
        throw new Error(`CONFIRMATION_MISMATCH: expectedApplicationId "${expectedApplicationId}" does not match proposed application "${ev.matching.matched_application_id}".`);
      }
      if (String(expectedToStatus || '') !== String(ev.proposed_to_status || '')) {
        throw new Error(`CONFIRMATION_MISMATCH: expectedToStatus "${expectedToStatus}" does not match proposed status "${ev.proposed_to_status}".`);
      }
      if (!Array.isArray(syntheticLedger)) {
        throw new Error('SYNTHETIC_LEDGER_REQUIRED: Stage 2A confirmation requires an explicit in-memory syntheticLedger array.');
      }

      const appIdx = syntheticLedger.findIndex(r => isObj(r) && r.application_id === expectedApplicationId);
      if (appIdx === -1) {
        throw new Error(`APPLICATION_NOT_FOUND: Synthetic ledger does not contain "${expectedApplicationId}".`);
      }

      const prev = syntheticLedger[appIdx];
      const nextStageEvent = {
        event_id: ev.event_id,
        from_status: prev.status,
        to_status: expectedToStatus,
        at: ev.received_at || confirmedAt,
        confirmed_at: confirmedAt,
        source: 'email_intelligence_approved',
        verified: true,
        gmail_message_id: ev.identifiers.gmail_message_id,
        policy_version: ev.provenance?.policy_version || '2026-12-stage1',
        privacy_review_status: ev.provenance?.privacy_review_status || 'pending_review',
      };

      const updated = {
        ...prev,
        status: expectedToStatus,
        applied_at: prev.applied_at, // strictly immutable
        receipt_quote: prev.receipt_quote, // strictly immutable
        updated_at: confirmedAt,
        stage_history: [...(Array.isArray(prev.stage_history) ? prev.stage_history : []), nextStageEvent],
        provenance: {
          ...(isObj(prev.provenance) ? prev.provenance : {}),
          last_updated_by: 'gmail_intel_confirmed',
          email_message_id: ev.identifiers.gmail_message_id,
          source_event_id: ev.event_id,
          consent_policy_version: ev.provenance?.policy_version || '2026-12-stage1',
        },
      };

      syntheticLedger[appIdx] = updated;
      ev.state = 'confirmed';
      ev.confirmed_at = confirmedAt;
      return { event: ev, application: updated };
    },
  };
}

// ---------------- Optional Interview Prep Helper (privacy-gated, no auto-send) ----------------

const TZ_OFFSETS = Object.freeze({
  UTC: 0, GMT: 0, CET: 1, CEST: 2, EET: 2, EEST: 3, EST: -5, EDT: -4,
  PST: -8, PDT: -7, CST: -6, MST: -7, GST: 4, AST: 3, IRST: 3.5,
});

function parseOffsetMinutes(tz) {
  if (!tz) return null;
  const m = String(tz).match(/^(UTC|GMT)([+-]\d{1,2}(?::?\d{2})?)?$/i);
  if (m) {
    if (!m[2]) return 0;
    const sign = m[2].startsWith('-') ? -1 : 1;
    const body = m[2].slice(1).replace(':', '');
    const h = Number(body.slice(0, -2) || body) || 0;
    const mm = body.length > 2 ? Number(body.slice(-2)) : 0;
    return sign * (h * 60 + mm);
  }
  if (Object.prototype.hasOwnProperty.call(TZ_OFFSETS, tz)) return TZ_OFFSETS[tz] * 60;
  if (tz === 'Africa/Cairo') return 120;
  if (tz === 'Europe/Berlin') return 120;
  if (tz === 'Europe/London') return 60;
  if (tz === 'America/New_York') return -240;
  if (tz === 'Asia/Dubai') return 240;
  return null;
}

function toUtcIsoFromParts(y, mo, d, h, mi, offsetMinutes) {
  const ms = Date.UTC(y, mo - 1, d, h, mi, 0) - (offsetMinutes || 0) * 60000;
  return new Date(ms).toISOString();
}

function parseExactStartFromText(dates, times, timezone) {
  if (!Array.isArray(dates) || dates.length === 0 || !Array.isArray(times) || times.length === 0) return null;
  const offset = parseOffsetMinutes(timezone);
  for (const dateText of dates) {
    let ym = null;
    let mname = null;
    let day = null;
    let year = null;
    const iso = String(dateText).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) { ym = { y: Number(iso[1]), mo: Number(iso[2]) }; day = Number(iso[3]); year = Number(iso[1]); }
    else {
      const months = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
      const named = String(dateText).trim().match(/(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+([A-Za-z]{3,})[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?/i)
        || String(dateText).trim().match(/([A-Za-z]{3,})[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?/i);
      if (!named) continue;
      const mo = months[named[1].slice(0, 3).toLowerCase()];
      if (!mo) continue;
      ym = { mo };
      day = Number(named[2]);
      year = named[3] ? Number(named[3]) : new Date().getUTCFullYear();
    }
    for (const timeText of times) {
      const tm = String(timeText).trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM|am|pm)?$/);
      if (!tm) continue;
      let h = Number(tm[1]);
      const mi = tm[2] ? Number(tm[2]) : 0;
      const ap = tm[3] ? tm[3].toUpperCase() : null;
      if (ap === 'PM' && h < 12) h += 12;
      if (ap === 'AM' && h === 12) h = 0;
      return toUtcIsoFromParts(year, ym.mo, day, h, mi, offset);
    }
  }
  return null;
}

function isGmailEventLike(input) {
  return isObj(input)
    && typeof input.category === 'string'
    && (typeof input.event_id === 'string' || isObj(input.derived) || isObj(input.security));
}

function resolveApplicationsLogPath(root) {
  return path.resolve(root, 'logs', 'applications-log.json');
}

function outputInsideBlockedPath(outputDir, root) {
  if (!outputDir) return false;
  const resolved = path.resolve(outputDir);
  const gmailDir = path.resolve(root, 'logs', 'gmail');
  if (isWithinDir(resolved, gmailDir)) return true;
  const ledger = resolveApplicationsLogPath(root);
  if (resolved === ledger || isWithinDir(ledger, resolved === path.dirname(ledger) ? resolved : resolved)) {
    const relLedger = path.relative(resolved, ledger);
    if (relLedger === '' || (!relLedger.startsWith('..') && !path.isAbsolute(relLedger))) return true;
  }
  return false;
}

export function prepareInterviewFromEmail(input, options = {}) {
  const opts = isObj(options) ? options : {};
  const root = opts.root || process.cwd();

  if (opts.persistGmailEvent === true) {
    throw new Error('GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW: Gmail persistence is blocked pending PRIVACY_REVIEW_GATE. Pass persistGmailEvent:false (default).');
  }
  const outputDir = opts.outputDir || opts.output_dir || null;
  const boundary = opts.boundary ? path.resolve(opts.boundary) : null;
  if (outputDir && outputInsideBlockedPath(outputDir, root)) {
    throw new Error('GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW: outputDir must not resolve inside logs/gmail or logs/applications-log.json.');
  }
  if (outputDir && opts.exportToDisk === true && !boundary) {
    throw new Error('prepareInterviewFromEmail exportToDisk requires an explicit boundary.');
  }

  let event = null;
  if (isGmailEventLike(input)) {
    event = input;
  } else if (isObj(input)) {
    event = processEmailMessageInMemory(input, {
      capabilities: opts.capabilities || {},
      applications: opts.applications || [],
      candidateProfile: opts.candidateProfile || null,
      policyVersion: opts.policyVersion || '2026-12-stage1',
    });
  } else {
    throw new Error('prepareInterviewFromEmail requires an email message or classified gmail event object.');
  }

  const isQuarantined = event.track === 'quarantined' || event.security?.quarantined === true;
  const flags = Array.isArray(event.security?.security_flags) ? event.security.security_flags : [];
  const isSpoofed = flags.includes('spoofed_sender');
  if (isQuarantined || isSpoofed) {
    throw new Error('prepareInterviewFromEmail rejected quarantined or spoofed email (privacy/security gate).');
  }
  if (event.category !== 'interview_invitation') {
    throw new Error(`prepareInterviewFromEmail requires an interview_invitation event (got "${event.category}").`);
  }

  const derived = isObj(event.derived) ? event.derived : {};
  const company = String(derived.company || opts.company || '').trim();
  const roleTitle = String(derived.role_title || opts.role_title || opts.role || '').trim();
  const platform = String(derived.interview_platform || opts.interview_platform || opts.platform || '').trim();

  let startAt = null;
  const explicitStart = opts.start_at || derived.start_at || input.start_at || null;
  if (explicitStart) {
    const ms = Date.parse(String(explicitStart));
    if (Number.isFinite(ms)) startAt = new Date(ms).toISOString();
  }
  if (!startAt) {
    startAt = parseExactStartFromText(derived.dates, derived.times, derived.timezone);
  }

  const resumeFacts = opts.resumeFacts || opts.resumeData || opts.resume_facts || opts.resume_data || null;
  const technologies = [
    ...(Array.isArray(opts.technologies) ? opts.technologies : []),
    ...(Array.isArray(opts.required_skills) ? opts.required_skills : []),
    ...(Array.isArray(derived.skills) ? derived.skills : []),
  ];

  const invite = {
    company: company || undefined,
    role_title: roleTitle || undefined,
    role: roleTitle || undefined,
    title: opts.title || undefined,
    start_at: startAt || undefined,
    end_at: opts.end_at || derived.end_at || undefined,
    duration_minutes: opts.duration_minutes ?? derived.duration_minutes ?? undefined,
    location: opts.location || derived.location || platform || undefined,
    interview_platform: platform || undefined,
    technologies: technologies.length ? technologies : undefined,
    required_skills: technologies.length ? technologies : undefined,
    description: opts.description || undefined,
  };

  const base = {
    auto_send_blocked: true,
    requires_human_review: true,
    privacy_review_status: 'pending_review',
    privacy_review_gate: 'PRIVACY_REVIEW_GATE',
    external_send: false,
    read_only: true,
    category: event.category,
    event_id: event.event_id || null,
    invite,
  };

  if (!startAt) {
    return {
      ...base,
      ics: null,
      ics_reason: 'missing_exact_start_datetime',
      dossier: resumeFacts ? generateInterviewPrepDossier(invite, resumeFacts) : null,
      export: null,
    };
  }

  let ics = null;
  try {
    ics = generateInterviewIcs(invite);
  } catch {
    ics = null;
  }
  const dossier = resumeFacts ? generateInterviewPrepDossier(invite, resumeFacts) : null;

  let exported = null;
  if (opts.exportToDisk === true) {
    if (!outputDir || !boundary) {
      throw new Error('prepareInterviewFromEmail exportToDisk requires outputDir and boundary.');
    }
    exported = exportInterviewPackage(invite, {
      outputDir,
      boundary,
      filenameBase: opts.filenameBase || opts.filename_base || undefined,
      resumeFacts: resumeFacts || {},
      home: opts.home,
    });
    exported = {
      external_send: false,
      local_only: true,
      ics_path: exported.ics_path,
      dossier_path: exported.dossier_path,
      output_dir: exported.output_dir,
    };
  }

  return {
    ...base,
    ics,
    ics_reason: ics ? null : 'generation_failed',
    dossier,
    export: exported,
  };
}
