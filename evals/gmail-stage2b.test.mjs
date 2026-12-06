import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOCAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = [
  process.env.JHO_CLI_PATH,
  path.join(LOCAL_ROOT, 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.veycraft', 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.job-hunter-os', 'bin', 'cli.mjs'),
].find(p => p && fs.existsSync(p));
assert.ok(CLI_PATH, 'Could not locate bin/cli.mjs');
const BIN_DIR = path.dirname(CLI_PATH);

const {
  PRIVACY_REVIEW_GATE,
  assertPersistencePrivacyGate,
  createDisabledPersistentStorageAdapter,
  createGmailLifecycleManager,
  runGmailLifecycleCli,
} = await import(pathToFileURL(path.join(BIN_DIR, 'gmail-lifecycle.mjs')).href);

const { runGmailCli } = await import(pathToFileURL(path.join(BIN_DIR, 'gmail-provider.mjs')).href);

function makeSyntheticLedger() {
  return [
    {
      application_id: 'app_fin_fs',
      company: 'FinScale Cloud',
      company_domain: 'finscale.cloud',
      title: 'Senior Full-Stack Engineer',
      url: 'https://boards.greenhouse.io/finscale/jobs/101',
      status: 'applied',
      applied_at: '2026-12-01T09:00:00Z',
      receipt_quote: 'Receipt #FIN-101',
      gmail_thread_id: 'th_fin_fs',
      stage_history: [],
      provenance: { created_by: 'test', receipt_verified: true, third_party_subject: false, email_message_id: null },
    },
    {
      application_id: 'app_fin_be',
      company: 'FinScale Cloud',
      company_domain: 'finscale.cloud',
      title: 'Senior Backend Engineer',
      url: 'https://boards.greenhouse.io/finscale/jobs/102',
      status: 'applied',
      applied_at: '2026-12-02T09:00:00Z',
      receipt_quote: 'Receipt #FIN-102',
      gmail_thread_id: 'th_fin_be',
      stage_history: [],
      provenance: { created_by: 'test', receipt_verified: true, third_party_subject: false, email_message_id: null },
    },
    {
      application_id: 'app_madar_ar',
      company: 'المدار الرقمي',
      company_domain: 'almadar-digital.example',
      title: 'مهندس برمجيات أول',
      url: 'https://almadar-digital.example/careers/55',
      status: 'applied',
      applied_at: '2026-12-01T10:00:00Z',
      receipt_quote: 'تم استلام طلبك #55',
      gmail_thread_id: 'th_madar_ar',
      stage_history: [],
      provenance: { created_by: 'test', receipt_verified: true, third_party_subject: false, email_message_id: null },
    },
    {
      application_id: 'app_pars_fa',
      company: 'ParsCloud',
      company_domain: 'parscloud.example',
      title: 'مهندس نرم\u200Cافزار ارشد',
      url: 'https://parscloud.example/jobs/77',
      status: 'applied',
      applied_at: '2026-12-01T11:00:00Z',
      receipt_quote: 'Receipt #PARS-77',
      gmail_thread_id: 'th_pars_fa',
      stage_history: [],
      provenance: { created_by: 'test', receipt_verified: true, third_party_subject: false, email_message_id: null },
    },
  ];
}

test('Stage 2B: supports all event types (opportunities + all employer responses) with zero pre-confirmation ledger mutations', () => {
  const ledger = makeSyntheticLedger();
  const initialLedgerJson = JSON.stringify(ledger);
  const mgr = createGmailLifecycleManager({ applications: ledger });

  const messages = [
    {
      id: 'm_opp_1', thread_id: 't_opp_1', sender_domain: 'jobalerts-noreply.linkedin.com', received_at: '2026-12-05T08:00:00Z',
      subject: 'Job Alert: Senior Full-Stack Engineer at NovaPay',
      plain_text: 'New jobs matching your profile. Role: Senior Full-Stack Engineer\nCompany: NovaPay\nTypeScript, React, Node.js. https://boards.greenhouse.io/novapay/jobs/501',
    },
    {
      id: 'm_rcpt_1', thread_id: 'th_fin_fs', sender_domain: 'finscale.cloud', received_at: '2026-12-01T09:05:00Z',
      subject: 'Thank you for applying to FinScale Cloud',
      plain_text: 'We have received your application for Senior Full-Stack Engineer.',
    },
    {
      id: 'm_reply_1', thread_id: 'th_fin_be', sender_domain: 'finscale.cloud', received_at: '2026-12-03T10:00:00Z',
      subject: 'Re: Senior Backend Engineer at FinScale Cloud',
      plain_text: 'Thanks for replying! Happy to answer your questions about the role.',
    },
    {
      id: 'm_iv_1', thread_id: 'th_fin_fs', sender_domain: 'finscale.cloud', received_at: '2026-12-04T12:00:00Z',
      subject: 'Interview Invitation: Senior Full-Stack Engineer - FinScale Cloud',
      plain_text: 'We would like to invite you to an interview on Tue, Dec 8 at 14:00 UTC via Google Meet.',
    },
    {
      id: 'm_ass_1', thread_id: 'th_fin_be', sender_domain: 'finscale.cloud', received_at: '2026-12-04T13:00:00Z',
      subject: 'Technical Assessment: Senior Backend Engineer - FinScale Cloud',
      plain_text: 'Please complete the HackerRank coding challenge due by Dec 10, 2026.',
    },
    {
      id: 'm_info_1', thread_id: 'th_fin_fs', sender_domain: 'finscale.cloud', received_at: '2026-12-04T14:00:00Z',
      subject: 'Quick questions - Senior Full-Stack Engineer',
      plain_text: 'Before we proceed, could you please share your notice period and expected salary?',
    },
    {
      id: 'm_fup_1', thread_id: 'th_fin_be', sender_domain: 'finscale.cloud', received_at: '2026-12-05T10:00:00Z',
      subject: 'Following up on your application at FinScale Cloud',
      plain_text: 'Just checking in on your application — still reviewing your application.',
    },
    {
      id: 'm_offer_1', thread_id: 'th_fin_fs', sender_domain: 'finscale.cloud', received_at: '2026-12-06T10:00:00Z',
      subject: 'Formal Offer: Senior Full-Stack Engineer at FinScale Cloud',
      plain_text: 'We are pleased to offer you the Senior Full-Stack Engineer position with a base salary offer of $140,000.',
    },
  ];

  for (const m of messages) {
    const res = mgr.ingestMessage(m);
    assert.equal(res.action, 'ingested');
    assert.ok(res.event.proposed_action, 'Every event must retain a proposed_action');
    assert.equal(res.event.provenance.limited_use_applies, true);
    assert.equal(res.event.provenance.privacy_review_status, 'pending_review');
  }

  // Zero ledger mutations during ingestion/proposal creation
  assert.equal(JSON.stringify(ledger), initialLedgerJson);
  assert.equal(mgr.listEvents().length, 8);
  assert.equal(mgr.listEvents({ state: 'proposed' }).length, 4); // opp + iv + ass + offer

  // Confirm opportunity proposal (in memory only, zero disk persistence)
  const oppEv = mgr.listEvents({ track: 'opportunity_discovery' })[0];
  const oppConfirmed = mgr.confirmEvent({ eventId: oppEv.event_id, expectedActionType: 'shortlist_opportunity' });
  assert.equal(oppConfirmed.event.state, 'confirmed');
  assert.equal(oppConfirmed.persisted_to_disk, false);
  assert.equal(oppConfirmed.limited_use_applies, true);
});

test('Stage 2B: ambiguous multi-application match requires explicit disambiguation before confirmation and preserves immutable receipts', () => {
  const ledger = makeSyntheticLedger();
  const mgr = createGmailLifecycleManager({ applications: ledger });

  const { event } = mgr.ingestMessage({
    id: 'm_ambig_1',
    thread_id: 'th_fin_new_ambig',
    sender_domain: 'finscale.cloud',
    received_at: '2026-12-05T15:00:00Z',
    subject: 'Interview Invitation - FinScale Cloud',
    plain_text: 'We would like to invite you to an interview with our engineering team on Zoom.',
  });

  assert.equal(event.state, 'observed');
  assert.equal(event.matching.status, 'ambiguous');
  assert.equal(mgr.listAmbiguousMatches().length, 1);

  // Cannot confirm an ambiguous observed event directly
  assert.throws(() => mgr.confirmEvent({
    eventId: event.event_id,
    expectedApplicationId: 'app_fin_be',
    expectedToStatus: 'interview',
    syntheticLedger: ledger,
  }), /UNAUTHORIZED_CONFIRMATION/);

  // Cannot disambiguate to an unrelated non-candidate application
  assert.throws(() => mgr.disambiguateMatch({
    eventId: event.event_id,
    selectedApplicationId: 'app_madar_ar',
  }), /INVALID_CANDIDATE_APPLICATION/);

  // Valid disambiguation promotes observed -> proposed WITHOUT mutating ledger
  const promoted = mgr.disambiguateMatch({
    eventId: event.event_id,
    selectedApplicationId: 'app_fin_be',
  });
  assert.equal(promoted.state, 'proposed');
  assert.equal(promoted.matching.user_disambiguated, true);
  assert.equal(ledger.find(a => a.application_id === 'app_fin_be').status, 'applied');

  // Explicit confirmation mutates synthetic ledger ONLY and preserves applied_at & receipt_quote
  const confirmed = mgr.confirmEvent({
    eventId: event.event_id,
    expectedApplicationId: 'app_fin_be',
    expectedToStatus: 'interview',
    syntheticLedger: ledger,
  });
  assert.equal(confirmed.event.state, 'confirmed');
  assert.equal(confirmed.application.status, 'interview');
  assert.equal(confirmed.application.applied_at, '2026-12-02T09:00:00Z');
  assert.equal(confirmed.application.receipt_quote, 'Receipt #FIN-102');
});

test('Stage 2B: duplicate idempotency, dismissal suppression, and invalid/repeated confirmations fail closed', () => {
  const ledger = makeSyntheticLedger();
  const mgr = createGmailLifecycleManager({ applications: ledger });

  const msg = {
    id: 'm_dup_1',
    thread_id: 'th_fin_fs',
    sender_domain: 'finscale.cloud',
    received_at: '2026-12-05T16:00:00Z',
    subject: 'Update on Senior Full-Stack Engineer at FinScale Cloud',
    plain_text: 'Unfortunately we will not be moving forward with your application.',
  };

  const first = mgr.ingestMessage(msg);
  const second = mgr.ingestMessage(msg);
  assert.equal(first.action, 'ingested');
  assert.equal(second.action, 'duplicate_ignored');
  assert.equal(mgr.listEvents().length, 1);

  mgr.dismissEvent({ eventId: first.event.event_id, reason: 'already_logged' });
  const third = mgr.ingestMessage(msg);
  assert.equal(third.action, 'duplicate_ignored');
  assert.equal(third.event.state, 'dismissed');

  // Dismissed event cannot be confirmed
  assert.throws(() => mgr.confirmEvent({
    eventId: first.event.event_id,
    expectedApplicationId: 'app_fin_fs',
    expectedToStatus: 'rejected',
    syntheticLedger: ledger,
  }), /UNAUTHORIZED_CONFIRMATION/);

  // Unknown event fails closed
  assert.throws(() => mgr.confirmEvent({
    eventId: 'gev_does_not_exist',
    expectedApplicationId: 'app_fin_fs',
    expectedToStatus: 'rejected',
    syntheticLedger: ledger,
  }), /EVENT_NOT_FOUND/);
});

test('Stage 2B: privacy gate cannot be bypassed and zero persistent Gmail-derived data is written', async () => {
  assert.equal(PRIVACY_REVIEW_GATE.gmail_persistence_enabled, false);
  assert.equal(PRIVACY_REVIEW_GATE.real_ledger_transfer_enabled, false);
  assert.throws(() => assertPersistencePrivacyGate(), /GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW/);

  const disabledStore = createDisabledPersistentStorageAdapter();
  assert.throws(() => disabledStore.save(), /GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW/);
  assert.throws(() => disabledStore.flush(), /GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW/);
  assert.throws(() => disabledStore.persist(), /GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW/);

  assert.throws(() => createGmailLifecycleManager({
    storageAdapter: { is_persistent: true },
  }), /GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW/);

  const ledger = makeSyntheticLedger();
  const mgr = createGmailLifecycleManager({ applications: ledger });
  const { event } = mgr.ingestMessage({
    id: 'm_priv_1',
    thread_id: 'th_fin_fs',
    sender_domain: 'finscale.cloud',
    received_at: '2026-12-05T17:00:00Z',
    subject: 'Interview Invitation: Senior Full-Stack Engineer',
    plain_text: 'We invite you to an interview on Zoom.',
  });

  // Bypass attempts must all fail closed
  for (const flag of [{ persistToRealLedger: true }, { bypassPrivacyGate: true }, { forcePersist: true }]) {
    assert.throws(() => mgr.confirmEvent({
      eventId: event.event_id,
      expectedApplicationId: 'app_fin_fs',
      expectedToStatus: 'interview',
      syntheticLedger: ledger,
      ...flag,
    }), /GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW/);
  }

  // CLI --persist / --write-ledger also blocked
  const cliBlocked = runGmailLifecycleCli('confirm', ['--event-id', event.event_id, '--persist', '--json'], { manager: mgr, syntheticLedger: ledger });
  assert.equal(cliBlocked.exitCode, 1);
  assert.equal(cliBlocked.data.code, 'GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW');

  // Verify logs/gmail/events.json does NOT exist
  assert.equal(fs.existsSync(path.resolve('logs', 'gmail', 'events.json')), false);
});

test('Stage 2B: Arabic, Persian, and mixed RTL/LTR events work cleanly through lifecycle and CLI', async () => {
  const ledger = makeSyntheticLedger();
  const mgr = createGmailLifecycleManager({ applications: ledger });

  const ar = mgr.ingestMessage({
    id: 'm_ar_1',
    thread_id: 'th_madar_ar',
    sender_domain: 'almadar-digital.example',
    received_at: '2026-12-04T15:00:00Z',
    subject: 'دعوة لمقابلة تقنية - مهندس برمجيات أول - المدار الرقمي (Al-Madar Digital)',
    plain_text: 'نود دعوتك لمقابلة تقنية عبر Zoom يوم 2026-12-09 الساعة 11:00 AM EET.',
  });
  assert.equal(ar.event.state, 'proposed');
  assert.equal(ar.event.proposed_to_status, 'interview');

  const fa = mgr.ingestMessage({
    id: 'm_fa_1',
    thread_id: 'th_pars_fa',
    sender_domain: 'parscloud.example',
    received_at: '2026-12-04T16:00:00Z',
    subject: 'دعوت به مصاحبه فنی - مهندس نرم\u200Cافزار ارشد',
    plain_text: 'با سلام، از شما برای مصاحبه فنی دعوت به عمل می\u200Cآوریم.',
  });
  assert.equal(fa.event.state, 'proposed');
  assert.equal(fa.event.proposed_to_status, 'interview');

  // CLI operations: events, inspect, ambiguous, confirm, dismiss
  const listRes = runGmailLifecycleCli('events', ['--state', 'proposed', '--json'], { manager: mgr });
  assert.equal(listRes.exitCode, 0);
  assert.equal(listRes.data.count, 2);
  assert.equal(listRes.data.storage_mode, 'in_memory_only');

  const inspectRes = runGmailLifecycleCli('inspect', ['--event-id', ar.event.event_id, '--json'], { manager: mgr });
  assert.equal(inspectRes.exitCode, 0);
  assert.equal(inspectRes.data.event.matching.matched_application_id, 'app_madar_ar');

  const confirmRes = runGmailLifecycleCli('confirm', [
    '--event-id', ar.event.event_id,
    '--application-id', 'app_madar_ar',
    '--to-status', 'interview',
    '--json',
  ], { manager: mgr, syntheticLedger: ledger });
  assert.equal(confirmRes.exitCode, 0);
  assert.equal(confirmRes.data.application.status, 'interview');
  assert.equal(confirmRes.data.application.applied_at, '2026-12-01T10:00:00Z');
  assert.equal(confirmRes.data.persisted_to_disk, false);

  const dismissRes = runGmailLifecycleCli('dismiss', ['--event-id', fa.event.event_id, '--reason', 'rescheduled', '--json'], { manager: mgr });
  assert.equal(dismissRes.exitCode, 0);
  assert.equal(dismissRes.data.event.state, 'dismissed');

  // Top-level runGmailCli dispatches Stage 2B subcommands cleanly and explicitly labels cross-process limitation
  const topEvents = await runGmailCli(process.cwd(), ['events', '--json']);
  assert.equal(topEvents.exitCode, 0);
  assert.equal(topEvents.data.storage_mode, 'in_memory_only');
  assert.equal(topEvents.data.cross_process_supported, false);
  assert.equal(topEvents.data.standalone_empty_session, true);
  assert.match(topEvents.data.limitation_note, /cross-process/i);
});
