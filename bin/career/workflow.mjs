// Auto-modularized from bin/career-intelligence.mjs (zero-dependency, strictly acyclic).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { isObj, refuseSymlink, writeAtomic, stripHtmlBlocks, stripMarkupTags } from '../fs-safety.mjs';
import { extractPdfText } from '../resume-data.mjs';
import { APPLY_TYPES, EMPLOYMENT_TYPES, RUN_ID_RE, RUN_PHASES, RUN_PHASE_SET, SOURCE_CHANNELS, SUBMITTED_STATUS_SET, WORKFLOW_MODES, WORKFLOW_MODE_SET, WORK_MODES, classifyApplicationOwnership, classifyCvRegistryEntryOwnership, computeApplicationId, computeCanonicalFingerprint, isNonEmptyString, isOwnerApplicationRecord, isThirdPartyCvPath, isUsableJobId, isValidIsoDateTime, normalizeApplicationRecord, normalizeJobIdKey, normalizeStatus, registerCvVersion, slugifySegment, validateApplicationLedger, validateDailyRun, validateSafeWorkspaceRelativePath, validateSessionCheckpoint } from './ledger-core.mjs';
import { DAY_MS } from './analytics.mjs';
import { MAX_SKIP_REASON_LEN, assertNoIncompleteLedgerTransaction, assertWorkspacePathSafe, getLedgerTxPath, inspectLedgerLock, inspectLedgerTransaction, persistValidatedLedger, readValidatedApplicationsLedger, readValidatedCvRegistry, readValidatedSkippedJobs, resolveSafeQueueRelativePath, withLedgerLock } from './ledger-tx.mjs';
import { appendNotesPart, assertChronologicalTimestamp, assertValidOptionalHttpUrl, evaluatePreSubmitGate, makeStageEventId, parseYamlStringArray, readCircuitBreaker, readPreferencesBlacklists } from './lifecycle-and-gate.mjs';

// ---------------- Stage 6 (T12.1): Run Ledger & Session Checkpoint State Machine ----------------

function commitTwoFileLedgerTransaction(root, {
  operation,
  nowIso,
  home = os.homedir(),
  file1Rel,
  file1Path,
  file1Exists,
  file1OldRaw,
  file1NewContent,
  file2Rel,
  file2Path,
  file2Exists,
  file2OldRaw,
  file2NewContent,
  _testHooks = null,
}) {
  const resolvedRoot = path.resolve(root);
  const txPath = getLedgerTxPath(resolvedRoot);
  const txId = `tx_${crypto.randomBytes(8).toString('hex')}`;
  const txJournal = {
    tx_id: txId,
    operation,
    started_at: nowIso,
    stage: 'prepared',
    files: [file1Rel, file2Rel],
    snapshots: [
      { rel_path: file1Rel, existed: Boolean(file1Exists), raw_content: file1Exists ? file1OldRaw : null },
      { rel_path: file2Rel, existed: Boolean(file2Exists), raw_content: file2Exists ? file2OldRaw : null },
    ],
  };
  writeAtomic(txPath, JSON.stringify(txJournal, null, 2) + '\n', { mode: 0o600, boundary: resolvedRoot, home });

  try {
    if (_testHooks?.beforeFirstWrite) _testHooks.beforeFirstWrite({ txId, txPath });
    writeAtomic(file1Path, file1NewContent, { mode: 0o600, boundary: resolvedRoot, home });
    if (_testHooks?.afterFirstWrite) _testHooks.afterFirstWrite({ txId, txPath });
  } catch (firstErr) {
    try {
      if (file1Exists && typeof file1OldRaw === 'string') {
        writeAtomic(file1Path, file1OldRaw, { mode: 0o600, boundary: resolvedRoot, home });
      } else if (!file1Exists && fs.existsSync(file1Path)) {
        refuseSymlink(file1Path, resolvedRoot, home);
        fs.unlinkSync(file1Path);
      }
      if (fs.existsSync(txPath)) fs.unlinkSync(txPath);
    } catch { /* preserve txPath for explicit recovery */ }
    throw new Error(`${operation}_aborted_step1: ${firstErr.message}`);
  }

  try {
    if (_testHooks?.beforeSecondWrite) _testHooks.beforeSecondWrite({ txId, txPath });
    writeAtomic(file2Path, file2NewContent, { mode: 0o600, boundary: resolvedRoot, home });
    if (_testHooks?.afterSecondWrite) _testHooks.afterSecondWrite({ txId, txPath });
  } catch (secondErr) {
    let rollbackOk = false;
    try {
      if (_testHooks?.onRollback) _testHooks.onRollback({ txId, txPath });
      if (file1Exists && typeof file1OldRaw === 'string') {
        writeAtomic(file1Path, file1OldRaw, { mode: 0o600, boundary: resolvedRoot, home });
      } else if (!file1Exists && fs.existsSync(file1Path)) {
        refuseSymlink(file1Path, resolvedRoot, home);
        fs.unlinkSync(file1Path);
      }
      rollbackOk = true;
    } catch {
      rollbackOk = false;
    }

    if (rollbackOk) {
      try { if (fs.existsSync(txPath)) fs.unlinkSync(txPath); } catch { /* ignore */ }
      throw new Error(`${operation}_rolled_back: Second write failed and "${file1Rel}" was rolled back cleanly: ${secondErr.message}`);
    }
    try {
      writeAtomic(txPath, JSON.stringify({ ...txJournal, stage: 'rollback_failed' }, null, 2) + '\n', {
        mode: 0o600,
        boundary: resolvedRoot,
        home,
      });
    } catch { /* preserve existing txPath */ }
    throw new Error(`${operation}_rollback_failed: Second write failed (${secondErr.message}) AND automatic rollback failed; transaction journal preserved at "${txPath}" for explicit recovery.`);
  }

  if (fs.existsSync(txPath)) fs.unlinkSync(txPath);
  return { tx_id: txId, file1_path: file1Path, file2_path: file2Path };
}

export function readValidatedDailyRunFile(root, runId, { home = os.homedir() } = {}) {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    throw new Error(`Invalid run_id "${runId}"; expected YYYY-MM-DD.`);
  }
  const resolvedRoot = path.resolve(root);
  const relPath = `logs/runs/${runId}.json`;
  const runPath = assertWorkspacePathSafe(resolvedRoot, path.join('logs', 'runs', `${runId}.json`), {
    home,
    label: 'daily run log',
  });
  if (!fs.existsSync(runPath)) {
    return { path: runPath, rel_path: relPath, exists: false, raw: null, doc: null };
  }
  const raw = fs.readFileSync(runPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt JSON in "${runPath}"; refusing mutation: ${err.message}`);
  }
  const check = validateDailyRun(parsed);
  if (!check.valid) {
    throw new Error(`Existing "${runPath}" failed daily-run validation: ${check.errors.join('; ')}`);
  }
  return { path: runPath, rel_path: relPath, exists: true, raw, doc: parsed };
}

export function readValidatedSessionCheckpointFile(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const relPath = 'logs/runs/current-session-checkpoint.json';
  const cpPath = assertWorkspacePathSafe(resolvedRoot, path.join('logs', 'runs', 'current-session-checkpoint.json'), {
    home,
    label: 'session checkpoint',
  });
  if (!fs.existsSync(cpPath)) {
    return { path: cpPath, rel_path: relPath, exists: false, raw: null, doc: null };
  }
  const raw = fs.readFileSync(cpPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt JSON in "${cpPath}"; refusing mutation: ${err.message}`);
  }
  const check = validateSessionCheckpoint(parsed);
  if (!check.valid) {
    throw new Error(`Existing "${cpPath}" failed session-checkpoint validation: ${check.errors.join('; ')}`);
  }
  return { path: cpPath, rel_path: relPath, exists: true, raw, doc: parsed };
}

export function deriveRunCountsFromLedger(root, runId, {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
  recordsOverride = null,
  skippedOverride = null,
} = {}) {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    throw new Error(`deriveRunCountsFromLedger: invalid run_id "${runId}"; expected YYYY-MM-DD.`);
  }
  if (!isValidIsoDateTime(nowIso)) {
    throw new Error(`deriveRunCountsFromLedger: invalid nowIso "${nowIso}".`);
  }
  const resolvedRoot = path.resolve(root);
  const records = recordsOverride !== null
    ? recordsOverride
    : readValidatedApplicationsLedger(resolvedRoot, { home }).records;
  const skippedRecords = skippedOverride !== null
    ? skippedOverride
    : readValidatedSkippedJobs(resolvedRoot, { home }).records;
  const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
  const cvRegistry = cvLoaded.exists ? cvLoaded.registry : null;

  let applied = 0;
  let prepared = 0;
  let dryRunCount = 0;
  let needsReview = 0;
  let skipped = 0;
  let failed = 0;
  let discovered = 0;

  const seenRunJobKeys = new Set();
  const allLedgerJobMap = new Map();
  const handledJobKeys = new Set();
  const uncertainJobKeys = new Set();
  const uncertainForRunKeys = new Set();
  const platformsSeen = new Set();
  const perPlatformApplied = {};

  for (const raw of records) {
    if (!isObj(raw) || !isUsableJobId(raw.job_id)) continue;
    if (!isOwnerApplicationRecord(raw, cvRegistry)) continue;
    const st = normalizeStatus(raw.status);
    if (!st.valid) continue;
    const key = normalizeJobIdKey(raw.job_id);
    const norm = normalizeApplicationRecord(raw);
    allLedgerJobMap.set(key, norm);

    const isSubmitted = SUBMITTED_STATUS_SET.has(st.canonical) && norm.submission_uncertain !== true;
    const isUncertain = norm.submission_uncertain === true;
    if (isUncertain) uncertainJobKeys.add(key);

    if (
      isSubmitted ||
      isUncertain ||
      st.canonical === 'skipped' ||
      st.canonical === 'dry_run' ||
      st.canonical === 'failed' ||
      st.canonical === 'aborted'
    ) {
      handledJobKeys.add(key);
    }

    const recRunId = isNonEmptyString(norm.run_id)
      ? norm.run_id.trim()
      : String(norm.applied_at || norm.discovered_at || norm.updated_at || '').slice(0, 10);

    if (recRunId === runId) {
      seenRunJobKeys.add(key);
      if (isNonEmptyString(norm.platform)) platformsSeen.add(norm.platform.trim().toLowerCase());
      if (isUncertain) {
        needsReview++;
        uncertainForRunKeys.add(key);
      } else if (isSubmitted) {
        applied++;
        const plat = String(norm.platform || 'other').trim().toLowerCase();
        perPlatformApplied[plat] = (perPlatformApplied[plat] || 0) + 1;
      } else if (st.canonical === 'prepared') {
        prepared++;
      } else if (st.canonical === 'dry_run') {
        dryRunCount++;
      } else if (st.canonical === 'needs_review') {
        needsReview++;
      } else if (st.canonical === 'skipped') {
        skipped++;
      } else if (st.canonical === 'failed' || st.canonical === 'aborted') {
        failed++;
      } else if (st.canonical === 'discovered') {
        discovered++;
      }
    }
  }

  for (const s of skippedRecords) {
    if (!isObj(s) || !isUsableJobId(s.job_id)) continue;
    const key = normalizeJobIdKey(s.job_id);
    handledJobKeys.add(key);
    const sRunId = isNonEmptyString(s.run_id)
      ? s.run_id.trim()
      : String(s.skipped_at || '').slice(0, 10);
    if (sRunId === runId && !seenRunJobKeys.has(key)) {
      seenRunJobKeys.add(key);
      skipped++;
      if (isNonEmptyString(s.platform)) platformsSeen.add(s.platform.trim().toLowerCase());
    }
  }

  const scanned = applied + prepared + dryRunCount + needsReview + skipped + failed + discovered;
  const gateNowIso = nowIso.slice(0, 10) === runId ? nowIso : `${runId}T12:00:00Z`;
  const gate = evaluatePreSubmitGate(resolvedRoot, {}, {
    home,
    sourceRoot,
    nowIso: gateNowIso,
    recordsOverride: records,
  });

  const counts = {
    scanned,
    prepared,
    applied,
    dry_run: dryRunCount,
    needs_review: needsReview,
    skipped,
    failed,
  };

  const caps = {
    effective_daily_cap: gate.checks.daily_cap.effective_cap,
    applied_today: gate.checks.daily_cap.today_applied,
    reserved_unresolved: gate.checks.daily_cap.today_submission_uncertain,
    per_platform_applied: perPlatformApplied,
  };

  return {
    run_id: runId,
    dry_run: gate.dry_run,
    counts,
    caps,
    all_ledger_jobs: allLedgerJobMap,
    handled_job_keys: handledJobKeys,
    uncertain_job_keys: uncertainJobKeys,
    uncertain_for_run_keys: uncertainForRunKeys,
    platforms_seen: [...platformsSeen].sort(),
  };
}

function reconcileCheckpointQueueWithLedger(rawQueue, rawProcessed, derived, { requireTrackedInLedger = false } = {}) {
  const processedOut = [];
  const processedKeys = new Set();
  const pushProcessed = id => {
    if (!isUsableJobId(id)) return;
    const key = normalizeJobIdKey(id);
    if (processedKeys.has(key)) return;
    const canonicalId = derived.all_ledger_jobs.get(key)?.job_id || id.trim();
    processedKeys.add(key);
    processedOut.push(canonicalId);
  };

  if (Array.isArray(rawProcessed)) {
    for (const id of rawProcessed) pushProcessed(id);
  }

  const queueOut = [];
  const queueKeys = new Set();
  const movedToProcessed = [];
  const untrackedRemoved = [];

  if (Array.isArray(rawQueue)) {
    for (const id of rawQueue) {
      if (!isUsableJobId(id)) continue;
      const key = normalizeJobIdKey(id);
      const canonicalId = derived.all_ledger_jobs.get(key)?.job_id || id.trim();
      if (processedKeys.has(key)) {
        movedToProcessed.push(canonicalId);
        continue;
      }
      if (derived.handled_job_keys.has(key)) {
        pushProcessed(canonicalId);
        movedToProcessed.push(canonicalId);
        continue;
      }
      if (requireTrackedInLedger && !derived.all_ledger_jobs.has(key)) {
        untrackedRemoved.push(canonicalId);
        continue;
      }
      if (!queueKeys.has(key)) {
        queueKeys.add(key);
        queueOut.push(canonicalId);
      }
    }
  }

  return {
    queue: queueOut,
    processed_job_ids: processedOut,
    moved_to_processed: movedToProcessed,
    untracked_removed: untrackedRemoved,
  };
}

export function startOrUpdateDailyRun(root, input = {}, {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
  _testHooks = null,
} = {}) {
  if (!isObj(input)) throw new Error('startOrUpdateDailyRun requires an input object.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`startOrUpdateDailyRun: invalid nowIso "${nowIso}".`);

  const runId = input.run_id !== undefined ? String(input.run_id).trim() : nowIso.slice(0, 10);
  if (!RUN_ID_RE.test(runId)) {
    throw new Error(`startOrUpdateDailyRun: invalid run_id "${runId}"; expected YYYY-MM-DD.`);
  }
  const workflowMode = input.workflow_mode !== undefined ? String(input.workflow_mode).trim() : 'batch_review_first';
  if (!WORKFLOW_MODE_SET.has(workflowMode)) {
    throw new Error(`startOrUpdateDailyRun: invalid workflow_mode "${workflowMode}". Expected one of: ${WORKFLOW_MODES.join(', ')}.`);
  }
  const requestedPhase = input.phase !== undefined ? String(input.phase).trim() : null;
  if (requestedPhase !== null && (!RUN_PHASE_SET.has(requestedPhase) || requestedPhase === 'finished' || requestedPhase === 'aborted')) {
    throw new Error(`startOrUpdateDailyRun: invalid starting phase "${requestedPhase}". Use finishDailyRun to close a run.`);
  }

  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const runsDir = assertWorkspacePathSafe(resolvedRoot, path.join('logs', 'runs'), { home, label: 'runs directory' });
    fs.mkdirSync(runsDir, { recursive: true });
    refuseSymlink(runsDir, resolvedRoot, home);

    const existingRunLoaded = readValidatedDailyRunFile(resolvedRoot, runId, { home });
    const existingCpLoaded = readValidatedSessionCheckpointFile(resolvedRoot, { home });
    const existingRun = existingRunLoaded.doc;
    const existingCp = existingCpLoaded.doc;

    if (existingRun && (existingRun.status === 'completed' || existingRun.status === 'aborted')) {
      throw new Error(`cannot_restart_closed_run: Daily run "${runId}" is already "${existingRun.status}"; refusing to reopen a closed run.`);
    }

    const derived = deriveRunCountsFromLedger(resolvedRoot, runId, { home, sourceRoot, nowIso });
    const sameActiveCp = existingCp && existingCp.run_id === runId && existingCp.phase !== 'finished' && existingCp.phase !== 'aborted'
      ? existingCp
      : null;

    const reconciled = reconcileCheckpointQueueWithLedger(
      sameActiveCp?.queue || [],
      sameActiveCp?.processed_job_ids || [],
      derived,
    );

    const inputPlatforms = Array.isArray(input.platforms)
      ? input.platforms.filter(isNonEmptyString).map(p => p.trim().toLowerCase())
      : [];
    const mergedPlatforms = [...new Set([
      ...(existingRun?.platforms || []),
      ...inputPlatforms,
      ...derived.platforms_seen,
    ])];

    const stepDetail = isNonEmptyString(input.notes)
      ? input.notes.trim()
      : `workflow_mode=${workflowMode}, dry_run=${derived.dry_run}`;
    const nextRunDoc = {
      run_id: runId,
      started_at: existingRun?.started_at ?? nowIso,
      finished_at: null,
      dry_run: derived.dry_run,
      status: 'running',
      counts: derived.counts,
      platforms: mergedPlatforms,
      errors: Array.isArray(existingRun?.errors) ? [...existingRun.errors] : [],
      steps: [
        ...(existingRun?.steps || []),
        {
          at: nowIso,
          step: existingRun ? 'run_updated' : 'run_started',
          detail: stepDetail,
        },
      ],
      notes: input.notes !== undefined ? String(input.notes) : (existingRun?.notes ?? ''),
    };

    const runCheck = validateDailyRun(nextRunDoc);
    if (!runCheck.valid) {
      throw new Error(`Invalid daily run document before write: ${runCheck.errors.join('; ')}`);
    }

    const nextCpDoc = {
      kind: 'session_checkpoint',
      version: 1,
      run_id: runId,
      updated_at: nowIso,
      phase: requestedPhase || sameActiveCp?.phase || 'readiness',
      workflow_mode: input.workflow_mode !== undefined ? workflowMode : (sameActiveCp?.workflow_mode || workflowMode),
      dry_run: derived.dry_run,
      approval_mode: 'approve_before_submit',
      submission_authorized: false,
      approval_expired_on_resume: false,
      caps: derived.caps,
      processed_job_ids: reconciled.processed_job_ids,
      queue: reconciled.queue,
      awaiting_owner: sameActiveCp?.awaiting_owner ? [...sameActiveCp.awaiting_owner] : [],
      batch_selection: sameActiveCp?.batch_selection ?? null,
      consecutive_errors: sameActiveCp?.consecutive_errors ?? 0,
      next_action: isNonEmptyString(input.next_action)
        ? input.next_action.trim()
        : (sameActiveCp?.next_action || 'Verify readiness gates and discover candidate jobs.'),
      notes: input.notes !== undefined ? String(input.notes) : (sameActiveCp?.notes ?? ''),
    };

    const cpCheck = validateSessionCheckpoint(nextCpDoc);
    if (!cpCheck.valid) {
      throw new Error(`Invalid session checkpoint document before write: ${cpCheck.errors.join('; ')}`);
    }

    commitTwoFileLedgerTransaction(resolvedRoot, {
      operation: 'run_start',
      nowIso,
      home,
      file1Rel: existingRunLoaded.rel_path,
      file1Path: existingRunLoaded.path,
      file1Exists: existingRunLoaded.exists,
      file1OldRaw: existingRunLoaded.raw,
      file1NewContent: JSON.stringify(nextRunDoc, null, 2) + '\n',
      file2Rel: existingCpLoaded.rel_path,
      file2Path: existingCpLoaded.path,
      file2Exists: existingCpLoaded.exists,
      file2OldRaw: existingCpLoaded.raw,
      file2NewContent: JSON.stringify(nextCpDoc, null, 2) + '\n',
      _testHooks,
    });

    return {
      action: existingRun ? 'updated' : 'started',
      run_id: runId,
      run_path: existingRunLoaded.path,
      checkpoint_path: existingCpLoaded.path,
      run: nextRunDoc,
      checkpoint: nextCpDoc,
    };
  });
}

export function writeSessionCheckpoint(root, input = {}, {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
  _testHooks = null,
} = {}) {
  if (!isObj(input)) throw new Error('writeSessionCheckpoint requires an input object.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`writeSessionCheckpoint: invalid nowIso "${nowIso}".`);
  if (input.submission_authorized === true) {
    throw new Error('checkpoint_cannot_authorize_submission: Session checkpoints never authorize application submission.');
  }

  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const runsDir = assertWorkspacePathSafe(resolvedRoot, path.join('logs', 'runs'), { home, label: 'runs directory' });
    fs.mkdirSync(runsDir, { recursive: true });
    refuseSymlink(runsDir, resolvedRoot, home);

    const existingCpLoaded = readValidatedSessionCheckpointFile(resolvedRoot, { home });
    const existingCp = existingCpLoaded.doc;

    const runId = input.run_id !== undefined
      ? String(input.run_id).trim()
      : (existingCp?.run_id || nowIso.slice(0, 10));
    if (!RUN_ID_RE.test(runId)) {
      throw new Error(`writeSessionCheckpoint: invalid run_id "${runId}"; expected YYYY-MM-DD.`);
    }
    if (existingCp && existingCp.run_id === runId && (existingCp.phase === 'finished' || existingCp.phase === 'aborted')) {
      throw new Error(`cannot_checkpoint_closed_run: Run "${runId}" is already "${existingCp.phase}"; refusing checkpoint mutation.`);
    }

    const existingRunLoaded = readValidatedDailyRunFile(resolvedRoot, runId, { home });
    const existingRun = existingRunLoaded.doc;
    if (existingRun && (existingRun.status === 'completed' || existingRun.status === 'aborted')) {
      throw new Error(`cannot_checkpoint_closed_run: Daily run "${runId}" is already "${existingRun.status}"; refusing checkpoint mutation.`);
    }

    const derived = deriveRunCountsFromLedger(resolvedRoot, runId, { home, sourceRoot, nowIso });
    const baseCp = existingCp && existingCp.run_id === runId ? existingCp : null;

    let targetPhase = input.phase !== undefined ? String(input.phase).trim() : (baseCp?.phase || 'applying');
    if (!RUN_PHASE_SET.has(targetPhase)) {
      throw new Error(`writeSessionCheckpoint: invalid phase "${targetPhase}". Expected one of: ${RUN_PHASES.join(', ')}.`);
    }

    // Fail closed if attempting to advance past applying into logging/reporting/finished while an uncertain reservation exists
    if (
      (targetPhase === 'logging' || targetPhase === 'reporting' || targetPhase === 'finished') &&
      derived.uncertain_job_keys.size > 0
    ) {
      throw new Error(
        `unresolved_submission_uncertain: Cannot advance checkpoint to "${targetPhase}" while ${derived.uncertain_job_keys.size} application(s) have unresolved submission_uncertain=true reservations.`,
      );
    }

    const consecutiveErrors = input.consecutive_errors !== undefined
      ? input.consecutive_errors
      : (baseCp?.consecutive_errors ?? 0);
    if (!Number.isInteger(consecutiveErrors) || consecutiveErrors < 0) {
      throw new Error('writeSessionCheckpoint: consecutive_errors must be an integer >= 0.');
    }

    const autoAborted = consecutiveErrors >= 3;
    if (autoAborted) {
      targetPhase = 'aborted';
    }

    const workflowMode = input.workflow_mode !== undefined
      ? String(input.workflow_mode).trim()
      : (baseCp?.workflow_mode || 'batch_review_first');
    if (!WORKFLOW_MODE_SET.has(workflowMode)) {
      throw new Error(`writeSessionCheckpoint: invalid workflow_mode "${workflowMode}".`);
    }

    const rawQueue = input.queue !== undefined ? input.queue : (baseCp?.queue || []);
    const rawProcessed = input.processed_job_ids !== undefined ? input.processed_job_ids : (baseCp?.processed_job_ids || []);
    const reconciled = reconcileCheckpointQueueWithLedger(rawQueue, rawProcessed, derived);
    const finalQueue = (targetPhase === 'finished' || targetPhase === 'aborted') ? [] : reconciled.queue;

    let awaitingOwner = Array.isArray(input.awaiting_owner)
      ? input.awaiting_owner.map(item => ({ job_id: String(item.job_id || '').trim(), question: String(item.question || '').trim() }))
      : [...(baseCp?.awaiting_owner || [])];

    if (isUsableJobId(input.clear_awaiting_job_id)) {
      const clearKey = normalizeJobIdKey(input.clear_awaiting_job_id);
      awaitingOwner = awaitingOwner.filter(item => normalizeJobIdKey(item.job_id) !== clearKey);
    }
    if (isUsableJobId(input.awaiting_job_id) || input.awaiting_question !== undefined) {
      if (!isUsableJobId(input.awaiting_job_id) || !isNonEmptyString(input.awaiting_question)) {
        throw new Error('writeSessionCheckpoint: both awaiting_job_id and awaiting_question are required when adding an awaiting-owner prompt.');
      }
      const qKey = normalizeJobIdKey(input.awaiting_job_id);
      const qEntry = { job_id: input.awaiting_job_id.trim(), question: input.awaiting_question.trim() };
      const existingQIdx = awaitingOwner.findIndex(item => normalizeJobIdKey(item.job_id) === qKey);
      if (existingQIdx >= 0) awaitingOwner[existingQIdx] = qEntry;
      else awaitingOwner.push(qEntry);
    }

    const nextAction = autoAborted
      ? 'Run auto-aborted after 3 consecutive errors (stop condition enforced). Inspect logs and resolve root cause before starting a new run.'
      : (input.next_action !== undefined
        ? String(input.next_action)
        : (baseCp?.next_action || (finalQueue.length > 0 ? `Process next queued job: ${finalQueue[0]}` : 'Review Mission Control or finish run.')));

    const nextCpDoc = {
      kind: 'session_checkpoint',
      version: 1,
      run_id: runId,
      updated_at: nowIso,
      phase: targetPhase,
      workflow_mode: workflowMode,
      dry_run: derived.dry_run,
      approval_mode: 'approve_before_submit',
      submission_authorized: false,
      approval_expired_on_resume: Boolean(baseCp?.approval_expired_on_resume),
      caps: derived.caps,
      processed_job_ids: reconciled.processed_job_ids,
      queue: finalQueue,
      awaiting_owner: awaitingOwner,
      batch_selection: input.batch_selection !== undefined ? input.batch_selection : (baseCp?.batch_selection ?? null),
      consecutive_errors: consecutiveErrors,
      next_action: nextAction,
      notes: input.notes !== undefined ? String(input.notes) : (baseCp?.notes ?? ''),
    };

    const cpCheck = validateSessionCheckpoint(nextCpDoc);
    if (!cpCheck.valid) {
      throw new Error(`Invalid session checkpoint before write: ${cpCheck.errors.join('; ')}`);
    }

    const runErrors = Array.isArray(existingRun?.errors) ? [...existingRun.errors] : [];
    if (autoAborted) {
      runErrors.push(`Auto-aborted at ${nowIso}: consecutive_errors=${consecutiveErrors} reached stop threshold (>=3).`);
    }
    const runStatus = autoAborted
      ? 'aborted'
      : (targetPhase === 'finished' ? 'completed' : (targetPhase === 'aborted' ? 'aborted' : 'running'));

    const nextRunDoc = {
      run_id: runId,
      started_at: existingRun?.started_at ?? nowIso,
      finished_at: (runStatus === 'completed' || runStatus === 'aborted') ? nowIso : null,
      dry_run: derived.dry_run,
      status: runStatus,
      counts: derived.counts,
      platforms: [...new Set([...(existingRun?.platforms || []), ...derived.platforms_seen])],
      errors: runErrors,
      steps: [
        ...(existingRun?.steps || []),
        {
          at: nowIso,
          step: autoAborted ? 'run_auto_aborted_consecutive_errors' : `checkpoint_${targetPhase}`,
          detail: nextAction.slice(0, 200),
        },
      ],
      notes: input.notes !== undefined ? String(input.notes) : (existingRun?.notes ?? ''),
    };

    const runCheck = validateDailyRun(nextRunDoc);
    if (!runCheck.valid) {
      throw new Error(`Invalid daily run document before write: ${runCheck.errors.join('; ')}`);
    }

    commitTwoFileLedgerTransaction(resolvedRoot, {
      operation: 'run_checkpoint',
      nowIso,
      home,
      file1Rel: existingCpLoaded.rel_path,
      file1Path: existingCpLoaded.path,
      file1Exists: existingCpLoaded.exists,
      file1OldRaw: existingCpLoaded.raw,
      file1NewContent: JSON.stringify(nextCpDoc, null, 2) + '\n',
      file2Rel: existingRunLoaded.rel_path,
      file2Path: existingRunLoaded.path,
      file2Exists: existingRunLoaded.exists,
      file2OldRaw: existingRunLoaded.raw,
      file2NewContent: JSON.stringify(nextRunDoc, null, 2) + '\n',
      _testHooks,
    });

    return {
      checkpointed: true,
      auto_aborted: autoAborted,
      run_id: runId,
      phase: nextCpDoc.phase,
      run_status: nextRunDoc.status,
      reconciled_from_queue: reconciled.moved_to_processed,
      checkpoint_path: existingCpLoaded.path,
      run_path: existingRunLoaded.path,
      checkpoint: nextCpDoc,
      run: nextRunDoc,
    };
  });
}

export function resumeSessionCheckpoint(root, input = {}, {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
  _testHooks = null,
} = {}) {
  if (!isObj(input)) throw new Error('resumeSessionCheckpoint requires an input object.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`resumeSessionCheckpoint: invalid nowIso "${nowIso}".`);

  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const existingCpLoaded = readValidatedSessionCheckpointFile(resolvedRoot, { home });
    if (!existingCpLoaded.exists || !existingCpLoaded.doc) {
      throw new Error('checkpoint_not_found: No session checkpoint found at logs/runs/current-session-checkpoint.json.');
    }
    const existingCp = existingCpLoaded.doc;
    if (isNonEmptyString(input.run_id) && input.run_id.trim() !== existingCp.run_id) {
      throw new Error(`run_id_mismatch: Checkpoint run_id is "${existingCp.run_id}", but requested "${input.run_id}".`);
    }
    if (existingCp.phase === 'finished' || existingCp.phase === 'aborted') {
      throw new Error(`cannot_resume_closed_run: Checkpoint for run "${existingCp.run_id}" has terminal phase "${existingCp.phase}". Start a new run instead.`);
    }

    const runId = existingCp.run_id;
    const existingRunLoaded = readValidatedDailyRunFile(resolvedRoot, runId, { home });
    const existingRun = existingRunLoaded.doc;
    if (existingRun && (existingRun.status === 'completed' || existingRun.status === 'aborted')) {
      throw new Error(`cannot_resume_closed_run: Daily run "${runId}" is already "${existingRun.status}". Start a new run instead.`);
    }

    const derived = deriveRunCountsFromLedger(resolvedRoot, runId, { home, sourceRoot, nowIso });
    const reconciled = reconcileCheckpointQueueWithLedger(
      existingCp.queue,
      existingCp.processed_job_ids,
      derived,
      { requireTrackedInLedger: true },
    );

    // Filter awaiting_owner to remove any jobs already handled in the ledger
    const awaitingOwner = (existingCp.awaiting_owner || []).filter(
      item => !derived.handled_job_keys.has(normalizeJobIdKey(item.job_id)),
    );

    const capsChanged = JSON.stringify(existingCp.caps) !== JSON.stringify(derived.caps);
    const queueChanged =
      reconciled.moved_to_processed.length > 0 ||
      reconciled.untracked_removed.length > 0 ||
      JSON.stringify(existingCp.queue) !== JSON.stringify(reconciled.queue);
    const discrepanciesReconciled = capsChanged || queueChanged;

    const nextAction = derived.uncertain_job_keys.size > 0
      ? `Resolve ${derived.uncertain_job_keys.size} uncertain submission reservation(s) before continuing queue.`
      : (reconciled.queue.length > 0
        ? `Re-verify browser auth, then resume next queued job: ${reconciled.queue[0]} (prior submit approvals expired).`
        : 'Queue empty after ledger reconciliation; proceed to logging/reporting or finish run.');

    const nextCpDoc = {
      ...existingCp,
      updated_at: nowIso,
      dry_run: derived.dry_run,
      approval_mode: 'approve_before_submit',
      submission_authorized: false,
      approval_expired_on_resume: true,
      caps: derived.caps,
      processed_job_ids: reconciled.processed_job_ids,
      queue: reconciled.queue,
      awaiting_owner: awaitingOwner,
      next_action: nextAction,
    };

    const cpCheck = validateSessionCheckpoint(nextCpDoc);
    if (!cpCheck.valid) {
      throw new Error(`Invalid session checkpoint on resume: ${cpCheck.errors.join('; ')}`);
    }

    const nextRunDoc = {
      run_id: runId,
      started_at: existingRun?.started_at ?? existingCp.updated_at,
      finished_at: null,
      dry_run: derived.dry_run,
      status: 'running',
      counts: derived.counts,
      platforms: [...new Set([...(existingRun?.platforms || []), ...derived.platforms_seen])],
      errors: Array.isArray(existingRun?.errors) ? [...existingRun.errors] : [],
      steps: [
        ...(existingRun?.steps || []),
        {
          at: nowIso,
          step: 'run_resumed_reconciled',
          detail: `reconciled=${discrepanciesReconciled}, moved_to_processed=${reconciled.moved_to_processed.length}, queue_remaining=${reconciled.queue.length}, approval_expired=true`,
        },
      ],
      notes: existingRun?.notes ?? existingCp.notes ?? '',
    };

    const runCheck = validateDailyRun(nextRunDoc);
    if (!runCheck.valid) {
      throw new Error(`Invalid daily run document on resume: ${runCheck.errors.join('; ')}`);
    }

    commitTwoFileLedgerTransaction(resolvedRoot, {
      operation: 'run_resume',
      nowIso,
      home,
      file1Rel: existingCpLoaded.rel_path,
      file1Path: existingCpLoaded.path,
      file1Exists: existingCpLoaded.exists,
      file1OldRaw: existingCpLoaded.raw,
      file1NewContent: JSON.stringify(nextCpDoc, null, 2) + '\n',
      file2Rel: existingRunLoaded.rel_path,
      file2Path: existingRunLoaded.path,
      file2Exists: existingRunLoaded.exists,
      file2OldRaw: existingRunLoaded.raw,
      file2NewContent: JSON.stringify(nextRunDoc, null, 2) + '\n',
      _testHooks,
    });

    return {
      resumed: true,
      run_id: runId,
      phase: nextCpDoc.phase,
      approval_expired_on_resume: true,
      submission_authorized: false,
      discrepancies_reconciled: discrepanciesReconciled,
      moved_to_processed: reconciled.moved_to_processed,
      untracked_removed: reconciled.untracked_removed,
      unresolved_uncertain_count: derived.uncertain_job_keys.size,
      checkpoint_path: existingCpLoaded.path,
      run_path: existingRunLoaded.path,
      checkpoint: nextCpDoc,
      run: nextRunDoc,
    };
  });
}

export function finishDailyRun(root, input = {}, {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
  _testHooks = null,
} = {}) {
  if (!isObj(input)) throw new Error('finishDailyRun requires an input object.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`finishDailyRun: invalid nowIso "${nowIso}".`);

  const targetStatus = input.status !== undefined ? String(input.status).trim().toLowerCase() : 'completed';
  if (targetStatus !== 'completed' && targetStatus !== 'aborted') {
    throw new Error(`finishDailyRun: status must be "completed" or "aborted"; received "${input.status}".`);
  }

  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const runsDir = assertWorkspacePathSafe(resolvedRoot, path.join('logs', 'runs'), { home, label: 'runs directory' });
    fs.mkdirSync(runsDir, { recursive: true });
    refuseSymlink(runsDir, resolvedRoot, home);

    const existingCpLoaded = readValidatedSessionCheckpointFile(resolvedRoot, { home });
    const existingCp = existingCpLoaded.doc;
    const runId = input.run_id !== undefined
      ? String(input.run_id).trim()
      : (existingCp?.run_id || nowIso.slice(0, 10));
    if (!RUN_ID_RE.test(runId)) {
      throw new Error(`finishDailyRun: invalid run_id "${runId}"; expected YYYY-MM-DD.`);
    }

    const existingRunLoaded = readValidatedDailyRunFile(resolvedRoot, runId, { home });
    const existingRun = existingRunLoaded.doc;
    const derived = deriveRunCountsFromLedger(resolvedRoot, runId, { home, sourceRoot, nowIso });

    if (targetStatus === 'completed' && derived.uncertain_job_keys.size > 0) {
      throw new Error(
        `unresolved_submission_uncertain: Cannot complete run "${runId}" while ${derived.uncertain_job_keys.size} application(s) have unresolved submission_uncertain=true reservations. Confirm receipt or abort run.`,
      );
    }

    const baseCp = existingCp && existingCp.run_id === runId ? existingCp : null;
    const allProcessed = reconcileCheckpointQueueWithLedger(
      [],
      [...(baseCp?.processed_job_ids || []), ...(baseCp?.queue || []).filter(id => derived.handled_job_keys.has(normalizeJobIdKey(id)))],
      derived,
    ).processed_job_ids;

    const terminalPhase = targetStatus === 'aborted' ? 'aborted' : 'finished';
    const errors = Array.isArray(existingRun?.errors) ? [...existingRun.errors] : [];
    if (isNonEmptyString(input.error)) {
      errors.push(input.error.trim());
    }

    const nextRunDoc = {
      run_id: runId,
      started_at: existingRun?.started_at ?? baseCp?.updated_at ?? nowIso,
      finished_at: nowIso,
      dry_run: derived.dry_run,
      status: targetStatus,
      counts: derived.counts,
      platforms: [...new Set([...(existingRun?.platforms || []), ...derived.platforms_seen])],
      errors,
      steps: [
        ...(existingRun?.steps || []),
        {
          at: nowIso,
          step: targetStatus === 'aborted' ? 'run_aborted' : 'run_completed',
          detail: isNonEmptyString(input.error)
            ? input.error.trim()
            : (isNonEmptyString(input.notes) ? input.notes.trim() : `counts=${JSON.stringify(derived.counts)}`),
        },
      ],
      notes: input.notes !== undefined ? String(input.notes) : (existingRun?.notes ?? baseCp?.notes ?? ''),
    };

    const runCheck = validateDailyRun(nextRunDoc);
    if (!runCheck.valid) {
      throw new Error(`Invalid daily run document on finish: ${runCheck.errors.join('; ')}`);
    }

    const nextCpDoc = {
      kind: 'session_checkpoint',
      version: 1,
      run_id: runId,
      updated_at: nowIso,
      phase: terminalPhase,
      workflow_mode: baseCp?.workflow_mode || 'batch_review_first',
      dry_run: derived.dry_run,
      approval_mode: 'approve_before_submit',
      submission_authorized: false,
      approval_expired_on_resume: Boolean(baseCp?.approval_expired_on_resume),
      caps: derived.caps,
      processed_job_ids: allProcessed,
      queue: [],
      awaiting_owner: baseCp?.awaiting_owner || [],
      batch_selection: baseCp?.batch_selection ?? null,
      consecutive_errors: baseCp?.consecutive_errors ?? 0,
      next_action: targetStatus === 'aborted' ? 'Run aborted.' : 'Run completed.',
      notes: input.notes !== undefined ? String(input.notes) : (baseCp?.notes ?? ''),
    };

    const cpCheck = validateSessionCheckpoint(nextCpDoc);
    if (!cpCheck.valid) {
      throw new Error(`Invalid session checkpoint on finish: ${cpCheck.errors.join('; ')}`);
    }

    commitTwoFileLedgerTransaction(resolvedRoot, {
      operation: 'run_finish',
      nowIso,
      home,
      file1Rel: existingRunLoaded.rel_path,
      file1Path: existingRunLoaded.path,
      file1Exists: existingRunLoaded.exists,
      file1OldRaw: existingRunLoaded.raw,
      file1NewContent: JSON.stringify(nextRunDoc, null, 2) + '\n',
      file2Rel: existingCpLoaded.rel_path,
      file2Path: existingCpLoaded.path,
      file2Exists: existingCpLoaded.exists,
      file2OldRaw: existingCpLoaded.raw,
      file2NewContent: JSON.stringify(nextCpDoc, null, 2) + '\n',
      _testHooks,
    });

    return {
      finished: true,
      run_id: runId,
      status: nextRunDoc.status,
      phase: nextCpDoc.phase,
      counts: nextRunDoc.counts,
      run_path: existingRunLoaded.path,
      checkpoint_path: existingCpLoaded.path,
      run: nextRunDoc,
      checkpoint: nextCpDoc,
    };
  });
}

// ---------------- Stage 6 (T12.2): Deterministic Job Triage & Mission Control Queue ----------------

export function readWorkspaceTargetingPreferences(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const prefPath = path.join(resolvedRoot, 'context', 'preferences.yaml');
  const defaults = {
    source_path: null,
    min_match_score: 7,
    active_persona: null,
    exclude_keywords: [],
    blacklisted_companies: [],
    blacklisted_domains: [],
  };
  if (!fs.existsSync(prefPath)) return defaults;
  refuseSymlink(prefPath, resolvedRoot, home);
  const text = fs.readFileSync(prefPath, 'utf8');

  let minMatchScore = 7;
  const mMin = text.match(/^[ \t]*min_match_score:[ \t]*([0-9]+(?:\.[0-9]+)?)\b/m);
  if (mMin) {
    const parsed = Number(mMin[1]);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 10) {
      minMatchScore = parsed;
    }
  }

  let activePersona = null;
  const mPersona = text.match(/^[ \t]*active_persona:[ \t]*["']?([A-Za-z0-9_-]+)["']?/m);
  if (mPersona && mPersona[1] && mPersona[1].toLowerCase() !== 'null' && mPersona[1].toLowerCase() !== 'none') {
    activePersona = mPersona[1].trim();
  }

  const excludeKeywords = parseYamlStringArray(text, 'exclude_keywords').map(s => s.toLowerCase());
  const blacklists = readPreferencesBlacklists(resolvedRoot, { home });

  return {
    source_path: prefPath,
    min_match_score: minMatchScore,
    active_persona: activePersona,
    exclude_keywords: [...new Set(excludeKeywords)],
    blacklisted_companies: blacklists.companies,
    blacklisted_domains: blacklists.domains,
  };
}

export function triageJobForWorkflow(root, input, {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
  _testHooks = null,
} = {}) {
  if (!isObj(input)) throw new Error('triageJobForWorkflow requires an input object.');
  if (!isUsableJobId(input.job_id)) throw new Error('triageJobForWorkflow requires a non-empty job_id.');
  if (!isNonEmptyString(input.company)) throw new Error('triageJobForWorkflow requires a non-empty company.');
  if (!isNonEmptyString(input.title)) throw new Error('triageJobForWorkflow requires a non-empty title.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`triageJobForWorkflow: invalid nowIso "${nowIso}".`);
  if (input.third_party_subject === true) {
    throw new Error('third_party_blocked: Refusing workflow job triage for third-party subject.');
  }
  if (typeof input.match_score !== 'number' || !Number.isFinite(input.match_score) || input.match_score < 0 || input.match_score > 10) {
    throw new Error('triageJobForWorkflow requires a numeric match_score in 0..10.');
  }
  if (input.apply_type !== undefined && input.apply_type !== null && !APPLY_TYPES.has(input.apply_type)) {
    throw new Error(`triageJobForWorkflow: invalid apply_type "${input.apply_type}".`);
  }
  if (input.source_channel !== undefined && input.source_channel !== null && !SOURCE_CHANNELS.has(input.source_channel)) {
    throw new Error(`triageJobForWorkflow: invalid source_channel "${input.source_channel}".`);
  }
  if (input.work_mode !== undefined && input.work_mode !== null && !WORK_MODES.has(input.work_mode)) {
    throw new Error(`triageJobForWorkflow: invalid work_mode "${input.work_mode}".`);
  }
  if (input.employment_type !== undefined && input.employment_type !== null && !EMPLOYMENT_TYPES.has(input.employment_type)) {
    throw new Error(`triageJobForWorkflow: invalid employment_type "${input.employment_type}".`);
  }

  const validatedUrl = input.url !== undefined ? assertValidOptionalHttpUrl(input.url, 'url') : null;
  const runId = input.run_id !== undefined ? String(input.run_id).trim() : nowIso.slice(0, 10);
  if (!RUN_ID_RE.test(runId)) {
    throw new Error(`triageJobForWorkflow: invalid run_id "${runId}"; expected YYYY-MM-DD.`);
  }

  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const appLoaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const skipLoaded = readValidatedSkippedJobs(resolvedRoot, { home });
    const prefs = readWorkspaceTargetingPreferences(resolvedRoot, { home });

    const appRecords = [...appLoaded.records];
    const skipRecords = [...skipLoaded.records];
    const jobKey = normalizeJobIdKey(input.job_id);
    const existingIdx = appRecords.findIndex(r => isUsableJobId(r.job_id) && normalizeJobIdKey(r.job_id) === jobKey);
    const existing = existingIdx >= 0 ? normalizeApplicationRecord(appRecords[existingIdx]) : null;

    const cvLoadedForTriage = readValidatedCvRegistry(resolvedRoot, { home });
    const cvRegForTriage = cvLoadedForTriage.exists ? cvLoadedForTriage.registry : null;
    if (existing) {
      const ownCheck = classifyApplicationOwnership(existing, cvRegForTriage);
      if (!ownCheck.isOwner) {
        throw new Error(`third_party_blocked: Application "${existing.job_id}" belongs to an isolated third-party or unverified subject (${ownCheck.reason}).`);
      }
      if (SUBMITTED_STATUS_SET.has(existing.status)) {
        throw new Error(`cannot_downgrade_submitted: Application "${existing.job_id}" is already "${existing.status}"; refusing to re-triage.`);
      }
      if (existing.submission_uncertain === true) {
        throw new Error(`reservation_active: Application "${existing.job_id}" has an unresolved submission_uncertain reservation; refusing to re-triage.`);
      }
    }

    const company = input.company.trim();
    const title = input.title.trim();
    const platform = isNonEmptyString(input.platform) ? input.platform.trim().toLowerCase() : (existing?.platform ?? null);
    const url = validatedUrl !== null ? validatedUrl : (existing?.url ?? null);
    const score = input.match_score;

    const gate = evaluatePreSubmitGate(resolvedRoot, {
      job_id: input.job_id,
      company,
      title,
      platform,
      url,
    }, { home, nowIso, sourceRoot, recordsOverride: appRecords });

    const blViolation = gate.violations.find(v => v.code === 'blacklisted_employer' || v.code === 'blacklisted_domain') || null;
    const dupViolation = gate.violations.find(v => v.code.startsWith('duplicate_')) || null;
    const matchedExcludeKw = prefs.exclude_keywords.find(kw => kw && title.toLowerCase().includes(kw)) || null;

    let skipCode = null;
    let skipReason = null;
    let matchedJobId = null;

    if (input.ghost_or_expired === true) {
      skipCode = 'ghost_or_expired';
      skipReason = isNonEmptyString(input.notes)
        ? input.notes.trim().slice(0, MAX_SKIP_REASON_LEN)
        : 'Listing closed, expired, or >30-day ghost job.';
    } else if (blViolation) {
      skipCode = 'blacklisted_employer';
      skipReason = blViolation.message.slice(0, MAX_SKIP_REASON_LEN);
    } else if (dupViolation) {
      skipCode = 'duplicate_cross_channel';
      skipReason = dupViolation.message.slice(0, MAX_SKIP_REASON_LEN);
      matchedJobId = gate.checks.deduplication?.matches?.[0]?.matched_job_id || null;
    } else if (isNonEmptyString(input.dealbreaker)) {
      skipCode = 'dealbreaker';
      skipReason = `Dealbreaker: ${input.dealbreaker.trim()}`.slice(0, MAX_SKIP_REASON_LEN);
    } else if (matchedExcludeKw) {
      skipCode = 'dealbreaker';
      skipReason = `Role title matches excluded keyword "${matchedExcludeKw}".`.slice(0, MAX_SKIP_REASON_LEN);
    } else if (score < 5) {
      skipCode = 'mismatch';
      skipReason = `Match score ${score}/10 is below Tier B threshold (5.0).`;
    }

    const fingerprint = computeCanonicalFingerprint(company, title) ?? existing?.canonical_fingerprint ?? null;
    const matchedSkills = Array.isArray(input.matched_skills) ? [...new Set(input.matched_skills)] : (existing?.matched_skills ?? []);
    const missingSkills = Array.isArray(input.missing_skills) ? [...new Set(input.missing_skills)] : (existing?.missing_skills ?? []);

    // Tier C: record consistently in both logs/skipped-jobs.json and logs/applications-log.json under one lock + tx journal
    if (skipCode !== null) {
      const stageHistory = existing ? [...existing.stage_history] : [];
      if (!existing || existing.status !== 'skipped') {
        if (existing) assertChronologicalTimestamp(existing, nowIso, 'triage skip timestamp');
        stageHistory.push({
          event_id: makeStageEventId('trg', 'skipped', nowIso, stageHistory.length),
          from_status: existing ? existing.status : null,
          to_status: 'skipped',
          at: nowIso,
          source: 'discovery',
          verified: false,
          notes: `${skipCode}: ${skipReason}`.slice(0, 200),
        });
      }

      const nextApp = normalizeApplicationRecord({
        ...(existing || {}),
        job_id: existing ? existing.job_id : input.job_id.trim(),
        title,
        company,
        platform,
        source_channel: input.source_channel !== undefined ? input.source_channel : (existing?.source_channel ?? null),
        url,
        location: input.location !== undefined ? input.location : (existing?.location ?? null),
        work_mode: input.work_mode !== undefined ? input.work_mode : (existing?.work_mode ?? null),
        employment_type: input.employment_type !== undefined ? input.employment_type : (existing?.employment_type ?? null),
        apply_type: input.apply_type !== undefined ? input.apply_type : (existing?.apply_type ?? null),
        discovered_at: existing?.discovered_at ?? nowIso,
        applied_at: null,
        updated_at: nowIso,
        run_id: runId,
        status: 'skipped',
        match_score: score,
        matched_skills: matchedSkills,
        missing_skills: missingSkills,
        persona_id: input.persona_id !== undefined ? input.persona_id : (existing?.persona_id ?? prefs.active_persona),
        notes: appendNotesPart(existing?.notes, `${skipCode}: ${skipReason}`),
        submission_uncertain: false,
        canonical_fingerprint: fingerprint,
        stage_history: stageHistory,
        provenance: {
          created_by: existing?.provenance?.created_by ?? 'cli_triage',
          created_at: existing?.provenance?.created_at ?? nowIso,
          last_updated_by: 'cli_triage',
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

      if (existingIdx >= 0) appRecords[existingIdx] = nextApp;
      else appRecords.push(nextApp);

      const ledgerCheck = validateApplicationLedger(appRecords);
      if (!ledgerCheck.valid) {
        throw new Error(`Invalid applications ledger during Tier C triage: ${ledgerCheck.errors.join('; ')}`);
      }

      const skipExistingIdx = skipRecords.findIndex(s => isUsableJobId(s.job_id) && normalizeJobIdKey(s.job_id) === jobKey);
      const skipExisting = skipExistingIdx >= 0 ? skipRecords[skipExistingIdx] : null;
      const nextSkip = {
        job_id: skipExisting ? skipExisting.job_id : nextApp.job_id,
        platform,
        company,
        title,
        url,
        match_score: score,
        tier: 'C',
        reason: skipCode,
        skip_reason: skipReason,
        ...(matchedJobId ? { matched_job_id: matchedJobId } : {}),
        skipped_at: skipExisting?.skipped_at ?? nowIso,
        run_id: runId,
      };
      if (skipExistingIdx >= 0) skipRecords[skipExistingIdx] = nextSkip;
      else skipRecords.push(nextSkip);

      commitTwoFileLedgerTransaction(resolvedRoot, {
        operation: 'triage_tier_c_skip',
        nowIso,
        home,
        file1Rel: 'logs/skipped-jobs.json',
        file1Path: skipLoaded.path,
        file1Exists: skipLoaded.exists,
        file1OldRaw: skipLoaded.raw,
        file1NewContent: JSON.stringify(skipRecords, null, 2) + '\n',
        file2Rel: 'logs/applications-log.json',
        file2Path: appLoaded.path,
        file2Exists: appLoaded.exists,
        file2OldRaw: appLoaded.raw,
        file2NewContent: JSON.stringify(appRecords, null, 2) + '\n',
        _testHooks,
      });

      return {
        job_id: nextApp.job_id,
        application_id: nextApp.application_id,
        tier: 'C',
        disposition: 'skipped',
        status: 'skipped',
        match_score: score,
        min_match_score: prefs.min_match_score,
        eligible_for_queue: false,
        tailoring_needed: false,
        skip_reason_code: skipCode,
        skip_reason: skipReason,
        reasons: [skipReason],
        record: nextApp,
        skipped_record: nextSkip,
      };
    }

    // Tier A (>= 8 and >= min_match_score) vs Tier B (5 to < 8 or below min_match_score)
    const isTierA = score >= 8 && score >= prefs.min_match_score;
    const tier = isTierA ? 'A' : 'B';
    const belowMinScore = score < prefs.min_match_score;
    const targetStatus = existing?.status === 'prepared'
      ? 'prepared'
      : (belowMinScore ? 'needs_review' : 'discovered');
    const disposition = isTierA
      ? 'ready_for_prep'
      : (belowMinScore ? 'stretch_needs_review' : 'eligible_stretch');
    const tailoringNeeded = Boolean(missingSkills.length > 0 || isTierA || targetStatus !== 'prepared');

    const stageHistory = existing ? [...existing.stage_history] : [];
    if (!existing || existing.status !== targetStatus) {
      if (existing) assertChronologicalTimestamp(existing, nowIso, 'triage timestamp');
      stageHistory.push({
        event_id: makeStageEventId('trg', targetStatus, nowIso, stageHistory.length),
        from_status: existing ? existing.status : null,
        to_status: targetStatus,
        at: nowIso,
        source: targetStatus === 'prepared' ? 'preparation' : 'discovery',
        verified: false,
        notes: `Tier ${tier} (${score}/10, min=${prefs.min_match_score})`.slice(0, 200),
      });
    }

    const nextApp = normalizeApplicationRecord({
      ...(existing || {}),
      job_id: existing ? existing.job_id : input.job_id.trim(),
      title,
      company,
      platform,
      source_channel: input.source_channel !== undefined ? input.source_channel : (existing?.source_channel ?? null),
      url,
      location: input.location !== undefined ? input.location : (existing?.location ?? null),
      work_mode: input.work_mode !== undefined ? input.work_mode : (existing?.work_mode ?? null),
      employment_type: input.employment_type !== undefined ? input.employment_type : (existing?.employment_type ?? null),
      apply_type: input.apply_type !== undefined ? input.apply_type : (existing?.apply_type ?? null),
      discovered_at: existing?.discovered_at ?? nowIso,
      applied_at: null,
      updated_at: nowIso,
      run_id: runId,
      status: targetStatus,
      match_score: score,
      matched_skills: matchedSkills,
      missing_skills: missingSkills,
      persona_id: input.persona_id !== undefined ? input.persona_id : (existing?.persona_id ?? prefs.active_persona),
      notes: isNonEmptyString(input.notes) ? appendNotesPart(existing?.notes, input.notes.trim()) : (existing?.notes ?? ''),
      submission_uncertain: false,
      canonical_fingerprint: fingerprint,
      stage_history: stageHistory,
      provenance: {
        created_by: existing?.provenance?.created_by ?? 'cli_triage',
        created_at: existing?.provenance?.created_at ?? nowIso,
        last_updated_by: 'cli_triage',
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

    if (existingIdx >= 0) appRecords[existingIdx] = nextApp;
    else appRecords.push(nextApp);

    persistValidatedLedger(resolvedRoot, appRecords, { home, ledgerPath: appLoaded.path });

    const reasons = [
      `Tier ${tier} match (${score}/10 vs min_match_score=${prefs.min_match_score}).`,
      ...(missingSkills.length > 0 ? [`Missing/gap skills to note honestly: ${missingSkills.join(', ')}.`] : []),
    ];

    return {
      job_id: nextApp.job_id,
      application_id: nextApp.application_id,
      tier,
      disposition,
      status: nextApp.status,
      match_score: score,
      min_match_score: prefs.min_match_score,
      eligible_for_queue: true,
      tailoring_needed: tailoringNeeded,
      skip_reason_code: null,
      skip_reason: null,
      reasons,
      record: nextApp,
      skipped_record: null,
    };
  });
}

export function enqueueSelectedRunJobs(root, input, {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
  _testHooks = null,
} = {}) {
  if (!isObj(input)) throw new Error('enqueueSelectedRunJobs requires an input object.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`enqueueSelectedRunJobs: invalid nowIso "${nowIso}".`);
  if (!Array.isArray(input.job_ids) || input.job_ids.length === 0 || input.job_ids.some(id => !isUsableJobId(id))) {
    throw new Error('enqueueSelectedRunJobs requires a non-empty array of usable job_ids.');
  }
  if (input.submission_authorized === true) {
    throw new Error('selection_never_authorizes_submit: Batch job selection only authorizes preparation and form-filling, never final submission.');
  }

  const resolvedRoot = path.resolve(root);
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const runsDir = assertWorkspacePathSafe(resolvedRoot, path.join('logs', 'runs'), { home, label: 'runs directory' });
    fs.mkdirSync(runsDir, { recursive: true });
    refuseSymlink(runsDir, resolvedRoot, home);

    const appLoaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const skipLoaded = readValidatedSkippedJobs(resolvedRoot, { home });
    const existingCpLoaded = readValidatedSessionCheckpointFile(resolvedRoot, { home });
    const existingCp = existingCpLoaded.doc;

    const runId = input.run_id !== undefined
      ? String(input.run_id).trim()
      : (existingCp?.run_id || nowIso.slice(0, 10));
    if (!RUN_ID_RE.test(runId)) {
      throw new Error(`enqueueSelectedRunJobs: invalid run_id "${runId}"; expected YYYY-MM-DD.`);
    }
    if (existingCp && existingCp.run_id === runId && (existingCp.phase === 'finished' || existingCp.phase === 'aborted')) {
      throw new Error(`cannot_enqueue_closed_run: Run "${runId}" is already "${existingCp.phase}".`);
    }

    const existingRunLoaded = readValidatedDailyRunFile(resolvedRoot, runId, { home });
    const existingRun = existingRunLoaded.doc;
    if (existingRun && (existingRun.status === 'completed' || existingRun.status === 'aborted')) {
      throw new Error(`cannot_enqueue_closed_run: Daily run "${runId}" is already "${existingRun.status}".`);
    }

    const ledgerMap = new Map();
    for (const raw of appLoaded.records) {
      if (isObj(raw) && isUsableJobId(raw.job_id)) {
        ledgerMap.set(normalizeJobIdKey(raw.job_id), normalizeApplicationRecord(raw));
      }
    }
    const skippedKeys = new Set(
      skipLoaded.records
        .filter(s => isObj(s) && isUsableJobId(s.job_id))
        .map(s => normalizeJobIdKey(s.job_id)),
    );

    const cvLoadedForEnqueue = readValidatedCvRegistry(resolvedRoot, { home });
    const cvRegForEnqueue = cvLoadedForEnqueue.exists ? cvLoadedForEnqueue.registry : null;
    const requestedCanonicalIds = [];
    const seenRequestedKeys = new Set();
    for (const rawId of input.job_ids) {
      const key = normalizeJobIdKey(rawId);
      if (seenRequestedKeys.has(key)) continue;
      seenRequestedKeys.add(key);

      const rec = ledgerMap.get(key);
      if (!rec) {
        throw new Error(`job_not_found_in_ledger: Job "${rawId}" does not exist in logs/applications-log.json. Triage or record it before enqueueing.`);
      }
      const recOwn = classifyApplicationOwnership(rec, cvRegForEnqueue);
      if (!recOwn.isOwner) {
        throw new Error(`third_party_blocked: Refusing to enqueue third-party or unverified record "${rec.job_id}" (${recOwn.reason}).`);
      }
      if (SUBMITTED_STATUS_SET.has(rec.status)) {
        throw new Error(`already_submitted: Job "${rec.job_id}" already has submitted status "${rec.status}".`);
      }
      if (rec.submission_uncertain === true) {
        throw new Error(`reservation_active: Job "${rec.job_id}" has an unresolved submission_uncertain reservation and cannot be re-enqueued.`);
      }
      if (skippedKeys.has(key) || rec.status === 'skipped' || rec.status === 'dry_run' || rec.status === 'failed' || rec.status === 'aborted') {
        throw new Error(`ineligible_job_status: Job "${rec.job_id}" has status "${rec.status}" (or is in logs/skipped-jobs.json) and cannot be enqueued.`);
      }
      if (typeof rec.match_score === 'number' && rec.match_score < 5) {
        throw new Error(`tier_c_rejected: Job "${rec.job_id}" is Tier C (match_score=${rec.match_score} < 5.0) and cannot be enqueued.`);
      }

      const gate = evaluatePreSubmitGate(resolvedRoot, {
        job_id: rec.job_id,
        company: rec.company,
        title: rec.title,
        platform: rec.platform,
        url: rec.url,
      }, { home, nowIso, sourceRoot, recordsOverride: appLoaded.records });

      const candViolation = gate.violations.find(v =>
        v.code === 'blacklisted_employer' ||
        v.code === 'blacklisted_domain' ||
        v.code === 'platform_disabled' ||
        v.code.startsWith('duplicate_'),
      );
      if (candViolation) {
        throw new Error(`pre_submit_ineligible: Job "${rec.job_id}" blocked by ${candViolation.code}: ${candViolation.message}`);
      }

      requestedCanonicalIds.push(rec.job_id);
    }

    const derived = deriveRunCountsFromLedger(resolvedRoot, runId, {
      home,
      sourceRoot,
      nowIso,
      recordsOverride: appLoaded.records,
      skippedOverride: skipLoaded.records,
    });
    const baseCp = existingCp && existingCp.run_id === runId ? existingCp : null;
    const mergedQueueInput = [...(baseCp?.queue || []), ...requestedCanonicalIds];
    const reconciled = reconcileCheckpointQueueWithLedger(
      mergedQueueInput,
      baseCp?.processed_job_ids || [],
      derived,
    );

    const batchSelection = isNonEmptyString(input.batch_selection)
      ? input.batch_selection.trim()
      : (baseCp?.batch_selection || `APPLY ${requestedCanonicalIds.join(',')}`);

    const nextAction = reconciled.queue.length > 0
      ? `Prepare and fill queued job: ${reconciled.queue[0]} (selection authorizes prep/fill only; stop before Submit for Live DOM Read-Back and explicit per-job APPROVE).`
      : 'No eligible jobs remaining in queue.';

    const nextCpDoc = {
      kind: 'session_checkpoint',
      version: 1,
      run_id: runId,
      updated_at: nowIso,
      phase: 'applying',
      workflow_mode: baseCp?.workflow_mode || 'batch_review_first',
      dry_run: derived.dry_run,
      approval_mode: 'approve_before_submit',
      submission_authorized: false,
      approval_expired_on_resume: Boolean(baseCp?.approval_expired_on_resume),
      caps: derived.caps,
      processed_job_ids: reconciled.processed_job_ids,
      queue: reconciled.queue,
      awaiting_owner: baseCp?.awaiting_owner || [],
      batch_selection: batchSelection,
      consecutive_errors: baseCp?.consecutive_errors ?? 0,
      next_action: nextAction,
      notes: input.notes !== undefined ? String(input.notes) : (baseCp?.notes ?? ''),
    };

    const cpCheck = validateSessionCheckpoint(nextCpDoc);
    if (!cpCheck.valid) {
      throw new Error(`Invalid session checkpoint on enqueue: ${cpCheck.errors.join('; ')}`);
    }

    const nextRunDoc = {
      run_id: runId,
      started_at: existingRun?.started_at ?? baseCp?.updated_at ?? nowIso,
      finished_at: null,
      dry_run: derived.dry_run,
      status: 'running',
      counts: derived.counts,
      platforms: [...new Set([...(existingRun?.platforms || []), ...derived.platforms_seen])],
      errors: Array.isArray(existingRun?.errors) ? [...existingRun.errors] : [],
      steps: [
        ...(existingRun?.steps || []),
        {
          at: nowIso,
          step: 'mission_control_queue_selected',
          detail: `${batchSelection} -> enqueued=[${requestedCanonicalIds.join(', ')}] (submission_authorized=false)`,
        },
      ],
      notes: existingRun?.notes ?? '',
    };

    const runCheck = validateDailyRun(nextRunDoc);
    if (!runCheck.valid) {
      throw new Error(`Invalid daily run document on enqueue: ${runCheck.errors.join('; ')}`);
    }

    commitTwoFileLedgerTransaction(resolvedRoot, {
      operation: 'run_enqueue',
      nowIso,
      home,
      file1Rel: existingCpLoaded.rel_path,
      file1Path: existingCpLoaded.path,
      file1Exists: existingCpLoaded.exists,
      file1OldRaw: existingCpLoaded.raw,
      file1NewContent: JSON.stringify(nextCpDoc, null, 2) + '\n',
      file2Rel: existingRunLoaded.rel_path,
      file2Path: existingRunLoaded.path,
      file2Exists: existingRunLoaded.exists,
      file2OldRaw: existingRunLoaded.raw,
      file2NewContent: JSON.stringify(nextRunDoc, null, 2) + '\n',
      _testHooks,
    });

    return {
      enqueued: true,
      run_id: runId,
      submission_authorized: false,
      batch_selection: batchSelection,
      enqueued_job_ids: requestedCanonicalIds,
      queue: nextCpDoc.queue,
      checkpoint_path: existingCpLoaded.path,
      run_path: existingRunLoaded.path,
      checkpoint: nextCpDoc,
      run: nextRunDoc,
    };
  });
}

// ---------------- Stage 6 (T12.3): Context-Aware CV Selection & Preparation Verification ----------------

export const BANNED_AI_CLICHES = Object.freeze([
  'delve',
  'testament',
  'tapestry',
  'spearheaded',
  'synergy',
  'thrilled to apply',
  'fast-paced environment',
  'moreover',
  'furthermore',
  'leveraged',
  'orchestrated',
  'passionate about',
  'dynamic environment',
  'proven track record',
  'hit the ground running',
  'deeply excited',
  'results-driven',
  'seasoned professional',
  'dynamic team player',
]);

const PREP_BANNED_AI_CLICHES = BANNED_AI_CLICHES;

function stripHtmlTagsForVerify(html) {
  return stripMarkupTags(stripHtmlBlocks(String(html || ''), ['style', 'script']), ' ')
    .replace(/&mdash;|&#8212;|&#x2014;/gi, '—')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findBannedClichesInText(plainText) {
  const found = [];
  const text = String(plainText || '');
  for (const phrase of PREP_BANNED_AI_CLICHES) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'i');
    if (re.test(text)) found.push(phrase);
  }
  return found;
}

function verifyPreparationArtifactFile(filePath, resolvedRoot, home) {
  refuseSymlink(filePath, resolvedRoot, home);
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    return { name: path.basename(filePath), errors: [`${path.basename(filePath)}: must be a regular non-symlink file.`] };
  }
  const name = path.basename(filePath);
  const ext = path.extname(name).toLowerCase();
  const buf = fs.readFileSync(filePath);
  const errors = [];

  if (buf.length === 0) {
    errors.push(`${name}: file is empty (0 bytes).`);
    return { name, errors };
  }

  if (ext === '.pdf') {
    if (buf.subarray(0, 5).toString('utf8') !== '%PDF-') {
      errors.push(`${name}: invalid PDF header (does not start with %PDF-).`);
    }
    const tail = buf.subarray(Math.max(0, buf.length - 2048)).toString('latin1');
    if (!/%%EOF\b/.test(tail)) {
      errors.push(`${name}: corrupted PDF structure (missing %%EOF marker).`);
    }
    if (buf.length > 5 * 1024 * 1024) {
      errors.push(`${name}: PDF size (${Math.round(buf.length / 1024)} KB) exceeds 5 MB ATS limit.`);
    }
    try {
      const extRes = extractPdfText(buf, { maxInputBytes: 5 * 1024 * 1024 });
      if (!extRes.ok || (extRes.char_count || 0) < 20) {
        errors.push(`${name}: PDF text extraction produced insufficient readable text (${extRes.char_count || 0} chars).`);
      }
      if (/\{\{[A-Za-z0-9_]+\}\}/.test(extRes.text || '')) {
        errors.push(`${name}: unresolved template placeholder(s) found inside PDF text.`);
      }
    } catch (pdfErr) {
      errors.push(`${name}: ${pdfErr instanceof Error ? pdfErr.message : String(pdfErr)}`);
    }
    return { name, errors };
  }

  if (/^resume\.(?:html|htm|md)$/i.test(name)) {
    errors.push(`${name}: HTML and Markdown resume deliverables are disallowed under the PDF-only contract.`);
    return { name, errors };
  }

  const rawText = buf.toString('utf8');
  if (/\{\{[A-Za-z0-9_]+\}\}/.test(rawText)) {
    const matches = rawText.match(/\{\{[A-Za-z0-9_]+\}\}/g) || [];
    errors.push(`${name}: unresolved template placeholder(s): ${[...new Set(matches)].join(', ')}.`);
  }

  const isNotesOrDossier = /^(?:tailoring-notes|interview-dossier)\b/i.test(name);
  const isOutreachDraft = /^(?:outreach-draft|followup-draft)\b/i.test(name);

  if (!isNotesOrDossier) {
    let prose = rawText;
    let fullPlain = rawText;
    if (ext === '.html' || ext === '.htm' || (ext === '.doc' && /<html|<body/i.test(rawText))) {
      const bodyWithoutTitle = rawText.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, ' ');
      const proseMatches = [...bodyWithoutTitle.matchAll(/<(?:p|li)\b[^>]*>([\s\S]*?)<\/(?:p|li)>/gi)];
      prose = proseMatches.map(m => stripHtmlTagsForVerify(m[1])).join('\n') || stripHtmlTagsForVerify(bodyWithoutTitle);
      fullPlain = stripHtmlTagsForVerify(bodyWithoutTitle);
    } else {
      const nonHeadingLines = rawText
        .split(/\r?\n/)
        .filter(l => !/^\s*(?:#{1,6}\s|\*\*[^*]+—[^*]+\*\*)/.test(l));
      prose = nonHeadingLines.join('\n');
    }

    const cliches = findBannedClichesInText(fullPlain);
    if (cliches.length > 0) {
      errors.push(`${name}: banned AI cliché(s) found: ${cliches.join(', ')}.`);
    }
    if (prose.includes('—')) {
      errors.push(`${name}: prose em-dash (—) detected inside paragraph/bullet text.`);
    }
  }

  if (isOutreachDraft) {
    const words = rawText.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      errors.push(`${name}: outreach draft is empty (0 words).`);
    } else if (words.length > 75) {
      errors.push(`${name}: outreach word cap exceeded (${words.length}/75 words).`);
    }
  }

  return { name, errors };
}

export function computeCanonicalResumeFolderRel(company, title, jobId) {
  if (!isUsableJobId(jobId)) {
    throw new Error('computeCanonicalResumeFolderRel requires a non-empty jobId.');
  }
  const cSlug = slugifySegment(company) || 'company';
  const tSlug = slugifySegment(title) || 'role';
  const jSlug = slugifySegment(jobId) || 'job';
  let folderSlug = `${cSlug}-${tSlug}-${jSlug}`;
  // Prevent owner folder slugs from ever colliding with reserved third-party `logs/resumes/cv-<slug>/` namespace
  if (/^cv(?:-|$)/i.test(folderSlug)) {
    folderSlug = `job-${folderSlug}`;
  }
  return `logs/resumes/${folderSlug}`;
}

export function selectBestOwnerCvVersion(root, candidate = {}, {
  home = os.homedir(),
} = {}) {
  if (!isObj(candidate)) {
    throw new Error('selectBestOwnerCvVersion requires a candidate object.');
  }
  const resolvedRoot = path.resolve(root);
  const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
  const prefs = readWorkspaceTargetingPreferences(resolvedRoot, { home });

  const targetJobKey = isUsableJobId(candidate.job_id) ? normalizeJobIdKey(candidate.job_id) : null;
  const targetAppId = isUsableJobId(candidate.job_id) ? computeApplicationId(candidate.job_id) : null;
  const reqPersona = isNonEmptyString(candidate.persona_id)
    ? candidate.persona_id.trim().toLowerCase()
    : (prefs.active_persona ? prefs.active_persona.toLowerCase() : null);
  const reqLang = isNonEmptyString(candidate.language)
    ? candidate.language.trim().toLowerCase()
    : 'en';
  const candSkills = (Array.isArray(candidate.matched_skills) ? candidate.matched_skills : [])
    .filter(isNonEmptyString)
    .map(s => s.trim().toLowerCase());
  const missingSkills = (Array.isArray(candidate.missing_skills) ? candidate.missing_skills : [])
    .filter(isNonEmptyString)
    .map(s => s.trim());
  const titleTokens = slugifySegment(candidate.title || '')
    .split('-')
    .filter(t => t.length >= 2);

  let thirdPartyExcluded = 0;
  const scored = [];
  const byId = new Map();
  for (const v of cvLoaded.registry.versions) {
    if (isObj(v) && isNonEmptyString(v.cv_version_id)) {
      byId.set(v.cv_version_id.trim(), v);
    }
  }

  for (const v of cvLoaded.registry.versions) {
    if (!isObj(v) || !isNonEmptyString(v.cv_version_id)) continue;
    if (!classifyCvRegistryEntryOwnership(v, byId).isOwner) {
      thirdPartyExcluded++;
      continue;
    }
    if (isNonEmptyString(v.local_ref_rel)) {
      try {
        const fullRef = assertWorkspacePathSafe(resolvedRoot, v.local_ref_rel, { home, label: 'CV local_ref_rel' });
        if (!fs.existsSync(fullRef)) continue;
      } catch {
        continue;
      }
    }

    let score = 0;
    let exactJobMatch = false;
    const metaTargetJob = v.tailoring_metadata?.target_job_id;
    if (
      (targetJobKey && isUsableJobId(metaTargetJob) && normalizeJobIdKey(metaTargetJob) === targetJobKey) ||
      (targetAppId && Array.isArray(v.application_ids) && v.application_ids.includes(targetAppId))
    ) {
      score += 100;
      exactJobMatch = true;
    }

    if (reqPersona && isNonEmptyString(v.persona_id) && v.persona_id.trim().toLowerCase() === reqPersona) {
      score += 25;
    }
    if (isNonEmptyString(v.language) && v.language.trim().toLowerCase() === reqLang) {
      score += 15;
    }

    const vSkills = new Set([
      ...((v.tailoring_metadata?.emphasized_skills || []).map(s => String(s).trim().toLowerCase())),
      ...slugifySegment(v.label || '').split('-'),
    ]);
    let skillPoints = 0;
    for (const sk of candSkills) {
      if (vSkills.has(sk) || [...vSkills].some(vs => vs.includes(sk) || sk.includes(vs))) {
        skillPoints += 5;
      }
    }
    score += Math.min(20, skillPoints);

    const roleTokens = new Set(
      slugifySegment(`${v.tailoring_metadata?.target_role || ''} ${v.label || ''}`)
        .split('-')
        .filter(t => t.length >= 2),
    );
    let rolePoints = 0;
    for (const tk of titleTokens) {
      if (roleTokens.has(tk)) rolePoints += 2;
    }
    score += Math.min(10, rolePoints);

    const afterPct = v.ats_metrics?.keyword_match_after_pct;
    if (typeof afterPct === 'number' && Number.isFinite(afterPct)) {
      score += Math.round((Math.max(0, Math.min(100, afterPct)) / 100) * 10);
    }
    const hyg = v.ats_metrics?.hygiene_score;
    if (typeof hyg === 'number' && Number.isFinite(hyg)) {
      score += Math.round((Math.max(0, Math.min(100, hyg)) / 100) * 10);
    }

    scored.push({
      cv_version_id: v.cv_version_id,
      score,
      exact_job_match: exactJobMatch,
      version: v,
    });
  }

  scored.sort((a, b) =>
    (b.score - a.score) ||
    (Number(b.exact_job_match) - Number(a.exact_job_match)) ||
    ((b.version.version_number || 0) - (a.version.version_number || 0)) ||
    a.cv_version_id.localeCompare(b.cv_version_id),
  );

  const best = scored[0] || null;
  let tailoringRecommended = false;
  let tailoringReason = 'existing_owner_cv_matches_context';

  if (!best) {
    tailoringRecommended = true;
    tailoringReason = 'no_registered_owner_cv';
  } else if (best.exact_job_match) {
    tailoringRecommended = false;
    tailoringReason = 'exact_job_tailored_cv_registered';
  } else if (missingSkills.length > 0) {
    tailoringRecommended = true;
    tailoringReason = 'missing_skills_require_tailored_framing';
  } else if (typeof candidate.match_score === 'number' && candidate.match_score >= 8 && best.version.kind === 'generic') {
    tailoringRecommended = true;
    tailoringReason = 'tier_a_role_benefits_from_tailored_cv';
  }

  return {
    selected_cv_version_id: best ? best.cv_version_id : null,
    selected_version: best ? best.version : null,
    selection_score: best ? best.score : null,
    exact_job_match: best ? best.exact_job_match : false,
    tailoring_recommended: tailoringRecommended,
    tailoring_reason: tailoringReason,
    candidate_count: scored.length,
    third_party_excluded: thirdPartyExcluded,
  };
}

export function prepareApplicationPackage(root, input, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  _testHooks = null,
} = {}) {
  if (!isObj(input)) throw new Error('prepareApplicationPackage requires an input object.');
  if (!isUsableJobId(input.job_id)) throw new Error('prepareApplicationPackage requires a non-empty job_id.');
  if (!isValidIsoDateTime(nowIso)) throw new Error(`prepareApplicationPackage: invalid nowIso "${nowIso}".`);

  for (const pctKey of ['ats_keyword_before_pct', 'ats_keyword_after_pct']) {
    const val = input[pctKey];
    if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 100)) {
      throw new Error(`prepareApplicationPackage: ${pctKey} must be a number in 0..100 or null.`);
    }
  }

  const requireReady = input.require_ready !== false;
  const resolvedRoot = path.resolve(root);

  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    assertNoIncompleteLedgerTransaction(resolvedRoot, { home });
    const appLoaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });

    const records = [...appLoaded.records];
    const jobKey = normalizeJobIdKey(input.job_id);
    const appIdx = records.findIndex(r => isUsableJobId(r.job_id) && normalizeJobIdKey(r.job_id) === jobKey);
    if (appIdx < 0) {
      throw new Error(`application_not_found: No application record exists for job_id "${input.job_id}". Record or triage it first.`);
    }
    const cvRegForPrep = cvLoaded.exists ? cvLoaded.registry : null;
    const cvByIdForPrep = new Map();
    if (cvRegForPrep) {
      for (const v of cvRegForPrep.versions) {
        if (isObj(v) && isNonEmptyString(v.cv_version_id)) {
          cvByIdForPrep.set(v.cv_version_id.trim(), v);
        }
      }
    }
    const existing = normalizeApplicationRecord(records[appIdx]);
    const existingPrepOwn = classifyApplicationOwnership(existing, cvRegForPrep);
    if (!existingPrepOwn.isOwner) {
      throw new Error(`third_party_blocked: Refusing to prepare owner application package for third-party or unverified record "${existing.job_id}" (${existingPrepOwn.reason}).`);
    }
    if (SUBMITTED_STATUS_SET.has(existing.status)) {
      throw new Error(`already_submitted: Application "${existing.job_id}" is already "${existing.status}"; refusing to overwrite preparation state.`);
    }
    if (existing.submission_uncertain === true) {
      throw new Error(`reservation_active: Application "${existing.job_id}" has an unresolved submission_uncertain reservation.`);
    }

    if (isNonEmptyString(input.folder_rel)) {
      const fCheck = validateSafeWorkspaceRelativePath(input.folder_rel, {
        allowThirdParty: false,
        label: 'application preparation folder',
      });
      if (!fCheck.valid) {
        throw new Error(fCheck.error);
      }
    }
    const rawFolderRel = isNonEmptyString(input.folder_rel)
      ? input.folder_rel.trim()
      : (existing.cv_tailoring?.tailored_folder_rel || computeCanonicalResumeFolderRel(existing.company, existing.title, existing.job_id));
    const folderPath = assertWorkspacePathSafe(resolvedRoot, rawFolderRel, {
      home,
      label: 'application preparation folder',
    });
    const normFolderRel = path.relative(resolvedRoot, folderPath).replace(/\\/g, '/');
    if (isThirdPartyCvPath(normFolderRel)) {
      throw new Error(`third_party_blocked: Refusing third-party CV path "${normFolderRel}" for owner application preparation.`);
    }

    // Validate explicit or existing owner CV version
    const explicitCvRequested = isNonEmptyString(input.cv_version_id);
    let linkedCvVersion = null;
    if (explicitCvRequested) {
      const reqId = input.cv_version_id.trim();
      const found = cvByIdForPrep.get(reqId);
      if (!found) {
        throw new Error(`cv_version_not_found: CV version "${reqId}" is not registered in logs/cv-versions.json.`);
      }
      const foundOwn = classifyCvRegistryEntryOwnership(found, cvByIdForPrep);
      if (!foundOwn.isOwner) {
        throw new Error(`third_party_blocked: Refusing to link third-party or unverified CV version "${reqId}" to owner application "${existing.job_id}" (${foundOwn.reason}).`);
      }
      linkedCvVersion = found;
    } else if (isNonEmptyString(existing.cv_version_id)) {
      const found = cvByIdForPrep.get(existing.cv_version_id.trim());
      if (found && classifyCvRegistryEntryOwnership(found, cvByIdForPrep).isOwner) {
        linkedCvVersion = found;
      }
    }

    const cvSelection = selectBestOwnerCvVersion(resolvedRoot, {
      job_id: existing.job_id,
      title: existing.title,
      persona_id: input.persona_id ?? existing.persona_id,
      language: input.language,
      matched_skills: existing.matched_skills,
      missing_skills: existing.missing_skills,
      match_score: existing.match_score,
    }, { home });

    if (isNonEmptyString(input.base_cv_version_id)) {
      const baseId = input.base_cv_version_id.trim();
      const baseFound = cvByIdForPrep.get(baseId);
      if (baseFound) {
        const baseOwn = classifyCvRegistryEntryOwnership(baseFound, cvByIdForPrep);
        if (!baseOwn.isOwner) {
          throw new Error(`third_party_blocked: Refusing third-party or unverified base_cv_version_id "${baseId}" (${baseOwn.reason}).`);
        }
      }
    }

    // Inspect and verify deliverable files inside folderPath
    const verifiedFiles = [];
    const artifactErrors = [];
    const missingRequired = [];
    let hasPrimaryResume = false;
    let hasTailoringNotes = false;

    if (!fs.existsSync(folderPath)) {
      missingRequired.push(`preparation folder "${normFolderRel}" does not exist`);
    } else {
      const dirStat = fs.lstatSync(folderPath);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        artifactErrors.push(`"${normFolderRel}" must be a regular non-symlink directory.`);
      } else {
        const entries = fs.readdirSync(folderPath).sort();
        const hasPdfInFolder = entries.some(e => /\.pdf$/i.test(e));
        let prepManifest = null;
        const prepManifestPath = path.join(folderPath, 'preparation-manifest.json');
        if (fs.existsSync(prepManifestPath)) {
          try {
            refuseSymlink(prepManifestPath, resolvedRoot, home);
            const parsedManifest = JSON.parse(fs.readFileSync(prepManifestPath, 'utf8'));
            if (isObj(parsedManifest)) prepManifest = parsedManifest;
          } catch { /* ignore */ }
        }
        for (const entryName of entries) {
          if (!/\.(?:html|htm|doc|txt|md|pdf)$/i.test(entryName)) continue;
          // Preserve pre-existing user-created resume.html / resume.md when not claimed by manifest and a PDF exists;
          // exclude them from resume selection rather than deleting user files.
          if (/^resume\.(?:html|htm|md)$/i.test(entryName) && hasPdfInFolder) {
            const claimedByManifest = Boolean(
              prepManifest?.artifacts?.resume_html?.endsWith(`/${entryName}`) ||
              prepManifest?.artifacts?.resume_md?.endsWith(`/${entryName}`),
            );
            if (!claimedByManifest) continue;
          }
          const fullFile = path.join(folderPath, entryName);
          const check = verifyPreparationArtifactFile(fullFile, resolvedRoot, home);
          verifiedFiles.push(entryName);
          if (check.errors.length > 0) {
            artifactErrors.push(...check.errors);
          }
          if (/\.pdf$/i.test(entryName)) {
            hasPrimaryResume = true;
          }
          if (/^tailoring-notes\.md$/i.test(entryName)) {
            hasTailoringNotes = true;
          }
        }
        if (!hasPrimaryResume) {
          missingRequired.push('missing primary PDF resume deliverable (*.pdf)');
        }
        if (!hasTailoringNotes) {
          missingRequired.push('missing tailoring-notes.md');
        }
      }
    }

    const packageReady = missingRequired.length === 0 && artifactErrors.length === 0;
    if (!packageReady && requireReady) {
      throw new Error(
        `preparation_package_incomplete: Application "${existing.job_id}" package at "${normFolderRel}" failed verification: ${[...missingRequired, ...artifactErrors].join('; ')}`,
      );
    }

    // Resolve auto-selected owner CV without creating a kind/is_tailored contradiction with Notion sync attribution.
    // When tailoring artifacts exist and only a generic owner CV was auto-selected, record it as base_cv_version_id
    // instead of attaching a generic CV as the tailored application's cv_version_id.
    let autoBaseCvId = null;
    if (!linkedCvVersion && cvSelection.selected_version) {
      const selected = cvSelection.selected_version;
      if (selected.kind === 'generic' && hasTailoringNotes) {
        autoBaseCvId = selected.cv_version_id;
      } else {
        linkedCvVersion = selected;
      }
    }

    if (linkedCvVersion && isNonEmptyString(input.base_cv_version_id)) {
      const reqBase = input.base_cv_version_id.trim();
      const regBase = isNonEmptyString(linkedCvVersion.base_cv_version_id)
        ? linkedCvVersion.base_cv_version_id.trim()
        : null;
      if (regBase !== null && regBase !== reqBase) {
        throw new Error(
          `base_cv_version_mismatch: Provided base_cv_version_id "${reqBase}" contradicts CV version "${linkedCvVersion.cv_version_id}" registry base "${regBase}".`,
        );
      }
      if (regBase === null && reqBase !== linkedCvVersion.cv_version_id.trim()) {
        throw new Error(
          `base_cv_version_mismatch: Provided base_cv_version_id "${reqBase}" contradicts root CV version "${linkedCvVersion.cv_version_id}".`,
        );
      }
    }
    if (isNonEmptyString(input.base_cv_version_id)) {
      const reqBase = input.base_cv_version_id.trim();
      if (!cvByIdForPrep.get(reqBase)) {
        throw new Error(`invalid_base_cv_version: base_cv_version_id "${reqBase}" is not registered in logs/cv-versions.json.`);
      }
    }

    const baseCvId = linkedCvVersion
      ? (isNonEmptyString(input.base_cv_version_id) ? input.base_cv_version_id.trim() : (linkedCvVersion.base_cv_version_id ?? null))
      : (input.base_cv_version_id !== undefined
        ? (isNonEmptyString(input.base_cv_version_id) ? input.base_cv_version_id.trim() : null)
        : (existing.cv_tailoring?.base_cv_version_id ?? autoBaseCvId ?? null));
    const atsBefore = input.ats_keyword_before_pct !== undefined
      ? input.ats_keyword_before_pct
      : (existing.cv_tailoring?.ats_keyword_before_pct ?? linkedCvVersion?.ats_metrics?.keyword_match_before_pct ?? null);
    const atsAfter = input.ats_keyword_after_pct !== undefined
      ? input.ats_keyword_after_pct
      : (existing.cv_tailoring?.ats_keyword_after_pct ?? linkedCvVersion?.ats_metrics?.keyword_match_after_pct ?? null);

    const cvTailoring = {
      is_tailored: linkedCvVersion
        ? linkedCvVersion.kind === 'tailored'
        : (hasTailoringNotes || Boolean(existing.cv_tailoring?.is_tailored)),
      base_cv_version_id: baseCvId,
      ats_keyword_before_pct: atsBefore,
      ats_keyword_after_pct: atsAfter,
      tailored_folder_rel: normFolderRel,
      tailoring_notes_rel: hasTailoringNotes ? `${normFolderRel}/tailoring-notes.md` : (existing.cv_tailoring?.tailoring_notes_rel ?? null),
    };

    const targetStatus = packageReady ? 'prepared' : existing.status;
    const stageHistory = [...existing.stage_history];
    if (packageReady && existing.status !== 'prepared') {
      assertChronologicalTimestamp(existing, nowIso, 'preparation timestamp');
      stageHistory.push({
        event_id: makeStageEventId('prp', 'prepared', nowIso, stageHistory.length),
        from_status: existing.status,
        to_status: 'prepared',
        at: nowIso,
        source: 'preparation',
        verified: true,
        notes: `Verified package in ${normFolderRel} (${verifiedFiles.join(', ')})`.slice(0, 200),
      });
    }

    const nextApp = normalizeApplicationRecord({
      ...existing,
      status: targetStatus,
      updated_at: nowIso,
      persona_id: input.persona_id !== undefined ? input.persona_id : existing.persona_id,
      cv_version_id: linkedCvVersion ? linkedCvVersion.cv_version_id : existing.cv_version_id,
      cv_tailoring: cvTailoring,
      stage_history: stageHistory,
      provenance: {
        ...existing.provenance,
        last_updated_by: 'cli_prepare',
      },
    });
    records[appIdx] = nextApp;

    const ledgerCheck = validateApplicationLedger(records);
    if (!ledgerCheck.valid) {
      throw new Error(`Invalid applications ledger during prepare: ${ledgerCheck.errors.join('; ')}`);
    }

    // If linkedCvVersion is in registry and does not yet include this application_id, update both files transactionally
    if (linkedCvVersion && !linkedCvVersion.application_ids.includes(nextApp.application_id)) {
      const nextRegistry = registerCvVersion(cvLoaded.registry, {
        ...linkedCvVersion,
        created_at: linkedCvVersion.created_at,
        updated_at: nowIso,
        application_ids: [...linkedCvVersion.application_ids, nextApp.application_id],
      });
      commitTwoFileLedgerTransaction(resolvedRoot, {
        operation: 'prepare_link_cv',
        nowIso,
        home,
        file1Rel: 'logs/cv-versions.json',
        file1Path: cvLoaded.path,
        file1Exists: cvLoaded.exists,
        file1OldRaw: cvLoaded.raw,
        file1NewContent: JSON.stringify(nextRegistry, null, 2) + '\n',
        file2Rel: 'logs/applications-log.json',
        file2Path: appLoaded.path,
        file2Exists: appLoaded.exists,
        file2OldRaw: appLoaded.raw,
        file2NewContent: JSON.stringify(records, null, 2) + '\n',
        _testHooks,
      });
    } else {
      persistValidatedLedger(resolvedRoot, records, { home, ledgerPath: appLoaded.path });
    }

    return {
      prepared: packageReady,
      submission_authorized: false,
      application_id: nextApp.application_id,
      job_id: nextApp.job_id,
      status: nextApp.status,
      folder_rel: normFolderRel,
      verified_files: verifiedFiles,
      missing_required: missingRequired,
      artifact_errors: artifactErrors,
      cv_version_id: nextApp.cv_version_id,
      cv_selection: cvSelection,
      cv_tailoring: nextApp.cv_tailoring,
      record: nextApp,
    };
  });
}

// ---------------- Stage 6 (T12.4): Deterministic Workflow & Post-Application Action Queue ----------------

export function computeCareerWorkflowQueue(root, {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
  jobId = null,
  personaId = null,
  language = 'en',
} = {}) {
  if (!isValidIsoDateTime(nowIso)) {
    throw new Error(`computeCareerWorkflowQueue: invalid nowIso "${nowIso}".`);
  }
  const resolvedRoot = path.resolve(root);
  const nowMs = Date.parse(nowIso);
  const blockers = [];
  const nextActions = [];

  // 1. Inspect lock, transaction journal, and circuit breaker (read-only)
  const lockInfo = inspectLedgerLock(resolvedRoot, { home, nowIso });
  if (lockInfo.locked) {
    blockers.push({
      code: lockInfo.corrupt ? 'corrupt_ledger_lock' : (lockInfo.stale ? 'stale_ledger_lock' : 'active_ledger_lock'),
      message: lockInfo.corrupt
        ? lockInfo.error
        : `Ledger lock is held by PID ${lockInfo.lock?.pid} (stale=${lockInfo.stale}, owner_alive=${lockInfo.owner_alive}).`,
      recommended_command: lockInfo.stale && lockInfo.owner_alive === false
        ? `veycraft career release-stale-lock --nonce ${lockInfo.lock?.nonce} --confirm-unlock`
        : 'veycraft career lock-status',
    });
  }

  const txInfo = inspectLedgerTransaction(resolvedRoot, { home });
  if (txInfo.pending) {
    blockers.push({
      code: 'incomplete_ledger_transaction',
      message: txInfo.corrupt
        ? txInfo.error
        : `Incomplete cross-file ledger transaction "${txInfo.transaction.tx_id}" (operation=${txInfo.transaction.operation}, stage=${txInfo.transaction.stage}).`,
      recommended_command: 'veycraft career recover-tx --confirm-rollback',
    });
  }

  let records = [];
  let skippedRecords = [];
  try {
    records = readValidatedApplicationsLedger(resolvedRoot, { home }).records;
  } catch (err) {
    blockers.push({
      code: 'corrupt_applications_ledger',
      message: err.message,
      recommended_command: 'veycraft verify logs/applications-log.json',
    });
  }

  try {
    skippedRecords = readValidatedSkippedJobs(resolvedRoot, { home }).records;
  } catch (err) {
    blockers.push({
      code: 'corrupt_skipped_jobs_ledger',
      message: err.message,
      recommended_command: 'veycraft verify logs/skipped-jobs.json',
    });
  }

  let cbDoc = null;
  try {
    cbDoc = readCircuitBreaker(resolvedRoot, { home });
  } catch (err) {
    blockers.push({
      code: 'corrupt_circuit_breaker',
      message: err.message,
      recommended_command: 'veycraft status',
    });
  }

  let cvRegistry = null;
  let cvRegistryCorrupt = false;
  try {
    const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
    cvRegistry = cvLoaded.exists ? cvLoaded.registry : null;
  } catch (err) {
    cvRegistryCorrupt = true;
    blockers.push({
      code: 'corrupt_cv_versions_registry',
      message: err.message,
      recommended_command: 'veycraft verify logs/cv-versions.json',
    });
  }

  const checkRecordOwnershipSafe = raw => {
    if (!isObj(raw)) return { isOwner: false, isThirdPartyOrAmbiguous: false };
    if (cvRegistryCorrupt) {
      const hasCvRef = (raw.cv_version_id !== undefined && raw.cv_version_id !== null && raw.cv_version_id !== '') ||
        (isObj(raw.cv_tailoring) && raw.cv_tailoring.base_cv_version_id !== undefined && raw.cv_tailoring.base_cv_version_id !== null && raw.cv_tailoring.base_cv_version_id !== '');
      if (hasCvRef) {
        return { isOwner: false, isThirdPartyOrAmbiguous: true, reason: 'corrupt_cv_versions_registry' };
      }
    }
    return classifyApplicationOwnership(raw, cvRegistry);
  };

  const activeCircuitBreakers = [];
  if (isObj(cbDoc?.platforms)) {
    for (const [plat, info] of Object.entries(cbDoc.platforms)) {
      if (isObj(info) && info.status === 'tripped' && isValidIsoDateTime(info.cooldown_until) && Date.parse(info.cooldown_until) > nowMs) {
        activeCircuitBreakers.push({
          platform: plat,
          cooldown_until: info.cooldown_until,
          trigger_signal: info.trigger_signal || null,
        });
        blockers.push({
          code: 'circuit_breaker_active',
          platform: plat,
          message: `Circuit breaker active for "${plat}" until ${info.cooldown_until} (${info.trigger_signal || 'anti-bot cooldown'}).`,
          recommended_command: 'veycraft status',
        });
      }
    }
  }

  // Unresolved submission_uncertain reservations (owner only)
  const uncertainReservations = [];
  for (const raw of records) {
    if (!isObj(raw) || !checkRecordOwnershipSafe(raw).isOwner) continue;
    if (raw.submission_uncertain === true) {
      const norm = normalizeApplicationRecord(raw);
      uncertainReservations.push({
        job_id: norm.job_id,
        application_id: norm.application_id,
        company: norm.company,
        title: norm.title,
        platform: norm.platform,
        updated_at: norm.updated_at,
      });
      blockers.push({
        code: 'unresolved_submission_uncertain',
        job_id: norm.job_id,
        message: `Application "${norm.job_id}" (${norm.company || 'Unknown'} - ${norm.title || 'Role'}) has submission_uncertain=true. Verify ATS confirmation receipt before submitting new applications.`,
        recommended_command: `veycraft career confirm-submit --job-id "${norm.job_id}" --receipt "<verified_receipt_quote>"`,
      });
    }
  }

  for (const b of blockers) {
    nextActions.push({
      priority: 'P0_BLOCKER',
      code: b.code,
      job_id: b.job_id || null,
      summary: b.message,
      recommended_command: b.recommended_command,
    });
  }

  // 2. Cap budget & preferences (read-only)
  const prefs = readWorkspaceTargetingPreferences(resolvedRoot, { home });
  const gate = evaluatePreSubmitGate(resolvedRoot, {}, { home, sourceRoot, nowIso, recordsOverride: records, cvRegistryOverride: cvRegistry });
  const dc = gate.checks.daily_cap;
  const capBudget = {
    dry_run: dc.dry_run,
    warmup_active: dc.warmup_active,
    today_counted: dc.today_counted,
    today_applied: dc.today_applied,
    today_submission_uncertain: dc.today_submission_uncertain,
    effective_cap: dc.effective_cap,
    remaining_today: Math.max(0, dc.effective_cap - dc.today_counted),
  };

  // 3. Active session checkpoint inspection (read-only)
  let activeRun = null;
  const checkpointJobOrder = new Map();
  const awaitingOwner = [];
  const cpPath = path.join(resolvedRoot, 'logs', 'runs', 'current-session-checkpoint.json');
  if (fs.existsSync(cpPath)) {
    try {
      const loadedCp = readValidatedSessionCheckpointFile(resolvedRoot, { home });
      const cp = loadedCp.doc;
      if (cp) {
        const derived = deriveRunCountsFromLedger(resolvedRoot, cp.run_id, {
          home,
          sourceRoot,
          nowIso,
          recordsOverride: records,
          skippedOverride: skippedRecords,
        });
        const reconciled = reconcileCheckpointQueueWithLedger(cp.queue, cp.processed_job_ids, derived, { requireTrackedInLedger: true });
        const inSync =
          JSON.stringify(cp.caps) === JSON.stringify(derived.caps) &&
          JSON.stringify(cp.queue) === JSON.stringify(reconciled.queue);

        activeRun = {
          run_id: cp.run_id,
          phase: cp.phase,
          workflow_mode: cp.workflow_mode,
          dry_run: cp.dry_run,
          submission_authorized: false,
          approval_expired_on_resume: Boolean(cp.approval_expired_on_resume),
          checkpoint_in_sync: inSync,
          queue: cp.queue,
          reconciled_queue: reconciled.queue,
          awaiting_owner: cp.awaiting_owner,
          next_action: cp.next_action,
        };

        reconciled.queue.forEach((id, idx) => checkpointJobOrder.set(normalizeJobIdKey(id), idx));
        for (const item of cp.awaiting_owner || []) {
          if (!derived.handled_job_keys.has(normalizeJobIdKey(item.job_id))) {
            awaitingOwner.push({ job_id: item.job_id, question: item.question, source: 'session_checkpoint' });
          }
        }

        if (cp.phase !== 'finished' && cp.phase !== 'aborted' && !inSync) {
          nextActions.push({
            priority: 'P1_ACTIVE_RUN',
            code: 'checkpoint_reconcile_needed',
            job_id: null,
            summary: `Session checkpoint for run "${cp.run_id}" is out of sync with ledger counts/queue; run resume reconciliation.`,
            recommended_command: `veycraft career run-resume --run-id ${cp.run_id}`,
          });
        }
      }
    } catch (err) {
      nextActions.push({
        priority: 'P0_BLOCKER',
        code: 'corrupt_session_checkpoint',
        job_id: null,
        summary: err.message,
        recommended_command: 'veycraft verify logs/runs/current-session-checkpoint.json',
      });
    }
  }

  // 4. Preparation queue & post-application tracking (owner records only)
  const preparationQueue = [];
  const overdueFollowUps = [];
  const activeInterviews = [];
  const activeAssessments = [];
  const silent14dHygiene = [];
  let thirdPartyExcluded = 0;

  for (const raw of records) {
    if (!isObj(raw) || !isUsableJobId(raw.job_id)) continue;
    const own = checkRecordOwnershipSafe(raw);
    if (!own.isOwner) {
      if (own.isThirdPartyOrAmbiguous) thirdPartyExcluded++;
      continue;
    }
    const norm = normalizeApplicationRecord(raw);
    const key = normalizeJobIdKey(norm.job_id);
    if (norm.submission_uncertain === true) continue;

    // Awaiting owner questions from needs_review records (supports both string and { question } items per schema)
    if (norm.status === 'needs_review' && Array.isArray(norm.open_questions) && norm.open_questions.length > 0) {
      for (const q of norm.open_questions) {
        const qText = isNonEmptyString(q)
          ? q.trim()
          : (isObj(q) && isNonEmptyString(q.question) ? q.question.trim() : null);
        if (qText && !awaitingOwner.some(a => normalizeJobIdKey(a.job_id) === key && a.question === qText)) {
          awaitingOwner.push({ job_id: norm.job_id, question: qText, source: 'application_ledger' });
        }
      }
    }

    // Preparation / apply candidates
    if (norm.status === 'prepared' || norm.status === 'discovered' || norm.status === 'needs_review') {
      const score = typeof norm.match_score === 'number' ? norm.match_score : null;
      if (score !== null && score < 5) continue;
      let cvRec = null;
      try {
        cvRec = selectBestOwnerCvVersion(resolvedRoot, {
          job_id: norm.job_id,
          title: norm.title,
          persona_id: personaId ?? norm.persona_id,
          language,
          matched_skills: norm.matched_skills,
          missing_skills: norm.missing_skills,
          match_score: score,
        }, { home });
      } catch {
        cvRec = null;
      }
      const canonicalFolderRel = computeCanonicalResumeFolderRel(norm.company, norm.title, norm.job_id);
      const folderRel = resolveSafeQueueRelativePath(resolvedRoot, norm.cv_tailoring?.tailored_folder_rel, canonicalFolderRel, { home, allowThirdParty: false });
      preparationQueue.push({
        job_id: norm.job_id,
        application_id: norm.application_id,
        company: norm.company,
        title: norm.title,
        platform: norm.platform,
        status: norm.status,
        match_score: score,
        in_active_run_queue: checkpointJobOrder.has(key),
        queue_order: checkpointJobOrder.has(key) ? checkpointJobOrder.get(key) : 999999,
        folder_rel: folderRel,
        cv_version_id: norm.cv_version_id ?? cvRec?.selected_cv_version_id ?? null,
        tailoring_recommended: cvRec ? cvRec.tailoring_recommended : true,
        tailoring_reason: cvRec ? cvRec.tailoring_reason : null,
      });
    }

    // Post-application tracking on submitted records
    if (SUBMITTED_STATUS_SET.has(norm.status)) {
      const canonicalFolderRel = computeCanonicalResumeFolderRel(norm.company, norm.title, norm.job_id);
      const folderRel = resolveSafeQueueRelativePath(resolvedRoot, norm.cv_tailoring?.tailored_folder_rel, canonicalFolderRel, { home, allowThirdParty: false });
      const appliedMs = isValidIsoDateTime(norm.applied_at) ? Date.parse(norm.applied_at) : null;
      const ageDays = appliedMs !== null ? Math.floor((nowMs - appliedMs) / DAY_MS) : null;

      if (Array.isArray(norm.interviews)) {
        for (const iv of norm.interviews) {
          if (isObj(iv) && (iv.status === 'invited' || iv.status === 'scheduled' || iv.status === 'rescheduled')) {
            const safeDossierRel = resolveSafeQueueRelativePath(resolvedRoot, iv.dossier_rel, `${folderRel}/interview-dossier.md`, { home, allowThirdParty: false });
            activeInterviews.push({
              job_id: norm.job_id,
              company: norm.company,
              title: norm.title,
              interview_id: iv.interview_id,
              stage: iv.stage,
              round: iv.round,
              status: iv.status,
              scheduled_at: iv.scheduled_at ?? null,
              dossier_rel: safeDossierRel,
            });
          }
        }
      }

      if (Array.isArray(norm.assessments)) {
        for (const asmt of norm.assessments) {
          if (isObj(asmt) && (asmt.status === 'assigned' || asmt.status === 'in_progress')) {
            const safeBlueprintRel = resolveSafeQueueRelativePath(resolvedRoot, asmt.blueprint_rel, `${folderRel}/assessment-blueprint.md`, { home, allowThirdParty: false });
            activeAssessments.push({
              job_id: norm.job_id,
              company: norm.company,
              title: norm.title,
              assessment_id: asmt.assessment_id,
              type: asmt.type,
              status: asmt.status,
              due_at: asmt.due_at ?? null,
              blueprint_rel: safeBlueprintRel,
            });
          }
        }
      }

      if (norm.status === 'applied' && ageDays !== null) {
        const fuStatus = norm.follow_up?.status || null;
        const followUpDone = fuStatus === 'sent' || fuStatus === 'closed' || fuStatus === 'not_needed' || /followup_sent:/i.test(norm.notes || '');
        if (ageDays >= 7 && !followUpDone) {
          const safeDraftRel = resolveSafeQueueRelativePath(resolvedRoot, norm.follow_up?.draft_rel, `${folderRel}/followup-draft.md`, { home, allowThirdParty: false });
          overdueFollowUps.push({
            job_id: norm.job_id,
            company: norm.company,
            title: norm.title,
            applied_at: norm.applied_at,
            age_days: ageDays,
            follow_up_status: fuStatus || 'overdue',
            followup_draft_rel: safeDraftRel,
          });
        }
        if (ageDays >= 14) {
          silent14dHygiene.push({
            job_id: norm.job_id,
            company: norm.company,
            title: norm.title,
            applied_at: norm.applied_at,
            age_days: ageDays,
            classification: 'silent_14d',
            note: '14+ days silent without logged employer response; never classified as confirmed rejection.',
          });
        }
      }
    }
  }

  preparationQueue.sort((a, b) =>
    (Number(b.in_active_run_queue) - Number(a.in_active_run_queue)) ||
    (a.queue_order - b.queue_order) ||
    (Number(b.status === 'prepared') - Number(a.status === 'prepared')) ||
    ((b.match_score ?? -1) - (a.match_score ?? -1)) ||
    a.job_id.localeCompare(b.job_id),
  );
  overdueFollowUps.sort((a, b) => (b.age_days - a.age_days) || a.job_id.localeCompare(b.job_id));
  silent14dHygiene.sort((a, b) => (b.age_days - a.age_days) || a.job_id.localeCompare(b.job_id));
  activeAssessments.sort((a, b) => String(a.due_at || '9999').localeCompare(String(b.due_at || '9999')) || a.job_id.localeCompare(b.job_id));
  activeInterviews.sort((a, b) => String(a.scheduled_at || '9999').localeCompare(String(b.scheduled_at || '9999')) || a.job_id.localeCompare(b.job_id));

  for (const item of awaitingOwner) {
    nextActions.push({
      priority: 'P1_ACTIVE_RUN',
      code: 'awaiting_owner_input',
      job_id: item.job_id,
      summary: `Awaiting owner answer for "${item.job_id}": ${item.question}`,
      recommended_command: `veycraft career record --job-id "${item.job_id}" --status prepared --notes "<confirmed_answer>"`,
    });
  }

  for (const item of preparationQueue) {
    const prio = item.in_active_run_queue ? 'P1_ACTIVE_RUN' : 'P2_PREPARATION';
    if (item.status !== 'prepared') {
      nextActions.push({
        priority: prio,
        code: item.in_active_run_queue ? 'prepare_queued_job' : 'prepare_discovered_job',
        job_id: item.job_id,
        summary: `Prepare & verify package for "${item.job_id}" (${item.company || 'Company'} - ${item.title || 'Role'}, score=${item.match_score ?? 'n/a'}) in ${item.folder_rel}.`,
        recommended_command: `veycraft career prepare --job-id "${item.job_id}"`,
      });
    } else if (capBudget.remaining_today > 0 && uncertainReservations.length === 0) {
      nextActions.push({
        priority: prio,
        code: item.in_active_run_queue ? 'fill_and_review_queued_job' : 'ready_for_application_fill',
        job_id: item.job_id,
        summary: `Package verified for "${item.job_id}" (CV=${item.cv_version_id || 'unlinked'}). Run pre-submit check, fill form, display Live DOM Read-Back Table, and wait for explicit per-job APPROVE.`,
        recommended_command: `veycraft pre-submit --job-id "${item.job_id}"`,
      });
    }
  }

  for (const asmt of activeAssessments) {
    nextActions.push({
      priority: 'P3_POST_APPLY',
      code: 'active_assessment_due',
      job_id: asmt.job_id,
      summary: `Active assessment (${asmt.type}, status=${asmt.status}, due=${asmt.due_at || 'unspecified'}) for "${asmt.job_id}" (${asmt.company}).`,
      recommended_command: `veycraft verify "${asmt.blueprint_rel}"`,
    });
  }

  for (const iv of activeInterviews) {
    nextActions.push({
      priority: 'P3_POST_APPLY',
      code: 'upcoming_interview_prep',
      job_id: iv.job_id,
      summary: `Active interview (round ${iv.round}: ${iv.stage}, status=${iv.status}, at=${iv.scheduled_at || 'TBD'}) for "${iv.job_id}" (${iv.company}).`,
      recommended_command: `veycraft verify "${iv.dossier_rel}"`,
    });
  }

  for (const fu of overdueFollowUps) {
    nextActions.push({
      priority: 'P3_POST_APPLY',
      code: 'follow_up_overdue_7d',
      job_id: fu.job_id,
      summary: `Follow-up overdue (${fu.age_days}d since applied_at) for "${fu.job_id}" (${fu.company}). Draft <=75-word DRAFT_ONLY follow-up in ${fu.followup_draft_rel}.`,
      recommended_command: `veycraft career transition --job-id "${fu.job_id}" --to applied --source follow_up_radar --follow-up-status drafted --draft-rel "${fu.followup_draft_rel}"`,
    });
  }

  for (const sl of silent14dHygiene) {
    nextActions.push({
      priority: 'P3_POST_APPLY',
      code: 'silent_14d_inbox_check',
      job_id: sl.job_id,
      summary: `Application "${sl.job_id}" (${sl.company}) is ${sl.age_days}d silent (silent_14d — never assumed rejected). Check inbox for unlogged reply.`,
      recommended_command: `veycraft career summary`,
    });
  }

  // Optional single-job CV selection lookup when --job-id is passed to `career next`
  let focusedCvSelection = null;
  if (isUsableJobId(jobId)) {
    const tKey = normalizeJobIdKey(jobId);
    const foundRec = records.find(r => isObj(r) && isUsableJobId(r.job_id) && normalizeJobIdKey(r.job_id) === tKey && checkRecordOwnershipSafe(r).isOwner);
    try {
      focusedCvSelection = selectBestOwnerCvVersion(resolvedRoot, {
        job_id: jobId,
        title: foundRec?.title || '',
        persona_id: personaId ?? foundRec?.persona_id ?? null,
        language,
        matched_skills: foundRec?.matched_skills || [],
        missing_skills: foundRec?.missing_skills || [],
        match_score: foundRec?.match_score ?? null,
      }, { home });
    } catch {
      focusedCvSelection = null;
    }
  }

  return {
    root: resolvedRoot,
    generated_at: nowIso,
    read_only: true,
    blockers,
    cap_budget: capBudget,
    active_run: activeRun,
    awaiting_owner: awaitingOwner,
    preparation_queue: preparationQueue,
    post_application: {
      overdue_follow_ups: overdueFollowUps,
      active_interviews: activeInterviews,
      active_assessments: activeAssessments,
      silent_14d_hygiene: silent14dHygiene,
    },
    focused_cv_selection: focusedCvSelection,
    third_party_excluded: thirdPartyExcluded,
    next_actions: nextActions,
  };
}
