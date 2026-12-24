// Auto-modularized from bin/career-intelligence.mjs (zero-dependency, strictly acyclic).
import path from 'node:path';
import os from 'node:os';
import { CAREER_WRITE_SUBCOMMANDS, inspectLedgerLock, inspectLedgerTransaction, recoverIncompleteLedgerTransaction, releaseStaleLedgerLock } from './ledger-tx.mjs';
import { confirmApplicationSubmission, recordApplication, recordSkippedJob, registerOwnerCvVersionForWorkspace, reserveApplicationSubmission, transitionApplicationStage } from './lifecycle-and-gate.mjs';
import { computeCareerWorkflowQueue, enqueueSelectedRunJobs, finishDailyRun, prepareApplicationPackage, resumeSessionCheckpoint, startOrUpdateDailyRun, triageJobForWorkflow, writeSessionCheckpoint } from './workflow.mjs';

// ---------------- Scoped CLI Adapter for Career Write & Pre-Submit Commands (T11.5) ----------------

function parseScopedCareerFlags(argv, { booleans = [], values = [] } = {}) {
  const boolSet = new Set(['--json', '--help', '-h', ...booleans]);
  const valSet = new Set(values);
  const out = { json: false, help: false };
  const toCamel = flag => flag.replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      out.help = true;
      continue;
    }
    if (a === '--json') {
      out.json = true;
      continue;
    }
    if (boolSet.has(a)) {
      out[toCamel(a)] = true;
      continue;
    }
    const eqIdx = a.indexOf('=');
    if (eqIdx > 0) {
      const k = a.slice(0, eqIdx);
      const v = a.slice(eqIdx + 1);
      if (valSet.has(k)) {
        out[toCamel(k)] = v;
        continue;
      }
      throw new Error(`Unknown option "${k}" for career command. Run with --help for usage.`);
    }
    if (valSet.has(a)) {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error(`Option "${a}" requires a value.`);
      }
      out[toCamel(a)] = next;
      continue;
    }
    if (a.startsWith('-')) {
      throw new Error(`Unknown option "${a}" for career command. Run with --help for usage.`);
    }
    throw new Error(`Unexpected positional argument "${a}". Pass named flags instead (run with --help).`);
  }
  return out;
}

function parseOptionalNumberFlag(raw, name) {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) throw new Error(`${name} must be a valid finite number.`);
  return num;
}

function parseOptionalIntFlag(raw, name) {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num)) throw new Error(`${name} must be an integer.`);
  return num;
}

function parseCsvFlag(raw) {
  if (raw === undefined) return undefined;
  return String(raw).split(',').map(s => s.trim()).filter(Boolean);
}

export function formatCareerWriteHelp(sub = null) {
  const lines = [
    'Usage: veycraft career <subcommand> [options]',
    '',
    'Deterministic Ledger Lifecycle, Workflow Orchestrator & CV Registry Subcommands (local-only; zero external writes):',
    '  record --job-id <id> [--status <discovered|prepared|dry_run|skipped|needs_review|failed|aborted>] [--company <c>] [--title <t>] [--platform <p>] [--url <u>] [--match-score <0-10>] [--notes <txt>] [--json]',
    '  reserve --job-id <id> [--company <c>] [--title <t>] [--platform <p>] [--url <u>] [--notes <txt>] [--json]',
    '  confirm-submit --job-id <id> --receipt "<quote>" [--applied-at <iso>] [--url <u>] [--screenshot <path>] [--cv-version-id <id>] [--json]',
    '  transition --job-id <id> --to <interview|assessment|offer|rejected|withdrawn> [--source <src>] [--at <iso>] [--notes <txt>] [--stage <iv_stage>] [--round <n>] [--scheduled-at <iso>] [--assessment-type <type>] [--due-at <iso>] [--follow-up-status <st>] [--json]',
    '  skip --job-id <id> --reason <ghost_or_expired|mismatch|dealbreaker|blacklisted_employer|duplicate_cross_channel|below_min_match_score> --skip-reason "<text<=160>" [--company <c>] [--title <t>] [--platform <p>] [--url <u>] [--match-score <0-10>] [--json]',
    '  cv-register --id <cv_id> --label "<label>" --kind <generic|tailored> --file <workspace_rel_path> [--version-number <n>] [--base-id <id>] [--persona <id>] [--lang <code>] [--target-role <role>] [--link-job-id <job_id>] [--ats-before <pct>] [--ats-after <pct>] [--json]',
    '  run-start [--run-id <YYYY-MM-DD>] [--workflow-mode <batch_review_first|direct_auto>] [--platforms <csv>] [--notes <txt>] [--json]',
    '  run-triage --job-id <id> --company <c> --title <t> --match-score <0-10> [--platform <p>] [--url <u>] [--matched-skills <csv>] [--missing-skills <csv>] [--dealbreaker <reason>] [--ghost] [--run-id <YYYY-MM-DD>] [--notes <txt>] [--json]',
    '  run-enqueue --job-ids <csv> [--batch-selection "<label>"] [--run-id <YYYY-MM-DD>] [--json]',
    '  prepare --job-id <id> [--folder <workspace_rel_dir>] [--cv-version-id <id>] [--base-cv-version-id <id>] [--persona <id>] [--lang <code>] [--ats-before <pct>] [--ats-after <pct>] [--require-ready] [--json]',
    '  run-checkpoint [--run-id <YYYY-MM-DD>] [--phase <phase>] [--next-action "<txt>"] [--awaiting-job-id <id> --awaiting-question "<q>"] [--clear-awaiting-job-id <id>] [--consecutive-errors <n>] [--notes <txt>] [--json]',
    '  run-resume [--run-id <YYYY-MM-DD>] [--json]',
    '  run-finish [--run-id <YYYY-MM-DD>] [--status <completed|aborted>] [--error "<reason>"] [--notes <txt>] [--json]',
    '  next [--job-id <id>] [--persona <id>] [--lang <code>] [--json]',
    '  lock-status [--json]',
    '  release-stale-lock --nonce <nonce> --confirm-unlock [--json]',
    '  recover-tx --confirm-rollback [--json]',
  ];
  if (sub) return [`Help for \`veycraft career ${sub}\`:`, '', ...lines];
  return lines;
}

export function runCareerWriteCli(root, subcommand, argv = [], {
  home = os.homedir(),
  sourceRoot = null,
  nowIso = new Date().toISOString(),
} = {}) {
  const sub = String(subcommand || '').toLowerCase();

  if (sub === 'lock-status') {
    const flags = parseScopedCareerFlags(argv);
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    const lock = inspectLedgerLock(root, { home, nowIso });
    const tx = inspectLedgerTransaction(root, { home });
    const data = { root, lock, transaction: tx };
    const lines = [
      `Ledger Lock:         ${lock.locked ? `LOCKED (pid=${lock.lock?.pid ?? 'corrupt'}, stale=${lock.stale}, owner_alive=${lock.owner_alive}, nonce=${lock.lock?.nonce ?? 'n/a'})` : 'unlocked'}`,
      `Pending Transaction: ${tx.pending ? `INCOMPLETE (tx_id=${tx.transaction?.tx_id ?? 'corrupt'}, stage=${tx.transaction?.stage ?? 'corrupt'})` : 'none (clean)'}`,
    ];
    return { json: flags.json, exitCode: 0, data, lines };
  }

  if (sub === 'release-stale-lock') {
    const flags = parseScopedCareerFlags(argv, { booleans: ['--confirm-unlock'], values: ['--nonce'] });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    if (!flags.nonce) {
      throw new Error('Usage: veycraft career release-stale-lock --nonce <nonce> --confirm-unlock [--json]');
    }
    const res = releaseStaleLedgerLock(root, {
      home,
      nowIso,
      expectedNonce: flags.nonce,
      confirmedExplicitRecovery: Boolean(flags.confirmUnlock),
    });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [`Released Stale Ledger Lock: ${res.path} (dead PID=${res.released_pid})`],
    };
  }

  if (sub === 'recover-tx') {
    const flags = parseScopedCareerFlags(argv, { booleans: ['--confirm-rollback'] });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    const res = recoverIncompleteLedgerTransaction(root, {
      home,
      nowIso,
      confirmRollback: Boolean(flags.confirmRollback),
    });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [`Recovered Incomplete Transaction: ${res.tx_id} (${res.restored.map(r => `${r.rel_path}:${r.action}`).join(', ')})`],
    };
  }

  if (sub === 'record') {
    const flags = parseScopedCareerFlags(argv, {
      booleans: ['--third-party'],
      values: [
        '--job-id', '--status', '--company', '--title', '--platform', '--url',
        '--location', '--apply-type', '--source-channel', '--work-mode', '--employment-type',
        '--match-score', '--matched-skills', '--missing-skills', '--persona', '--notes', '--screenshot', '--run-id',
      ],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    if (!flags.jobId) {
      throw new Error('Usage: veycraft career record --job-id <id> [--status <discovered|prepared|dry_run|skipped|needs_review|failed|aborted>] [options]');
    }
    const res = recordApplication(root, {
      job_id: flags.jobId,
      status: flags.status || 'discovered',
      company: flags.company,
      title: flags.title,
      platform: flags.platform,
      url: flags.url,
      location: flags.location,
      apply_type: flags.applyType,
      source_channel: flags.sourceChannel,
      work_mode: flags.workMode,
      employment_type: flags.employmentType,
      match_score: parseOptionalNumberFlag(flags.matchScore, '--match-score'),
      matched_skills: parseCsvFlag(flags.matchedSkills),
      missing_skills: parseCsvFlag(flags.missingSkills),
      persona_id: flags.persona,
      notes: flags.notes,
      screenshot: flags.screenshot,
      run_id: flags.runId,
      third_party_subject: Boolean(flags.thirdParty),
    }, { home, nowIso, sourceRoot });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [`Application ${res.action}: ${res.job_id} (${res.application_id}) -> status=${res.status}`],
    };
  }

  if (sub === 'reserve') {
    const flags = parseScopedCareerFlags(argv, {
      values: ['--job-id', '--company', '--title', '--platform', '--url', '--apply-type', '--notes'],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    if (!flags.jobId) {
      throw new Error('Usage: veycraft career reserve --job-id <id> [--company <c>] [--title <t>] [--platform <p>] [--url <u>] [--json]');
    }
    const res = reserveApplicationSubmission(root, {
      job_id: flags.jobId,
      company: flags.company,
      title: flags.title,
      platform: flags.platform,
      url: flags.url,
      apply_type: flags.applyType,
      notes: flags.notes,
    }, { home, nowIso, sourceRoot });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [
        `Reserved Submission: ${res.job_id} (${res.application_id}) -> status=needs_review, submission_uncertain=true`,
        `Pre-Submit Gate:     OK (${res.gate.checks.daily_cap.today_counted + 1}/${res.gate.checks.daily_cap.effective_cap} after reservation, dry_run=${res.gate.dry_run ? 'ON' : 'OFF'})`,
      ],
    };
  }

  if (sub === 'confirm-submit') {
    const flags = parseScopedCareerFlags(argv, {
      values: ['--job-id', '--receipt', '--applied-at', '--url', '--screenshot', '--cv-version-id'],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    if (!flags.jobId || flags.receipt === undefined) {
      throw new Error('Usage: veycraft career confirm-submit --job-id <id> --receipt "<quote>" [--applied-at <iso>] [--url <u>] [--json]');
    }
    const res = confirmApplicationSubmission(root, {
      job_id: flags.jobId,
      receipt: flags.receipt,
      applied_at: flags.appliedAt,
      url: flags.url,
      screenshot: flags.screenshot,
      cv_version_id: flags.cvVersionId,
    }, { home, nowIso });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [
        `Confirmed Submission: ${res.job_id} (${res.application_id}) -> status=applied (applied_at=${res.applied_at})`,
        `Receipt Verified:     true`,
      ],
    };
  }

  if (sub === 'transition') {
    const flags = parseScopedCareerFlags(argv, {
      booleans: ['--verified', '--increment-follow-up'],
      values: [
        '--job-id', '--to', '--source', '--at', '--notes',
        '--stage', '--round', '--scheduled-at', '--timezone', '--interview-status', '--interview-outcome', '--interview-id', '--dossier-rel',
        '--assessment-type', '--received-at', '--due-at', '--submitted-at', '--assessment-status', '--assessment-outcome', '--assessment-id', '--blueprint-rel',
        '--follow-up-status', '--next-due-at', '--last-followed-up-at', '--follow-up-count', '--draft-rel',
      ],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    if (!flags.jobId || !flags.to) {
      throw new Error('Usage: veycraft career transition --job-id <id> --to <interview|assessment|offer|rejected|withdrawn> [options]');
    }

    const hasInterview = Boolean(
      flags.stage || flags.round !== undefined || flags.scheduledAt || flags.interviewStatus || flags.interviewOutcome || flags.interviewId || flags.dossierRel,
    );
    const hasAssessment = Boolean(
      flags.assessmentType || flags.receivedAt || flags.dueAt || flags.submittedAt || flags.assessmentStatus || flags.assessmentOutcome || flags.assessmentId || flags.blueprintRel,
    );
    const hasFollowUp = Boolean(
      flags.followUpStatus || flags.nextDueAt || flags.lastFollowedUpAt || flags.followUpCount !== undefined || flags.draftRel || flags.incrementFollowUp,
    );

    const res = transitionApplicationStage(root, {
      job_id: flags.jobId,
      to_status: flags.to,
      source: flags.source || 'owner_manual_update',
      at: flags.at,
      notes: flags.notes,
      verified: Boolean(flags.verified),
      interview: hasInterview ? {
        interview_id: flags.interviewId,
        round: parseOptionalIntFlag(flags.round, '--round'),
        stage: flags.stage,
        scheduled_at: flags.scheduledAt ?? null,
        timezone: flags.timezone ?? null,
        status: flags.interviewStatus,
        outcome: flags.interviewOutcome,
        dossier_rel: flags.dossierRel ?? null,
        notes: flags.notes || '',
      } : null,
      assessment: hasAssessment ? {
        assessment_id: flags.assessmentId,
        type: flags.assessmentType,
        received_at: flags.receivedAt,
        due_at: flags.dueAt ?? null,
        submitted_at: flags.submittedAt ?? null,
        status: flags.assessmentStatus,
        outcome: flags.assessmentOutcome,
        blueprint_rel: flags.blueprintRel ?? null,
        notes: flags.notes || '',
      } : null,
      follow_up: hasFollowUp ? {
        status: flags.followUpStatus,
        next_due_at: flags.nextDueAt,
        last_followed_up_at: flags.lastFollowedUpAt,
        follow_up_count: parseOptionalIntFlag(flags.followUpCount, '--follow-up-count'),
        increment_count: Boolean(flags.incrementFollowUp),
        draft_rel: flags.draftRel,
      } : null,
    }, { home, nowIso });

    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [`Application ${res.action}: ${res.job_id} (${res.application_id}) ${res.from_status} -> ${res.to_status}`],
    };
  }

  if (sub === 'skip') {
    const flags = parseScopedCareerFlags(argv, {
      values: ['--job-id', '--reason', '--skip-reason', '--company', '--title', '--platform', '--url', '--match-score', '--matched-job-id', '--run-id'],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    if (!flags.jobId || !flags.reason || flags.skipReason === undefined) {
      throw new Error('Usage: veycraft career skip --job-id <id> --reason <reason> --skip-reason "<text<=160>" [options]');
    }
    const res = recordSkippedJob(root, {
      job_id: flags.jobId,
      reason: flags.reason,
      skip_reason: flags.skipReason,
      company: flags.company,
      title: flags.title,
      platform: flags.platform,
      url: flags.url,
      match_score: parseOptionalNumberFlag(flags.matchScore, '--match-score'),
      matched_job_id: flags.matchedJobId,
      run_id: flags.runId,
    }, { home, nowIso });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [`Skipped Job ${res.action}: ${res.job_id} (reason=${res.reason})`],
    };
  }

  if (sub === 'cv-register') {
    const flags = parseScopedCareerFlags(argv, {
      values: [
        '--id', '--label', '--kind', '--file', '--version-number', '--base-id',
        '--persona', '--lang', '--target-role', '--target-job-id', '--link-job-id',
        '--emphasized-skills', '--true-gaps', '--ats-before', '--ats-after',
        '--hygiene-score', '--page-count', '--owner-scope',
      ],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    if (!flags.id || !flags.label || !flags.kind || !flags.file) {
      throw new Error('Usage: veycraft career cv-register --id <cv_id> --label "<label>" --kind <generic|tailored> --file <path> [options]');
    }
    const res = registerOwnerCvVersionForWorkspace(root, {
      cv_version_id: flags.id,
      label: flags.label,
      kind: flags.kind,
      file: flags.file,
      version_number: parseOptionalIntFlag(flags.versionNumber, '--version-number'),
      base_cv_version_id: flags.baseId ?? null,
      persona_id: flags.persona ?? null,
      language: flags.lang || 'en',
      target_role: flags.targetRole,
      target_job_id: flags.targetJobId,
      link_job_id: flags.linkJobId,
      emphasized_skills: parseCsvFlag(flags.emphasizedSkills),
      true_gaps_excluded: parseCsvFlag(flags.trueGaps),
      ats_keyword_before_pct: parseOptionalNumberFlag(flags.atsBefore, '--ats-before'),
      ats_keyword_after_pct: parseOptionalNumberFlag(flags.atsAfter, '--ats-after'),
      hygiene_score: parseOptionalNumberFlag(flags.hygieneScore, '--hygiene-score'),
      page_count: parseOptionalIntFlag(flags.pageCount, '--page-count'),
      owner_scope: flags.ownerScope,
    }, { home, nowIso });
    const lines = [
      `Registered CV Version: ${res.version.cv_version_id} (v${res.version.version_number} · ${res.version.kind})`,
      `Content SHA-256:       ${res.content_sha256}`,
      `Local Ref:             ${res.local_ref_rel}`,
      ...(res.linked_application_id ? [`Linked Application:    ${res.linked_job_id} (${res.linked_application_id})`] : []),
    ];
    return { json: flags.json, exitCode: 0, data: res, lines };
  }

  if (sub === 'run-start') {
    const flags = parseScopedCareerFlags(argv, {
      values: ['--run-id', '--workflow-mode', '--phase', '--platforms', '--next-action', '--notes'],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    const res = startOrUpdateDailyRun(root, {
      run_id: flags.runId,
      workflow_mode: flags.workflowMode,
      phase: flags.phase,
      platforms: parseCsvFlag(flags.platforms),
      next_action: flags.nextAction,
      notes: flags.notes,
    }, { home, sourceRoot, nowIso });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [
        `Daily Run ${res.action}: ${res.run_id} (status=${res.run.status}, phase=${res.checkpoint.phase}, dry_run=${res.run.dry_run})`,
        `Effective Cap:        ${res.checkpoint.caps.applied_today}/${res.checkpoint.caps.effective_daily_cap} (uncertain=${res.checkpoint.caps.reserved_unresolved})`,
      ],
    };
  }

  if (sub === 'run-triage') {
    const flags = parseScopedCareerFlags(argv, {
      booleans: ['--ghost', '--third-party'],
      values: [
        '--job-id', '--company', '--title', '--match-score', '--platform', '--url',
        '--location', '--apply-type', '--source-channel', '--work-mode', '--employment-type',
        '--matched-skills', '--missing-skills', '--dealbreaker', '--persona', '--run-id', '--notes',
      ],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    if (!flags.jobId || !flags.company || !flags.title || flags.matchScore === undefined) {
      throw new Error('Usage: veycraft career run-triage --job-id <id> --company <c> --title <t> --match-score <0-10> [options]');
    }
    const res = triageJobForWorkflow(root, {
      job_id: flags.jobId,
      company: flags.company,
      title: flags.title,
      match_score: parseOptionalNumberFlag(flags.matchScore, '--match-score'),
      platform: flags.platform,
      url: flags.url,
      location: flags.location,
      apply_type: flags.applyType,
      source_channel: flags.sourceChannel,
      work_mode: flags.workMode,
      employment_type: flags.employmentType,
      matched_skills: parseCsvFlag(flags.matchedSkills),
      missing_skills: parseCsvFlag(flags.missingSkills),
      dealbreaker: flags.dealbreaker,
      ghost_or_expired: Boolean(flags.ghost),
      persona_id: flags.persona,
      run_id: flags.runId,
      notes: flags.notes,
      third_party_subject: Boolean(flags.thirdParty),
    }, { home, sourceRoot, nowIso });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [
        `Triage Verdict:       ${res.job_id} -> Tier ${res.tier} (${res.disposition}, status=${res.status}, score=${res.match_score}/10)`,
        `Queue Eligible:       ${res.eligible_for_queue} | Tailoring Needed: ${res.tailoring_needed}`,
      ],
    };
  }

  if (sub === 'run-enqueue') {
    const flags = parseScopedCareerFlags(argv, {
      values: ['--job-ids', '--batch-selection', '--run-id', '--notes'],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    const jobIds = parseCsvFlag(flags.jobIds);
    if (!jobIds || jobIds.length === 0) {
      throw new Error('Usage: veycraft career run-enqueue --job-ids <id1,id2,...> [--batch-selection "<label>"] [--run-id <YYYY-MM-DD>] [--json]');
    }
    const res = enqueueSelectedRunJobs(root, {
      job_ids: jobIds,
      batch_selection: flags.batchSelection,
      run_id: flags.runId,
      notes: flags.notes,
    }, { home, sourceRoot, nowIso });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [
        `Enqueued Jobs (${res.enqueued_job_ids.length}):    ${res.queue.join(', ')}`,
        `Approval Boundary:    submission_authorized=false (prep/fill only; explicit per-job APPROVE required before submit)`,
      ],
    };
  }

  if (sub === 'prepare') {
    const flags = parseScopedCareerFlags(argv, {
      booleans: ['--require-ready', '--allow-incomplete'],
      values: [
        '--job-id', '--folder', '--cv-version-id', '--base-cv-version-id',
        '--persona', '--lang', '--ats-before', '--ats-after',
      ],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    if (!flags.jobId) {
      throw new Error('Usage: veycraft career prepare --job-id <id> [--folder <workspace_rel_dir>] [--cv-version-id <id>] [--json]');
    }
    const res = prepareApplicationPackage(root, {
      job_id: flags.jobId,
      folder_rel: flags.folder,
      cv_version_id: flags.cvVersionId,
      base_cv_version_id: flags.baseCvVersionId,
      persona_id: flags.persona,
      language: flags.lang,
      ats_keyword_before_pct: parseOptionalNumberFlag(flags.atsBefore, '--ats-before'),
      ats_keyword_after_pct: parseOptionalNumberFlag(flags.atsAfter, '--ats-after'),
      require_ready: flags.allowIncomplete ? false : true,
    }, { home, nowIso });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [
        `Application Prepared: ${res.job_id} (${res.application_id}) -> status=${res.status}, prepared=${res.prepared}`,
        `Package Folder:       ${res.folder_rel} (verified files: ${res.verified_files.join(', ') || 'none'})`,
        `Linked CV Version:    ${res.cv_version_id || 'none'} (submission_authorized=false)`,
      ],
    };
  }

  if (sub === 'run-checkpoint') {
    const flags = parseScopedCareerFlags(argv, {
      values: [
        '--run-id', '--phase', '--workflow-mode', '--queue', '--processed-job-ids',
        '--batch-selection', '--next-action', '--awaiting-job-id', '--awaiting-question',
        '--clear-awaiting-job-id', '--consecutive-errors', '--notes',
      ],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    const res = writeSessionCheckpoint(root, {
      run_id: flags.runId,
      phase: flags.phase,
      workflow_mode: flags.workflowMode,
      queue: flags.queue !== undefined ? parseCsvFlag(flags.queue) : undefined,
      processed_job_ids: flags.processedJobIds !== undefined ? parseCsvFlag(flags.processedJobIds) : undefined,
      batch_selection: flags.batchSelection,
      next_action: flags.nextAction,
      awaiting_job_id: flags.awaitingJobId,
      awaiting_question: flags.awaitingQuestion,
      clear_awaiting_job_id: flags.clearAwaitingJobId,
      consecutive_errors: parseOptionalIntFlag(flags.consecutiveErrors, '--consecutive-errors'),
      notes: flags.notes,
    }, { home, sourceRoot, nowIso });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [
        `Session Checkpoint:   run_id=${res.run_id}, phase=${res.phase}, run_status=${res.run_status}, auto_aborted=${res.auto_aborted}`,
        `Queue Remaining:      ${res.checkpoint.queue.length} | Processed: ${res.checkpoint.processed_job_ids.length}`,
      ],
    };
  }

  if (sub === 'run-resume') {
    const flags = parseScopedCareerFlags(argv, {
      values: ['--run-id'],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    const res = resumeSessionCheckpoint(root, {
      run_id: flags.runId,
    }, { home, sourceRoot, nowIso });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [
        `Resumed Checkpoint:   run_id=${res.run_id}, phase=${res.phase}, reconciled=${res.discrepancies_reconciled}`,
        `Approval Boundary:    approval_expired_on_resume=true, submission_authorized=false`,
        `Queue Remaining:      ${res.checkpoint.queue.join(', ') || 'none'}`,
      ],
    };
  }

  if (sub === 'run-finish') {
    const flags = parseScopedCareerFlags(argv, {
      values: ['--run-id', '--status', '--error', '--notes'],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    const res = finishDailyRun(root, {
      run_id: flags.runId,
      status: flags.status || 'completed',
      error: flags.error,
      notes: flags.notes,
    }, { home, sourceRoot, nowIso });
    return {
      json: flags.json,
      exitCode: 0,
      data: res,
      lines: [
        `Finished Daily Run:   ${res.run_id} -> status=${res.status}, phase=${res.phase}`,
        `Ledger Counts:        scanned=${res.counts.scanned}, prepared=${res.counts.prepared}, applied=${res.counts.applied}, dry_run=${res.counts.dry_run}, needs_review=${res.counts.needs_review}, skipped=${res.counts.skipped}`,
      ],
    };
  }

  if (sub === 'next') {
    const flags = parseScopedCareerFlags(argv, {
      values: ['--job-id', '--persona', '--lang'],
    });
    if (flags.help) return { json: false, exitCode: 0, data: {}, lines: formatCareerWriteHelp(sub) };
    const res = computeCareerWorkflowQueue(root, {
      home,
      sourceRoot,
      nowIso,
      jobId: flags.jobId,
      personaId: flags.persona,
      language: flags.lang || 'en',
    });
    const lines = [
      `Cap Budget Today:     ${res.cap_budget.today_counted}/${res.cap_budget.effective_cap} (${res.cap_budget.remaining_today} remaining, warmup=${res.cap_budget.warmup_active}, dry_run=${res.cap_budget.dry_run})`,
      `Safety Blockers:      ${res.blockers.length}`,
      `Active Run:           ${res.active_run ? `${res.active_run.run_id} (phase=${res.active_run.phase}, queue=${res.active_run.queue.length}, in_sync=${res.active_run.checkpoint_in_sync})` : 'none'}`,
      `Preparation Queue:    ${res.preparation_queue.length} role(s) | Awaiting Owner: ${res.awaiting_owner.length}`,
      `Post-Apply Radar:     Overdue 7d Follow-Ups: ${res.post_application.overdue_follow_ups.length} | Active Interviews: ${res.post_application.active_interviews.length} | Active Assessments: ${res.post_application.active_assessments.length} | Silent >=14d: ${res.post_application.silent_14d_hygiene.length}`,
      ...(res.focused_cv_selection ? [`CV Recommendation:    selected=${res.focused_cv_selection.selected_cv_version_id || 'none'}, tailoring_recommended=${res.focused_cv_selection.tailoring_recommended} (${res.focused_cv_selection.tailoring_reason})`] : []),
      ...(res.next_actions.slice(0, 5).map((a, idx) => `Next [${idx + 1}] (${a.priority}): ${a.summary} -> \`${a.recommended_command}\``)),
    ];
    return { json: flags.json, exitCode: 0, data: res, lines };
  }

  throw new Error(`Unknown career write subcommand "${sub}". Supported: ${CAREER_WRITE_SUBCOMMANDS.join(', ')}.`);
}
