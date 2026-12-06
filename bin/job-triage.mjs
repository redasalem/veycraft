// Zero-dependency Unified Discovery & Triage Engine for Veycraft (P1.3).
// Connects feed discovery, structured candidate-to-job matching, cross-feed deduplication,
// persistent user triage decisions, Mission Control UI, and the existing application
// preparation workflow (never performs or authorizes automatic final submission).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  isObj,
  matchesAllowedDomain,
  matchesAnyAllowedDomain,
  parseValidatedHttpUrl,
  refuseSymlink,
  writeAtomic,
} from './fs-safety.mjs';
import {
  loadCandidateMatchContext,
  matchCandidateToJob,
} from './job-matching.mjs';
import {
  classifyApplicationOwnership,
  computeApplicationId,
  computeCanonicalResumeFolderRel,
  readValidatedApplicationsLedger,
  readValidatedCvRegistry,
  readWorkspaceTargetingPreferences,
  recordApplication,
  SUBMITTED_STATUSES,
} from './career-intelligence.mjs';
import {
  generateApplicationPreparationPackage,
  readPreparationPackage,
  applyUserReviewAndCorrections,
} from './cv-tailor.mjs';
import {
  mapLegacyToUnifiedState,
  readApplicationState,
} from './application-state.mjs';

export const TRIAGE_STORE_SCHEMA_VERSION = 1;
export const TRIAGE_STORE_REL_PATH = 'logs/radar/triage-store.json';
export const MAX_TRIAGE_ITEMS = 1000;

export const TRIAGE_STATES = Object.freeze([
  'new',
  'matched',
  'review_needed',
  'shortlisted',
  'rejected',
  'preparing_application',
  'applied',
]);

export const TRIAGE_STATE_LABELS = Object.freeze({
  new: 'New',
  matched: 'Matched',
  review_needed: 'Review needed',
  shortlisted: 'Shortlisted',
  rejected: 'Rejected',
  preparing_application: 'Preparing application',
  applied: 'Applied',
});

const TRIAGE_STATE_SET = new Set(TRIAGE_STATES);
const SUBMITTED_STATUS_SET = new Set(SUBMITTED_STATUSES);

const TRACKING_QUERY_PARAMS = new Set([
  'ref', 'source', 'src', 'gh_src', 'lever-origin', 'lever-source', 'ashby_jid_source',
  'trk', 'trkinfo', 'fbclid', 'gclid', 'msclkid', 'igshid', 'mc_cid', 'mc_eid',
  'campaign', 'medium', 'referral', 'referralcode', 'rx_source', 'rx_medium',
]);

const MEANINGFUL_QUERY_PARAMS = new Set([
  'gh_jid', 'jid', 'jobid', 'job_id', 'jk', 'id', 'req', 'reqid', 'req_id', 'posting', 'vacancy', 'position',
]);

const COMPANY_LEGAL_SUFFIX_RE = /\b(?:incorporated|inc|llc|l\.l\.c|ltd|limited|corp|corporation|gmbh|ag|plc|co|company|bv|b\.v|sarl|sas|s\.a|sa|pte|pty|oy|ab|aps|as|sl|srl|spa|nv|kk)\b\.?/gi;

const LOCATION_ALIASES = new Map([
  ['nyc', 'new york'],
  ['new york city', 'new york'],
  ['sf', 'san francisco'],
  ['bay area', 'san francisco'],
  ['uk', 'united kingdom'],
  ['gb', 'united kingdom'],
  ['usa', 'united states'],
  ['us', 'united states'],
  ['u.s.', 'united states'],
  ['u.s.a.', 'united states'],
  ['uae', 'united arab emirates'],
  ['de', 'germany'],
  ['deutschland', 'germany'],
  ['worldwide', 'remote'],
  ['anywhere', 'remote'],
  ['global', 'remote'],
  ['distributed', 'remote'],
  ['work from home', 'remote'],
  ['wfh', 'remote'],
]);

function sha256Hex(str, len = 12) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex').slice(0, len);
}

function cleanStr(val, maxLen = 200) {
  if (typeof val !== 'string') return null;
  const s = val.replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, maxLen) : null;
}

const TRIAGE_PLATFORM_DOMAIN_ALLOWLIST = Object.freeze([
  { platform: 'greenhouse', domains: ['greenhouse.io'] },
  { platform: 'lever', domains: ['lever.co'] },
  { platform: 'ashby', domains: ['ashbyhq.com'] },
  { platform: 'workday', domains: ['myworkdayjobs.com', 'workday.com'] },
  { platform: 'smartrecruiters', domains: ['smartrecruiters.com'] },
  { platform: 'workable', domains: ['workable.com'] },
  { platform: 'linkedin', domains: ['linkedin.com'] },
  { platform: 'remotive', domains: ['remotive.com'] },
  { platform: 'arbeitnow', domains: ['arbeitnow.com'] },
  { platform: 'remoteok', domains: ['remoteok.com'] },
  { platform: 'indeed', domains: ['indeed.com', 'indeed.co.uk', 'indeed.de', 'indeed.fr', 'indeed.ca', 'indeed.nl', 'indeed.es', 'indeed.ae', 'indeed.com.eg'] },
  { platform: 'wellfound', domains: ['wellfound.com'] },
  { platform: 'stepstone', domains: ['stepstone.de', 'stepstone.at', 'stepstone.ch', 'stepstone.be', 'stepstone.nl', 'stepstone.fr', 'stepstone.com', 'stepstone.example'] },
]);

function isSafeHttpUrl(val) {
  return parseValidatedHttpUrl(val, { allowCredentials: false }) !== null;
}

function inferPlatformFromUrl(rawUrl, fallback = 'feed') {
  const parsed = parseValidatedHttpUrl(rawUrl, { allowCredentials: false, standardPortsOnly: true });
  if (!parsed) return fallback;
  for (const entry of TRIAGE_PLATFORM_DOMAIN_ALLOWLIST) {
    if (matchesAnyAllowedDomain(parsed.hostname, entry.domains)) {
      return entry.platform;
    }
  }
  return parsed.hostname.replace(/^www\./, '').split('.')[0] || fallback;
}

// ---------------- Cross-Feed Job Deduplication Engine ----------------

export function normalizeCanonicalPostingUrl(rawUrl) {
  if (!isSafeHttpUrl(rawUrl)) return null;
  try {
    const u = new URL(rawUrl.trim());
    let host = u.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    // Normalize Greenhouse regional/alias domains onto boards.greenhouse.io
    if (host === 'job-boards.greenhouse.io' || host === 'job-boards.eu.greenhouse.io' || host === 'boards.eu.greenhouse.io') {
      host = 'boards.greenhouse.io';
    }
    const pathname = u.pathname.replace(/\/+/g, '/').replace(/\/+$/, '').toLowerCase() || '/';
    const keptParams = [];
    for (const [k, v] of u.searchParams.entries()) {
      const kl = k.toLowerCase();
      if (kl.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(kl)) continue;
      if (MEANINGFUL_QUERY_PARAMS.has(kl) && v.trim()) {
        keptParams.push([kl, v.trim().toLowerCase()]);
      }
    }
    keptParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const queryStr = keptParams.length > 0
      ? `?${keptParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
      : '';
    return `${host}${pathname}${queryStr}`;
  } catch {
    return null;
  }
}

export function normalizeCompanyKey(company) {
  if (typeof company !== 'string') return null;
  const cleaned = company
    .toLowerCase()
    .replace(COMPANY_LEGAL_SUFFIX_RE, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return cleaned || null;
}

// Preserves distinguishing seniority, track, team, and stack qualifiers so similar-but-distinct
// openings (e.g. "Senior Backend Engineer" vs "Senior Backend Engineer (Payments)" vs "Staff Backend Engineer")
// are NEVER collapsed into one record.
export function normalizeTitleKey(title) {
  if (typeof title !== 'string') return null;
  let t = title.toLowerCase();
  t = t
    .replace(/\bsr\.?\b/g, 'senior')
    .replace(/\bjr\.?\b/g, 'junior')
    .replace(/\bswe\b/g, 'software engineer')
    .replace(/\bfull[- ]?stack\b/g, 'fullstack')
    .replace(/\bback[- ]?end\b/g, 'backend')
    .replace(/\bfront[- ]?end\b/g, 'frontend')
    .replace(/\bnode\.?js\b/g, 'nodejs')
    .replace(/\bnext\.?js\b/g, 'nextjs')
    .replace(/\breact\.?js\b/g, 'reactjs')
    .replace(/\s*&\s*/g, ' and ')
    .replace(/[^a-z0-9+#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t || null;
}

export function normalizeLocationBucket(location, workMode = null) {
  const modeNorm = typeof workMode === 'string' ? workMode.trim().toLowerCase() : '';
  const raw = typeof location === 'string' ? location.trim().toLowerCase() : '';
  if (!raw) {
    if (modeNorm === 'remote') return { bucket: 'remote', region: null, mode: 'remote', explicit_city: null };
    if (modeNorm === 'hybrid' || modeNorm === 'onsite') return { bucket: 'unspecified', region: null, mode: modeNorm, explicit_city: null };
    return { bucket: 'unspecified', region: null, mode: 'unknown', explicit_city: null };
  }

  const isRemote = /\b(?:remote|worldwide|anywhere|distributed|work\s+from\s+home|wfh)\b/i.test(raw) || modeNorm === 'remote';
  const isHybrid = /\bhybrid\b/i.test(raw) || modeNorm === 'hybrid';
  const isOnsite = /\b(?:onsite|on-site|in[- ]?office)\b/i.test(raw) || modeNorm === 'onsite';
  const mode = isHybrid ? 'hybrid' : (isOnsite ? 'onsite' : (isRemote ? 'remote' : (modeNorm || 'unknown')));

  // Strip mode tokens to inspect geographic tokens
  const geoRaw = raw
    .replace(/\b(?:fully\s+remote|remote|hybrid|onsite|on-site|in[- ]?office|worldwide|anywhere|global|distributed|wfh|work\s+from\s+home)\b/gi, ' ')
    .replace(/[()[\]|/]+/g, ',')
    .replace(/\s+/g, ' ')
    .trim();

  const parts = geoRaw
    .split(',')
    .map(p => p.replace(/[^a-z0-9\s.-]/g, '').trim())
    .filter(Boolean)
    .map(p => LOCATION_ALIASES.get(p) || p);

  const primaryGeo = parts[0] || null;
  if (mode === 'remote' && !primaryGeo) {
    return { bucket: 'remote', region: null, mode: 'remote', explicit_city: null };
  }
  if (mode === 'remote' && primaryGeo) {
    return { bucket: `remote:${primaryGeo}`, region: primaryGeo, mode: 'remote', explicit_city: primaryGeo };
  }
  if (primaryGeo) {
    return { bucket: primaryGeo, region: parts[1] || null, mode, explicit_city: primaryGeo };
  }
  return { bucket: 'unspecified', region: null, mode, explicit_city: null };
}

export function extractStableProviderJobId(item = {}, canonicalUrl = null) {
  const rawUrl = isSafeHttpUrl(item.url) ? item.url.trim() : null;
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      let host = u.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
      if (host === 'job-boards.greenhouse.io' || host === 'job-boards.eu.greenhouse.io' || host === 'boards.eu.greenhouse.io') {
        host = 'boards.greenhouse.io';
      }
      const p = u.pathname.replace(/\/+/g, '/').replace(/\/+$/, '');

      // Greenhouse: /<org>/jobs/<id> or ?gh_jid=<id>
      if (host === 'boards.greenhouse.io') {
        const m = p.match(/^\/([^/]+)\/jobs\/(\d+)$/i);
        if (m) return { stable_id: `ats:greenhouse:${m[1].toLowerCase()}:${m[2]}`, provider_scope: `ats:greenhouse:${m[1].toLowerCase()}` };
      }
      const ghJid = u.searchParams.get('gh_jid');
      if (ghJid && /^\d+$/.test(ghJid.trim())) {
        const compScope = normalizeCompanyKey(item.company) || host;
        return { stable_id: `ats:greenhouse:${compScope}:${ghJid.trim()}`, provider_scope: `ats:greenhouse:${compScope}` };
      }

      // Lever: jobs.lever.co/<org>/<uuid>
      if (host === 'jobs.lever.co' || host === 'jobs.eu.lever.co') {
        const m = p.match(/^\/([^/]+)\/([a-f0-9-]{8,})$/i);
        if (m) return { stable_id: `ats:lever:${m[1].toLowerCase()}:${m[2].toLowerCase()}`, provider_scope: `ats:lever:${m[1].toLowerCase()}` };
      }

      // Ashby: jobs.ashbyhq.com/<org>/<uuid>
      if (host === 'jobs.ashbyhq.com') {
        const m = p.match(/^\/([^/]+)\/([a-f0-9-]{8,})(?:\/application)?$/i);
        if (m) return { stable_id: `ats:ashby:${m[1].toLowerCase()}:${m[2].toLowerCase()}`, provider_scope: `ats:ashby:${m[1].toLowerCase()}` };
      }

      // SmartRecruiters: jobs.smartrecruiters.com/<org>/<id>
      if (host === 'jobs.smartrecruiters.com') {
        const m = p.match(/^\/([^/]+)\/(\d+)(?:-|$)/i);
        if (m) return { stable_id: `ats:smartrecruiters:${m[1].toLowerCase()}:${m[2]}`, provider_scope: `ats:smartrecruiters:${m[1].toLowerCase()}` };
      }

      // Workday: *.myworkdayjobs.com/.../job/..._<reqId>
      if (matchesAllowedDomain(host, 'myworkdayjobs.com')) {
        const m = p.match(/[_/](R?\d{4,}|JR\d{3,}|REQ[-_]?\d{3,})$/i);
        if (m) return { stable_id: `ats:workday:${host}:${m[1].toUpperCase()}`, provider_scope: `ats:workday:${host}` };
      }

      // Remotive: /remote-jobs/<cat>/<slug>-<digits>
      if (host === 'remotive.com') {
        const m = p.match(/-(\d{5,})$/);
        if (m) return { stable_id: `board:remotive:${m[1]}`, provider_scope: 'board:remotive' };
      }
    } catch {
      // ignore invalid URL
    }
  }

  // Explicit structured external/requisition ID from feed JSON/XML
  const rawExt = item.external_id ?? item.requisition_id ?? item.req_id ?? item.job_id ?? item.provider_job_id ?? item.id ?? null;
  if (rawExt !== null && rawExt !== undefined) {
    const extStr = String(rawExt).trim();
    if (extStr && extStr.length <= 120 && !/^https?:\/\//i.test(extStr)) {
      const compScope = normalizeCompanyKey(item.company);
      const hostScope = canonicalUrl ? canonicalUrl.split('/')[0] : null;
      const scope = compScope ? `company:${compScope}` : (hostScope ? `host:${hostScope}` : null);
      if (scope) {
        return {
          stable_id: `ext:${scope}:${extStr.toLowerCase()}`,
          provider_scope: `ext:${scope}`,
        };
      }
    }
  }

  return { stable_id: null, provider_scope: null };
}

export function computeJobIdentity(item = {}) {
  const canonicalUrl = normalizeCanonicalPostingUrl(item.url);
  const { stable_id: stableId, provider_scope: providerScope } = extractStableProviderJobId(item, canonicalUrl);
  const companyKey = normalizeCompanyKey(item.company);
  const titleKey = normalizeTitleKey(item.title || item.role_title || item.role);
  const locInfo = normalizeLocationBucket(
    item.location || (Array.isArray(item.locations) ? item.locations[0] : null),
    item.work_mode || (item.remote === true ? 'remote' : null),
  );

  const compositeKey = (companyKey && titleKey)
    ? `${companyKey}::${titleKey}::${locInfo.bucket}`
    : null;
  const companyTitleKey = (companyKey && titleKey)
    ? `${companyKey}::${titleKey}`
    : null;

  const primarySeed = stableId || canonicalUrl || compositeKey || `${titleKey || 'untitled'}::${sha256Hex(JSON.stringify(item), 8)}`;
  const id = `job_${sha256Hex(primarySeed, 12)}`;

  return {
    id,
    stable_id: stableId,
    provider_scope: providerScope,
    canonical_url: canonicalUrl,
    company_key: companyKey,
    title_key: titleKey,
    location_bucket: locInfo.bucket,
    location_mode: locInfo.mode,
    explicit_city: locInfo.explicit_city,
    composite_key: compositeKey,
    company_title_key: companyTitleKey,
  };
}

function areLocationBucketsCompatible(idA, idB) {
  if (idA.location_bucket === idB.location_bucket) return true;
  // Conflicting work modes (remote vs explicit onsite) are distinct openings
  if (
    (idA.location_mode === 'remote' && idB.location_mode === 'onsite') ||
    (idA.location_mode === 'onsite' && idB.location_mode === 'remote')
  ) {
    return false;
  }
  // If both specify explicit cities/regions and they differ -> distinct openings (e.g. Berlin vs Austin)
  if (idA.explicit_city && idB.explicit_city && idA.explicit_city !== idB.explicit_city) {
    return false;
  }
  // One unspecified + the other specified (with non-conflicting mode) => compatible fallback match
  if (idA.location_bucket === 'unspecified' || idB.location_bucket === 'unspecified') {
    return true;
  }
  // `remote` vs `remote:europe` -> compatible if one is generic remote and the other is regional remote?
  // Be conservative: if one explicitly specifies a region restriction (remote:us) and the other is remote:eu,
  // explicit_city differs (already returned false above). If one is plain remote and the other is remote:<region>,
  // treat as compatible ONLY when same company + exact same title (commonly syndicated across boards where one board omits region).
  if (
    (idA.location_bucket === 'remote' && idB.location_mode === 'remote') ||
    (idB.location_bucket === 'remote' && idA.location_mode === 'remote')
  ) {
    return true;
  }
  return false;
}

export function areJobsDuplicates(identityA, identityB, existingSourceUrls = []) {
  if (!identityA || !identityB) return { duplicate: false, reason: null };

  // 1. Explicit stable provider IDs
  if (identityA.stable_id && identityB.stable_id) {
    if (identityA.stable_id === identityB.stable_id) {
      return { duplicate: true, reason: 'stable_id' };
    }
    // Same provider/company scope with DIFFERENT explicit requisition/job IDs => explicitly DISTINCT openings
    if (identityA.provider_scope && identityA.provider_scope === identityB.provider_scope) {
      return { duplicate: false, reason: 'distinct_stable_id_same_provider' };
    }
  }

  // 2. Canonical URL match (including previously merged source_urls)
  if (identityA.canonical_url) {
    if (identityB.canonical_url && identityA.canonical_url === identityB.canonical_url) {
      return { duplicate: true, reason: 'canonical_url' };
    }
    if (Array.isArray(existingSourceUrls)) {
      for (const u of existingSourceUrls) {
        if (normalizeCanonicalPostingUrl(u) === identityA.canonical_url) {
          return { duplicate: true, reason: 'source_url' };
        }
      }
    }
  }

  // 3. Fallback: normalized company + exact normalized title + compatible location
  if (
    identityA.company_key &&
    identityB.company_key &&
    identityA.company_key === identityB.company_key &&
    identityA.title_key &&
    identityB.title_key &&
    identityA.title_key === identityB.title_key
  ) {
    if (areLocationBucketsCompatible(identityA, identityB)) {
      return { duplicate: true, reason: 'company_title_location' };
    }
    return { duplicate: false, reason: 'distinct_location_or_mode' };
  }

  return { duplicate: false, reason: null };
}

// ---------------- Match Summary & PII-Safe Projection ----------------

function extractSafeMatchView(matchResult) {
  if (!isObj(matchResult)) return null;
  const dims = isObj(matchResult.dimensions) ? matchResult.dimensions : {};
  const skillsDim = isObj(dims.skills) ? dims.skills : {};
  const expDim = isObj(dims.experience) ? dims.experience : {};
  const locDim = isObj(dims.location) ? dims.location : {};
  const salDim = isObj(dims.salary) ? dims.salary : {};
  const langDim = isObj(dims.languages) ? dims.languages : {};

  return {
    score: Number.isFinite(Number(matchResult.score)) ? Math.round(Number(matchResult.score)) : 0,
    score_10: Number.isFinite(Number(matchResult.score_10)) ? Number(matchResult.score_10) : 0,
    confidence: Number.isFinite(Number(matchResult.confidence)) ? Math.round(Number(matchResult.confidence)) : 0,
    confidence_level: cleanStr(matchResult.confidence_level, 20) || 'low',
    recommendation: cleanStr(matchResult.recommendation, 32) || 'review',
    has_mandatory_failure: Boolean(matchResult.has_mandatory_failure),
    matched_required_skills: Array.isArray(skillsDim.matched_required) ? [...skillsDim.matched_required] : [],
    matched_preferred_skills: Array.isArray(skillsDim.matched_preferred) ? [...skillsDim.matched_preferred] : [],
    missing_required_skills: Array.isArray(matchResult.missing_requirements?.required_skills)
      ? [...matchResult.missing_requirements.required_skills]
      : (Array.isArray(skillsDim.missing_required) ? [...skillsDim.missing_required] : []),
    missing_preferred_skills: Array.isArray(matchResult.missing_requirements?.preferred_skills)
      ? [...matchResult.missing_requirements.preferred_skills]
      : (Array.isArray(skillsDim.missing_preferred) ? [...skillsDim.missing_preferred] : []),
    forbidden_required_skills: Array.isArray(skillsDim.forbidden_required) ? [...skillsDim.forbidden_required] : [],
    mandatory_failures: Array.isArray(matchResult.mandatory_failures) ? [...matchResult.mandatory_failures] : [],
    deal_breakers: Array.isArray(matchResult.deal_breakers) ? [...matchResult.deal_breakers] : [],
    unknown_or_unverified: Array.isArray(matchResult.unknown_or_unverified) ? [...matchResult.unknown_or_unverified] : [],
    experience: {
      score: expDim.score ?? null,
      max: expDim.max ?? 20,
      status: expDim.status || 'unknown',
      candidate_relevant_years: expDim.candidate_relevant_years ?? null,
      candidate_total_years: expDim.candidate_total_years ?? null,
      experience_provenance: expDim.experience_provenance || 'unverified',
      job_min_years: expDim.job_min_years ?? null,
      job_seniority: expDim.job_seniority || 'unspecified',
      candidate_seniority: expDim.candidate_seniority || 'unspecified',
      seniority_compatibility: expDim.seniority_compatibility || 'unknown',
      note: expDim.note || null,
    },
    location: {
      score: locDim.score ?? null,
      max: locDim.max ?? 15,
      status: locDim.status || 'unknown',
      job_work_mode: locDim.job_work_mode || 'unspecified',
      job_locations: Array.isArray(locDim.job_locations) ? [...locDim.job_locations] : [],
      geo_restrictions: Array.isArray(locDim.geo_restrictions) ? [...locDim.geo_restrictions] : [],
      note: locDim.note || null,
    },
    salary: {
      score: salDim.score ?? null,
      max: salDim.max ?? 10,
      status: salDim.status || 'unknown',
      job_salary: isObj(salDim.job_salary) ? { ...salDim.job_salary } : null,
      note: salDim.note || null,
    },
    languages: {
      score: langDim.score ?? null,
      max: langDim.max ?? 5,
      status: langDim.status || 'not_specified',
      matched_required: Array.isArray(langDim.matched_required) ? [...langDim.matched_required] : [],
      missing_required: Array.isArray(langDim.missing_required) ? [...langDim.missing_required] : [],
    },
    explanation: isObj(matchResult.explanation)
      ? {
          summary: cleanStr(matchResult.explanation.summary, 280) || '',
          strengths: Array.isArray(matchResult.explanation.strengths) ? matchResult.explanation.strengths.slice(0, 6) : [],
          gaps: Array.isArray(matchResult.explanation.gaps) ? matchResult.explanation.gaps.slice(0, 6) : [],
          warnings: Array.isArray(matchResult.explanation.warnings) ? matchResult.explanation.warnings.slice(0, 6) : [],
        }
      : null,
    privacy_safe: true,
  };
}

export function computeSystemTriageState(matchView, { injectionFlags = [], minMatchScore = 7 } = {}) {
  if (!matchView) return 'new';
  const hasInjection = Array.isArray(injectionFlags) && injectionFlags.length > 0;
  // Never auto-shortlist or auto-approve regardless of score.
  if (
    matchView.has_mandatory_failure ||
    (matchView.mandatory_failures && matchView.mandatory_failures.length > 0) ||
    (matchView.deal_breakers && matchView.deal_breakers.length > 0) ||
    hasInjection ||
    matchView.confidence_level === 'low' ||
    matchView.score_10 < minMatchScore
  ) {
    return 'review_needed';
  }
  return 'matched';
}

// ---------------- Persistent Triage Store I/O ----------------

export function getTriageStorePath(root) {
  return path.join(path.resolve(root), 'logs', 'radar', 'triage-store.json');
}

export function loadTriageStore(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const storePath = getTriageStorePath(resolvedRoot);
  if (!fs.existsSync(storePath)) {
    return {
      exists: false,
      path: storePath,
      doc: {
        schema_version: TRIAGE_STORE_SCHEMA_VERSION,
        updated_at: null,
        items: [],
      },
    };
  }
  refuseSymlink(storePath, resolvedRoot, home);
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    const items = Array.isArray(parsed?.items) ? parsed.items.filter(isObj) : [];
    return {
      exists: true,
      path: storePath,
      doc: {
        schema_version: TRIAGE_STORE_SCHEMA_VERSION,
        updated_at: parsed?.updated_at || null,
        items,
      },
    };
  } catch {
    return {
      exists: true,
      path: storePath,
      corrupt: true,
      doc: {
        schema_version: TRIAGE_STORE_SCHEMA_VERSION,
        updated_at: null,
        items: [],
      },
    };
  }
}

export function saveTriageStore(root, items, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const resolvedRoot = path.resolve(root);
  const storePath = getTriageStorePath(resolvedRoot);
  const sorted = [...items].sort((a, b) => {
    const ta = Date.parse(a.last_seen_at || a.first_seen_at || '') || 0;
    const tb = Date.parse(b.last_seen_at || b.first_seen_at || '') || 0;
    return tb - ta || String(a.id || '').localeCompare(String(b.id || ''));
  });
  const trimmed = sorted.slice(0, MAX_TRIAGE_ITEMS);
  const payload = {
    schema_version: TRIAGE_STORE_SCHEMA_VERSION,
    updated_at: nowIso,
    items: trimmed,
  };
  writeAtomic(storePath, JSON.stringify(payload, null, 2) + '\n', {
    mode: 0o600,
    boundary: resolvedRoot,
    home,
  });
  return { path: storePath, count: trimmed.length, payload };
}

function buildSourceEntry(entry, nowIso) {
  return {
    feed_name: cleanStr(entry.source_name || entry.feed_name || 'Direct Feed', 80) || 'Direct Feed',
    source_url: isSafeHttpUrl(entry.feed_url) ? entry.feed_url.trim() : (cleanStr(entry.source_label, 180) || null),
    item_url: isSafeHttpUrl(entry.url) ? entry.url.trim() : null,
    external_id: entry.external_id !== undefined && entry.external_id !== null ? String(entry.external_id).trim().slice(0, 120) : null,
    first_seen_at: nowIso,
    last_seen_at: nowIso,
  };
}

function mergeSourcesList(existingSources = [], incomingSource, nowIso) {
  const list = Array.isArray(existingSources) ? existingSources.map(s => ({ ...s })) : [];
  const incUrlNorm = normalizeCanonicalPostingUrl(incomingSource.item_url);
  const idx = list.findIndex(s =>
    s.feed_name === incomingSource.feed_name &&
    (normalizeCanonicalPostingUrl(s.item_url) === incUrlNorm || s.external_id === incomingSource.external_id),
  );
  if (idx >= 0) {
    list[idx].last_seen_at = nowIso;
    if (!list[idx].item_url && incomingSource.item_url) list[idx].item_url = incomingSource.item_url;
    if (!list[idx].source_url && incomingSource.source_url) list[idx].source_url = incomingSource.source_url;
    if (!list[idx].external_id && incomingSource.external_id) list[idx].external_id = incomingSource.external_id;
  } else {
    list.push(incomingSource);
  }
  return list.slice(0, 20);
}

function isDirectAtsUrl(url) {
  if (!isSafeHttpUrl(url)) return false;
  return /\b(?:greenhouse\.io|lever\.co|ashbyhq\.com|myworkdayjobs\.com|smartrecruiters\.com|workable\.com)\b/i.test(url);
}

// ---------------- Unified Discovery -> Triage Upsert ----------------

export function upsertDiscoveredJobs(root, discoveredItems = [], {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  write = true,
  candidateContext = null,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const loaded = loadTriageStore(resolvedRoot, { home });
  const prefs = readWorkspaceTargetingPreferences(resolvedRoot, { home });
  const minMatchScore = prefs.min_match_score ?? 7;

  const existingItems = loaded.doc.items.map(it => ({ ...it }));
  let added = 0;
  let updated = 0;
  let mergedDuplicates = 0;
  const touchedIds = [];

  let cachedMatchCtx = candidateContext;
  const ensureMatchCtx = () => {
    if (!cachedMatchCtx) cachedMatchCtx = loadCandidateMatchContext(resolvedRoot, { home });
    return cachedMatchCtx;
  };

  for (const raw of discoveredItems) {
    if (!isObj(raw)) continue;
    const title = cleanStr(raw.title || raw.role_title || raw.role, 140);
    if (!title) continue;

    const identity = computeJobIdentity(raw);
    const matchResult = isObj(raw.match_result)
      ? raw.match_result
      : (isObj(raw.match_dimensions)
        ? {
            score: raw.fit_score,
            score_10: raw.score_10 ?? Math.round((Number(raw.fit_score || 0) / 10) * 10) / 10,
            confidence: raw.confidence,
            confidence_level: raw.confidence_level,
            recommendation: raw.recommendation,
            has_mandatory_failure: raw.has_mandatory_failure,
            missing_requirements: {
              required_skills: raw.missing_required_skills || [],
              preferred_skills: raw.missing_preferred_skills || [],
            },
            mandatory_failures: raw.mandatory_failures || [],
            deal_breakers: raw.deal_breakers || [],
            unknown_or_unverified: raw.unknown_or_unverified || [],
            explanation: raw.match_explanation || null,
            dimensions: raw.match_dimensions,
          }
        : matchCandidateToJob(ensureMatchCtx(), raw));

    const matchView = extractSafeMatchView(matchResult);
    const injectionFlags = Array.isArray(raw.injection_flags) ? [...new Set(raw.injection_flags)] : [];
    const computedState = computeSystemTriageState(matchView, { injectionFlags, minMatchScore });
    const incomingSource = buildSourceEntry(raw, nowIso);
    const itemUrl = isSafeHttpUrl(raw.url) ? raw.url.trim() : null;

    // Locate duplicate across existing persisted triage items
    let dupIdx = -1;
    let dupReason = null;
    for (let i = 0; i < existingItems.length; i++) {
      const candidate = existingItems[i];
      const candIdentity = isObj(candidate.identity)
        ? candidate.identity
        : computeJobIdentity(candidate);
      const check = areJobsDuplicates(identity, candIdentity, candidate.source_urls);
      if (check.duplicate) {
        dupIdx = i;
        dupReason = check.reason;
        break;
      }
    }

    if (dupIdx >= 0) {
      const prev = existingItems[dupIdx];
      const mergedSources = mergeSourcesList(prev.sources, incomingSource, nowIso);
      const sourceUrlSet = new Set(Array.isArray(prev.source_urls) ? prev.source_urls.filter(isSafeHttpUrl) : []);
      if (itemUrl) sourceUrlSet.add(itemUrl);

      // Prefer a direct ATS URL as primary posting URL if the previous one was an aggregator URL
      let primaryUrl = prev.url || itemUrl;
      if (itemUrl && isDirectAtsUrl(itemUrl) && !isDirectAtsUrl(primaryUrl)) {
        primaryUrl = itemUrl;
      }

      // Preserve user decision and application linkage strictly across rescans!
      const preservedDecision = prev.user_decision || null;
      const preservedState = prev.triage_state === 'applied' || prev.triage_state === 'preparing_application'
        ? prev.triage_state
        : (preservedDecision === 'shortlisted' || preservedDecision === 'rejected'
          ? preservedDecision
          : computedState);

      const nextIdentity = {
        ...prev.identity,
        stable_id: prev.identity?.stable_id || identity.stable_id,
        provider_scope: prev.identity?.provider_scope || identity.provider_scope,
        canonical_url: normalizeCanonicalPostingUrl(primaryUrl) || prev.identity?.canonical_url || identity.canonical_url,
        company_key: prev.identity?.company_key || identity.company_key,
        title_key: prev.identity?.title_key || identity.title_key,
        location_bucket: prev.identity?.location_bucket !== 'unspecified' ? prev.identity?.location_bucket : identity.location_bucket,
        location_mode: prev.identity?.location_mode !== 'unknown' ? prev.identity?.location_mode : identity.location_mode,
        explicit_city: prev.identity?.explicit_city || identity.explicit_city,
        composite_key: prev.identity?.composite_key || identity.composite_key,
        company_title_key: prev.identity?.company_title_key || identity.company_title_key,
      };

      const isNewFeedOrUrl =
        mergedSources.length > (Array.isArray(prev.sources) ? prev.sources.length : 0) ||
        sourceUrlSet.size > (Array.isArray(prev.source_urls) ? prev.source_urls.length : 0);

      existingItems[dupIdx] = {
        ...prev,
        title: prev.title || title,
        company: prev.company || cleanStr(raw.company, 80) || 'Unknown Employer',
        url: primaryUrl,
        platform: inferPlatformFromUrl(primaryUrl, prev.platform || 'feed'),
        location: prev.location || cleanStr(raw.location, 100) || null,
        work_mode: prev.work_mode || cleanStr(raw.work_mode, 24) || (matchView?.location?.job_work_mode !== 'unspecified' ? matchView.location.job_work_mode : null),
        budget: prev.budget || cleanStr(raw.budget || raw.budget_raw, 60) || matchView?.salary?.job_salary?.raw || null,
        posted_at: prev.posted_at || cleanStr(raw.posted_at, 40) || null,
        description: (cleanStr(raw.description, 2400)?.length || 0) > (prev.description?.length || 0) ? cleanStr(raw.description, 2400) : (prev.description || cleanStr(raw.snippet, 2400) || ''),
        snippet: (cleanStr(raw.snippet, 220)?.length || 0) > (prev.snippet?.length || 0) ? cleanStr(raw.snippet, 220) : prev.snippet,
        identity: nextIdentity,
        sources: mergedSources,
        source_urls: [...sourceUrlSet],
        duplicate_count: (Number(prev.duplicate_count) || 0) + 1,
        last_dedup_reason: dupReason,
        last_seen_at: nowIso,
        injection_flags: [...new Set([...(prev.injection_flags || []), ...injectionFlags])],
        match: matchView || prev.match,
        system_triage_state: computedState,
        triage_state: preservedState,
        user_decision: preservedDecision,
        decision_at: prev.decision_at || null,
        decision_note: prev.decision_note || null,
        linked_job_id: prev.linked_job_id || null,
        linked_application_id: prev.linked_application_id || null,
        preparation_started_at: prev.preparation_started_at || null,
        preparation_state: prev.preparation_state || null,
        cv_review_status: prev.cv_review_status || null,
        preparation_error: prev.preparation_error || null,
        preparation_attempts: Number(prev.preparation_attempts) || 0,
        resume_folder: prev.resume_folder || null,
        privacy_safe: true,
      };
      updated++;
      if (isNewFeedOrUrl) mergedDuplicates++;
      touchedIds.push(existingItems[dupIdx].id);
    } else {
      const record = {
        id: identity.id,
        title,
        company: cleanStr(raw.company, 80) || 'Unknown Employer',
        url: itemUrl,
        platform: inferPlatformFromUrl(itemUrl, cleanStr(raw.platform, 40) || 'feed'),
        location: cleanStr(raw.location, 100) || null,
        work_mode: cleanStr(raw.work_mode, 24) || (matchView?.location?.job_work_mode !== 'unspecified' ? matchView.location.job_work_mode : null),
        budget: cleanStr(raw.budget || raw.budget_raw, 60) || matchView?.salary?.job_salary?.raw || null,
        posted_at: cleanStr(raw.posted_at, 40) || null,
        description: cleanStr(raw.description, 2400) || cleanStr(raw.snippet, 220) || '',
        snippet: cleanStr(raw.snippet, 220) || '',
        identity,
        sources: [incomingSource],
        source_urls: itemUrl ? [itemUrl] : [],
        duplicate_count: 0,
        last_dedup_reason: null,
        first_seen_at: nowIso,
        last_seen_at: nowIso,
        injection_flags: injectionFlags,
        match: matchView,
        system_triage_state: computedState,
        triage_state: computedState,
        user_decision: null,
        decision_at: null,
        decision_note: null,
        linked_job_id: null,
        linked_application_id: null,
        preparation_started_at: null,
        resume_folder: null,
        privacy_safe: true,
      };
      existingItems.push(record);
      added++;
      touchedIds.push(record.id);
    }
  }

  if (write) {
    saveTriageStore(resolvedRoot, existingItems, { home, nowIso });
  }

  return {
    ok: true,
    store_path: TRIAGE_STORE_REL_PATH,
    written: Boolean(write),
    added,
    updated,
    merged_duplicates: mergedDuplicates,
    total_tracked: existingItems.length,
    touched_ids: touchedIds,
    items: existingItems,
  };
}

// ---------------- Live Reconciliation with Applications Ledger ----------------

function loadOwnerLedgerRecordsReadOnly(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const logPath = path.join(resolvedRoot, 'logs', 'applications-log.json');
  if (!fs.existsSync(logPath)) return [];
  try {
    const appLoaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
    const cvReg = cvLoaded.exists ? cvLoaded.registry : null;
    return appLoaded.records.filter(r => isObj(r) && classifyApplicationOwnership(r, cvReg).isOwner);
  } catch {
    return [];
  }
}

function findMatchingLedgerRecord(triageItem, ownerRecords) {
  if (!Array.isArray(ownerRecords) || ownerRecords.length === 0) return null;
  if (triageItem.linked_job_id) {
    const byJobId = ownerRecords.find(r => String(r.job_id || '').trim().toLowerCase() === String(triageItem.linked_job_id).trim().toLowerCase());
    if (byJobId) return byJobId;
  }
  if (triageItem.linked_application_id) {
    const byAppId = ownerRecords.find(r => r.application_id === triageItem.linked_application_id);
    if (byAppId) return byAppId;
  }

  const itemUrls = new Set([
    normalizeCanonicalPostingUrl(triageItem.url),
    ...(Array.isArray(triageItem.source_urls) ? triageItem.source_urls.map(normalizeCanonicalPostingUrl) : []),
  ].filter(Boolean));
  for (const r of ownerRecords) {
    const rUrl = normalizeCanonicalPostingUrl(r.url);
    if (rUrl && itemUrls.has(rUrl)) return r;
  }

  const itemComp = triageItem.identity?.company_key || normalizeCompanyKey(triageItem.company);
  const itemTitle = triageItem.identity?.title_key || normalizeTitleKey(triageItem.title);
  if (itemComp && itemTitle) {
    for (const r of ownerRecords) {
      const rComp = normalizeCompanyKey(r.company);
      const rTitle = normalizeTitleKey(r.title || r.role);
      if (rComp && rTitle && rComp === itemComp && rTitle === itemTitle) {
        return r;
      }
    }
  }
  return null;
}

function resolveEffectiveJobView(item, ownerRecords, { root = null, home = os.homedir() } = {}) {
  const linked = findMatchingLedgerRecord(item, ownerRecords);
  let effectiveState = item.triage_state || item.system_triage_state || 'new';
  let ledgerStatus = null;
  let linkedJobId = item.linked_job_id || null;
  let linkedAppId = item.linked_application_id || null;
  let resumeFolder = item.resume_folder || null;

  if (linked) {
    ledgerStatus = String(linked.status || '').toLowerCase();
    linkedJobId = linked.job_id || linkedJobId;
    linkedAppId = linked.application_id || linkedAppId;
    resumeFolder = linked.cv_tailoring?.tailored_folder_rel || resumeFolder;

    if (SUBMITTED_STATUS_SET.has(ledgerStatus)) {
      // Ledger submitted/post-apply (applied, interview, assessment, offer, rejected-after-apply, withdrawn)
      effectiveState = 'applied';
    } else if (ledgerStatus === 'prepared' || ledgerStatus === 'dry_run') {
      effectiveState = 'preparing_application';
    } else if ((ledgerStatus === 'discovered' || ledgerStatus === 'needs_review') && item.preparation_started_at) {
      effectiveState = 'preparing_application';
    }
  }

  // Respect explicit user decision if not already in preparing/applied
  if (effectiveState !== 'applied' && effectiveState !== 'preparing_application') {
    if (item.user_decision === 'shortlisted') effectiveState = 'shortlisted';
    else if (item.user_decision === 'rejected') effectiveState = 'rejected';
    else effectiveState = item.system_triage_state || (item.match ? 'matched' : 'new');
  }

  const normalizedState = TRIAGE_STATE_SET.has(effectiveState) ? effectiveState : 'review_needed';
  let appState = null;
  if (root && resumeFolder) {
    try {
      const loadedState = readApplicationState(root, resumeFolder, { home });
      if (loadedState.exists) appState = loadedState.state;
    } catch { /* non-fatal read-only */ }
  }
  const unifiedState = mapLegacyToUnifiedState({
    triageJob: {
      triage_state: normalizedState,
      preparation_state: item.preparation_state || null,
    },
    applicationState: appState,
  });
  return {
    ...item,
    triage_state: normalizedState,
    triage_state_label: TRIAGE_STATE_LABELS[normalizedState] || normalizedState,
    unified_state: unifiedState,
    linked_job_id: linkedJobId,
    linked_application_id: linkedAppId,
    ledger_status: ledgerStatus,
    resume_folder: resumeFolder,
    preparation_state: item.preparation_state || null,
    cv_review_status: item.cv_review_status || null,
    preparation_error: item.preparation_error || null,
    preparation_attempts: Number(item.preparation_attempts) || 0,
    can_shortlist: normalizedState !== 'applied' && normalizedState !== 'shortlisted',
    can_reject: normalizedState !== 'applied' && normalizedState !== 'rejected',
    can_prepare: normalizedState === 'shortlisted' || (normalizedState === 'preparing_application' && ['failed', 'resume_generation_failed', 'resume_validation_failed'].includes(item.preparation_state)),
    has_preparation_package: Boolean(resumeFolder && normalizedState !== 'new' && normalizedState !== 'matched' && normalizedState !== 'review_needed' && normalizedState !== 'rejected'),
    submission_authorized: false,
    auto_submit: false,
    privacy_safe: true,
  };
}

export function listTriageJobs(root, {
  home = os.homedir(),
  state = null,
  query = null,
  mandatoryOnly = false,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const loaded = loadTriageStore(resolvedRoot, { home });
  const ownerRecords = loadOwnerLedgerRecordsReadOnly(resolvedRoot, { home });

  const allReconciled = loaded.doc.items.map(it => resolveEffectiveJobView(it, ownerRecords, { root: resolvedRoot, home }));

  // Deterministic ranking: active user-shortlisted/preparing first, then non-mandatory-failure higher score,
  // while keeping mandatory-failure jobs clearly visible (never silently dropped).
  const stateRank = {
    shortlisted: 0,
    preparing_application: 1,
    matched: 2,
    review_needed: 3,
    new: 4,
    applied: 5,
    rejected: 6,
  };
  allReconciled.sort((a, b) =>
    ((stateRank[a.triage_state] ?? 9) - (stateRank[b.triage_state] ?? 9))
    || (Number(Boolean(a.match?.has_mandatory_failure)) - Number(Boolean(b.match?.has_mandatory_failure)))
    || ((b.match?.score || 0) - (a.match?.score || 0))
    || ((b.match?.confidence || 0) - (a.match?.confidence || 0))
    || String(a.title || '').localeCompare(String(b.title || '')),
  );

  const countsByState = Object.fromEntries(TRIAGE_STATES.map(s => [s, 0]));
  let mandatoryFailureCount = 0;
  let multiSourceCount = 0;
  for (const job of allReconciled) {
    countsByState[job.triage_state] = (countsByState[job.triage_state] || 0) + 1;
    if (job.match?.has_mandatory_failure) mandatoryFailureCount++;
    if (Array.isArray(job.sources) && job.sources.length > 1) multiSourceCount++;
  }

  let filtered = allReconciled;
  if (state && state !== 'all') {
    const normState = String(state).trim().toLowerCase();
    if (!TRIAGE_STATE_SET.has(normState)) {
      throw new Error(`Invalid triage state filter "${state}". Expected one of: ${TRIAGE_STATES.join(', ')}.`);
    }
    filtered = filtered.filter(j => j.triage_state === normState);
  }
  if (mandatoryOnly) {
    filtered = filtered.filter(j => Boolean(j.match?.has_mandatory_failure));
  }
  if (typeof query === 'string' && query.trim()) {
    const q = query.trim().toLowerCase();
    filtered = filtered.filter(j =>
      String(j.title || '').toLowerCase().includes(q) ||
      String(j.company || '').toLowerCase().includes(q) ||
      String(j.location || '').toLowerCase().includes(q) ||
      String(j.platform || '').toLowerCase().includes(q) ||
      (j.match?.matched_required_skills || []).some(s => s.toLowerCase().includes(q)) ||
      (j.match?.missing_required_skills || []).some(s => s.toLowerCase().includes(q)),
    );
  }

  return {
    ok: true,
    store_exists: loaded.exists,
    store_path: TRIAGE_STORE_REL_PATH,
    updated_at: loaded.doc.updated_at,
    states: TRIAGE_STATES.map(id => ({ id, label: TRIAGE_STATE_LABELS[id], count: countsByState[id] || 0 })),
    summary: {
      total: allReconciled.length,
      filtered_count: filtered.length,
      by_state: countsByState,
      mandatory_failures_count: mandatoryFailureCount,
      multi_source_deduped_count: multiSourceCount,
    },
    items: filtered,
    submission_authorized: false,
    auto_submit: false,
    privacy_safe: true,
  };
}

export function getTriageJob(root, id, { home = os.homedir() } = {}) {
  const target = cleanStr(id, 120);
  if (!target) throw new Error('Triage job id is required.');
  const res = listTriageJobs(root, { home });
  const found = res.items.find(j => j.id === target || j.linked_job_id === target);
  if (!found) {
    throw new Error(`triage_job_not_found: No discovered job found with id "${target}".`);
  }
  return found;
}

// ---------------- Explicit User Decisions ----------------

export function setTriageDecision(root, {
  id,
  decision,
  note = null,
} = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const targetId = cleanStr(id, 120);
  if (!targetId) throw new Error('setTriageDecision requires a non-empty job id.');
  const normDecision = String(decision || '').trim().toLowerCase();
  const allowed = new Set(['shortlisted', 'rejected', 'clear']);
  if (!allowed.has(normDecision)) {
    throw new Error(`Invalid decision "${decision}". Expected "shortlisted", "rejected", or "clear".`);
  }

  const resolvedRoot = path.resolve(root);
  const loaded = loadTriageStore(resolvedRoot, { home });
  const ownerRecords = loadOwnerLedgerRecordsReadOnly(resolvedRoot, { home });
  const idx = loaded.doc.items.findIndex(it => it.id === targetId || it.linked_job_id === targetId);
  if (idx < 0) {
    throw new Error(`triage_job_not_found: No discovered job found with id "${targetId}".`);
  }

  const currentView = resolveEffectiveJobView(loaded.doc.items[idx], ownerRecords);
  if (currentView.triage_state === 'applied') {
    throw new Error(`cannot_change_applied_job: Job "${targetId}" is already marked applied in logs/applications-log.json.`);
  }

  const items = loaded.doc.items.map(it => ({ ...it }));
  const prev = items[idx];
  const cleanNote = note !== null && note !== undefined ? cleanStr(String(note), 240) : prev.decision_note;

  if (normDecision === 'clear') {
    const fallbackState = prev.system_triage_state || (prev.match ? 'matched' : 'new');
    items[idx] = {
      ...prev,
      user_decision: null,
      decision_at: null,
      decision_note: null,
      triage_state: prev.preparation_started_at ? 'preparing_application' : fallbackState,
    };
  } else {
    items[idx] = {
      ...prev,
      user_decision: normDecision,
      decision_at: nowIso,
      decision_note: cleanNote,
      triage_state: normDecision,
    };
  }

  saveTriageStore(resolvedRoot, items, { home, nowIso });
  const updatedView = resolveEffectiveJobView(items[idx], ownerRecords, { root: resolvedRoot, home });
  const refreshed = listTriageJobs(resolvedRoot, { home });

  return {
    ok: true,
    decision: normDecision,
    submission_authorized: false,
    auto_submit: false,
    job: updatedView,
    summary: refreshed.summary,
  };
}

// ---------------- Application Preparation Workflow Handoff ----------------

export function startApplicationPreparation(root, {
  id,
  note = null,
  authoredDraft = null,
  preferPdfEngine = 'auto',
  _failAfterArtifact = null,
} = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  detectBrowserImpl = undefined,
  renderPdfImpl = null,
} = {}) {
  const targetId = cleanStr(id, 120);
  if (!targetId) throw new Error('startApplicationPreparation requires a non-empty job id.');

  const resolvedRoot = path.resolve(root);
  const loaded = loadTriageStore(resolvedRoot, { home });
  const ownerRecords = loadOwnerLedgerRecordsReadOnly(resolvedRoot, { home });
  const idx = loaded.doc.items.findIndex(it => it.id === targetId || it.linked_job_id === targetId);
  if (idx < 0) {
    throw new Error(`triage_job_not_found: No discovered job found with id "${targetId}".`);
  }

  const currentView = resolveEffectiveJobView(loaded.doc.items[idx], ownerRecords);
  if (currentView.triage_state === 'applied') {
    throw new Error(`already_applied: Job "${targetId}" is already applied in logs/applications-log.json.`);
  }
  if (currentView.triage_state !== 'shortlisted' && currentView.triage_state !== 'preparing_application') {
    throw new Error(`must_shortlist_before_prepare: Job "${targetId}" is currently "${currentView.triage_state}". Explicit user shortlist is required before starting application preparation.`);
  }

  const job = currentView;
  const linkedJobId = job.linked_job_id || `triage-${job.id.replace(/^job_/, '')}`;
  const validWorkModes = new Set(['remote', 'hybrid', 'onsite', 'unknown']);
  const workMode = validWorkModes.has(String(job.work_mode || '').toLowerCase())
    ? String(job.work_mode).toLowerCase()
    : 'unknown';

  const matchedSkills = [
    ...(job.match?.matched_required_skills || []),
    ...(job.match?.matched_preferred_skills || []),
  ];
  const missingSkills = [
    ...(job.match?.missing_required_skills || []),
    ...(job.match?.missing_preferred_skills || []),
  ];
  const score10 = Number.isFinite(Number(job.match?.score_10)) ? Number(job.match.score_10) : null;
  const prepNoteParts = [
    `Shortlisted from unified discovery triage (${job.id}).`,
    ...(job.match?.has_mandatory_failure ? [`Mandatory failure noted by user: ${(job.match.mandatory_failures || []).join('; ')}`] : []),
    ...(note ? [cleanStr(String(note), 160)] : []),
  ].filter(Boolean);

  // Hand off cleanly into the existing canonical application ledger as a non-submitted record (`discovered`).
  // Reuses existing ledger record on retry/re-prepare so zero duplicate records are ever created.
  let appRecord;
  const existingLedger = findMatchingLedgerRecord({ ...job, linked_job_id: linkedJobId }, ownerRecords);
  if (existingLedger) {
    appRecord = existingLedger;
  } else {
    const recRes = recordApplication(resolvedRoot, {
      job_id: linkedJobId,
      company: job.company || 'Unknown Employer',
      title: job.title,
      platform: job.platform || 'feed',
      source_channel: 'job_board',
      url: job.url || null,
      location: job.location || null,
      work_mode: workMode,
      status: 'discovered',
      match_score: score10,
      matched_skills: [...new Set(matchedSkills)],
      missing_skills: [...new Set(missingSkills)],
      notes: prepNoteParts.join(' '),
      discovered_at: job.first_seen_at || nowIso,
    }, { home, nowIso });
    appRecord = recRes.record;
  }

  // Reuse existing canonical folder on repeated preparation / retry (never creates duplicate folders).
  const resumeFolder = job.resume_folder
    || appRecord.cv_tailoring?.tailored_folder_rel
    || computeCanonicalResumeFolderRel(appRecord.company, appRecord.title, appRecord.job_id);
  const applicationId = appRecord.application_id || computeApplicationId(appRecord.job_id);

  // Generate isolated job-specific CV draft, change report, checklist, JD snapshot, and manifest.
  let pkg = null;
  const items = loaded.doc.items.map(it => ({ ...it }));
  try {
    pkg = generateApplicationPreparationPackage(resolvedRoot, {
      job: {
        ...job,
        required_skills: [
          ...(job.match?.matched_required_skills || []),
          ...(job.match?.missing_required_skills || []),
        ],
        preferred_skills: [
          ...(job.match?.matched_preferred_skills || []),
          ...(job.match?.missing_preferred_skills || []),
        ],
      },
      linkedJobId: appRecord.job_id,
      linkedApplicationId: applicationId,
      triageId: job.id,
      folderRel: resumeFolder,
      authoredDraft,
      preferPdfEngine,
      nowIso,
      home,
      ...(detectBrowserImpl ? { detectBrowserImpl } : {}),
      renderPdfImpl,
      _failAfterArtifact,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const failState = errMsg.startsWith('resume_validation_failed:')
      ? 'resume_validation_failed'
      : (errMsg.startsWith('resume_generation_failed:') ? 'resume_generation_failed' : 'failed');
    items[idx] = {
      ...items[idx],
      user_decision: 'shortlisted',
      decision_at: items[idx].decision_at || nowIso,
      triage_state: 'preparing_application',
      linked_job_id: appRecord.job_id,
      linked_application_id: applicationId,
      preparation_started_at: items[idx].preparation_started_at || nowIso,
      preparation_state: failState,
      cv_review_status: 'pending_user_review',
      preparation_error: errMsg,
      preparation_attempts: (Number(items[idx].preparation_attempts) || 0) + 1,
      resume_folder: resumeFolder,
    };
    saveTriageStore(resolvedRoot, items, { home, nowIso });
    throw err;
  }

  items[idx] = {
    ...items[idx],
    user_decision: 'shortlisted',
    decision_at: items[idx].decision_at || nowIso,
    triage_state: 'preparing_application',
    linked_job_id: appRecord.job_id,
    linked_application_id: applicationId,
    preparation_started_at: items[idx].preparation_started_at || nowIso,
    preparation_state: pkg.manifest.preparation_state,
    cv_review_status: pkg.manifest.cv_review_status,
    preparation_error: null,
    preparation_attempts: pkg.manifest.attempt_count,
    resume_folder: resumeFolder,
  };
  saveTriageStore(resolvedRoot, items, { home, nowIso });

  const freshOwnerRecords = loadOwnerLedgerRecordsReadOnly(resolvedRoot, { home });
  const updatedView = resolveEffectiveJobView(items[idx], freshOwnerRecords, { root: resolvedRoot, home });

  return {
    ok: true,
    submission_authorized: false,
    auto_submit: false,
    job: updatedView,
    application: {
      job_id: appRecord.job_id,
      application_id: applicationId,
      status: appRecord.status,
      resume_folder: resumeFolder,
    },
    package: {
      folder_rel: pkg.folder_rel,
      preparation_state: pkg.manifest.preparation_state,
      cv_review_status: pkg.manifest.cv_review_status,
      resumed_from_interruption: pkg.resumed_from_interruption,
      attempt_count: pkg.manifest.attempt_count,
      original_cv_ref: pkg.manifest.original_cv_ref,
      artifacts: pkg.manifest.artifacts,
      pdf: pkg.pdf,
      provenance_summary: pkg.manifest.provenance_summary,
      change_report: pkg.change_report,
      missing_info_checklist: pkg.missing_info_checklist,
    },
    next_steps: {
      resume_folder: resumeFolder,
      tailor_command: job.url ? `/tailor-cv ${job.url}` : `/tailor-cv "${job.company} — ${job.title}"`,
      review_command: `veycraft triage review ${job.id} --mark-reviewed`,
      prepare_command: `veycraft career prepare --job-id ${appRecord.job_id} --folder ${resumeFolder}`,
      approval_policy: 'Preparation only. CV review/approval NEVER authorizes final application submission; explicit per-application human approval is always required.',
    },
  };
}

export function inspectTriagePreparationPackage(root, id, { home = os.homedir() } = {}) {
  const job = getTriageJob(root, id, { home });
  if (!job.resume_folder) {
    return {
      ok: true,
      exists: false,
      job,
      package: null,
      submission_authorized: false,
      auto_submit: false,
      privacy_safe: true,
    };
  }
  const pkg = readPreparationPackage(root, job.resume_folder, { home });
  return {
    ok: true,
    exists: pkg.exists,
    job,
    package: pkg.exists ? pkg : null,
    submission_authorized: false,
    auto_submit: false,
    privacy_safe: true,
  };
}

export function reviewAndCorrectTriagePreparation(root, {
  id,
  summaryOverride = null,
  confirmedFacts = [],
  removedSkills = [],
  reviewNote = null,
  markReviewed = false,
  preferPdfEngine = 'auto',
} = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  detectBrowserImpl = undefined,
  renderPdfImpl = null,
} = {}) {
  const targetId = cleanStr(id, 120);
  if (!targetId) throw new Error('reviewAndCorrectTriagePreparation requires a non-empty job id.');

  const resolvedRoot = path.resolve(root);
  const loaded = loadTriageStore(resolvedRoot, { home });
  const ownerRecords = loadOwnerLedgerRecordsReadOnly(resolvedRoot, { home });
  const idx = loaded.doc.items.findIndex(it => it.id === targetId || it.linked_job_id === targetId);
  if (idx < 0) {
    throw new Error(`triage_job_not_found: No discovered job found with id "${targetId}".`);
  }
  const job = resolveEffectiveJobView(loaded.doc.items[idx], ownerRecords, { root: resolvedRoot, home });
  if (job.triage_state === 'applied') {
    throw new Error(`already_applied: Job "${targetId}" is already applied; refusing to modify preparation package.`);
  }
  if (!job.resume_folder || !job.linked_job_id) {
    throw new Error(`preparation_not_started: Run \`veycraft triage prepare ${job.id}\` before reviewing or applying corrections.`);
  }

  const corrections = {
    ...(typeof summaryOverride === 'string' && summaryOverride.trim() ? { summary_override: summaryOverride.trim() } : {}),
    confirmed_facts: Array.isArray(confirmedFacts) ? confirmedFacts.filter(Boolean) : [],
    removed_skills: Array.isArray(removedSkills) ? removedSkills.filter(Boolean) : [],
    ...(typeof reviewNote === 'string' && reviewNote.trim() ? { review_note: reviewNote.trim() } : {}),
  };

  const pkg = applyUserReviewAndCorrections(resolvedRoot, {
    job: {
      ...job,
      required_skills: [
        ...(job.match?.matched_required_skills || []),
        ...(job.match?.missing_required_skills || []),
      ],
      preferred_skills: [
        ...(job.match?.matched_preferred_skills || []),
        ...(job.match?.missing_preferred_skills || []),
      ],
    },
    linkedJobId: job.linked_job_id,
    linkedApplicationId: job.linked_application_id,
    triageId: job.id,
    folderRel: job.resume_folder,
    corrections,
    markReviewed: Boolean(markReviewed),
    syncCareerPrepare: Boolean(markReviewed),
    preferPdfEngine,
    nowIso,
    home,
    ...(detectBrowserImpl ? { detectBrowserImpl } : {}),
    renderPdfImpl,
  });

  const items = loaded.doc.items.map(it => ({ ...it }));
  items[idx] = {
    ...items[idx],
    preparation_state: pkg.manifest.preparation_state,
    cv_review_status: pkg.manifest.cv_review_status,
    preparation_error: null,
    preparation_attempts: pkg.manifest.attempt_count,
  };
  saveTriageStore(resolvedRoot, items, { home, nowIso });

  const freshOwnerRecords = loadOwnerLedgerRecordsReadOnly(resolvedRoot, { home });
  const updatedView = resolveEffectiveJobView(items[idx], freshOwnerRecords, { root: resolvedRoot, home });

  return {
    ok: true,
    submission_authorized: false,
    auto_submit: false,
    cv_review_does_not_authorize_submit: true,
    job: updatedView,
    ledger_prepared: pkg.ledger_prepared,
    ledger_status: pkg.ledger_status,
    package: {
      folder_rel: pkg.folder_rel,
      manifest: pkg.manifest,
      resume_preview_text: pkg.resume_preview_text,
      extracted_pdf_text: pkg.extracted_pdf_text,
      change_report: pkg.change_report,
      missing_info_checklist: pkg.missing_info_checklist,
      provenance_categories: pkg.provenance_categories,
      pdf: pkg.pdf,
    },
  };
}

// ---------------- Scoped CLI Runner (`veycraft triage ...`) ----------------

export function runJobTriageCli(root, rawArgs = [], { home = os.homedir() } = {}) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  let json = false;
  let help = false;
  let stateFilter = null;
  let query = null;
  let mandatoryOnly = false;
  let note = null;
  let generatePdf = false;
  let markReviewed = false;
  let summaryOverride = null;
  let authoredDraftPath = null;
  const confirmedFacts = [];
  const removedSkills = [];
  const pos = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') help = true;
    else if (a === '--mandatory-only') mandatoryOnly = true;
    else if (a === '--pdf') generatePdf = true;
    else if (a === '--mark-reviewed') markReviewed = true;
    else if (a === '--state') {
      stateFilter = args[++i];
      if (!stateFilter || stateFilter.startsWith('-')) throw new Error('Option --state requires a triage state.');
    } else if (a.startsWith('--state=')) {
      stateFilter = a.slice(8);
    } else if (a === '--query' || a === '-q') {
      query = args[++i];
      if (query === undefined) throw new Error('Option --query requires a search string.');
    } else if (a.startsWith('--query=')) {
      query = a.slice(8);
    } else if (a === '--note') {
      note = args[++i];
      if (note === undefined) throw new Error('Option --note requires a text string.');
    } else if (a.startsWith('--note=')) {
      note = a.slice(7);
    } else if (a === '--summary') {
      summaryOverride = args[++i];
      if (summaryOverride === undefined) throw new Error('Option --summary requires a summary text string.');
    } else if (a.startsWith('--summary=')) {
      summaryOverride = a.slice(10);
    } else if (a === '--confirm-fact') {
      const f = args[++i];
      if (!f) throw new Error('Option --confirm-fact requires a fact string.');
      confirmedFacts.push(f);
    } else if (a.startsWith('--confirm-fact=')) {
      confirmedFacts.push(a.slice(15));
    } else if (a === '--authored-draft') {
      authoredDraftPath = args[++i];
      if (!authoredDraftPath) throw new Error('Option --authored-draft requires a JSON file path.');
    } else if (a.startsWith('--authored-draft=')) {
      authoredDraftPath = a.slice(17);
    } else if (a === '--remove-skill') {
      const s = args[++i];
      if (!s) throw new Error('Option --remove-skill requires a skill name.');
      removedSkills.push(s);
    } else if (a.startsWith('--remove-skill=')) {
      removedSkills.push(a.slice(15));
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown option for \`veycraft triage\`: "${a}".`);
    } else {
      pos.push(a);
    }
  }

  const sub = (pos[0] || 'list').toLowerCase();
  if (help || sub === 'help') {
    return {
      json: false,
      exitCode: 0,
      lines: [
        'Usage:',
        '  veycraft triage list [--state <new|matched|review_needed|shortlisted|rejected|preparing_application|applied>] [--query <text>] [--mandatory-only] [--json]',
        '  veycraft triage show <job-triage-id> [--json]',
        '  veycraft triage shortlist <job-triage-id> [--note "<text>"] [--json]',
        '  veycraft triage reject <job-triage-id> [--note "<text>"] [--json]',
        '  veycraft triage reset <job-triage-id> [--json]',
        '  veycraft triage prepare <job-triage-id> [--authored-draft <draft.json>] [--note "<text>"] [--json]',
        '  veycraft triage package <job-triage-id> [--json]',
        '  veycraft triage review <job-triage-id> [--summary "<text>"] [--confirm-fact "<fact>"] [--remove-skill "<skill>"] [--note "<text>"] [--mark-reviewed] [--json]',
        '',
        'Unified Discovery, Triage & Tailored Preparation CLI: persists user decisions across rescans, generates job-specific CV packages without touching the original CV, and never authorizes automatic submission.',
      ],
    };
  }

  if (sub === 'list') {
    const res = listTriageJobs(root, { home, state: stateFilter, query, mandatoryOnly });
    return {
      json,
      exitCode: 0,
      data: res,
      lines: [
        `Discovery & Triage Store: ${res.summary.total} tracked (showing ${res.items.length}; mandatory failures: ${res.summary.mandatory_failures_count}; multi-source merged: ${res.summary.multi_source_deduped_count})`,
        ...res.items.map(j => {
          const scoreTxt = j.match ? `${j.match.score}/100 (${j.match.confidence_level})` : 'unscored';
          const warnTxt = j.match?.has_mandatory_failure ? ' [MANDATORY FAILURE]' : '';
          const srcTxt = j.sources?.length > 1 ? ` [${j.sources.length} feeds]` : '';
          const prepTxt = j.preparation_state ? ` [prep: ${j.preparation_state}]` : '';
          return `- ${j.id} [${j.triage_state_label}]${prepTxt} ${scoreTxt}${warnTxt}${srcTxt} — ${j.company}: ${j.title}`;
        }),
      ],
    };
  }

  if (sub === 'show') {
    const id = pos[1];
    const job = getTriageJob(root, id, { home });
    return {
      json,
      exitCode: 0,
      data: { ok: true, job },
      lines: [
        `${job.company} — ${job.title} (${job.id})`,
        `State: ${job.triage_state_label}${job.user_decision ? ` (user decision: ${job.user_decision})` : ''}${job.preparation_state ? ` · prep: ${job.preparation_state}` : ''}`,
        `Match: ${job.match?.score ?? 0}/100 (${job.match?.score_10 ?? 0}/10, confidence: ${job.match?.confidence ?? 0}% ${job.match?.confidence_level || 'low'})`,
        ...(job.match?.has_mandatory_failure ? [`Mandatory Failures: ${(job.match.mandatory_failures || []).join('; ')}`] : []),
        `Matched Required Skills: ${(job.match?.matched_required_skills || []).join(', ') || 'none'}`,
        `Missing Required Skills: ${(job.match?.missing_required_skills || []).join(', ') || 'none'}`,
        `Missing Preferred Skills: ${(job.match?.missing_preferred_skills || []).join(', ') || 'none'}`,
        `Sources (${(job.sources || []).length}): ${(job.source_urls || []).join(', ') || 'none'}`,
      ],
    };
  }

  if (sub === 'shortlist' || sub === 'reject' || sub === 'reset') {
    const id = pos[1];
    const decision = sub === 'shortlist' ? 'shortlisted' : (sub === 'reject' ? 'rejected' : 'clear');
    const res = setTriageDecision(root, { id, decision, note }, { home });
    return {
      json,
      exitCode: 0,
      data: res,
      lines: [
        `Updated ${res.job.id} (${res.job.company} — ${res.job.title}) -> ${res.job.triage_state_label}`,
        'Note: Triage decisions never authorize final application submission.',
      ],
    };
  }

  if (sub === 'prepare') {
    const id = pos[1];
    let authoredDraft = null;
    if (authoredDraftPath) {
      const absDraft = path.resolve(root, authoredDraftPath);
      refuseSymlink(absDraft, path.resolve(root), home);
      if (!fs.existsSync(absDraft)) {
        throw new Error(`authored_draft_not_found: File not found at "${authoredDraftPath}".`);
      }
      const rawDraft = fs.readFileSync(absDraft, 'utf8');
      try {
        authoredDraft = JSON.parse(rawDraft);
      } catch (err) {
        throw new Error(`invalid_authored_draft_json: Failed to parse "${authoredDraftPath}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const res = startApplicationPreparation(root, { id, note, authoredDraft }, { home });
    return {
      json,
      exitCode: 0,
      data: res,
      lines: [
        `Tailored preparation package generated for ${res.job.id} -> linked application ${res.application.job_id} (${res.application.application_id})`,
        `Draft Mode: ${res.package.draft_mode || (authoredDraft ? 'ai_authored_grounded' : 'deterministic_fallback')}`,
        `Folder: ${res.package.folder_rel} (state: ${res.package.preparation_state}, attempt: ${res.package.attempt_count}${res.package.resumed_from_interruption ? ', resumed after interruption' : ''})`,
        `Artifacts: resume.pdf (${res.package.pdf.bytes} bytes, ${res.package.pdf.page_count} page(s)), tailoring-notes.md, change-report.md, missing-info-checklist.md, match-report.json, preparation-manifest.json`,
        `Changes: ${res.package.change_report.changes_count} · Missing/Confirmation Items: ${res.package.missing_info_checklist.items.length}`,
        `Next (review/confirm): ${res.next_steps.review_command}`,
        `Policy: ${res.next_steps.approval_policy}`,
      ],
    };
  }

  if (sub === 'package') {
    const id = pos[1];
    const res = inspectTriagePreparationPackage(root, id, { home });
    return {
      json,
      exitCode: 0,
      data: res,
      lines: res.exists
        ? [
            `Preparation Package: ${res.package.folder_rel} (${res.package.manifest.preparation_state})`,
            `Original CV: ${res.package.manifest.original_cv_ref?.path} (intact=${res.package.original_cv_intact})`,
            `CV Review Status: ${res.package.manifest.cv_review_status} · Source Owner Verified: ${res.package.manifest.source_owner_verified}`,
            `Changes: ${res.package.change_report?.changes_count ?? 0} · Missing Info Items: ${res.package.missing_info_checklist?.items?.length ?? 0}`,
            `Submission Authorized: false (CV review never authorizes final submission)`,
          ]
        : [
            `No preparation package generated yet for ${res.job.id}. Run \`veycraft triage prepare ${res.job.id}\` after shortlisting.`,
          ],
    };
  }

  if (sub === 'review') {
    const id = pos[1];
    const res = reviewAndCorrectTriagePreparation(root, {
      id,
      summaryOverride,
      confirmedFacts,
      removedSkills,
      reviewNote: note,
      markReviewed,
    }, { home });
    return {
      json,
      exitCode: 0,
      data: res,
      lines: [
        `Updated preparation package for ${res.job.id} (${res.package.folder_rel}) -> ${res.package.manifest.preparation_state} (${res.package.manifest.cv_review_status})`,
        ...(res.ledger_prepared ? [`Verified in application ledger -> status: ${res.ledger_status}`] : []),
        'Policy: Reviewing or approving a tailored CV NEVER authorizes final application submission.',
      ],
    };
  }

  throw new Error(`Unknown \`veycraft triage\` subcommand: "${sub}". Run \`veycraft triage --help\`.`);
}
