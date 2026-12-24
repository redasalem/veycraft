// Auto-modularized from bin/career-intelligence.mjs (zero-dependency, strictly acyclic).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { isObj, isWithinDir, refuseSymlink, writeAtomic } from '../fs-safety.mjs';
import { APPLY_TYPES, ASSESSMENT_OUTCOMES, ASSESSMENT_STATUSES, ASSESSMENT_TYPES, EMPLOYMENT_TYPES, FOLLOW_UP_STATUSES, INTERVIEW_OUTCOMES, INTERVIEW_STAGES, INTERVIEW_STATUSES, MIN_SAMPLE_SIZE, SOURCE_CHANNELS, STAGE_EVENT_SOURCES, SUBMITTED_STATUS_SET, VERIFIED_RECEIPT_RE, WORK_MODES, classifyApplicationOwnership, classifyCvRegistryEntryOwnership, computeCanonicalFingerprint, isNonEmptyString, isOwnerApplicationRecord, isThirdPartyCvPath, isUsableJobId, isValidIsoDateTime, normalizeApplicationRecord, normalizeJobIdKey, normalizeStatus, registerCvVersion, validateApplicationLedger, validateCvVersionsRegistry } from './ledger-core.mjs';
import { DAY_MS, computeCareerAnalytics } from './analytics.mjs';
import { ALLOWED_STAGE_TRANSITIONS, DEDUP_WINDOW_DAYS, MAX_RECEIPT_LEN, MAX_SKIP_REASON_LEN, NON_SUBMITTED_RECORD_STATUSES, NON_SUBMITTED_RECORD_STATUS_SET, SKIP_REASONS, SKIP_REASON_SET, assertNoIncompleteLedgerTransaction, assertOptionalSafeRelativeWorkspacePath, assertWorkspacePathSafe, getLedgerTxPath, persistValidatedLedger, readValidatedApplicationsLedger, readValidatedCvRegistry, readValidatedSkippedJobs, withLedgerLock } from './ledger-tx.mjs';

// ---------------- Canonical URL, Guardrails, Blacklist & Pre-Submit Integrity Gate (T11.4) ----------------

const TRACKING_QUERY_PARAMS = new Set([
  'ref', 'refid', 'trackingid', 'trk', 'trkinfo', 'fbclid', 'gclid', 'source',
  'src', 'lever-source', 'gh_src', 'ashby_jid', 'icid', 'mc_cid', 'mc_eid',
]);

export function normalizeCanonicalUrl(rawUrl) {
  if (!isNonEmptyString(rawUrl)) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  let pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  const keptParams = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const kl = k.toLowerCase();
    if (kl.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(kl)) continue;
    if (kl === 'gh_jid' && /\/jobs\/[^/]+$/i.test(pathname)) continue;
    keptParams.push([k, v]);
  }
  keptParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const query = keptParams.length > 0
    ? '?' + keptParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
    : '';
  return `${parsed.protocol}//${host}${pathname}${query}`;
}

function extractUrlHost(rawUrl) {
  if (!isNonEmptyString(rawUrl)) return null;
  try {
    const u = new URL(rawUrl.trim());
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

export function parseYamlStringArray(yamlText, keyName) {
  const results = [];
  if (typeof yamlText !== 'string') return results;
  // 1. Inline YAML array: key: ["a", "b"] or key: [a, b]
  const inlineRe = new RegExp(`^[ \\t]*${keyName}:[ \\t]*\\[([^\\]]*)\\]`, 'gm');
  let m;
  while ((m = inlineRe.exec(yamlText)) !== null) {
    const inner = m[1].trim();
    if (!inner) continue;
    for (const part of inner.split(',')) {
      const cleaned = part.trim().replace(/^["']|["']$/g, '').trim();
      if (cleaned) results.push(cleaned);
    }
  }
  // 2. Block YAML list:
  // key:
  //   - "value"
  const blockRe = new RegExp(`^[ \\t]*${keyName}:[ \\t]*(?:#.*)?\\r?\\n((?:[ \\t]+-[ \\t]+.*(?:\\r?\\n|$))*)`, 'gm');
  while ((m = blockRe.exec(yamlText)) !== null) {
    const lines = m[1].split(/\r?\n/);
    for (const line of lines) {
      const itemMatch = line.match(/^[ \t]+-[ \t]+(.+?)(?:[ \t]+#.*)?$/);
      if (itemMatch) {
        const cleaned = itemMatch[1].trim().replace(/^["']|["']$/g, '').trim();
        if (cleaned) results.push(cleaned);
      }
    }
  }
  return [...new Set(results)];
}

function parseTimeHhMmToMinutes(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

export function evaluateActiveHoursWindow(activeHours, nowIso) {
  if (!activeHours || activeHours.enabled !== true) {
    return {
      enabled: false,
      ok: true,
      start: activeHours?.start || null,
      end: activeHours?.end || null,
      timezone: activeHours?.timezone || 'UTC',
      current_time: null,
      reason: null,
    };
  }
  const startMin = parseTimeHhMmToMinutes(activeHours.start);
  const endMin = parseTimeHhMmToMinutes(activeHours.end);
  const tz = String(activeHours.timezone || 'UTC').trim() || 'UTC';
  if (startMin === null || endMin === null) {
    return {
      enabled: true,
      ok: false,
      start: activeHours.start || null,
      end: activeHours.end || null,
      timezone: tz,
      current_time: null,
      reason: `Invalid active_hours window (start="${activeHours.start}", end="${activeHours.end}"). Failing closed.`,
    };
  }
  let currentHm;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(nowIso));
    const hPart = parts.find(p => p.type === 'hour')?.value;
    const mPart = parts.find(p => p.type === 'minute')?.value;
    const h = Number(hPart) % 24;
    const m = Number(mPart);
    if (!Number.isInteger(h) || !Number.isInteger(m)) throw new Error('Could not format local hour/minute');
    currentHm = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  } catch (err) {
    return {
      enabled: true,
      ok: false,
      start: activeHours.start,
      end: activeHours.end,
      timezone: tz,
      current_time: null,
      reason: `Invalid active_hours timezone "${tz}" (${err instanceof Error ? err.message : String(err)}). Failing closed.`,
    };
  }
  const currentMin = parseTimeHhMmToMinutes(currentHm);
  const inside = startMin <= endMin
    ? (currentMin >= startMin && currentMin <= endMin)
    : (currentMin >= startMin || currentMin <= endMin);
  return {
    enabled: true,
    ok: inside,
    start: activeHours.start,
    end: activeHours.end,
    timezone: tz,
    current_time: currentHm,
    reason: inside ? null : `Current time ${currentHm} (${tz}) is outside configured active_hours (${activeHours.start}-${activeHours.end} ${tz}). Submission BLOCKED.`,
  };
}

function readPreSubmitGuardrails(root, sourceRoot, { home = os.homedir() } = {}) {
  const candidates = [
    path.join(path.resolve(root), 'config', 'guardrails.yaml'),
    ...(sourceRoot ? [path.join(path.resolve(sourceRoot), 'config', 'guardrails.yaml')] : []),
  ];
  const guardFile = candidates.find(f => fs.existsSync(f)) || null;
  const settings = {
    source_path: guardFile,
    dry_run: true,
    max_applications_per_day: 20,
    warmup_enabled: true,
    warmup_initial_cap: 5,
    warmup_stage_days: 3,
    max_per_platform: {},
    active_hours: {
      enabled: false,
      start: null,
      end: null,
      timezone: 'UTC',
    },
  };
  if (!guardFile) return settings;

  const boundary = isWithinDir(guardFile, path.resolve(root)) ? path.resolve(root) : path.resolve(sourceRoot);
  refuseSymlink(guardFile, boundary, home);
  const gText = fs.readFileSync(guardFile, 'utf8');

  const mDry = gText.match(/^[ \t]*dry_run:[ \t]*(true|false)\b/m);
  if (mDry) settings.dry_run = mDry[1] === 'true';

  // Optional gitignored local override (config/guardrails.local.yaml) so developers can enable
  // live APPROVE-gated submissions locally without modifying the tracked safe default on main.
  const isTestRun = process.env.VEYCRAFT_IGNORE_LOCAL_GUARDRAILS === '1'
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  const localGuardFile = path.join(path.resolve(root), 'config', 'guardrails.local.yaml');
  if (!isTestRun && fs.existsSync(localGuardFile)) {
    refuseSymlink(localGuardFile, path.resolve(root), home);
    const localText = fs.readFileSync(localGuardFile, 'utf8');
    const mLocalDry = localText.match(/^[ \t]*dry_run:[ \t]*(true|false)\b/m);
    if (mLocalDry) settings.dry_run = mLocalDry[1] === 'true';
  }

  const mCap = gText.match(/^[ \t]*max_applications_per_day:[ \t]*(\d+)\b/m);
  if (mCap) settings.max_applications_per_day = Number(mCap[1]);

  const warmupBlock = gText.match(/^[ \t]*warmup_mode:[ \t]*(?:#.*)?\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m);
  if (warmupBlock) {
    const wb = warmupBlock[1];
    const mEn = wb.match(/^[ \t]+enabled:[ \t]*(true|false)\b/m);
    if (mEn) settings.warmup_enabled = mEn[1] === 'true';
    const mInit = wb.match(/^[ \t]+initial_cap:[ \t]*(\d+)\b/m);
    if (mInit) settings.warmup_initial_cap = Number(mInit[1]);
    const mDays = wb.match(/^[ \t]+stage_days:[ \t]*(\d+)\b/m);
    if (mDays) settings.warmup_stage_days = Number(mDays[1]);
  }

  const activeHoursBlock = gText.match(/^[ \t]*active_hours:[ \t]*(?:#.*)?\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m);
  if (activeHoursBlock) {
    const ahb = activeHoursBlock[1];
    const mAhEn = ahb.match(/^[ \t]+enabled:[ \t]*(true|false)\b/m);
    const mStart = ahb.match(/^[ \t]+start:[ \t]*["']?([^"'\r\n#]+?)["']?(?:[ \t]*#.*)?$/m);
    const mEnd = ahb.match(/^[ \t]+end:[ \t]*["']?([^"'\r\n#]+?)["']?(?:[ \t]*#.*)?$/m);
    const mTz = ahb.match(/^[ \t]+timezone:[ \t]*["']?([^"'\r\n#]+?)["']?(?:[ \t]*#.*)?$/m);
    const startVal = mStart ? mStart[1].trim() : null;
    const endVal = mEnd ? mEnd[1].trim() : null;
    const tzVal = mTz ? mTz[1].trim() : 'UTC';
    // If enabled is explicitly provided, honor it; if omitted but start+end are configured, enforce them.
    const enabledVal = mAhEn ? (mAhEn[1] === 'true') : Boolean(startVal && endVal);
    settings.active_hours = {
      enabled: enabledVal,
      start: startVal,
      end: endVal,
      timezone: tzVal,
    };
  }

  const platBlock = gText.match(/^[ \t]*max_per_platform:[ \t]*(?:#.*)?\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m);
  if (platBlock) {
    for (const line of platBlock[1].split(/\r?\n/)) {
      const pm = line.match(/^[ \t]+([a-z0-9_-]+):[ \t]*(\d+)\b/i);
      if (pm) {
        settings.max_per_platform[pm[1].toLowerCase()] = Number(pm[2]);
      }
    }
  }
  return settings;
}

export function readPreferencesBlacklists(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const prefPath = path.join(resolvedRoot, 'context', 'preferences.yaml');
  if (!fs.existsSync(prefPath)) {
    return { companies: [], domains: [] };
  }
  refuseSymlink(prefPath, resolvedRoot, home);
  const text = fs.readFileSync(prefPath, 'utf8');
  const companies = [
    ...parseYamlStringArray(text, 'blacklisted_companies'),
    ...parseYamlStringArray(text, 'blacklist_companies'),
  ].map(s => s.toLowerCase());
  const domains = parseYamlStringArray(text, 'blacklisted_domains')
    .map(s => s.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, ''));
  return {
    companies: [...new Set(companies)],
    domains: [...new Set(domains)],
  };
}

export function readCircuitBreaker(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const cbPath = path.join(resolvedRoot, 'logs', 'circuit-breaker.json');
  if (!fs.existsSync(cbPath)) return null;
  refuseSymlink(cbPath, resolvedRoot, home);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cbPath, 'utf8'));
  } catch (err) {
    throw new Error(`Corrupt JSON in "${cbPath}": ${err.message}`);
  }
  return isObj(parsed) ? parsed : null;
}

function collectDistinctNonAbortedRunDates(root, records, { home = os.homedir(), cvRegistry = null } = {}) {
  const runDates = new Set();
  for (const r of records) {
    if (!isOwnerApplicationRecord(r, cvRegistry)) continue;
    const st = normalizeStatus(r.status);
    if (!st.valid) continue;
    const isSubmitted = SUBMITTED_STATUS_SET.has(st.canonical);
    const isUncertain = r.submission_uncertain === true;
    if (!isSubmitted && !isUncertain) continue;
    const datePrefix = String(r.applied_at || r.updated_at || r.discovered_at || r.date || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(datePrefix)) runDates.add(datePrefix);
  }
  const runsDir = path.join(path.resolve(root), 'logs', 'runs');
  if (fs.existsSync(runsDir)) {
    refuseSymlink(runsDir, path.resolve(root), home);
    for (const name of fs.readdirSync(runsDir)) {
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) continue;
      const fullPath = path.join(runsDir, name);
      refuseSymlink(fullPath, path.resolve(root), home);
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        if (isObj(parsed) && parsed.status !== 'aborted' && parsed.dry_run !== true) {
          const appliedCount = Number(parsed.counts?.applied ?? 0);
          if (appliedCount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(parsed.run_id || '')) {
            runDates.add(parsed.run_id);
          }
        }
      } catch { /* ignore unreadable individual run file here */ }
    }
  }
  return runDates;
}

function getCapDatePrefix(record) {
  const st = normalizeStatus(record?.status);
  if (st.valid && SUBMITTED_STATUS_SET.has(st.canonical)) {
    return String(record.applied_at || record.date || record.updated_at || '').slice(0, 10);
  }
  if (record?.submission_uncertain === true) {
    return String(record.updated_at || record.applied_at || record.discovered_at || record.date || '').slice(0, 10);
  }
  return '';
}

function getRecordActivityTimestampMs(record) {
  for (const field of ['applied_at', 'updated_at', 'discovered_at', 'date']) {
    const val = record?.[field];
    if (typeof val === 'string' && val.trim()) {
      const ts = Date.parse(val);
      if (!Number.isNaN(ts)) return ts;
    }
  }
  return null;
}

export function evaluatePreSubmitGate(root, candidate = {}, {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
  recordsOverride = null,
  cvRegistryOverride = undefined,
} = {}) {
  if (!isValidIsoDateTime(nowIso)) {
    throw new Error(`evaluatePreSubmitGate: invalid nowIso "${nowIso}".`);
  }
  const resolvedRoot = path.resolve(root);
  const guardrails = readPreSubmitGuardrails(resolvedRoot, sourceRoot, { home });
  const records = recordsOverride !== null
    ? recordsOverride
    : readValidatedApplicationsLedger(resolvedRoot, { home }).records;
  let cvRegistry = null;
  if (cvRegistryOverride !== undefined) {
    cvRegistry = cvRegistryOverride;
  } else {
    const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
    cvRegistry = cvLoaded.exists ? cvLoaded.registry : null;
  }

  const todayStr = nowIso.slice(0, 10);
  const nowMs = Date.parse(nowIso);
  const runDates = collectDistinctNonAbortedRunDates(resolvedRoot, records, { home, cvRegistry });
  const warmupActive = guardrails.warmup_enabled && runDates.size < guardrails.warmup_stage_days;
  const effectiveCap = warmupActive
    ? Math.min(guardrails.warmup_initial_cap, guardrails.max_applications_per_day)
    : guardrails.max_applications_per_day;

  let todayApplied = 0;
  let todayUncertain = 0;
  const platformTodayCounts = new Map();

  for (const r of records) {
    if (!isOwnerApplicationRecord(r, cvRegistry)) continue;
    const st = normalizeStatus(r.status);
    if (!st.valid) continue;
    const isSubmitted = SUBMITTED_STATUS_SET.has(st.canonical);
    const isUncertain = r.submission_uncertain === true;
    if (!isSubmitted && !isUncertain) continue;

    const datePrefix = getCapDatePrefix(r);
    if (datePrefix === todayStr) {
      if (isUncertain && !isSubmitted) todayUncertain++;
      else todayApplied++;
      const plat = String(r.platform || 'other').trim().toLowerCase();
      platformTodayCounts.set(plat, (platformTodayCounts.get(plat) || 0) + 1);
    }
  }

  const todayCounted = todayApplied + todayUncertain;
  const violations = [];
  const activeHoursCheck = evaluateActiveHoursWindow(guardrails.active_hours, nowIso);
  const checks = {
    daily_cap: {
      ok: todayCounted < effectiveCap,
      today_counted: todayCounted,
      today_applied: todayApplied,
      today_submission_uncertain: todayUncertain,
      effective_cap: effectiveCap,
      max_per_day: guardrails.max_applications_per_day,
      warmup_active: warmupActive,
      distinct_run_dates: runDates.size,
      dry_run: guardrails.dry_run,
    },
    active_hours: activeHoursCheck,
    platform_cap: null,
    circuit_breaker: null,
    blacklist: null,
    deduplication: null,
  };

  if (activeHoursCheck.enabled && !activeHoursCheck.ok) {
    violations.push({
      code: 'outside_active_hours',
      message: activeHoursCheck.reason,
    });
  }

  if (todayCounted >= effectiveCap) {
    violations.push({
      code: 'daily_cap_reached',
      message: `Daily Cap REACHED: ${todayCounted}/${effectiveCap} (${warmupActive ? `Warm-up Days 1-${guardrails.warmup_stage_days} cap: ${guardrails.warmup_initial_cap}/day` : `Standard cap: ${guardrails.max_applications_per_day}/day`}; applied=${todayApplied}, submission_uncertain=${todayUncertain}). Submission BLOCKED.`,
    });
  }

  const candPlatform = isNonEmptyString(candidate.platform) ? candidate.platform.trim().toLowerCase() : null;
  if (candPlatform) {
    const hasPlatformCap = Object.prototype.hasOwnProperty.call(guardrails.max_per_platform, candPlatform);
    const platformCap = hasPlatformCap ? guardrails.max_per_platform[candPlatform] : null;
    const platformToday = platformTodayCounts.get(candPlatform) || 0;
    const platOk = platformCap === null ? true : (platformCap > 0 && platformToday < platformCap);
    checks.platform_cap = {
      platform: candPlatform,
      today_counted: platformToday,
      cap: platformCap,
      ok: platOk,
    };
    if (!platOk) {
      violations.push({
        code: platformCap === 0 ? 'platform_disabled' : 'platform_cap_reached',
        message: platformCap === 0
          ? `Platform "${candPlatform}" has max_per_platform=0 (manual_apply/disabled). Submission BLOCKED.`
          : `Platform Cap REACHED for "${candPlatform}": ${platformToday}/${platformCap}. Submission BLOCKED.`,
      });
    }

    // Circuit breaker check
    const cb = readCircuitBreaker(resolvedRoot, { home });
    const platCb = cb?.platforms?.[candPlatform] || null;
    let cbBlocked = false;
    if (platCb && platCb.status === 'tripped' && isValidIsoDateTime(platCb.cooldown_until)) {
      if (Date.parse(platCb.cooldown_until) > nowMs) {
        cbBlocked = true;
      }
    }
    checks.circuit_breaker = {
      platform: candPlatform,
      tripped: cbBlocked,
      cooldown_until: cbBlocked ? platCb.cooldown_until : null,
      trigger_signal: cbBlocked ? (platCb.trigger_signal || null) : null,
      ok: !cbBlocked,
    };
    if (cbBlocked) {
      violations.push({
        code: 'circuit_breaker_active',
        message: `Circuit breaker active for "${candPlatform}" until ${platCb.cooldown_until} (${platCb.trigger_signal || 'anti-bot cooldown'}). Submission BLOCKED.`,
      });
    }
  }

  // Employer & domain blacklist check
  const candCompany = isNonEmptyString(candidate.company) ? candidate.company.trim() : null;
  const candUrl = isNonEmptyString(candidate.url) ? candidate.url.trim() : null;
  if (candCompany || candUrl) {
    const blacklists = readPreferencesBlacklists(resolvedRoot, { home });
    const matchedCompany = candCompany
      ? blacklists.companies.find(b => b && candCompany.toLowerCase().includes(b)) || null
      : null;
    const urlHost = extractUrlHost(candUrl);
    const matchedDomain = urlHost
      ? blacklists.domains.find(d => d && (urlHost === d || urlHost.endsWith(`.${d}`))) || null
      : null;
    checks.blacklist = {
      ok: !matchedCompany && !matchedDomain,
      matched_company: matchedCompany,
      matched_domain: matchedDomain,
    };
    if (matchedCompany) {
      violations.push({
        code: 'blacklisted_employer',
        message: `Company "${candCompany}" matches blacklisted employer "${matchedCompany}". Submission BLOCKED.`,
      });
    }
    if (matchedDomain) {
      violations.push({
        code: 'blacklisted_domain',
        message: `Destination host "${urlHost}" matches blacklisted domain "${matchedDomain}". Submission BLOCKED.`,
      });
    }
  }

  // Deduplication check: job_id, canonical URL, and 60-day cross-channel canonical fingerprint
  const candJobIdKey = isUsableJobId(candidate.job_id) ? normalizeJobIdKey(candidate.job_id) : null;
  const candCanonUrl = normalizeCanonicalUrl(candUrl);
  const candTitle = isNonEmptyString(candidate.title) ? candidate.title.trim() : null;
  const candFingerprint = (candCompany && candTitle) ? computeCanonicalFingerprint(candCompany, candTitle) : null;

  if (candJobIdKey || candCanonUrl || candFingerprint) {
    const matches = [];
    for (const r of records) {
      if (!isOwnerApplicationRecord(r, cvRegistry)) continue;
      const st = normalizeStatus(r.status);
      if (!st.valid) continue;
      const isActive = SUBMITTED_STATUS_SET.has(st.canonical) || r.submission_uncertain === true;
      if (!isActive) continue;

      if (candJobIdKey && isUsableJobId(r.job_id) && normalizeJobIdKey(r.job_id) === candJobIdKey) {
        matches.push({ kind: 'duplicate_job_id', matched_job_id: r.job_id, platform: r.platform || null, status: st.canonical });
        continue;
      }
      if (candCanonUrl && normalizeCanonicalUrl(r.url) === candCanonUrl) {
        matches.push({ kind: 'duplicate_canonical_url', matched_job_id: r.job_id, platform: r.platform || null, status: st.canonical });
        continue;
      }
      if (candFingerprint) {
        const recTitle = isNonEmptyString(r.title) ? r.title : (isNonEmptyString(r.role) ? r.role : '');
        const recFp = isNonEmptyString(r.canonical_fingerprint)
          ? r.canonical_fingerprint
          : computeCanonicalFingerprint(r.company, recTitle);
        if (recFp && recFp === candFingerprint) {
          const recTs = getRecordActivityTimestampMs(r);
          const ageDays = recTs !== null ? (nowMs - recTs) / DAY_MS : 0;
          if (ageDays <= DEDUP_WINDOW_DAYS) {
            matches.push({
              kind: 'duplicate_cross_channel',
              matched_job_id: r.job_id,
              platform: r.platform || null,
              status: st.canonical,
              fingerprint: recFp,
            });
          }
        }
      }
    }

    checks.deduplication = {
      ok: matches.length === 0,
      matches,
    };
    for (const dup of matches) {
      violations.push({
        code: dup.kind,
        message: `Duplicate application detected (${dup.kind}): matches existing record "${dup.matched_job_id}" (platform=${dup.platform || 'unknown'}, status=${dup.status}). Submission BLOCKED.`,
      });
    }
  }

  return {
    allowed: violations.length === 0,
    dry_run: guardrails.dry_run,
    violations,
    checks,
  };
}

// ---------------- Application Lifecycle Mutation Engine (T11.2) ----------------

export function makeStageEventId(prefix, toStatus, atIso, seq = 0) {
  const hash = crypto.createHash('sha256')
    .update(`${prefix}|${toStatus}|${atIso}|${seq}`, 'utf8')
    .digest('hex')
    .slice(0, 8);
  return `evt_${prefix}_${hash}`;
}

function sanitizeReceiptQuote(rawReceipt) {
  if (typeof rawReceipt !== 'string') {
    throw new Error('confirmApplicationSubmission requires a non-empty receipt quote string.');
  }
  const cleaned = rawReceipt.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length < 3) {
    throw new Error('Receipt quote must be at least 3 non-whitespace characters.');
  }
  if (/\{\{[^}]+\}\}/.test(cleaned)) {
    throw new Error('Receipt quote contains unresolved template placeholder(s); refusing fabricated receipt.');
  }
  if (cleaned.length > MAX_RECEIPT_LEN) {
    throw new Error(`Receipt quote exceeds maximum length (${MAX_RECEIPT_LEN} chars).`);
  }
  // Escape double quotes so `receipt: "..."` always satisfies VERIFIED_RECEIPT_RE cleanly
  return cleaned.replace(/"/g, "'");
}

export function assertValidOptionalHttpUrl(rawUrl, fieldName = 'url') {
  if (rawUrl === undefined || rawUrl === null || rawUrl === '') return null;
  if (typeof rawUrl !== 'string') {
    throw new Error(`${fieldName} must be an HTTP(S) URL string or null.`);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${fieldName} "${trimmed}"; expected a valid http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTP(S) ${fieldName} protocol "${parsed.protocol}".`);
  }
  return trimmed;
}

export function appendNotesPart(existingNotes, addition) {
  const base = typeof existingNotes === 'string' ? existingNotes.trim() : '';
  const part = typeof addition === 'string' ? addition.trim() : '';
  if (!part) return base;
  if (!base) return part;
  if (base.includes(part)) return base;
  return `${base} | ${part}`;
}

export function assertChronologicalTimestamp(existing, atIso, label = 'event timestamp') {
  if (!isValidIsoDateTime(atIso)) {
    throw new Error(`Invalid ${label} "${atIso}"; expected valid ISO-8601 date-time.`);
  }
  const atMs = Date.parse(atIso);
  if (isValidIsoDateTime(existing?.applied_at) && atMs < Date.parse(existing.applied_at)) {
    throw new Error(`${label} (${atIso}) cannot precede applied_at (${existing.applied_at}).`);
  }
  if (Array.isArray(existing?.stage_history) && existing.stage_history.length > 0) {
    const lastEvt = existing.stage_history[existing.stage_history.length - 1];
    if (isValidIsoDateTime(lastEvt?.at) && atMs < Date.parse(lastEvt.at)) {
      throw new Error(`${label} (${atIso}) cannot precede previous stage_history event (${lastEvt.at}).`);
    }
  }
}

export function recordApplication(root, input, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  sourceRoot = null,
} = {}) {
  if (!isObj(input)) throw new Error('recordApplication requires an input object.');
  if (!isUsableJobId(input.job_id)) throw new Error('recordApplication requires a non-empty job_id.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`recordApplication: invalid nowIso "${nowIso}".`);

  const statusInfo = normalizeStatus(input.status || 'discovered');
  if (!statusInfo.valid || !NON_SUBMITTED_RECORD_STATUS_SET.has(statusInfo.canonical)) {
    throw new Error(
      `recordApplication only accepts non-submission statuses (${NON_SUBMITTED_RECORD_STATUSES.join(', ')}); received "${input.status}". Use confirm-submit or transition for submitted outcomes.`,
    );
  }
  const targetStatus = statusInfo.canonical;

  if (input.match_score !== undefined && input.match_score !== null) {
    if (typeof input.match_score !== 'number' || !Number.isFinite(input.match_score) || input.match_score < 0 || input.match_score > 10) {
      throw new Error('recordApplication: match_score must be a number in 0..10 or null.');
    }
  }
  if (input.apply_type !== undefined && input.apply_type !== null && !APPLY_TYPES.has(input.apply_type)) {
    throw new Error(`recordApplication: invalid apply_type "${input.apply_type}".`);
  }
  if (input.source_channel !== undefined && input.source_channel !== null && !SOURCE_CHANNELS.has(input.source_channel)) {
    throw new Error(`recordApplication: invalid source_channel "${input.source_channel}".`);
  }
  if (input.work_mode !== undefined && input.work_mode !== null && !WORK_MODES.has(input.work_mode)) {
    throw new Error(`recordApplication: invalid work_mode "${input.work_mode}".`);
  }
  if (input.employment_type !== undefined && input.employment_type !== null && !EMPLOYMENT_TYPES.has(input.employment_type)) {
    throw new Error(`recordApplication: invalid employment_type "${input.employment_type}".`);
  }
  const validatedUrl = input.url !== undefined ? assertValidOptionalHttpUrl(input.url, 'url') : undefined;

  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const loaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const records = [...loaded.records];
    const jobKey = normalizeJobIdKey(input.job_id);
    const existingIdx = records.findIndex(r => isUsableJobId(r.job_id) && normalizeJobIdKey(r.job_id) === jobKey);
    const existing = existingIdx >= 0 ? normalizeApplicationRecord(records[existingIdx]) : null;

    if (existing) {
      if (SUBMITTED_STATUS_SET.has(existing.status)) {
        throw new Error(
          `cannot_downgrade_submitted: Application "${existing.job_id}" is already "${existing.status}" (applied_at=${existing.applied_at || 'set'}); refusing to overwrite or downgrade via record.`,
        );
      }
      if (existing.submission_uncertain === true) {
        throw new Error(
          `reservation_active: Application "${existing.job_id}" has an unresolved submission_uncertain reservation; resolve via confirm-submit instead of overwriting via record.`,
        );
      }
    } else if (targetStatus !== 'skipped' && input.third_party_subject !== true) {
      // Check canonical URL & 60-day fingerprint duplicates against active submitted/uncertain records
      const dupGate = evaluatePreSubmitGate(resolvedRoot, {
        company: input.company,
        title: input.title,
        url: input.url,
        job_id: input.job_id,
      }, { home, nowIso, sourceRoot, recordsOverride: records });
      const dupViolation = dupGate.violations.find(v => v.code.startsWith('duplicate_'));
      if (dupViolation) {
        throw new Error(`duplicate_application: ${dupViolation.message}`);
      }
    }

    const company = input.company !== undefined ? input.company : (existing?.company ?? null);
    const title = input.title !== undefined ? input.title : (existing?.title ?? null);
    const fingerprint = computeCanonicalFingerprint(company, title) ?? existing?.canonical_fingerprint ?? null;
    const eventSource = targetStatus === 'prepared' ? 'preparation' : 'discovery';
    const stageHistory = existing ? [...existing.stage_history] : [];

    // Check idempotency if existing record already matches requested state & metadata
    if (
      existing &&
      existing.status === targetStatus &&
      (input.company === undefined || existing.company === input.company) &&
      (input.title === undefined || existing.title === input.title) &&
      (input.platform === undefined || existing.platform === input.platform) &&
      (input.url === undefined || existing.url === input.url) &&
      (input.notes === undefined || existing.notes === input.notes) &&
      (input.match_score === undefined || existing.match_score === input.match_score)
    ) {
      return {
        action: 'idempotent_no_op',
        application_id: existing.application_id,
        job_id: existing.job_id,
        status: existing.status,
        canonical_fingerprint: existing.canonical_fingerprint,
        path: loaded.path,
        record: existing,
      };
    }

    if (!existing || existing.status !== targetStatus) {
      if (existing) assertChronologicalTimestamp(existing, nowIso, 'record timestamp');
      stageHistory.push({
        event_id: makeStageEventId('rec', targetStatus, nowIso, stageHistory.length),
        from_status: existing ? existing.status : null,
        to_status: targetStatus,
        at: nowIso,
        source: eventSource,
        verified: false,
        notes: typeof input.notes === 'string' ? input.notes.slice(0, 200) : '',
      });
    }

    const thirdParty = input.third_party_subject === true || existing?.provenance?.third_party_subject === true;
    const validatedScreenshot = input.screenshot !== undefined
      ? assertOptionalSafeRelativeWorkspacePath(resolvedRoot, input.screenshot, {
        home,
        allowThirdParty: thirdParty,
        label: 'screenshot path',
      })
      : (existing?.screenshot ?? null);
    const nextRec = normalizeApplicationRecord({
      ...(existing || {}),
      job_id: existing ? existing.job_id : input.job_id.trim(),
      title,
      company,
      platform: input.platform !== undefined ? input.platform : (existing?.platform ?? null),
      source_channel: input.source_channel !== undefined ? input.source_channel : (existing?.source_channel ?? null),
      url: validatedUrl !== undefined ? validatedUrl : (existing?.url ?? null),
      location: input.location !== undefined ? input.location : (existing?.location ?? null),
      work_mode: input.work_mode !== undefined ? input.work_mode : (existing?.work_mode ?? null),
      employment_type: input.employment_type !== undefined ? input.employment_type : (existing?.employment_type ?? null),
      apply_type: input.apply_type !== undefined ? input.apply_type : (existing?.apply_type ?? null),
      discovered_at: existing?.discovered_at ?? (isValidIsoDateTime(input.discovered_at) ? input.discovered_at : nowIso),
      applied_at: null,
      updated_at: nowIso,
      run_id: input.run_id !== undefined ? input.run_id : (existing?.run_id ?? nowIso.slice(0, 10)),
      status: targetStatus,
      match_score: input.match_score !== undefined ? input.match_score : (existing?.match_score ?? null),
      matched_skills: Array.isArray(input.matched_skills) ? [...new Set(input.matched_skills)] : (existing?.matched_skills ?? []),
      missing_skills: Array.isArray(input.missing_skills) ? [...new Set(input.missing_skills)] : (existing?.missing_skills ?? []),
      open_questions: Array.isArray(input.open_questions) ? input.open_questions : (existing?.open_questions ?? []),
      persona_id: input.persona_id !== undefined ? input.persona_id : (existing?.persona_id ?? null),
      screenshot: validatedScreenshot,
      notes: input.notes !== undefined ? String(input.notes) : (existing?.notes ?? ''),
      submission_uncertain: false,
      canonical_fingerprint: fingerprint,
      stage_history: stageHistory,
      provenance: {
        created_by: existing?.provenance?.created_by ?? 'cli_record',
        created_at: existing?.provenance?.created_at ?? nowIso,
        last_updated_by: 'cli_record',
        receipt_verified: false,
        third_party_subject: thirdParty,
      },
      notion_sync: {
        state: 'ineligible_not_submitted',
        page_id: null,
        last_synced_at: null,
        last_synced_hash: null,
        retry_count: 0,
        last_error: null,
      },
    });

    if (existingIdx >= 0) records[existingIdx] = nextRec;
    else records.push(nextRec);

    const saved = persistValidatedLedger(resolvedRoot, records, { home, ledgerPath: loaded.path });
    return {
      action: existingIdx >= 0 ? 'updated' : 'created',
      application_id: nextRec.application_id,
      job_id: nextRec.job_id,
      status: nextRec.status,
      canonical_fingerprint: nextRec.canonical_fingerprint,
      path: saved.path,
      record: nextRec,
    };
  });
}

export function reserveApplicationSubmission(root, input, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  sourceRoot = null,
} = {}) {
  if (!isObj(input)) throw new Error('reserveApplicationSubmission requires an input object.');
  if (!isUsableJobId(input.job_id)) throw new Error('reserveApplicationSubmission requires a non-empty job_id.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`reserveApplicationSubmission: invalid nowIso "${nowIso}".`);

  if (input.url !== undefined) assertValidOptionalHttpUrl(input.url, 'url');
  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const loaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const records = [...loaded.records];
    const jobKey = normalizeJobIdKey(input.job_id);
    const existingIdx = records.findIndex(r => isUsableJobId(r.job_id) && normalizeJobIdKey(r.job_id) === jobKey);
    const existing = existingIdx >= 0 ? normalizeApplicationRecord(records[existingIdx]) : null;

    const cvLoadedForReserve = readValidatedCvRegistry(resolvedRoot, { home });
    const cvRegForReserve = cvLoadedForReserve.exists ? cvLoadedForReserve.registry : null;
    if (existing) {
      if (SUBMITTED_STATUS_SET.has(existing.status)) {
        throw new Error(`already_submitted: Application "${existing.job_id}" is already "${existing.status}"; refusing reservation.`);
      }
      if (existing.submission_uncertain === true) {
        throw new Error(`already_reserved: Application "${existing.job_id}" already has an active submission_uncertain reservation; never double-submit.`);
      }
      const ownCheck = classifyApplicationOwnership(existing, cvRegForReserve);
      if (!ownCheck.isOwner) {
        throw new Error(`third_party_blocked: Refusing to reserve submission for third-party or unverified subject "${existing.job_id}" (${ownCheck.reason}).`);
      }
    }
    if (input.third_party_subject === true) {
      throw new Error('third_party_blocked: Refusing to reserve submission for a third-party subject.');
    }

    const company = input.company !== undefined ? input.company : (existing?.company ?? null);
    const title = input.title !== undefined ? input.title : (existing?.title ?? null);
    const platform = input.platform !== undefined ? input.platform : (existing?.platform ?? null);
    const url = input.url !== undefined ? input.url : (existing?.url ?? null);

    // Run deterministic pre-submit gate inside the lock to prevent cap/dedup races
    const gate = evaluatePreSubmitGate(resolvedRoot, {
      job_id: input.job_id,
      company,
      title,
      platform,
      url,
    }, { home, nowIso, sourceRoot, recordsOverride: records });

    if (!gate.allowed) {
      const reasons = gate.violations.map(v => `${v.code}: ${v.message}`).join(' | ');
      const err = new Error(`pre_submit_gate_blocked: ${reasons}`);
      err.gate = gate;
      throw err;
    }

    if (existing) assertChronologicalTimestamp(existing, nowIso, 'reservation timestamp');
    const stageHistory = existing ? [...existing.stage_history] : [];
    stageHistory.push({
      event_id: makeStageEventId('res', 'needs_review', nowIso, stageHistory.length),
      from_status: existing ? existing.status : null,
      to_status: 'needs_review',
      at: nowIso,
      source: 'preparation',
      verified: false,
      notes: 'pre_submit_reservation (submission_uncertain=true)',
    });

    const fingerprint = computeCanonicalFingerprint(company, title) ?? existing?.canonical_fingerprint ?? null;
    const nextRec = normalizeApplicationRecord({
      ...(existing || {}),
      job_id: existing ? existing.job_id : input.job_id.trim(),
      title,
      company,
      platform,
      url,
      apply_type: input.apply_type !== undefined ? input.apply_type : (existing?.apply_type ?? null),
      discovered_at: existing?.discovered_at ?? nowIso,
      applied_at: null,
      updated_at: nowIso,
      run_id: existing?.run_id ?? nowIso.slice(0, 10),
      status: 'needs_review',
      submission_uncertain: true,
      canonical_fingerprint: fingerprint,
      notes: appendNotesPart(existing?.notes, input.notes || 'pre_submit_reservation'),
      stage_history: stageHistory,
      provenance: {
        created_by: existing?.provenance?.created_by ?? 'cli_reserve',
        created_at: existing?.provenance?.created_at ?? nowIso,
        last_updated_by: 'cli_reserve',
        receipt_verified: false,
        third_party_subject: false,
      },
      notion_sync: {
        state: 'ineligible_not_submitted',
        page_id: null,
        last_synced_at: null,
        last_synced_hash: null,
        retry_count: 0,
        last_error: null,
      },
    });

    if (existingIdx >= 0) records[existingIdx] = nextRec;
    else records.push(nextRec);

    const saved = persistValidatedLedger(resolvedRoot, records, { home, ledgerPath: loaded.path });
    return {
      reserved: true,
      application_id: nextRec.application_id,
      job_id: nextRec.job_id,
      status: nextRec.status,
      submission_uncertain: nextRec.submission_uncertain,
      applied_at: nextRec.applied_at,
      gate,
      path: saved.path,
      record: nextRec,
    };
  });
}

export function confirmApplicationSubmission(root, input, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  if (!isObj(input)) throw new Error('confirmApplicationSubmission requires an input object.');
  if (!isUsableJobId(input.job_id)) throw new Error('confirmApplicationSubmission requires a non-empty job_id.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`confirmApplicationSubmission: invalid nowIso "${nowIso}".`);

  const appliedAt = input.applied_at !== undefined ? input.applied_at : nowIso;
  if (!isValidIsoDateTime(appliedAt)) {
    throw new Error(`confirmApplicationSubmission: invalid applied_at timestamp "${appliedAt}".`);
  }
  const receiptQuote = sanitizeReceiptQuote(input.receipt);
  const validatedConfirmUrl = input.url !== undefined ? assertValidOptionalHttpUrl(input.url, 'url') : undefined;

  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const loaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const records = [...loaded.records];
    const jobKey = normalizeJobIdKey(input.job_id);
    const existingIdx = records.findIndex(r => isUsableJobId(r.job_id) && normalizeJobIdKey(r.job_id) === jobKey);
    if (existingIdx < 0) {
      throw new Error(`application_not_found: No application record exists for job_id "${input.job_id}". Reserve or record it before confirming submission.`);
    }

    const existing = normalizeApplicationRecord(records[existingIdx]);
    if (SUBMITTED_STATUS_SET.has(existing.status) || existing.applied_at !== null || existing.provenance?.receipt_verified === true) {
      throw new Error(
        `already_confirmed: Application "${existing.job_id}" already has verified submission status "${existing.status}" (applied_at=${existing.applied_at}); refusing duplicate confirmation or receipt overwrite.`,
      );
    }
    if (existing.status === 'skipped' || existing.status === 'dry_run' || existing.status === 'aborted' || existing.status === 'failed') {
      throw new Error(
        `invalid_confirm_source_status: Cannot confirm submission for application "${existing.job_id}" from status "${existing.status}". Reserve it first.`,
      );
    }

    assertChronologicalTimestamp(existing, appliedAt, 'applied_at');

    const cvLoadedForConfirm = readValidatedCvRegistry(resolvedRoot, { home });
    const cvRegForConfirm = cvLoadedForConfirm.exists ? cvLoadedForConfirm.registry : null;
    const cvByIdForConfirm = new Map();
    if (cvRegForConfirm) {
      for (const v of cvRegForConfirm.versions) {
        if (isObj(v) && isNonEmptyString(v.cv_version_id)) {
          cvByIdForConfirm.set(v.cv_version_id.trim(), v);
        }
      }
    }
    const existingOwnCheck = classifyApplicationOwnership(existing, cvRegForConfirm);
    if (!existingOwnCheck.isOwner) {
      throw new Error(`third_party_blocked: Refusing to confirm owner submission for third-party or unverified application "${existing.job_id}" (${existingOwnCheck.reason}).`);
    }

    let finalCvVersionId = existing.cv_version_id;
    let nextCvTailoring = existing.cv_tailoring;
    if (input.cv_version_id !== undefined) {
      if (input.cv_version_id === null) {
        finalCvVersionId = null;
      } else if (!isNonEmptyString(input.cv_version_id)) {
        throw new Error('confirmApplicationSubmission: cv_version_id must be a non-empty string or null.');
      } else {
        const reqCvId = input.cv_version_id.trim();
        const foundCv = cvByIdForConfirm.get(reqCvId);
        if (!foundCv) {
          throw new Error(`cv_version_not_found: CV version "${reqCvId}" is not registered in logs/cv-versions.json.`);
        }
        const cvOwnCheck = classifyCvRegistryEntryOwnership(foundCv, cvByIdForConfirm);
        if (!cvOwnCheck.isOwner) {
          throw new Error(`third_party_blocked: Refusing to link third-party or unverified CV version "${reqCvId}" to owner application "${existing.job_id}" (${cvOwnCheck.reason}).`);
        }
        finalCvVersionId = foundCv.cv_version_id;
        if (isObj(existing.cv_tailoring)) {
          nextCvTailoring = {
            ...existing.cv_tailoring,
            is_tailored: foundCv.kind === 'tailored',
            base_cv_version_id: foundCv.base_cv_version_id ?? null,
          };
        }
      }
    }

    const finalUrl = validatedConfirmUrl !== undefined ? validatedConfirmUrl : (existing.url || null);
    const receiptParts = [`receipt: "${receiptQuote}"`];
    if (finalUrl) receiptParts.push(`url: ${finalUrl}`);
    receiptParts.push(`observed_at: ${nowIso}`);
    const receiptSegment = receiptParts.join(' | ');
    if (!VERIFIED_RECEIPT_RE.test(receiptSegment)) {
      throw new Error('Constructed receipt note failed VERIFIED_RECEIPT_RE validation.');
    }

    const updatedNotes = appendNotesPart(existing.notes, receiptSegment);
    const stageHistory = [...existing.stage_history, {
      event_id: makeStageEventId('sub', 'applied', appliedAt, existing.stage_history.length),
      from_status: existing.status,
      to_status: 'applied',
      at: appliedAt,
      source: 'ats_submission_receipt',
      verified: true,
      notes: receiptSegment.slice(0, 240),
    }];

    const nextNotionSync = existing.provenance?.third_party_subject === true
      ? {
        state: 'ineligible_not_submitted',
        page_id: null,
        last_synced_at: null,
        last_synced_hash: null,
        retry_count: 0,
        last_error: null,
      }
      : {
        state: 'pending_sync',
        page_id: existing.notion_sync?.page_id ?? null,
        last_synced_at: existing.notion_sync?.last_synced_at ?? null,
        last_synced_hash: existing.notion_sync?.last_synced_hash ?? null,
        retry_count: existing.notion_sync?.retry_count ?? 0,
        last_error: null,
      };

    const isThirdPartyConfirm = existing.provenance?.third_party_subject === true;
    const validatedConfirmScreenshot = input.screenshot !== undefined
      ? assertOptionalSafeRelativeWorkspacePath(resolvedRoot, input.screenshot, {
        home,
        allowThirdParty: isThirdPartyConfirm,
        label: 'screenshot path',
      })
      : existing.screenshot;

    const nextRec = normalizeApplicationRecord({
      ...existing,
      status: 'applied',
      applied_at: appliedAt,
      updated_at: Date.parse(nowIso) >= Date.parse(appliedAt) ? nowIso : appliedAt,
      url: finalUrl,
      screenshot: validatedConfirmScreenshot,
      cv_version_id: finalCvVersionId,
      cv_tailoring: nextCvTailoring,
      submission_uncertain: false,
      notes: updatedNotes,
      stage_history: stageHistory,
      provenance: {
        ...existing.provenance,
        last_updated_by: 'cli_confirm_submit',
        receipt_verified: true,
      },
      notion_sync: nextNotionSync,
    });

    records[existingIdx] = nextRec;
    const saved = persistValidatedLedger(resolvedRoot, records, { home, ledgerPath: loaded.path });
    return {
      confirmed: true,
      application_id: nextRec.application_id,
      job_id: nextRec.job_id,
      status: nextRec.status,
      applied_at: nextRec.applied_at,
      receipt_verified: true,
      path: saved.path,
      record: nextRec,
    };
  });
}

export function transitionApplicationStage(root, input, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  if (!isObj(input)) throw new Error('transitionApplicationStage requires an input object.');
  if (!isUsableJobId(input.job_id)) throw new Error('transitionApplicationStage requires a non-empty job_id.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`transitionApplicationStage: invalid nowIso "${nowIso}".`);

  const atIso = input.at !== undefined ? input.at : nowIso;
  if (!isValidIsoDateTime(atIso)) {
    throw new Error(`transitionApplicationStage: invalid event timestamp "${atIso}".`);
  }

  const targetInfo = normalizeStatus(input.to_status);
  if (!targetInfo.valid || !SUBMITTED_STATUS_SET.has(targetInfo.canonical)) {
    throw new Error(
      `transitionApplicationStage requires to_status in [applied (follow-up only), interview, assessment, offer, rejected, withdrawn]; received "${input.to_status}".`,
    );
  }
  const toStatus = targetInfo.canonical;

  const source = input.source || 'owner_manual_update';
  if (!STAGE_EVENT_SOURCES.has(source)) {
    throw new Error(`transitionApplicationStage: invalid source "${source}".`);
  }

  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const loaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const records = [...loaded.records];
    const jobKey = normalizeJobIdKey(input.job_id);
    const existingIdx = records.findIndex(r => isUsableJobId(r.job_id) && normalizeJobIdKey(r.job_id) === jobKey);
    if (existingIdx < 0) {
      throw new Error(`application_not_found: No application record exists for job_id "${input.job_id}".`);
    }

    const existing = normalizeApplicationRecord(records[existingIdx]);
    if (!SUBMITTED_STATUS_SET.has(existing.status) || existing.submission_uncertain === true) {
      throw new Error(
        `cannot_transition_unsubmitted: Application "${existing.job_id}" has status "${existing.status}" (submission_uncertain=${existing.submission_uncertain === true}); cannot transition to "${toStatus}" without verified submission.`,
      );
    }

    const allowedTargets = ALLOWED_STAGE_TRANSITIONS[existing.status] || [];
    const isFollowUpOnApplied = existing.status === 'applied' && toStatus === 'applied' && Boolean(input.follow_up);
    const hasSupplementalUpdate = Boolean(input.interview || input.assessment || input.follow_up || isNonEmptyString(input.notes));

    // Terminal state handling: allow idempotent repeat of exact same terminal state with no conflicting changes
    if (!allowedTargets.includes(toStatus) && !isFollowUpOnApplied) {
      if (existing.status === toStatus && !hasSupplementalUpdate) {
        return {
          action: 'idempotent_no_op',
          application_id: existing.application_id,
          job_id: existing.job_id,
          from_status: existing.status,
          to_status: existing.status,
          path: loaded.path,
          record: existing,
        };
      }
      throw new Error(
        `invalid_stage_transition: Cannot transition application "${existing.job_id}" from "${existing.status}" to "${toStatus}". Allowed targets: [${allowedTargets.join(', ')}].`,
      );
    }

    // Idempotency: exact same status with no new structured metadata or notes
    if (existing.status === toStatus && !hasSupplementalUpdate) {
      return {
        action: 'idempotent_no_op',
        application_id: existing.application_id,
        job_id: existing.job_id,
        from_status: existing.status,
        to_status: existing.status,
        path: loaded.path,
        record: existing,
      };
    }

    assertChronologicalTimestamp(existing, atIso, 'transition timestamp');

    const interviews = [...existing.interviews];
    if (input.interview) {
      if (!isObj(input.interview)) throw new Error('transitionApplicationStage: interview must be an object.');
      const stage = input.interview.stage || 'other';
      if (!INTERVIEW_STAGES.has(stage)) throw new Error(`Invalid interview stage "${stage}".`);
      const ivStatus = input.interview.status || 'invited';
      if (!INTERVIEW_STATUSES.has(ivStatus)) throw new Error(`Invalid interview status "${ivStatus}".`);
      const ivOutcome = input.interview.outcome || 'pending';
      if (!INTERVIEW_OUTCOMES.has(ivOutcome)) throw new Error(`Invalid interview outcome "${ivOutcome}".`);
      const round = input.interview.round !== undefined ? Number(input.interview.round) : (interviews.length + 1);
      if (!Number.isInteger(round) || round < 1) throw new Error('Interview round must be an integer >= 1.');
      const ivId = isNonEmptyString(input.interview.interview_id)
        ? input.interview.interview_id.trim()
        : `iv_r${round}_${stage}`;
      const validatedDossierRel = input.interview.dossier_rel !== undefined
        ? assertOptionalSafeRelativeWorkspacePath(resolvedRoot, input.interview.dossier_rel, {
          home,
          allowThirdParty: existing.provenance?.third_party_subject === true,
          label: 'interview.dossier_rel',
        })
        : null;
      const ivObj = {
        interview_id: ivId,
        round,
        stage,
        scheduled_at: input.interview.scheduled_at ?? null,
        timezone: input.interview.timezone ?? null,
        status: ivStatus,
        outcome: ivOutcome,
        dossier_rel: validatedDossierRel,
        notes: typeof input.interview.notes === 'string' ? input.interview.notes : '',
      };
      const idx = interviews.findIndex(x => x.interview_id === ivId);
      if (idx >= 0) interviews[idx] = ivObj;
      else interviews.push(ivObj);
    }

    const assessments = [...existing.assessments];
    if (input.assessment) {
      if (!isObj(input.assessment)) throw new Error('transitionApplicationStage: assessment must be an object.');
      const aType = input.assessment.type || 'other';
      if (!ASSESSMENT_TYPES.has(aType)) throw new Error(`Invalid assessment type "${aType}".`);
      const aStatus = input.assessment.status || 'assigned';
      if (!ASSESSMENT_STATUSES.has(aStatus)) throw new Error(`Invalid assessment status "${aStatus}".`);
      const aOutcome = input.assessment.outcome || 'pending';
      if (!ASSESSMENT_OUTCOMES.has(aOutcome)) throw new Error(`Invalid assessment outcome "${aOutcome}".`);
      const aId = isNonEmptyString(input.assessment.assessment_id)
        ? input.assessment.assessment_id.trim()
        : `asmt_${assessments.length + 1}_${aType}`;
      const validatedBlueprintRel = input.assessment.blueprint_rel !== undefined
        ? assertOptionalSafeRelativeWorkspacePath(resolvedRoot, input.assessment.blueprint_rel, {
          home,
          allowThirdParty: existing.provenance?.third_party_subject === true,
          label: 'assessment.blueprint_rel',
        })
        : null;
      const aObj = {
        assessment_id: aId,
        type: aType,
        received_at: input.assessment.received_at ?? atIso,
        due_at: input.assessment.due_at ?? null,
        submitted_at: input.assessment.submitted_at ?? null,
        status: aStatus,
        outcome: aOutcome,
        blueprint_rel: validatedBlueprintRel,
        notes: typeof input.assessment.notes === 'string' ? input.assessment.notes : '',
      };
      const idx = assessments.findIndex(x => x.assessment_id === aId);
      if (idx >= 0) assessments[idx] = aObj;
      else assessments.push(aObj);
    }

    let followUp = existing.follow_up ? { ...existing.follow_up } : null;
    if (input.follow_up) {
      if (!isObj(input.follow_up)) throw new Error('transitionApplicationStage: follow_up must be an object.');
      const fStatus = input.follow_up.status ?? followUp?.status ?? 'pending';
      if (!FOLLOW_UP_STATUSES.has(fStatus)) throw new Error(`Invalid follow_up status "${fStatus}".`);
      const prevCount = Number.isInteger(followUp?.follow_up_count) ? followUp.follow_up_count : 0;
      let nextCount = prevCount;
      if (input.follow_up.follow_up_count !== undefined) {
        if (!Number.isInteger(input.follow_up.follow_up_count) || input.follow_up.follow_up_count < 0) {
          throw new Error('follow_up.follow_up_count must be an integer >= 0.');
        }
        nextCount = input.follow_up.follow_up_count;
      } else if (input.follow_up.increment_count === true || (fStatus === 'sent' && followUp?.status !== 'sent')) {
        nextCount = prevCount + 1;
      }
      const validatedDraftRel = input.follow_up.draft_rel !== undefined
        ? assertOptionalSafeRelativeWorkspacePath(resolvedRoot, input.follow_up.draft_rel, {
          home,
          allowThirdParty: existing.provenance?.third_party_subject === true,
          label: 'follow_up.draft_rel',
        })
        : (followUp?.draft_rel ?? null);
      followUp = {
        next_due_at: input.follow_up.next_due_at !== undefined ? input.follow_up.next_due_at : (followUp?.next_due_at ?? null),
        last_followed_up_at: input.follow_up.last_followed_up_at !== undefined
          ? input.follow_up.last_followed_up_at
          : (fStatus === 'sent' ? atIso : (followUp?.last_followed_up_at ?? null)),
        follow_up_count: nextCount,
        status: fStatus,
        draft_rel: validatedDraftRel,
      };
    }

    const stageHistory = [...existing.stage_history, {
      event_id: makeStageEventId('trn', toStatus, atIso, existing.stage_history.length),
      from_status: existing.status,
      to_status: toStatus,
      at: atIso,
      source,
      verified: input.verified === true || source === 'owner_manual_update' || source === 'recruiter_inbox_triage',
      notes: typeof input.notes === 'string' ? input.notes.slice(0, 240) : '',
    }];

    // Preserve original applied_at & receipt quotes in notes immutably
    const outcomeNote = isNonEmptyString(input.notes)
      ? `outcome: ${toStatus} | ${input.notes.trim()} | updated_at: ${atIso}`
      : `outcome: ${toStatus} | updated_at: ${atIso}`;
    const updatedNotes = appendNotesPart(existing.notes, outcomeNote);

    const nextRec = normalizeApplicationRecord({
      ...existing,
      status: toStatus,
      applied_at: existing.applied_at, // strictly immutable
      updated_at: Date.parse(nowIso) >= Date.parse(atIso) ? nowIso : atIso,
      notes: updatedNotes,
      stage_history: stageHistory,
      interviews,
      assessments,
      follow_up: followUp,
      provenance: {
        ...existing.provenance,
        last_updated_by: `cli_transition:${source}`,
        receipt_verified: existing.provenance?.receipt_verified === true,
      },
    });

    records[existingIdx] = nextRec;
    const saved = persistValidatedLedger(resolvedRoot, records, { home, ledgerPath: loaded.path });
    return {
      action: 'transitioned',
      application_id: nextRec.application_id,
      job_id: nextRec.job_id,
      from_status: existing.status,
      to_status: nextRec.status,
      applied_at: nextRec.applied_at,
      path: saved.path,
      record: nextRec,
    };
  });
}

export function recordSkippedJob(root, input, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  if (!isObj(input)) throw new Error('recordSkippedJob requires an input object.');
  if (!isUsableJobId(input.job_id)) throw new Error('recordSkippedJob requires a non-empty job_id.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`recordSkippedJob: invalid nowIso "${nowIso}".`);
  if (!SKIP_REASON_SET.has(input.reason)) {
    throw new Error(`recordSkippedJob: invalid reason "${input.reason}". Expected one of: ${SKIP_REASONS.join(', ')}.`);
  }
  const skipReason = typeof input.skip_reason === 'string' ? input.skip_reason.trim() : '';
  if (!skipReason) {
    throw new Error('recordSkippedJob requires a non-empty skip_reason (<= 160 chars).');
  }
  if (skipReason.length > MAX_SKIP_REASON_LEN) {
    throw new Error(`recordSkippedJob: skip_reason exceeds maximum length (${MAX_SKIP_REASON_LEN} chars).`);
  }
  if (input.match_score !== undefined && input.match_score !== null) {
    if (typeof input.match_score !== 'number' || !Number.isFinite(input.match_score) || input.match_score < 0 || input.match_score > 10) {
      throw new Error('recordSkippedJob: match_score must be a number in 0..10 or null.');
    }
  }

  const validatedUrl = input.url !== undefined ? assertValidOptionalHttpUrl(input.url, 'url') : undefined;
  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const loaded = readValidatedSkippedJobs(resolvedRoot, { home });
    const records = [...loaded.records];
    const key = normalizeJobIdKey(input.job_id);
    const existingIdx = records.findIndex(r => isUsableJobId(r.job_id) && normalizeJobIdKey(r.job_id) === key);
    const existing = existingIdx >= 0 ? records[existingIdx] : null;

    const candidate = {
      job_id: existing ? existing.job_id : input.job_id.trim(),
      platform: input.platform !== undefined ? input.platform : (existing?.platform ?? null),
      company: input.company !== undefined ? input.company : (existing?.company ?? null),
      title: input.title !== undefined ? input.title : (existing?.title ?? null),
      url: validatedUrl !== undefined ? validatedUrl : (existing?.url ?? null),
      match_score: input.match_score !== undefined ? input.match_score : (existing?.match_score ?? null),
      tier: 'C',
      reason: input.reason,
      skip_reason: skipReason,
      ...(isUsableJobId(input.matched_job_id) ? { matched_job_id: input.matched_job_id.trim() } : (existing?.matched_job_id ? { matched_job_id: existing.matched_job_id } : {})),
      skipped_at: existing?.skipped_at ?? nowIso,
      run_id: input.run_id ?? existing?.run_id ?? nowIso.slice(0, 10),
    };

    if (
      existing &&
      existing.reason === candidate.reason &&
      existing.skip_reason === candidate.skip_reason &&
      (existing.company ?? null) === candidate.company &&
      (existing.title ?? null) === candidate.title &&
      (existing.platform ?? null) === candidate.platform &&
      (existing.url ?? null) === candidate.url
    ) {
      return {
        action: 'idempotent_no_op',
        job_id: existing.job_id,
        reason: existing.reason,
        path: loaded.path,
        record: existing,
      };
    }

    if (existingIdx >= 0) records[existingIdx] = candidate;
    else records.push(candidate);

    writeAtomic(loaded.path, JSON.stringify(records, null, 2) + '\n', { mode: 0o600, boundary: resolvedRoot, home });
    return {
      action: existingIdx >= 0 ? 'updated' : 'created',
      job_id: candidate.job_id,
      reason: candidate.reason,
      path: loaded.path,
      record: candidate,
    };
  });
}

// ---------------- CV Version Registration & Cross-File Transaction Linking (T11.3) ----------------

export function registerOwnerCvVersionForWorkspace(root, input, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  _testHooks = null,
} = {}) {
  if (!isObj(input)) throw new Error('registerOwnerCvVersionForWorkspace requires an input object.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`registerOwnerCvVersionForWorkspace: invalid nowIso "${nowIso}".`);
  if (input.owner_scope === 'third_party') {
    throw new Error('Refusing to register third-party CV into owner CV version registry (third-party isolation enforced).');
  }
  if (!isNonEmptyString(input.cv_version_id)) {
    throw new Error('registerOwnerCvVersionForWorkspace requires a non-empty cv_version_id.');
  }
  if (!isNonEmptyString(input.label)) {
    throw new Error('registerOwnerCvVersionForWorkspace requires a non-empty label.');
  }
  if (input.kind !== 'generic' && input.kind !== 'tailored') {
    throw new Error('registerOwnerCvVersionForWorkspace requires kind "generic" or "tailored".');
  }
  if (!isNonEmptyString(input.file)) {
    throw new Error('registerOwnerCvVersionForWorkspace requires a workspace file path (--file) to compute SHA-256.');
  }

  const resolvedRoot = path.resolve(root);
  const resolvedCvFile = assertWorkspacePathSafe(resolvedRoot, input.file, { home, label: 'CV file path' });
  if (!fs.existsSync(resolvedCvFile)) {
    throw new Error(`CV file not found: "${resolvedCvFile}"`);
  }
  const fStat = fs.lstatSync(resolvedCvFile);
  if (fStat.isSymbolicLink() || !fStat.isFile()) {
    throw new Error(`CV file must be a regular non-symlink file: "${resolvedCvFile}"`);
  }

  const localRefRel = path.relative(resolvedRoot, resolvedCvFile).replace(/\\/g, '/');
  if (isThirdPartyCvPath(localRefRel)) {
    throw new Error(`Refusing to register third-party CV path "${localRefRel}" into owner CV registry (third-party isolation enforced).`);
  }

  const contentSha256 = crypto.createHash('sha256').update(fs.readFileSync(resolvedCvFile)).digest('hex');

  let atsMetrics = null;
  if (
    input.ats_keyword_before_pct !== undefined ||
    input.ats_keyword_after_pct !== undefined ||
    input.hygiene_score !== undefined ||
    input.page_count !== undefined
  ) {
    atsMetrics = {
      keyword_match_before_pct: input.ats_keyword_before_pct ?? null,
      keyword_match_after_pct: input.ats_keyword_after_pct ?? null,
      hygiene_score: input.hygiene_score ?? null,
      page_count: input.page_count ?? null,
    };
  }

  let tailoringMetadata = null;
  if (isNonEmptyString(input.target_role)) {
    tailoringMetadata = {
      target_job_id: isUsableJobId(input.target_job_id) ? input.target_job_id.trim() : (isUsableJobId(input.link_job_id) ? input.link_job_id.trim() : null),
      target_role: input.target_role.trim(),
      emphasized_skills: Array.isArray(input.emphasized_skills) ? input.emphasized_skills : [],
      true_gaps_excluded: Array.isArray(input.true_gaps_excluded) ? input.true_gaps_excluded : [],
    };
  }

  const linkJobId = isUsableJobId(input.link_job_id) ? input.link_job_id.trim() : null;

  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });

    // Validate optional base_cv_version_id against self-cycle, missing ancestry, and third-party isolation
    const cvById = new Map();
    for (const v of cvLoaded.registry.versions) {
      if (isObj(v) && isNonEmptyString(v.cv_version_id)) {
        cvById.set(v.cv_version_id.trim(), v);
      }
    }
    let normalizedBaseCvId = null;
    if (input.base_cv_version_id !== undefined && input.base_cv_version_id !== null) {
      if (!isNonEmptyString(input.base_cv_version_id)) {
        throw new Error('registerOwnerCvVersionForWorkspace: base_cv_version_id must be a non-empty string or null.');
      }
      normalizedBaseCvId = input.base_cv_version_id.trim();
      if (normalizedBaseCvId === input.cv_version_id.trim()) {
        throw new Error(`invalid_base_cv_version: base_cv_version_id "${normalizedBaseCvId}" cannot reference itself.`);
      }
      const baseVer = cvById.get(normalizedBaseCvId);
      if (!baseVer) {
        throw new Error(`invalid_base_cv_version: base_cv_version_id "${normalizedBaseCvId}" is not registered in logs/cv-versions.json.`);
      }
      const baseOwnCheck = classifyCvRegistryEntryOwnership(baseVer, cvById);
      if (!baseOwnCheck.isOwner) {
        throw new Error(`third_party_blocked: Refusing third-party or unverified base_cv_version_id "${normalizedBaseCvId}" (${baseOwnCheck.reason}).`);
      }
    }

    // Single-file registration (no application link)
    const existingVer = cvLoaded.registry.versions.find(v => v.cv_version_id === input.cv_version_id.trim());
    if (!linkJobId) {
      const nextRegistry = registerCvVersion(cvLoaded.registry, {
        cv_version_id: input.cv_version_id.trim(),
        version_number: input.version_number,
        label: input.label.trim(),
        kind: input.kind,
        owner_scope: 'owner',
        base_cv_version_id: normalizedBaseCvId,
        content_sha256: contentSha256,
        persona_id: input.persona_id ?? null,
        language: input.language || 'en',
        local_ref_rel: localRefRel,
        tailoring_metadata: tailoringMetadata,
        ats_metrics: atsMetrics,
        created_at: existingVer?.created_at ?? nowIso,
        updated_at: nowIso,
      });
      const check = validateCvVersionsRegistry(nextRegistry);
      if (!check.valid) {
        throw new Error(`Invalid CV version registry: ${check.errors.join('; ')}`);
      }
      writeAtomic(cvLoaded.path, JSON.stringify(nextRegistry, null, 2) + '\n', { mode: 0o600, boundary: resolvedRoot, home });
      const registered = nextRegistry.versions.find(v => v.cv_version_id === input.cv_version_id.trim());
      return {
        registered: true,
        linked_application_id: null,
        content_sha256: contentSha256,
        local_ref_rel: localRefRel,
        cv_registry_path: cvLoaded.path,
        ledger_path: null,
        version: registered,
      };
    }

    // Two-file journaled transaction: logs/cv-versions.json + logs/applications-log.json
    const ledgerLoaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const records = [...ledgerLoaded.records];
    const linkKey = normalizeJobIdKey(linkJobId);
    const appIdx = records.findIndex(r => isUsableJobId(r.job_id) && normalizeJobIdKey(r.job_id) === linkKey);
    if (appIdx < 0) {
      throw new Error(`application_not_found: Cannot link CV version "${input.cv_version_id}" to missing job_id "${linkJobId}".`);
    }
    const existingApp = normalizeApplicationRecord(records[appIdx]);
    const existingAppOwn = classifyApplicationOwnership(existingApp, cvLoaded.exists ? cvLoaded.registry : null);
    if (!existingAppOwn.isOwner) {
      throw new Error(`third_party_blocked: Refusing to link owner CV "${input.cv_version_id}" to third-party or unverified application "${linkJobId}" (${existingAppOwn.reason}).`);
    }

    // 1. Prepare and validate BOTH documents in memory before writing anything to disk
    const nextRegistry = registerCvVersion(cvLoaded.registry, {
      cv_version_id: input.cv_version_id.trim(),
      version_number: input.version_number,
      label: input.label.trim(),
      kind: input.kind,
      owner_scope: 'owner',
      base_cv_version_id: normalizedBaseCvId,
      content_sha256: contentSha256,
      persona_id: input.persona_id ?? null,
      language: input.language || 'en',
      local_ref_rel: localRefRel,
      tailoring_metadata: tailoringMetadata,
      ats_metrics: atsMetrics,
      application_ids: [existingApp.application_id],
      created_at: existingVer?.created_at ?? nowIso,
      updated_at: nowIso,
    });
    const cvCheck = validateCvVersionsRegistry(nextRegistry);
    if (!cvCheck.valid) {
      throw new Error(`Invalid CV version registry before commit: ${cvCheck.errors.join('; ')}`);
    }

    const registeredEntry = nextRegistry.versions.find(v => v.cv_version_id === input.cv_version_id.trim());
    const nextApp = normalizeApplicationRecord({
      ...existingApp,
      cv_version_id: input.cv_version_id.trim(),
      cv_tailoring: {
        is_tailored: input.kind === 'tailored',
        base_cv_version_id: registeredEntry?.base_cv_version_id ?? null,
        ats_keyword_before_pct: input.ats_keyword_before_pct !== undefined
          ? input.ats_keyword_before_pct
          : (existingApp.cv_tailoring?.ats_keyword_before_pct ?? null),
        ats_keyword_after_pct: input.ats_keyword_after_pct !== undefined
          ? input.ats_keyword_after_pct
          : (existingApp.cv_tailoring?.ats_keyword_after_pct ?? null),
        tailored_folder_rel: input.kind === 'tailored'
          ? path.dirname(localRefRel).replace(/\\/g, '/')
          : (existingApp.cv_tailoring?.tailored_folder_rel ?? null),
        tailoring_notes_rel: existingApp.cv_tailoring?.tailoring_notes_rel ?? null,
      },
      updated_at: existingApp.applied_at && Date.parse(nowIso) < Date.parse(existingApp.applied_at)
        ? existingApp.applied_at
        : nowIso,
      provenance: {
        ...existingApp.provenance,
        last_updated_by: 'cli_cv_register_link',
      },
    });
    records[appIdx] = nextApp;
    const ledgerCheck = validateApplicationLedger(records);
    if (!ledgerCheck.valid) {
      throw new Error(`Invalid applications ledger before commit: ${ledgerCheck.errors.join('; ')}`);
    }

    // 2. Write crash-detectable pre-transaction journal (logs/.ledger-tx.json)
    const txPath = getLedgerTxPath(resolvedRoot);
    const txId = `tx_${crypto.randomBytes(8).toString('hex')}`;
    const txJournal = {
      tx_id: txId,
      operation: 'cv_register_link',
      started_at: nowIso,
      stage: 'prepared',
      files: ['logs/cv-versions.json', 'logs/applications-log.json'],
      snapshots: [
        { rel_path: 'logs/cv-versions.json', existed: cvLoaded.exists, raw_content: cvLoaded.raw },
        { rel_path: 'logs/applications-log.json', existed: ledgerLoaded.exists, raw_content: ledgerLoaded.raw },
      ],
    };
    writeAtomic(txPath, JSON.stringify(txJournal, null, 2) + '\n', { mode: 0o600, boundary: resolvedRoot, home });

    const cvJson = JSON.stringify(nextRegistry, null, 2) + '\n';
    const ledgerJson = JSON.stringify(records, null, 2) + '\n';

    // 3. Persist file 1 (logs/cv-versions.json), then file 2 (logs/applications-log.json)
    // On failure during file 2, execute immediate compensating rollback of file 1.
    try {
      if (_testHooks?.beforeFirstWrite) _testHooks.beforeFirstWrite({ txId, txPath });
      writeAtomic(cvLoaded.path, cvJson, { mode: 0o600, boundary: resolvedRoot, home });
      if (_testHooks?.afterFirstWrite) _testHooks.afterFirstWrite({ txId, txPath });
    } catch (firstErr) {
      // First write failed before mutating file 2; clean up prepared journal if file 1 wasn't mutated
      try {
        if (cvLoaded.exists) {
          writeAtomic(cvLoaded.path, cvLoaded.raw, { mode: 0o600, boundary: resolvedRoot, home });
        } else if (fs.existsSync(cvLoaded.path)) {
          fs.unlinkSync(cvLoaded.path);
        }
        if (fs.existsSync(txPath)) fs.unlinkSync(txPath);
      } catch { /* leave tx journal for explicit recovery */ }
      throw new Error(`cv_register_link_aborted_step1: ${firstErr.message}`);
    }

    try {
      if (_testHooks?.beforeSecondWrite) _testHooks.beforeSecondWrite({ txId, txPath });
      writeAtomic(ledgerLoaded.path, ledgerJson, { mode: 0o600, boundary: resolvedRoot, home });
      if (_testHooks?.afterSecondWrite) _testHooks.afterSecondWrite({ txId, txPath });
    } catch (secondErr) {
      // Compensating rollback of file 1 (logs/cv-versions.json)
      let rollbackOk = false;
      try {
        if (_testHooks?.onRollback) _testHooks.onRollback({ txId, txPath });
        if (cvLoaded.exists) {
          writeAtomic(cvLoaded.path, cvLoaded.raw, { mode: 0o600, boundary: resolvedRoot, home });
        } else if (fs.existsSync(cvLoaded.path)) {
          refuseSymlink(cvLoaded.path, resolvedRoot, home);
          fs.unlinkSync(cvLoaded.path);
        }
        rollbackOk = true;
      } catch {
        rollbackOk = false;
      }

      if (rollbackOk) {
        try { if (fs.existsSync(txPath)) fs.unlinkSync(txPath); } catch { /* ignore */ }
        throw new Error(`cv_register_link_rolled_back: Second write failed and logs/cv-versions.json was rolled back cleanly: ${secondErr.message}`);
      } else {
        try {
          writeAtomic(txPath, JSON.stringify({ ...txJournal, stage: 'rollback_failed' }, null, 2) + '\n', {
            mode: 0o600,
            boundary: resolvedRoot,
            home,
          });
        } catch { /* preserve existing txPath */ }
        throw new Error(`cv_register_link_rollback_failed: Second write failed (${secondErr.message}) AND automatic rollback failed; transaction journal preserved at "${txPath}" for explicit recovery.`);
      }
    }

    // 4. Both writes succeeded — remove transaction journal
    if (fs.existsSync(txPath)) fs.unlinkSync(txPath);

    const registered = nextRegistry.versions.find(v => v.cv_version_id === input.cv_version_id.trim());
    return {
      registered: true,
      tx_id: txId,
      linked_application_id: existingApp.application_id,
      linked_job_id: existingApp.job_id,
      content_sha256: contentSha256,
      local_ref_rel: localRefRel,
      cv_registry_path: cvLoaded.path,
      ledger_path: ledgerLoaded.path,
      version: registered,
      application: nextApp,
    };
  });
}

// ---------------- Aligned Status Metrics Helper (T11.4) ----------------

export function computeWorkspaceStatusMetrics(root, {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
} = {}) {
  const resolvedRoot = path.resolve(root);
  const loaded = readValidatedApplicationsLedger(resolvedRoot, { home });
  const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
  const cvRegistry = cvLoaded.exists ? cvLoaded.registry : null;
  const records = loaded.records;
  const gate = evaluatePreSubmitGate(resolvedRoot, {}, { home, sourceRoot, nowIso, recordsOverride: records, cvRegistryOverride: cvRegistry });
  const analytics = computeCareerAnalytics(records, cvRegistry, { nowIso, period: 'all' });

  const f = analytics.funnel;
  // Find best platform respecting MIN_N = 5 (never misleadingly claiming 100% on n < 5)
  const platforms = analytics.source_performance.by_platform;
  let topPlatform = 'n/a (no submitted applications yet)';
  if (platforms.length > 0) {
    const sufficient = platforms.filter(p => p.callback_rate.sample_sufficient);
    if (sufficient.length > 0) {
      sufficient.sort((a, b) =>
        (b.callback_rate.rate_pct - a.callback_rate.rate_pct) ||
        (b.submitted - a.submitted) ||
        a.platform.localeCompare(b.platform),
      );
      const top = sufficient[0];
      topPlatform = `${top.platform} (${top.callbacks}/${top.submitted} callbacks · ${top.callback_rate.rate_pct}%)`;
    } else {
      const mostActive = platforms[0];
      topPlatform = `n/a (insufficient sample: ${mostActive.platform} has ${mostActive.submitted} submitted < MIN_N=${MIN_SAMPLE_SIZE})`;
    }
  }

  return {
    daily_cap: {
      today: gate.checks.daily_cap.today_counted,
      today_applied: gate.checks.daily_cap.today_applied,
      submission_uncertain_today: gate.checks.daily_cap.today_submission_uncertain,
      effective_cap: gate.checks.daily_cap.effective_cap,
      max_per_day: gate.checks.daily_cap.max_per_day,
      warmup_active: gate.checks.daily_cap.warmup_active,
      dry_run: gate.checks.daily_cap.dry_run,
    },
    pipeline: {
      applied: f.submitted_count,
      interviewing: f.ever_interviewed_count,
      assessment: f.ever_assessed_count,
      offers: f.offer_count,
      rejected: f.rejected_count,
      withdrawn: f.withdrawn_count,
      silent_14d: f.silent_14d_count,
      // Backward-compatible key: reflects confirmed rejected + withdrawn ONLY (never >= 14d silence)
      rejected_or_ghosted: f.rejected_count + f.withdrawn_count,
    },
    sample_sufficiency: analytics.sample_sufficiency,
    third_party_excluded: analytics.isolation.third_party_applications_excluded,
    top_platform: topPlatform,
  };
}
