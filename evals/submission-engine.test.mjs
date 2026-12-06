import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withChromeTestLock, launchIsolatedHeadlessChrome } from './chrome-test-lock.mjs';

const LOCAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = [
  process.env.JHO_CLI_PATH,
  path.join(LOCAL_ROOT, 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.veycraft', 'bin', 'cli.mjs'),
].find(p => p && fs.existsSync(p));
assert.ok(CLI_PATH, 'Could not locate bin/cli.mjs');
const BIN_DIR = path.dirname(CLI_PATH);
const REPO_ROOT = path.resolve(BIN_DIR, '..');

const {
  prepareApplicationForApproval,
  applyApplicationCorrections,
  authorizePreparedApplication,
  saveGuidedFillFieldOverrides,
} = await import(pathToFileURL(path.join(BIN_DIR, 'guided-fill.mjs')).href);

const {
  submitPreparedApplication,
  recoverPendingSubmission,
  verifySubmissionPreconditions,
  readSubmissionAttempt,
  runSubmitCli,
} = await import(pathToFileURL(path.join(BIN_DIR, 'submission-engine.mjs')).href);

const {
  readApplicationState,
} = await import(pathToFileURL(path.join(BIN_DIR, 'application-state.mjs')).href);

const {
  readSubmissionReceiptsIndex,
} = await import(pathToFileURL(path.join(BIN_DIR, 'post-submit.mjs')).href);

const {
  closeCdpBrowser,
  executeGuardedSubmitClick,
  runCdpCli,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cdp-ops.mjs')).href);

const { detectHeadlessBrowser } = await import(pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href);

function makeTempWs(prefix = 'veycraft-p4-') {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(ws, 'context'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'config'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'config', 'guardrails.yaml'), path.join(ws, 'config', 'guardrails.yaml'));
  fs.copyFileSync(path.join(REPO_ROOT, 'config', 'invariants.txt'), path.join(ws, 'config', 'invariants.txt'));
  fs.writeFileSync(path.join(ws, 'logs', 'applications-log.json'), '[]\n', 'utf8');
  return ws;
}

function enableLiveInIsolatedTestWs(ws) {
  const gr = path.join(ws, 'config', 'guardrails.yaml');
  fs.writeFileSync(gr, fs.readFileSync(gr, 'utf8').replace(/^dry_run:\s*true/im, 'dry_run: false'), 'utf8');
}

function seedSyntheticWorkspace(ws) {
  fs.writeFileSync(
    path.join(ws, 'context', 'profile.md'),
    [
      '# Profile',
      '- full_name: Maya Nassar',
      '- email: maya.nassar@synthetic.example',
      '- phone: +20 100 555 0144',
      '- location: Cairo, Egypt',
      '- linkedin: https://linkedin.com/in/maya-nassar-synth',
      '- notice_period: 14 days',
      '- work_authorization: Authorized in Egypt; remote contractor ready',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'cv.md'),
    [
      '# Maya Nassar — Senior Distributed Systems Engineer',
      'Skills: Node.js, TypeScript, PostgreSQL, Redis',
      '## Experience',
      '### Senior Backend Engineer — NileLedger (2021-01 – Present)',
      '- Built idempotent ledger pipelines handling 1,500 req/s in Node.js.',
      '## Education',
      '- B.Sc. Computer Science, Cairo University (2018)',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'resume-data.json'),
    JSON.stringify({
      schema_version: '1.0',
      owner_verified: true,
      first_name: 'Maya',
      last_name: 'Nassar',
      email: 'maya.nassar@synthetic.example',
      phone_country_code: '+20',
      phone_national: '100 555 0144',
      city_autocomplete: 'Cairo, Egypt',
      headline: 'Senior Distributed Systems Engineer (Node.js & TypeScript)',
      summary: 'Distributed systems engineer focused on Node.js, TypeScript, and PostgreSQL.',
      linkedin_url: 'https://linkedin.com/in/maya-nassar-synth',
      skills_order: ['Node.js', 'TypeScript', 'PostgreSQL', 'Redis'],
      skills_with_years: { 'Node.js': 6, TypeScript: 5, PostgreSQL: 5 },
      work_history: [
        {
          employer: 'NileLedger',
          title: 'Senior Backend Engineer',
          start_date: '2021-01',
          end_date: null,
          current: true,
          bullets: ['Built idempotent ledger pipelines handling 1,500 req/s in Node.js.'],
        },
      ],
      education: [{ institution: 'Cairo University', degree: 'B.Sc. Computer Science', end_date: '2018' }],
      fact_provenance: { source: 'context/cv.md', owner_verified: true, verified_facts: ['6 years Node.js'], inferred_facts: [], missing_info: [] },
    }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'form-answers.yaml'),
    [
      'owner_verified: true',
      'questions:',
      '  - match: ["require sponsorship", "visa sponsorship"]',
      '    answer: "No"',
      '  - match: ["expected salary", "salary expectation"]',
      '    answer: "98000"',
      'skills_years:',
      '  Node.js: 6',
      '  TypeScript: 5',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'preferences.yaml'),
    'min_match_score: 7\nwork_mode: remote\ncurrency: USD\nmin_salary: 90000\n',
    'utf8',
  );
}

function makeMockPrepCdp(jobUrl, fieldsDef) {
  const liveState = {
    url: jobUrl,
    title: 'Synthetic Employer — Role',
    fields: fieldsDef.map(f => ({ ...f, value: f.value || '', files: f.files || [] })),
  };
  return async (args) => {
    const sub = args[0];
    if (sub === 'snapshot') {
      return {
        exitCode: 0,
        data: {
          ok: true,
          target_id: 'TAB-P4-1',
          url: liveState.url,
          title: liveState.title,
          fields: liveState.fields.map(f => ({ ...f })),
        },
      };
    }
    if (sub === 'upload') {
      const f = liveState.fields.find(x => x.selector === args[1]);
      f.value = path.basename(args[2]);
      f.files = [path.basename(args[2])];
      return {
        exitCode: 0,
        data: {
          ok: true,
          uploaded: true,
          upload_state: 'upload_verified',
          input_file_selected: true,
          visible_attachment_confirmed: true,
          server_receipt_verified: false,
          verification_scope: 'visible_attachment_confirmed',
          dom_confirmed: true,
        },
      };
    }
    if (sub === 'fill') {
      const f = liveState.fields.find(x => x.selector === args[1]);
      f.value = String(args[2]);
      return { exitCode: 0, data: { ok: true, filled: true } };
    }
    throw new Error(`Unexpected mock prep command: ${args.join(' ')}`);
  };
}

async function prepareAndApproveSynthetic(ws, { company = 'Vortex Labs', url = 'https://boards.greenhouse.io/vortex/jobs/401' } = {}) {
  const runner = makeMockPrepCdp(url, [
    { selector: '#full_name', tag: 'input', type: 'text', label: 'Full Name', required: true },
    { selector: '#email', tag: 'input', type: 'email', label: 'Email', required: true },
    { selector: '#salary', tag: 'input', type: 'number', label: 'Expected Salary (USD)', required: true },
    { selector: '#resume', tag: 'input', type: 'file', label: 'Resume PDF', accept: '.pdf', required: true },
  ]);
  const prep = await prepareApplicationForApproval(ws, {
    jobInput: {
      title: 'Senior Distributed Systems Engineer',
      company,
      url,
      location: 'Cairo, Egypt',
      work_mode: 'remote',
      required_skills: ['Node.js', 'TypeScript'],
      description: 'Node.js & TypeScript backend engineering.',
    },
    targetId: 'TAB-P4-1',
    preferPdfEngine: 'native',
  }, { cdpRunnerImpl: runner });
  assert.equal(prep.unified_state, 'ready_for_approval');
  const appr = authorizePreparedApplication(ws, {
    id: prep.triage_id,
    selector: '#submit_app',
    authorizationStatement: `FINAL APPROVAL TO SUBMIT ${prep.job_id}`,
  });
  assert.equal(appr.ok, true);
  return { prep, appr };
}

function makeControlledSubmitExecutor({ mode = 'confirmed', clickCounter, sleepMs = 0 } = {}) {
  return async (root, opts, hooks) => {
    const fakeTarget = { id: opts.targetId || 'TAB-P4-1', url: `https://boards.greenhouse.io/vortex/jobs/401` };
    const fakeInspected = {
      ok: true,
      url_before: opts.urlMatch || fakeTarget.url,
      uploaded_files: [{ field: 'Resume PDF', required: true, files: ['resume.pdf'], status: 'attached' }],
    };
    if (typeof hooks.preGuardCheck === 'function') {
      const preRes = await hooks.preGuardCheck({ target: fakeTarget, inspected: fakeInspected });
      if (preRes && preRes.ok === false) return { ok: false, dispatched: false, ...preRes };
    }
    const { verifyAndConsumeSubmitApproval } = await import(pathToFileURL(path.join(BIN_DIR, 'cdp-ops.mjs')).href);
    const consumed = verifyAndConsumeSubmitApproval(root, {
      approvalToken: opts.approvalToken,
      url: opts.urlMatch || fakeTarget.url,
      selector: opts.selector,
      formStateSha256: opts._formHashOverride || undefined,
      jobId: opts.jobId,
      company: opts.company,
      pdfPath: opts.pdfPath,
      pdfSha256: opts.pdfSha256,
      payloadSha256: opts.payloadSha256,
    });
    // Wait: use real evaluateCdpSubmitGuard when testing actual guard; here mock executor delegates to hooks + simulated click
    if (!consumed.ok && !opts._bypassTokenFormHash) {
      return { ok: false, dispatched: false, blocked_by: consumed.blocked_by, error: consumed.error };
    }
    if (typeof hooks.onAfterApprovalConsumed === 'function') {
      await hooks.onAfterApprovalConsumed({ approval: consumed.grant, target: fakeTarget, inspected: fakeInspected });
    }
    if (typeof hooks.onBeforeClickDispatch === 'function') {
      await hooks.onBeforeClickDispatch({ approval: consumed.grant, target: fakeTarget, inspected: fakeInspected });
    }
    if (sleepMs > 0) await new Promise(r => setTimeout(r, sleepMs));
    clickCounter.count += 1;

    if (mode === 'confirmed') {
      return {
        ok: true,
        dispatched: true,
        outcome: 'submitted_confirmed',
        snapshot: {
          url: `${opts._baseUrl}/confirmation`,
          title: 'Application Received',
          text: 'Thank you for applying to Vortex Labs! Confirmation Number: VTX-88412',
          submit_still_visible: false,
          validation_errors: [],
        },
      };
    }
    if (mode === 'rejected') {
      return {
        ok: false,
        dispatched: true,
        outcome: 'submission_failed',
        snapshot: {
          url: opts._baseUrl,
          title: 'Application Error',
          text: 'Submission failed: Required field rejected by server validation.',
          submit_still_visible: true,
          validation_errors: ['Server rejected salary format'],
        },
        error: 'ATS rejected submission.',
      };
    }
    if (mode === 'timeout') {
      return {
        ok: false,
        dispatched: true,
        outcome: 'submission_uncertain',
        timed_out: true,
        do_not_retry: true,
        error: 'Timed out waiting for ATS confirmation after Submit.',
      };
    }
    if (mode === 'ws_disconnect') {
      return {
        ok: false,
        dispatched: true,
        outcome: 'submission_uncertain',
        transport_interrupted: true,
        do_not_retry: true,
        error: 'WebSocket connection closed unexpectedly after Submit click.',
      };
    }
    if (mode === 'chrome_closed') {
      throw Object.assign(new Error('Target crashed / Chrome exited after Submit click.'), { cdpErrorCode: 'target_closed' });
    }
    throw new Error(`Unknown test mode: ${mode}`);
  };
}

test('1. Preconditions enforce targetId, PDF integrity, payload hash, completeness, and block before consuming token', async (t) => {
  const ws = makeTempWs('veycraft-p4-pre-');
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  seedSyntheticWorkspace(ws);
  enableLiveInIsolatedTestWs(ws);

  const url = 'https://boards.greenhouse.io/vortex/jobs/401';
  const { prep, appr } = await prepareAndApproveSynthetic(ws, { url });

  // Mismatched targetId fails cleanly WITHOUT consuming token
  const badTarget = verifySubmissionPreconditions(ws, {
    id: prep.triage_id,
    approvalToken: appr.approval_token,
    selector: '#submit_app',
    targetId: 'WRONG-TAB-999',
  });
  assert.equal(badTarget.ok, false);
  assert.equal(badTarget.blocked_by, 'target_id_mismatch');

  // Tampered PDF on disk fails with approval_pdf_hash_mismatch
  const pdfAbs = path.join(ws, appr.pdf_path);
  const origPdf = fs.readFileSync(pdfAbs);
  fs.writeFileSync(pdfAbs, Buffer.concat([origPdf, Buffer.from('\n%tampered\n%%EOF\n')]));
  const badPdf = verifySubmissionPreconditions(ws, {
    id: prep.triage_id,
    approvalToken: appr.approval_token,
    selector: '#submit_app',
  });
  assert.equal(badPdf.ok, false);
  assert.equal(badPdf.blocked_by, 'approval_pdf_hash_mismatch');
  fs.writeFileSync(pdfAbs, origPdf);

  // Field override / payload change invalidates approval & blocks
  saveGuidedFillFieldOverrides(ws, { id: prep.triage_id, overrides: { '#salary': '111000' } });
  const badOverride = verifySubmissionPreconditions(ws, {
    id: prep.triage_id,
    approvalToken: appr.approval_token,
    selector: '#submit_app',
  });
  assert.equal(badOverride.ok, false);
  assert.equal(badOverride.blocked_by, 'approval_invalidated_payload_changed');
});

test('2. Exact-once confirmed submission writes full privacy-safe receipt, blocks duplicate command & approval reuse', async (t) => {
  const ws = makeTempWs('veycraft-p4-ok-');
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  seedSyntheticWorkspace(ws);
  enableLiveInIsolatedTestWs(ws);

  const url = 'https://boards.greenhouse.io/vortex/jobs/401';
  const { prep, appr } = await prepareAndApproveSynthetic(ws, { url });
  const clicks = { count: 0 };

  const execConfirm = async (root, opts, hooks) => {
    opts._baseUrl = url;
    opts._formHashOverride = appr.form_state_sha256;
    return await makeControlledSubmitExecutor({ mode: 'confirmed', clickCounter: clicks })(root, opts, hooks);
  };

  const res = await submitPreparedApplication(ws, {
    id: prep.triage_id,
    approvalToken: appr.approval_token,
    selector: '#submit_app',
    targetId: 'TAB-P4-1',
  }, { submitExecutorImpl: execConfirm });

  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.equal(res.outcome, 'submitted_confirmed');
  assert.equal(res.unified_state, 'submitted_confirmed');
  assert.equal(res.confirmation_reference, 'VTX-88412');
  assert.equal(clicks.count, 1);
  assert.match(res.message, /Application submitted and confirmed/i);

  // Verify every required Section 6 receipt field + privacy
  const rcpt = res.receipt;
  assert.equal(rcpt.job_id, prep.job_id);
  assert.equal(rcpt.company, 'Vortex Labs');
  assert.equal(rcpt.role_title, 'Senior Distributed Systems Engineer');
  assert.equal(rcpt.application_url, url);
  assert.ok(rcpt.submitted_at);
  assert.equal(rcpt.attempt_id, res.attempt_id);
  assert.equal(rcpt.approval_id, appr.approval_id);
  assert.equal(rcpt.pdf_filename, 'resume.pdf');
  assert.equal(rcpt.pdf_sha256, appr.pdf_sha256);
  assert.equal(rcpt.payload_sha256, appr.payload_sha256);
  assert.equal(rcpt.outcome, 'submitted_confirmed');
  assert.equal(rcpt.confirmation_url, `${url}/confirmation`);
  assert.equal(rcpt.confirmation_reference, 'VTX-88412');
  assert.equal(rcpt.privacy_safe, true);
  assert.equal(JSON.stringify(rcpt).includes('maya.nassar@synthetic.example'), false);

  // Duplicate invocation returns duplicate_prevented: true and NEVER clicks a 2nd time!
  const dupRes = await submitPreparedApplication(ws, {
    id: prep.triage_id,
    approvalToken: appr.approval_token,
    selector: '#submit_app',
  }, { submitExecutorImpl: execConfirm });
  assert.equal(dupRes.ok, true);
  assert.equal(dupRes.already_submitted, true);
  assert.equal(dupRes.duplicate_prevented, true);
  assert.equal(dupRes.dispatched, false);
  assert.equal(clicks.count, 1, 'Duplicate invocation MUST NOT execute another Submit click');
});

test('3. Failure, timeout, WS disconnect & Chrome crash after Submit classify truthfully and block automatic retries', async (t) => {
  const url = 'https://boards.greenhouse.io/vortex/jobs/401';

  // Case A: Explicit ATS rejection -> submission_failed (single attempt, consumed approval non-reusable)
  {
    const ws = makeTempWs('veycraft-p4-rej-');
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    seedSyntheticWorkspace(ws);
    enableLiveInIsolatedTestWs(ws);
    const { prep, appr } = await prepareAndApproveSynthetic(ws, { url });
    const clicks = { count: 0 };
    const execFail = async (root, opts, hooks) => {
      opts._baseUrl = url;
      opts._formHashOverride = appr.form_state_sha256;
      return await makeControlledSubmitExecutor({ mode: 'rejected', clickCounter: clicks })(root, opts, hooks);
    };
    const res = await submitPreparedApplication(ws, { id: prep.triage_id, approvalToken: appr.approval_token }, { submitExecutorImpl: execFail });
    assert.equal(res.ok, false);
    assert.equal(res.outcome, 'submission_failed');
    assert.equal(res.unified_state, 'submission_failed');
    assert.equal(clicks.count, 1);

    // Reusing same consumed token must fail without clicking!
    const retry = await submitPreparedApplication(ws, { id: prep.triage_id, approvalToken: appr.approval_token }, { submitExecutorImpl: execFail });
    assert.equal(retry.ok, false);
    assert.equal(retry.blocked_by, 'approval_already_used');
    assert.equal(clicks.count, 1);
  }

  // Case B, C, D: Timeout after Submit, WS disconnect after Submit, Chrome closed after Submit -> submission_uncertain + do_not_retry: true!
  for (const mode of ['timeout', 'ws_disconnect', 'chrome_closed']) {
    const ws = makeTempWs(`veycraft-p4-${mode}-`);
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    seedSyntheticWorkspace(ws);
    enableLiveInIsolatedTestWs(ws);
    const { prep, appr } = await prepareAndApproveSynthetic(ws, { url });
    const clicks = { count: 0 };
    const execInterrupt = async (root, opts, hooks) => {
      opts._baseUrl = url;
      opts._formHashOverride = appr.form_state_sha256;
      return await makeControlledSubmitExecutor({ mode, clickCounter: clicks })(root, opts, hooks);
    };

    const res = await submitPreparedApplication(ws, { id: prep.triage_id, approvalToken: appr.approval_token }, { submitExecutorImpl: execInterrupt });
    assert.equal(res.ok, false);
    assert.equal(res.dispatched, true);
    assert.equal(res.outcome, 'submission_uncertain');
    assert.equal(res.do_not_retry, true);
    assert.equal(clicks.count, 1);
    assert.match(res.message, /uncertain.*retry blocked/i);

    // Even issuing a fresh approval later cannot silently bypass `do_not_retry: true` before reconciliation!
    const retrySame = await submitPreparedApplication(ws, { id: prep.triage_id, approvalToken: appr.approval_token }, { submitExecutorImpl: execInterrupt });
    assert.equal(retrySame.ok, false);
    assert.equal(retrySame.blocked_by, 'submission_retry_blocked_uncertain');
    assert.equal(retrySame.do_not_retry, true);
    assert.equal(retrySame.attempt_id, res.attempt_id);
    assert.equal(clicks.count, 1, `Mode ${mode} MUST NEVER allow automatic duplicate Submit`);
  }
});

test('4. Concurrent submission attempts, receipt persistence failure & interrupted lifecycle recovery prevent duplicate Submit', async (t) => {
  // Concurrent calls -> .submit.lock ensures only 1 executes click
  {
    const ws = makeTempWs('veycraft-p4-conc-');
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    seedSyntheticWorkspace(ws);
    enableLiveInIsolatedTestWs(ws);
    const url = 'https://boards.greenhouse.io/vortex/jobs/401';
    const { prep, appr } = await prepareAndApproveSynthetic(ws, { url });
    const clicks = { count: 0 };
    const slowExec = async (root, opts, hooks) => {
      opts._baseUrl = url;
      opts._formHashOverride = appr.form_state_sha256;
      return await makeControlledSubmitExecutor({ mode: 'confirmed', clickCounter: clicks, sleepMs: 120 })(root, opts, hooks);
    };

    const [r1, r2] = await Promise.all([
      submitPreparedApplication(ws, { id: prep.triage_id, approvalToken: appr.approval_token }, { submitExecutorImpl: slowExec }),
      submitPreparedApplication(ws, { id: prep.triage_id, approvalToken: appr.approval_token }, { submitExecutorImpl: slowExec }).catch(e => ({ ok: false, blocked_by: e.code || 'submission_concurrent_blocked', error: e.message })),
    ]);

    assert.equal(clicks.count, 1, 'Concurrent submission attempts MUST click Submit at most ONCE');
    const outcomes = [r1, r2];
    assert.ok(outcomes.some(r => r.ok === true && r.outcome === 'submitted_confirmed'));
    assert.ok(outcomes.some(r => r.blocked_by === 'submission_concurrent_blocked' || r.duplicate_prevented === true));
  }

  // Receipt persistence failure & mid-sync recovery -> blocks retry cleanly, then recoverPendingSubmission finishes with 0 clicks
  {
    const ws = makeTempWs('veycraft-p4-rec-');
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    seedSyntheticWorkspace(ws);
    enableLiveInIsolatedTestWs(ws);
    const url = 'https://boards.greenhouse.io/vortex/jobs/401';
    const { prep, appr } = await prepareAndApproveSynthetic(ws, { url });
    const clicks = { count: 0 };
    const execOk = async (root, opts, hooks) => {
      opts._baseUrl = url;
      opts._formHashOverride = appr.form_state_sha256;
      return await makeControlledSubmitExecutor({ mode: 'confirmed', clickCounter: clicks })(root, opts, hooks);
    };

    const failPersist = await submitPreparedApplication(ws, {
      id: prep.triage_id,
      approvalToken: appr.approval_token,
      _failReceiptPersist: true,
    }, { submitExecutorImpl: execOk });

    assert.equal(failPersist.ok, false);
    assert.equal(failPersist.dispatched, true);
    assert.equal(failPersist.blocked_by, 'receipt_persistence_failed');
    assert.equal(failPersist.recovery_required, true);
    assert.equal(failPersist.do_not_retry, true);
    assert.equal(clicks.count, 1);

    // Re-running submit before recovery -> blocked (0 clicks!)
    const retryBeforeRec = await submitPreparedApplication(ws, {
      id: prep.triage_id,
      approvalToken: appr.approval_token,
    }, { submitExecutorImpl: execOk });
    assert.equal(retryBeforeRec.ok, false);
    assert.equal(retryBeforeRec.blocked_by, 'submission_retry_blocked_uncertain');
    assert.equal(clicks.count, 1);

    // Recover pending attempt -> finishes persisting confirmation receipt & syncs state cleanly with 0 clicks!
    const recovered = await recoverPendingSubmission(ws, prep.triage_id);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.dispatched_during_recovery, false);
    assert.equal(recovered.outcome, 'submitted_confirmed');
    assert.equal(clicks.count, 1);

    const jobFolder = path.dirname(appr.pdf_path);
    const attAfter = readSubmissionAttempt(ws, jobFolder);
    assert.equal(attAfter.attempt.receipt_persisted, true);
    const stAfter = readApplicationState(ws, jobFolder);
    assert.equal(stAfter.state.current_state, 'submitted_confirmed');
    const rcptsAfter = readSubmissionReceiptsIndex(ws, jobFolder);
    assert.equal(rcptsAfter.index.best_outcome, 'submitted_confirmed');
  }
});

test('5. Real Headless Chrome Mock ATS E2E: Delayed confirmation, one-time submit, duplicate block, rejection, unconfirmed, and HTTP 200 non-confirmation', async (t) => {
  const browserBin = detectHeadlessBrowser();
  if (!browserBin) {
    t.skip('No local Chrome/Chromium/Edge binary available.');
    return;
  }

  await withChromeTestLock('phase4-real-chrome-submit-e2e', async () => {
    const ws = makeTempWs('veycraft-p4-chrome-');
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p4-home-'));
    let server = null;
    let browserHandle = null;
    const postCounters = { confirm: 0, reject: 0, unconf: 0, same200: 0 };

    try {
      seedSyntheticWorkspace(ws);
      enableLiveInIsolatedTestWs(ws);

      server = http.createServer((req, res) => {
        const u = (req.url || '/').split('?')[0];
        if (req.method === 'POST' && u === '/apply/confirm') {
          postCounters.confirm += 1;
          res.writeHead(303, { Location: '/apply/confirm/done' });
          res.end();
          return;
        }
        if (req.method === 'POST' && u === '/apply/reject') {
          postCounters.reject += 1;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><body><h1>Validation Error</h1><div class="form-error">Submission failed: Required eligibility criteria rejected by ATS.</div><button id="submit_app" type="submit">Submit Application</button></body></html>');
          return;
        }
        if (req.method === 'POST' && u === '/apply/unconf') {
          postCounters.unconf += 1;
          res.writeHead(303, { Location: '/apply/unconf/next' });
          res.end();
          return;
        }
        if (req.method === 'POST' && u === '/apply/same200') {
          postCounters.same200 += 1;
          // HTTP 200 on original job page WITHOUT confirmation evidence -> MUST NOT be classified confirmed!
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><head><title>Orbital Labs — Role</title></head><body><h1>Orbital Labs — Role</h1><p>Done loading page.</p></body></html>');
          return;
        }
        if (u === '/apply/confirm/done') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          // Confirmation message renders asynchronously after 450ms delay to test bounded confirmation polling!
          res.end(`<!doctype html><html><head><title>Status</title></head><body>
            <div id="status">Processing submission...</div>
            <script>
              setTimeout(() => {
                document.getElementById('status').innerHTML = '<h1>Thank you for applying to Orbital Labs!</h1><p>Your application has been received.</p><p>Confirmation Reference: ORB-REF-9042</p>';
              }, 450);
            </script>
          </body></html>`);
          return;
        }
        if (u === '/apply/unconf/next') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><head><title>Portal</title></head><body><p>Process step ended.</p></body></html>');
          return;
        }
        const ALLOWED_FORM_ACTIONS = Object.freeze({
          '/apply/confirm': '/apply/confirm',
          '/apply/reject': '/apply/reject',
          '/apply/unconf': '/apply/unconf',
          '/apply/same200': '/apply/same200',
        });
        const safeAction = Object.prototype.hasOwnProperty.call(ALLOWED_FORM_ACTIONS, u) ? ALLOWED_FORM_ACTIONS[u] : null;
        if (!safeAction) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Mock ATS — Senior Distributed Systems Engineer</title></head><body>
          <h1>Mock ATS — Senior Distributed Systems Engineer</h1>
          <form id="app" action="${safeAction}" method="POST">
            <label for="full_name">Full Name</label>
            <input id="full_name" name="full_name" type="text" required />
            <label for="email">Email</label>
            <input id="email" name="email" type="email" required />
            <label for="sponsorship">Require Visa Sponsorship</label>
            <input id="sponsorship" name="sponsorship" type="text" required />
            <label for="salary">Expected Salary (USD)</label>
            <input id="salary" name="salary" type="number" required />
            <label for="resume_file">Resume PDF</label>
            <input id="resume_file" name="resume_file" type="file" accept=".pdf" required />
            <button id="submit_app" type="submit">Submit Application</button>
          </form>
        </body></html>`);
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;

      browserHandle = await launchIsolatedHeadlessChrome({
        browserBin,
        profileDir: path.join(ws, 'workspace', '.chrome-profile'),
        closeCdpBrowserImpl: closeCdpBrowser,
        root: ws,
        home: fakeHome,
      });
      const cdpPort = browserHandle.port;

      // ── Scenario A: Full flow (Phase 3 Case B -> Phase 4 Submit WITHOUT 2nd prompt -> Delayed confirmation -> Duplicate invocation = 1 POST total) ──
      const confirmUrl = `http://127.0.0.1:${port}/apply/confirm`;
      const prepA = await prepareApplicationForApproval(ws, {
        jobInput: { title: 'Senior Distributed Systems Engineer', company: 'Orbital Labs', url: confirmUrl, location: 'Cairo, Egypt', work_mode: 'remote', required_skills: ['Node.js'], description: 'Node.js' },
        port: cdpPort,
        allowLoopback: true,
        preferPdfEngine: 'native',
      }, { home: fakeHome });
      assert.equal(prepA.unified_state, 'ready_for_approval');

      const caseB = await applyApplicationCorrections(ws, {
        id: prepA.triage_id,
        corrections: { '#salary': '101000' },
        explicitSubmitAuthorization: true,
        authorizationStatement: `Approve and submit Orbital Labs (${prepA.job_id})`,
        targetSelector: '#submit_app',
        port: cdpPort,
        targetId: prepA.target_id,
        allowLoopback: true,
      }, { home: fakeHome });
      assert.equal(caseB.ok, true);
      assert.equal(caseB.unified_state, 'approved_for_submission');

      const submitA = await submitPreparedApplication(ws, {
        id: prepA.triage_id,
        approvalToken: caseB.approval_token,
        selector: '#submit_app',
        port: cdpPort,
        targetId: prepA.target_id,
        pollTimeoutMs: 4000,
        pollIntervalMs: 120,
      }, { home: fakeHome });

      assert.equal(submitA.ok, true, submitA.error || submitA.message);
      assert.equal(submitA.outcome, 'submitted_confirmed');
      assert.equal(submitA.unified_state, 'submitted_confirmed');
      assert.equal(submitA.confirmation_reference, 'ORB-REF-9042');
      assert.equal(postCounters.confirm, 1, 'Mock ATS must receive EXACTLY ONE POST');

      // Re-invoking via CLI MUST prevent duplicate submission and leave postCounters.confirm === 1
      const cliDup = await runSubmitCli(ws, [prepA.triage_id, '--approval-token', caseB.approval_token, '--json'], { home: fakeHome });
      assert.equal(cliDup.exitCode, 0);
      assert.equal(cliDup.data.duplicate_prevented, true);
      assert.equal(cliDup.data.dispatched, false);
      assert.equal(postCounters.confirm, 1);

      // ── Scenario B: Explicit ATS validation rejection -> submission_failed (1 POST) ──
      const rejectUrl = `http://127.0.0.1:${port}/apply/reject`;
      const prepB = await prepareApplicationForApproval(ws, {
        jobInput: { title: 'Backend Engineer', company: 'RejectCo', url: rejectUrl, location: 'Remote', required_skills: ['Node.js'], description: 'Node.js' },
        port: cdpPort,
        allowLoopback: true,
        preferPdfEngine: 'native',
      }, { home: fakeHome });
      const apprB = authorizePreparedApplication(ws, { id: prepB.triage_id, selector: '#submit_app', authorizationStatement: `FINAL APPROVAL TO SUBMIT ${prepB.job_id}` });
      const subB = await submitPreparedApplication(ws, {
        id: prepB.triage_id,
        approvalToken: apprB.approval_token,
        selector: '#submit_app',
        port: cdpPort,
        targetId: prepB.target_id,
        pollTimeoutMs: 2500,
        pollIntervalMs: 120,
      }, { home: fakeHome });
      assert.equal(subB.ok, false);
      assert.equal(subB.outcome, 'submission_failed');
      assert.equal(postCounters.reject, 1);

      // ── Scenario C: Navigated away without confirmation evidence -> submitted_unconfirmed + do_not_retry ──
      const unconfUrl = `http://127.0.0.1:${port}/apply/unconf`;
      const prepC = await prepareApplicationForApproval(ws, {
        jobInput: { title: 'Platform Engineer', company: 'SilentRedirectCo', url: unconfUrl, location: 'Remote', required_skills: ['Node.js'], description: 'Node.js' },
        port: cdpPort,
        allowLoopback: true,
        preferPdfEngine: 'native',
      }, { home: fakeHome });
      const apprC = authorizePreparedApplication(ws, { id: prepC.triage_id, selector: '#submit_app', authorizationStatement: `FINAL APPROVAL TO SUBMIT ${prepC.job_id}` });
      const subC = await submitPreparedApplication(ws, {
        id: prepC.triage_id,
        approvalToken: apprC.approval_token,
        selector: '#submit_app',
        port: cdpPort,
        targetId: prepC.target_id,
        pollTimeoutMs: 2500,
        pollIntervalMs: 120,
      }, { home: fakeHome });
      assert.equal(subC.ok, false);
      assert.equal(subC.outcome, 'submitted_unconfirmed');
      assert.equal(subC.do_not_retry, true);
      assert.equal(postCounters.unconf, 1);

      // ── Scenario D: HTTP 200 on original job URL without confirmation banner -> submission_uncertain (NOT confirmed!) + retry blocked ──
      const same200Url = `http://127.0.0.1:${port}/apply/same200`;
      const prepD = await prepareApplicationForApproval(ws, {
        jobInput: { title: 'Staff Engineer', company: 'Ambiguous200Co', url: same200Url, location: 'Remote', required_skills: ['Node.js'], description: 'Node.js' },
        port: cdpPort,
        allowLoopback: true,
        preferPdfEngine: 'native',
      }, { home: fakeHome });
      const apprD = authorizePreparedApplication(ws, { id: prepD.triage_id, selector: '#submit_app', authorizationStatement: `FINAL APPROVAL TO SUBMIT ${prepD.job_id}` });
      // Mutate live Chrome DOM after approval -> must block WITHOUT consuming approval token or posting!
      const origSalaryD = prepD.consolidated_review?.answers?.find(a => /salary/i.test(`${a.label || ''} ${a.selector || ''}`))?.value || '98000';
      await runCdpCli(ws, ['fill', '#salary', '999999', '--port', String(cdpPort), '--target-id', prepD.target_id, '--json'], { home: fakeHome });
      const subDTampered = await submitPreparedApplication(ws, {
        id: prepD.triage_id,
        approvalToken: apprD.approval_token,
        selector: '#submit_app',
        port: cdpPort,
        targetId: prepD.target_id,
      }, { home: fakeHome });
      assert.equal(subDTampered.ok, false);
      assert.equal(subDTampered.blocked_by, 'approval_form_state_changed');
      assert.equal(subDTampered.dispatched, false);
      assert.equal(postCounters.same200, 0);
      await runCdpCli(ws, ['fill', '#salary', String(origSalaryD), '--port', String(cdpPort), '--target-id', prepD.target_id, '--json'], { home: fakeHome });

      const subD = await submitPreparedApplication(ws, {
        id: prepD.triage_id,
        approvalToken: apprD.approval_token,
        selector: '#submit_app',
        port: cdpPort,
        targetId: prepD.target_id,
        pollTimeoutMs: 1200,
        pollIntervalMs: 150,
      }, { home: fakeHome });
      assert.equal(subD.ok, false);
      assert.equal(subD.outcome, 'submission_uncertain');
      assert.equal(subD.do_not_retry, true);
      assert.equal(postCounters.same200, 1);
      const retryD = await submitPreparedApplication(ws, {
        id: prepD.triage_id,
        approvalToken: apprD.approval_token,
        selector: '#submit_app',
        port: cdpPort,
        targetId: prepD.target_id,
      }, { home: fakeHome });
      assert.equal(retryD.blocked_by, 'submission_retry_blocked_uncertain');
      assert.equal(postCounters.same200, 1);

      // ── Scenario E: Shipped default dry_run: true prepares/reviews cleanly, blocks live Submit before consuming token, then user enables dry_run: false -> 1 confirmed Submit ──
      const wsDry = makeTempWs('veycraft-p4-dryrun-');
      try {
        seedSyntheticWorkspace(wsDry);
        const prepDry = await prepareApplicationForApproval(wsDry, {
          jobInput: { title: 'Principal Platform Engineer', company: 'DryRunCheck Co', url: confirmUrl, location: 'Cairo, Egypt', work_mode: 'remote', required_skills: ['Node.js'], description: 'Node.js' },
          port: cdpPort,
          allowLoopback: true,
          preferPdfEngine: 'native',
        }, { home: fakeHome });
        assert.equal(prepDry.unified_state, 'ready_for_approval');
        assert.equal(prepDry.submission_authorized, false);
        assert.equal(prepDry.submitted, false);
        assert.ok(prepDry.consolidated_review?.resume?.filename);
        assert.equal(prepDry.consolidated_review?.resume?.validation_result?.valid, true);
        assert.equal(prepDry.consolidated_review?.form_verification?.read_back_comparison_successful, true);

        const apprDry = authorizePreparedApplication(wsDry, {
          id: prepDry.triage_id,
          selector: '#submit_app',
          authorizationStatement: `FINAL APPROVAL TO SUBMIT ${prepDry.job_id}`,
        }, { home: fakeHome });
        assert.equal(apprDry.ok, true);

        const blockedByDryRun = await submitPreparedApplication(wsDry, {
          id: prepDry.triage_id,
          approvalToken: apprDry.approval_token,
          selector: '#submit_app',
          port: cdpPort,
          targetId: prepDry.target_id,
        }, { home: fakeHome });
        assert.equal(blockedByDryRun.ok, false);
        assert.equal(blockedByDryRun.dispatched, false);
        assert.equal(blockedByDryRun.submitted, false);
        assert.equal(blockedByDryRun.blocked_by, 'dry_run');
        assert.equal(postCounters.confirm, 1, 'dry_run: true must NEVER post to ATS');

        // Legitimate user-controlled step: enable live mode in config/guardrails.yaml -> preserved approval submits once cleanly
        enableLiveInIsolatedTestWs(wsDry);
        const liveAfterDryRun = await submitPreparedApplication(wsDry, {
          id: prepDry.triage_id,
          approvalToken: apprDry.approval_token,
          selector: '#submit_app',
          port: cdpPort,
          targetId: prepDry.target_id,
          pollTimeoutMs: 4000,
          pollIntervalMs: 120,
        }, { home: fakeHome });
        assert.equal(liveAfterDryRun.ok, true, liveAfterDryRun.error || liveAfterDryRun.message);
        assert.equal(liveAfterDryRun.outcome, 'submitted_confirmed');
        assert.equal(liveAfterDryRun.unified_state, 'submitted_confirmed');
        assert.equal(liveAfterDryRun.confirmation_reference, 'ORB-REF-9042');
        assert.ok(liveAfterDryRun.receipt_path);
        assert.equal(postCounters.confirm, 2);

        const dupDry = await submitPreparedApplication(wsDry, {
          id: prepDry.triage_id,
          approvalToken: apprDry.approval_token,
          selector: '#submit_app',
          port: cdpPort,
          targetId: prepDry.target_id,
        }, { home: fakeHome });
        assert.equal(dupDry.duplicate_prevented, true);
        assert.equal(dupDry.dispatched, false);
        assert.equal(postCounters.confirm, 2);
      } finally {
        try { fs.rmSync(wsDry, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
      }
    } finally {
      if (browserHandle) await browserHandle.close().catch(() => {});
      if (server) await new Promise(resolve => server.close(resolve)).catch(() => {});
      await new Promise(r => setTimeout(r, 250));
      try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
      try { fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
    }
  });
});
