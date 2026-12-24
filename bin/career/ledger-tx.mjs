// Auto-modularized from bin/career-intelligence.mjs (zero-dependency, strictly acyclic).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { isObj, isWithinDir, refuseSymlink, writeAtomic } from '../fs-safety.mjs';
import { isNonEmptyString, isUsableJobId, isValidIsoDateTime, validateApplicationLedger, validateCvVersionsRegistry, validateSafeWorkspaceRelativePath } from './ledger-core.mjs';

export const LEDGER_LOCK_FILENAME = '.ledger.lock';
export const LEDGER_TX_FILENAME = '.ledger-tx.json';
export const DEFAULT_LEDGER_STALE_LOCK_AGE_MS = 15 * 60 * 1000; // 15 minutes
export const DEDUP_WINDOW_DAYS = 60;
export const MAX_SKIP_REASON_LEN = 160;
export const MAX_RECEIPT_LEN = 160;

export const NON_SUBMITTED_RECORD_STATUSES = Object.freeze([
  'discovered',
  'prepared',
  'dry_run',
  'skipped',
  'needs_review',
  'failed',
  'aborted',
]);
export const NON_SUBMITTED_RECORD_STATUS_SET = new Set(NON_SUBMITTED_RECORD_STATUSES);

export const ALLOWED_STAGE_TRANSITIONS = Object.freeze({
  applied: Object.freeze(['interview', 'assessment', 'offer', 'rejected', 'withdrawn']),
  interview: Object.freeze(['interview', 'assessment', 'offer', 'rejected', 'withdrawn']),
  assessment: Object.freeze(['interview', 'assessment', 'offer', 'rejected', 'withdrawn']),
  offer: Object.freeze(['offer', 'rejected', 'withdrawn']),
  rejected: Object.freeze([]),
  withdrawn: Object.freeze([]),
});

export const SKIP_REASONS = Object.freeze([
  'ghost_or_expired',
  'mismatch',
  'dealbreaker',
  'blacklisted_employer',
  'duplicate_cross_channel',
  'below_min_match_score',
]);
export const SKIP_REASON_SET = new Set(SKIP_REASONS);

export const CAREER_WRITE_SUBCOMMANDS = Object.freeze([
  'record',
  'reserve',
  'confirm-submit',
  'transition',
  'skip',
  'cv-register',
  'lock-status',
  'release-stale-lock',
  'recover-tx',
  'run-start',
  'run-triage',
  'run-enqueue',
  'prepare',
  'run-checkpoint',
  'run-resume',
  'run-finish',
  'next',
]);



function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

export function assertWorkspacePathSafe(root, targetPath, { home = os.homedir(), label = 'path' } = {}) {
  if (!isNonEmptyString(root)) {
    throw new Error('Workspace root path must be a non-empty string.');
  }
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath);
  if (!isWithinDir(resolvedTarget, resolvedRoot)) {
    throw new Error(`Refusing ${label} outside workspace boundary: "${targetPath}"`);
  }
  refuseSymlink(resolvedTarget, resolvedRoot, home);
  return resolvedTarget;
}

export function assertOptionalSafeRelativeWorkspacePath(root, rawRelPath, {
  home = os.homedir(),
  allowThirdParty = false,
  label = 'relative path',
} = {}) {
  if (rawRelPath === undefined || rawRelPath === null) return rawRelPath;
  const check = validateSafeWorkspaceRelativePath(rawRelPath, { allowThirdParty, label });
  if (!check.valid) {
    throw new Error(check.error);
  }
  assertWorkspacePathSafe(root, check.normalized, { home, label });
  return check.normalized;
}

export function resolveSafeQueueRelativePath(root, candidateRel, fallbackRel, {
  home = os.homedir(),
  allowThirdParty = false,
} = {}) {
  if (isNonEmptyString(candidateRel)) {
    const check = validateSafeWorkspaceRelativePath(candidateRel, { allowThirdParty });
    if (check.valid) {
      try {
        assertWorkspacePathSafe(root, check.normalized, { home });
        return check.normalized;
      } catch {
        // Fall back to canonical safe path if symlink or boundary violation is detected
      }
    }
  }
  return fallbackRel;
}

function getLedgerLockPath(root) {
  if (!isNonEmptyString(root)) {
    throw new Error('Workspace root path must be a non-empty string.');
  }
  return path.join(path.resolve(root), 'logs', LEDGER_LOCK_FILENAME);
}

export function getLedgerTxPath(root) {
  if (!isNonEmptyString(root)) {
    throw new Error('Workspace root path must be a non-empty string.');
  }
  return path.join(path.resolve(root), 'logs', LEDGER_TX_FILENAME);
}

function acquireLedgerLock(root, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  if (!isValidIsoDateTime(nowIso)) {
    throw new Error(`acquireLedgerLock: invalid nowIso timestamp "${nowIso}".`);
  }
  const resolvedRoot = path.resolve(root);
  const logsDir = path.join(resolvedRoot, 'logs');
  const lockPath = getLedgerLockPath(resolvedRoot);
  refuseSymlink(logsDir, resolvedRoot, home);
  refuseSymlink(lockPath, resolvedRoot, home);
  fs.mkdirSync(logsDir, { recursive: true });
  refuseSymlink(lockPath, resolvedRoot, home);

  const nonce = crypto.randomBytes(16).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    acquired_at: nowIso,
    nonce,
  }, null, 2) + '\n';

  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      throw new Error(`ledger_locked: "${lockPath}" is already held; refusing concurrent write without stealing lock.`);
    }
    throw err;
  }

  try {
    fs.writeFileSync(fd, payload, 'utf8');
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    throw err;
  }
  fs.closeSync(fd);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(lockPath, 0o600); } catch { /* ignore */ }
  }
  return { lockPath, nonce };
}

function releaseOwnLedgerLock(lockHandle, { root, home = os.homedir() } = {}) {
  if (!lockHandle) return;
  const resolvedRoot = path.resolve(root);
  refuseSymlink(lockHandle.lockPath, resolvedRoot, home);
  if (!fs.existsSync(lockHandle.lockPath)) return;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(lockHandle.lockPath, 'utf8'));
  } catch {
    return; // Never unlink a lock we cannot prove is ours
  }
  if (isObj(parsed) && parsed.nonce === lockHandle.nonce) {
    fs.unlinkSync(lockHandle.lockPath);
  }
}

export function withLedgerLock(root, { home = os.homedir(), nowIso = new Date().toISOString() } = {}, fn) {
  const handle = acquireLedgerLock(root, { home, nowIso });
  try {
    return fn(handle);
  } finally {
    releaseOwnLedgerLock(handle, { root, home });
  }
}

export function inspectLedgerLock(root, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  staleLockAgeMs = DEFAULT_LEDGER_STALE_LOCK_AGE_MS,
} = {}) {
  if (!isValidIsoDateTime(nowIso)) {
    throw new Error(`inspectLedgerLock: invalid nowIso timestamp "${nowIso}".`);
  }
  if (!Number.isSafeInteger(staleLockAgeMs) || staleLockAgeMs <= 0) {
    throw new Error('inspectLedgerLock: staleLockAgeMs must be a positive safe integer.');
  }
  const resolvedRoot = path.resolve(root);
  const lockPath = getLedgerLockPath(resolvedRoot);
  refuseSymlink(lockPath, resolvedRoot, home);
  if (!fs.existsSync(lockPath)) {
    return {
      locked: false,
      path: lockPath,
      corrupt: false,
      stale: false,
      owner_alive: null,
      age_ms: null,
      lock: null,
      error: null,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (err) {
    return {
      locked: true,
      path: lockPath,
      corrupt: true,
      stale: false,
      owner_alive: null,
      age_ms: null,
      lock: null,
      error: `Corrupt ledger lockfile JSON: ${err.message}`,
    };
  }

  const validShape = isObj(parsed) &&
    Number.isSafeInteger(parsed.pid) && parsed.pid > 0 &&
    isValidIsoDateTime(parsed.acquired_at) &&
    isNonEmptyString(parsed.nonce);
  if (!validShape) {
    return {
      locked: true,
      path: lockPath,
      corrupt: true,
      stale: false,
      owner_alive: null,
      age_ms: null,
      lock: null,
      error: 'Ledger lockfile metadata is malformed (missing valid pid, acquired_at, or nonce).',
    };
  }

  const ageMs = Date.parse(nowIso) - Date.parse(parsed.acquired_at);
  const ownerAlive = isPidAlive(parsed.pid);
  return {
    locked: true,
    path: lockPath,
    corrupt: false,
    stale: ageMs >= staleLockAgeMs,
    owner_alive: ownerAlive,
    age_ms: ageMs,
    lock: {
      pid: parsed.pid,
      acquired_at: parsed.acquired_at,
      nonce: parsed.nonce,
    },
    error: null,
  };
}

export function releaseStaleLedgerLock(root, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  staleLockAgeMs = DEFAULT_LEDGER_STALE_LOCK_AGE_MS,
  expectedNonce,
  confirmedExplicitRecovery = false,
} = {}) {
  if (confirmedExplicitRecovery !== true) {
    throw new Error('releaseStaleLedgerLock requires explicit confirmedExplicitRecovery === true.');
  }
  if (!isNonEmptyString(expectedNonce)) {
    throw new Error('releaseStaleLedgerLock requires a non-empty expectedNonce to prevent TOCTOU races.');
  }
  const resolvedRoot = path.resolve(root);
  const info = inspectLedgerLock(resolvedRoot, { home, nowIso, staleLockAgeMs });
  if (!info.locked) {
    throw new Error('No ledger lockfile exists to release.');
  }
  if (info.corrupt || !info.lock) {
    throw new Error(`Refusing automatic removal of corrupt ledger lockfile: ${info.error}`);
  }
  if (info.lock.nonce !== expectedNonce) {
    throw new Error('Ledger lockfile nonce mismatch; refusing stale-lock release because lock ownership changed.');
  }
  if (!info.stale) {
    throw new Error(`Refusing stale-lock release: lock age (${info.age_ms}ms) is below staleLockAgeMs (${staleLockAgeMs}ms).`);
  }
  if (info.lock.pid === process.pid || info.owner_alive !== false) {
    throw new Error(`Refusing stale-lock release: owning PID ${info.lock.pid} is still active or cannot be proven dead.`);
  }

  refuseSymlink(info.path, resolvedRoot, home);
  const reread = JSON.parse(fs.readFileSync(info.path, 'utf8'));
  if (!isObj(reread) || reread.nonce !== expectedNonce) {
    throw new Error('Ledger lockfile changed during stale-lock release; aborting safely.');
  }
  fs.unlinkSync(info.path);
  return {
    released: true,
    path: info.path,
    released_pid: info.lock.pid,
    released_nonce: expectedNonce,
  };
}

// Read-only inspection of incomplete cross-file transaction journal (logs/.ledger-tx.json)
export function inspectLedgerTransaction(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const txPath = getLedgerTxPath(resolvedRoot);
  refuseSymlink(txPath, resolvedRoot, home);
  if (!fs.existsSync(txPath)) {
    return { pending: false, path: txPath, corrupt: false, transaction: null, error: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(txPath, 'utf8'));
    if (!isObj(parsed) || !isNonEmptyString(parsed.tx_id) || !isNonEmptyString(parsed.operation)) {
      return {
        pending: true,
        path: txPath,
        corrupt: true,
        transaction: null,
        error: 'Incomplete transaction journal is malformed.',
      };
    }
    return {
      pending: true,
      path: txPath,
      corrupt: false,
      transaction: {
        tx_id: parsed.tx_id,
        operation: parsed.operation,
        started_at: parsed.started_at ?? null,
        stage: parsed.stage ?? 'unknown',
        files: parsed.files ?? [],
      },
      error: null,
    };
  } catch (err) {
    return {
      pending: true,
      path: txPath,
      corrupt: true,
      transaction: null,
      error: `Corrupt transaction journal JSON: ${err.message}`,
    };
  }
}

export function assertNoIncompleteLedgerTransaction(root, { home = os.homedir() } = {}) {
  const tx = inspectLedgerTransaction(root, { home });
  if (tx.pending) {
    const detail = tx.corrupt
      ? tx.error
      : `tx_id=${tx.transaction.tx_id}, operation=${tx.transaction.operation}, stage=${tx.transaction.stage}`;
    throw new Error(
      `incomplete_ledger_transaction: Found unfinished cross-file transaction journal at "${tx.path}" (${detail}). Run \`veycraft career recover-tx --confirm-rollback\` to restore consistent pre-transaction state before writing.`,
    );
  }
}

export function recoverIncompleteLedgerTransaction(root, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  confirmRollback = false,
} = {}) {
  if (confirmRollback !== true) {
    throw new Error('recoverIncompleteLedgerTransaction requires explicit confirmRollback === true.');
  }
  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    const txPath = getLedgerTxPath(resolvedRoot);
    refuseSymlink(txPath, resolvedRoot, home);
    if (!fs.existsSync(txPath)) {
      throw new Error('No incomplete ledger transaction journal found to recover.');
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(txPath, 'utf8'));
    } catch (err) {
      throw new Error(`Refusing rollback of corrupt transaction journal "${txPath}": ${err.message}`);
    }
    if (!isObj(parsed) || !isNonEmptyString(parsed.tx_id) || !Array.isArray(parsed.snapshots)) {
      throw new Error(`Refusing rollback of malformed transaction journal "${txPath}".`);
    }

    const restored = [];
    for (const snap of parsed.snapshots) {
      if (!isObj(snap) || !isNonEmptyString(snap.rel_path)) {
        throw new Error('Malformed snapshot entry inside transaction journal.');
      }
      const target = assertWorkspacePathSafe(resolvedRoot, snap.rel_path, { home, label: 'transaction snapshot path' });
      if (snap.existed) {
        if (typeof snap.raw_content !== 'string') {
          throw new Error(`Transaction snapshot for "${snap.rel_path}" is missing raw_content.`);
        }
        writeAtomic(target, snap.raw_content, { mode: 0o600, boundary: resolvedRoot, home });
        restored.push({ rel_path: snap.rel_path, action: 'restored' });
      } else if (fs.existsSync(target)) {
        refuseSymlink(target, resolvedRoot, home);
        fs.unlinkSync(target);
        restored.push({ rel_path: snap.rel_path, action: 'removed_new_file' });
      } else {
        restored.push({ rel_path: snap.rel_path, action: 'already_absent' });
      }
    }

    fs.unlinkSync(txPath);
    return {
      recovered: true,
      tx_id: parsed.tx_id,
      operation: parsed.operation ?? 'unknown',
      restored,
    };
  });
}

// Fail-closed validated readers for protected operational JSON files
export function readValidatedApplicationsLedger(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const ledgerPath = assertWorkspacePathSafe(resolvedRoot, path.join('logs', 'applications-log.json'), {
    home,
    label: 'applications ledger',
  });
  if (!fs.existsSync(ledgerPath)) {
    return { path: ledgerPath, exists: false, raw: null, records: [] };
  }
  const raw = fs.readFileSync(ledgerPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt JSON in "${ledgerPath}"; refusing to overwrite: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Unsupported JSON root in "${ledgerPath}"; expected an array of applications.`);
  }
  const check = validateApplicationLedger(parsed);
  if (!check.valid) {
    throw new Error(`Existing "${ledgerPath}" failed validation; refusing mutation: ${check.errors.join('; ')}`);
  }
  return { path: ledgerPath, exists: true, raw, records: parsed };
}

export function readValidatedSkippedJobs(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const skippedPath = assertWorkspacePathSafe(resolvedRoot, path.join('logs', 'skipped-jobs.json'), {
    home,
    label: 'skipped jobs ledger',
  });
  if (!fs.existsSync(skippedPath)) {
    return { path: skippedPath, exists: false, raw: null, records: [] };
  }
  const raw = fs.readFileSync(skippedPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt JSON in "${skippedPath}"; refusing to overwrite: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Unsupported JSON root in "${skippedPath}"; expected a JSON array.`);
  }
  parsed.forEach((item, idx) => {
    if (!isObj(item) || !isUsableJobId(item.job_id)) {
      throw new Error(`Invalid existing skipped-jobs entry at index ${idx}: expected object with non-empty job_id.`);
    }
  });
  return { path: skippedPath, exists: true, raw, records: parsed };
}

export function readValidatedCvRegistry(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const cvPath = assertWorkspacePathSafe(resolvedRoot, path.join('logs', 'cv-versions.json'), {
    home,
    label: 'CV versions registry',
  });
  if (!fs.existsSync(cvPath)) {
    return {
      path: cvPath,
      exists: false,
      raw: null,
      registry: { schema_version: '1.0', updated_at: null, versions: [] },
    };
  }
  const raw = fs.readFileSync(cvPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt JSON in "${cvPath}"; refusing to overwrite: ${err.message}`);
  }
  const check = validateCvVersionsRegistry(parsed);
  if (!check.valid) {
    throw new Error(`Existing "${cvPath}" failed validation; refusing mutation: ${check.errors.join('; ')}`);
  }
  return { path: cvPath, exists: true, raw, registry: parsed };
}

export function persistValidatedLedger(root, records, { home = os.homedir(), ledgerPath } = {}) {
  const resolvedRoot = path.resolve(root);
  const target = ledgerPath || assertWorkspacePathSafe(resolvedRoot, path.join('logs', 'applications-log.json'), {
    home,
    label: 'applications ledger',
  });
  const check = validateApplicationLedger(records);
  if (!check.valid) {
    throw new Error(`Refusing to persist invalid applications ledger: ${check.errors.join('; ')}`);
  }
  const content = JSON.stringify(records, null, 2) + '\n';
  writeAtomic(target, content, { mode: 0o600, boundary: resolvedRoot, home });
  return { path: target, count: records.length };
}
