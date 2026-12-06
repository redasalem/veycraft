// Zero-dependency Freelance Mission Control CLI command parser & router.
// Uses Node.js built-in modules only. Never performs automatic external submissions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  registerOpportunity,
  updateOpportunity,
  transitionOpportunity,
  listOpportunities,
  getOpportunityDetail,
  registerClient,
  listClients,
  getClientDetail,
  createProposal,
  reviseProposal,
  prepareProposalReview,
  approveProposal,
  recordProposalSubmission,
  updateProposalStatus,
  listProposals,
  getProposalDetail,
  recordConversationResponse,
  scheduleFollowUp,
  completeFollowUp,
  listPendingFollowUps,
  listConversations,
  migrateLegacyFreelanceTracker,
  recoverFreelanceStore,
  summarizeFreelanceWorkspace,
} from './freelance-store.mjs';
import {
  evaluateFreelanceOpportunity,
  evaluateFreelanceClientRisk,
  generateFreelanceProposalBrief,
} from './freelance-intelligence.mjs';

const BOOL_FLAGS = new Set([
  '--json',
  '--help',
  '-h',
  '--dry-run',
  '--apply',
  '--write',
  '--save',
  '--update-if-exists',
  '--reject-similar',
  '--payment-verified',
  '--payment-unverified',
  '--force',
]);

export function parseFreelanceArgs(rawArgs = []) {
  const positional = [];
  const flags = {};
  const multi = {};

  for (let i = 0; i < rawArgs.length; i++) {
    const a = String(rawArgs[i]);
    if (a === '--') {
      positional.push(...rawArgs.slice(i + 1));
      break;
    }
    if (!a.startsWith('-') || a === '-') {
      positional.push(a);
      continue;
    }
    const eqIdx = a.indexOf('=');
    if (eqIdx > 0) {
      const k = a.slice(0, eqIdx);
      const v = a.slice(eqIdx + 1);
      flags[k] = v;
      if (!multi[k]) multi[k] = [];
      multi[k].push(v);
      continue;
    }
    if (BOOL_FLAGS.has(a)) {
      flags[a] = true;
      continue;
    }
    const next = rawArgs[i + 1];
    if (next === undefined || (String(next).startsWith('--') && !/^-\d/.test(String(next)))) {
      throw new Error(`Option ${a} requires a value.`);
    }
    i += 1;
    flags[a] = String(next);
    if (!multi[a]) multi[a] = [];
    multi[a].push(String(next));
  }

  return { positional, flags, multi };
}

function splitList(raw, multiArr = null) {
  const out = [];
  if (Array.isArray(multiArr) && multiArr.length > 0) {
    for (const entry of multiArr) {
      for (const part of String(entry).split(';')) {
        const clean = part.trim();
        if (clean) out.push(clean);
      }
    }
    return out;
  }
  if (!raw) return out;
  for (const part of String(raw).split(/[;,]/)) {
    const clean = part.trim();
    if (clean) out.push(clean);
  }
  return out;
}

function readTextOrFile(flags, textFlag, fileFlag, cwd) {
  if (flags[fileFlag]) {
    const abs = path.resolve(cwd, flags[fileFlag]);
    if (!fs.existsSync(abs)) throw new Error(`File not found: ${flags[fileFlag]}`);
    return fs.readFileSync(abs, 'utf8');
  }
  return flags[textFlag];
}

export function getFreelanceHelpLines() {
  return [
    'Veycraft Freelance Mission Control — Local-First Freelance CRM (Zero-Dependency CLI)',
    '',
    'Workspace & Migration:',
    '  veycraft freelance status [--json]                                      Show CRM counts, guardrails & overdue follow-ups',
    '  veycraft freelance migrate [--dry-run | --apply] [--file <md>] [--json] Import legacy tracker/freelance-proposals.md safely',
    '  veycraft freelance recover [--json]                                     Quarantine corrupt store / stale lock & restore backup',
    '',
    'Opportunities (CRM):',
    '  veycraft freelance opp add --title <t> --platform <p> [--url <u>] [--category <c>] [--skills a,b] [--budget-min n] [--budget-max n] [--budget-type fixed|hourly|retainer] [--currency USD] [--deadline-days n] [--client-id id | --client-name n] [--description d] [--json]',
    '  veycraft freelance opp update <opp_id> [--title t] [--budget-min n] [--budget-max n] [--skills a,b] [--deadline-days n] [--notes n] [--json]',
    '  veycraft freelance opp list [--status s] [--platform p] [--category c] [--json]',
    '  veycraft freelance opp show <opp_id> [--json]',
    '  veycraft freelance opp transition <opp_id> --to <status> [--reason r] [--notes n] [--json]',
    '',
    'Clients (Evidence-Based CRM):',
    '  veycraft freelance client add --name <n> --platform <p> [--url <u>] [--country c] [--channel on_platform|off_platform_requested|unknown] [--payment-verified | --payment-unverified] [--hire-rate n] [--total-spent n] [--currency USD] [--past-hires n] [--rating n] [--signal s] [--risk-flag f] [--json]',
    '  veycraft freelance client list [--platform p] [--json]',
    '  veycraft freelance client show <client_id> [--json]',
    '  veycraft freelance client risk <client_id> [--opp opp_id] [--json]      Evidence-based client risk report (zero fabricated scores)',
    '',
    'AI Business & Proposal Intelligence (Human-Controlled):',
    '  veycraft freelance evaluate <opp_id> [--json]                           Score verified skill fit, budget feasibility, deadline realism & client risk',
    '  veycraft freelance draft <opp_id> [--price n] [--days n] [--currency USD] [--model fixed|hourly|milestone|retainer] [--save] [--proposal prop_id] [--json]',
    '',
    'Proposals (Versioned & Human-Approval Gated):',
    '  veycraft freelance proposal create <opp_id> (--text <t> | --text-file <f>) [--price n] [--currency USD] [--model fixed|hourly|milestone|retainer] [--days n] [--deliverable d] [--exclusion e] [--question q] [--json]',
    '  veycraft freelance proposal revise <prop_id> [--text t | --text-file f] [--price n] [--days n] [--notes n] [--json]  (auto-invalidates prior approval)',
    '  veycraft freelance proposal list [--status s] [--opp opp_id] [--json]',
    '  veycraft freelance proposal show <prop_id> [--json]',
    '  veycraft freelance proposal review <prop_id> [--json]                   Show exact approval payload & SHA-256',
    '  veycraft freelance proposal approve <prop_id> --payload-sha <sha256> [--json]',
    '  veycraft freelance proposal submit <prop_id> --receipt "<proof>" [--json] (blocked when dry_run: true or unapproved)',
    '  veycraft freelance proposal status <prop_id> --to <shortlisted|negotiating|accepted|rejected|withdrawn|expired> [--reason r] [--json]',
    '',
    'Responses & Follow-Ups:',
    '  veycraft freelance response add <opp_id> --summary <s> [--type question|shortlist|counter_offer|acceptance|rejection|ghosted|other] [--direction inbound|outbound_sent|note] [--proposal prop_id] [--follow-up YYYY-MM-DD] [--json]',
    '  veycraft freelance response list [--opp opp_id] [--json]',
    '  veycraft freelance followup list [--json]                               List pending & overdue follow-ups',
    '  veycraft freelance followup schedule <opp_id> --due YYYY-MM-DD [--summary s] [--draft d] [--json]',
    '  veycraft freelance followup complete <conv_id> [--status completed|cancelled] [--json]',
  ];
}

export function runFreelanceCli(root, rawArgs = [], {
  home = os.homedir(),
  cwd = process.cwd(),
  nowIso = new Date().toISOString(),
  extraHandlers = null,
} = {}) {
  const { positional, flags, multi } = parseFreelanceArgs(rawArgs);
  const json = Boolean(flags['--json']);
  const group = (positional[0] || '').toLowerCase();
  const action = (positional[1] || '').toLowerCase();

  if (!group || group === 'help' || flags['--help'] || flags['-h']) {
    const lines = getFreelanceHelpLines();
    return { exitCode: 0, json, data: { ok: true, help: lines.join('\n') }, lines };
  }

  if (extraHandlers && typeof extraHandlers[group] === 'function') {
    return extraHandlers[group]({ root, action, positional, flags, multi, json, home, cwd, nowIso });
  }

  if (group === 'status') {
    const data = summarizeFreelanceWorkspace(root, { home, nowIso });
    const lines = [
      `Freelance Mission Control (${data.store_exists ? 'initialized' : 'empty'}): ${data.store_rel}`,
      `Counts: ${data.counts.opportunities} opportunities | ${data.counts.clients} clients | ${data.counts.proposals} proposals | ${data.counts.projects} projects | ${data.counts.payments} payments`,
      `Follow-ups: ${data.counts.pending_followups} pending (${data.counts.overdue_followups} overdue)`,
      `Safety: dry_run=${data.safety.dry_run} | approval_mode=${data.safety.approval_mode}`,
    ];
    return { exitCode: 0, json, data, lines };
  }

  if (group === 'migrate') {
    const apply = Boolean(flags['--apply']);
    const data = migrateLegacyFreelanceTracker(root, {
      filePath: flags['--file'] || null,
      apply,
      home,
      nowIso,
    });
    const lines = [
      `Legacy freelance migration (${data.mode}): parsed ${data.parsed_rows} row(s), ${apply ? `imported ${data.imported}` : `would import ${data.would_import}`}, skipped ${data.skipped_duplicates} duplicate(s).`,
      ...(data.backup_path ? [`Backup saved: ${data.backup_path}`] : []),
      ...data.warnings,
    ];
    return { exitCode: 0, json, data, lines };
  }

  if (group === 'recover') {
    const data = recoverFreelanceStore(root, { home, nowIso });
    const lines = [
      `Freelance store recovery status: ${data.status}`,
      ...data.actions,
    ];
    return { exitCode: 0, json, data, lines };
  }

  if (group === 'opp' || group === 'opportunity') {
    if (action === 'add' || action === 'register') {
      const description = readTextOrFile(flags, '--description', '--description-file', cwd) || '';
      const data = registerOpportunity(root, {
        title: flags['--title'],
        platform: flags['--platform'] || 'other',
        url: flags['--url'] || null,
        category: flags['--category'] || 'general',
        description,
        required_skills: splitList(flags['--skills'], multi['--skill']),
        budget_type: flags['--budget-type'],
        budget_min: flags['--budget-min'],
        budget_max: flags['--budget-max'],
        currency: flags['--currency'],
        deadline_days: flags['--deadline-days'],
        deadline_at: flags['--deadline-at'],
        client_id: flags['--client-id'] || null,
        client_name: flags['--client-name'] || null,
        client_url: flags['--client-url'] || null,
        notes: flags['--notes'] || '',
        update_if_exists: Boolean(flags['--update-if-exists']),
        reject_similar: Boolean(flags['--reject-similar']),
      }, { home, nowIso });
      const o = data.opportunity;
      const lines = [
        `Opportunity ${data.action}: ${o.id} — "${o.title}" [${o.platform}] (${o.status})`,
        ...data.duplicate_warnings.map(w => `Warning: ${w}`),
      ];
      return { exitCode: 0, json, data, lines };
    }
    if (action === 'update') {
      const id = positional[2];
      if (!id) throw new Error('Usage: veycraft freelance opp update <opp_id> [fields...]');
      const patch = {};
      if (flags['--title'] !== undefined) patch.title = flags['--title'];
      if (flags['--category'] !== undefined) patch.category = flags['--category'];
      if (flags['--description'] !== undefined || flags['--description-file'] !== undefined) {
        patch.description = readTextOrFile(flags, '--description', '--description-file', cwd);
      }
      if (flags['--skills'] !== undefined || multi['--skill']) patch.required_skills = splitList(flags['--skills'], multi['--skill']);
      if (flags['--budget-type'] !== undefined) patch.budget_type = flags['--budget-type'];
      if (flags['--budget-min'] !== undefined) patch.budget_min = flags['--budget-min'];
      if (flags['--budget-max'] !== undefined) patch.budget_max = flags['--budget-max'];
      if (flags['--currency'] !== undefined) patch.currency = flags['--currency'];
      if (flags['--deadline-days'] !== undefined) patch.deadline_days = flags['--deadline-days'];
      if (flags['--deadline-at'] !== undefined) patch.deadline_at = flags['--deadline-at'];
      if (flags['--client-id'] !== undefined) patch.client_id = flags['--client-id'];
      if (flags['--notes'] !== undefined) patch.notes = flags['--notes'];
      const opp = updateOpportunity(root, id, patch, { home, nowIso });
      return { exitCode: 0, json, data: opp, lines: [`Updated opportunity ${opp.id} ("${opp.title}").`] };
    }
    if (action === 'list') {
      const items = listOpportunities(root, { status: flags['--status'] || null, platform: flags['--platform'] || null, category: flags['--category'] || null, home });
      const lines = items.length === 0
        ? ['No freelance opportunities recorded yet.']
        : items.map(o => `${o.id} | ${o.status} | ${o.platform} | ${o.title}${o.budget.max !== null ? ` (${o.budget.currency || ''} ${o.budget.min ?? o.budget.max}-${o.budget.max})` : ''}`);
      return { exitCode: 0, json, data: { count: items.length, opportunities: items }, lines };
    }
    if (action === 'show') {
      const id = positional[2];
      if (!id) throw new Error('Usage: veycraft freelance opp show <opp_id>');
      const data = getOpportunityDetail(root, id, { home });
      const o = data.opportunity;
      const lines = [
        `${o.id} — ${o.title} [${o.platform} | ${o.category}]`,
        `Status: ${o.status} | Budget: ${o.budget.type} ${o.budget.min ?? 'n/a'}-${o.budget.max ?? 'n/a'} ${o.budget.currency || ''} | Deadline: ${o.deadline_days ? `${o.deadline_days}d` : (o.deadline_at || 'unstated')}`,
        `Client: ${data.client ? `${data.client.id} (${data.client.name})` : 'none'} | Proposals: ${data.proposals.length} | Conversations: ${data.conversations.length} | Projects: ${data.projects.length}`,
      ];
      return { exitCode: 0, json, data, lines };
    }
    if (action === 'transition') {
      const id = positional[2];
      const toStatus = flags['--to'];
      if (!id || !toStatus) throw new Error('Usage: veycraft freelance opp transition <opp_id> --to <status> [--reason r]');
      const data = transitionOpportunity(root, id, toStatus, { reason: flags['--reason'] || null, notes: flags['--notes'] || '', home, nowIso });
      return { exitCode: 0, json, data, lines: [`Opportunity ${id}: ${data.changed ? `${data.from_status} -> ${data.to_status}` : `already ${toStatus}`}`] };
    }
    throw new Error(`Unknown opp subcommand "${action}". Expected: add, update, list, show, transition.`);
  }

  if (group === 'client') {
    if (action === 'add' || action === 'update') {
      const paymentVerified = flags['--payment-verified'] ? true : (flags['--payment-unverified'] ? false : undefined);
      const data = registerClient(root, {
        id: action === 'update' ? positional[2] : undefined,
        name: flags['--name'],
        platform: flags['--platform'] || 'other',
        profile_url: flags['--url'] || null,
        country: flags['--country'] || null,
        communication_channel: flags['--channel'] || undefined,
        payment_verified: paymentVerified,
        hire_rate_pct: flags['--hire-rate'],
        total_spent: flags['--total-spent'],
        total_spent_currency: flags['--currency'],
        past_hires: flags['--past-hires'],
        rating: flags['--rating'],
        review_count: flags['--reviews'],
        verified_signals: splitList(flags['--signals'], multi['--signal']),
        risk_flags: splitList(flags['--risk-flags'], multi['--risk-flag']),
        notes: flags['--notes'],
      }, { home, nowIso });
      return { exitCode: 0, json, data, lines: [`Client ${data.action}: ${data.client.id} — ${data.client.name} [${data.client.platform}]`] };
    }
    if (action === 'list') {
      const items = listClients(root, { platform: flags['--platform'] || null, home });
      const lines = items.length === 0
        ? ['No freelance clients recorded yet.']
        : items.map(c => `${c.id} | ${c.platform} | ${c.name} | payment_verified=${c.evidence.payment_verified ?? 'unknown'} | channel=${c.communication_channel}`);
      return { exitCode: 0, json, data: { count: items.length, clients: items }, lines };
    }
    if (action === 'show') {
      const id = positional[2];
      if (!id) throw new Error('Usage: veycraft freelance client show <client_id>');
      const data = getClientDetail(root, id, { home });
      const c = data.client;
      const lines = [
        `${c.id} — ${c.name} [${c.platform}]`,
        `Payment verified: ${c.evidence.payment_verified ?? 'unknown'} | Hire rate: ${c.evidence.hire_rate_pct ?? 'unknown'}% | Total spent: ${c.evidence.total_spent ?? 'unknown'} ${c.evidence.total_spent_currency || ''}`,
        `Channel: ${c.communication_channel} | Opportunities: ${data.opportunities.length} | Projects: ${data.projects.length}`,
      ];
      return { exitCode: 0, json, data, lines };
    }
    if (action === 'risk') {
      const id = positional[2];
      if (!id) throw new Error('Usage: veycraft freelance client risk <client_id> [--opp opp_id]');
      const detail = getClientDetail(root, id, { home });
      const opp = flags['--opp'] ? getOpportunityDetail(root, flags['--opp'], { home }).opportunity : null;
      const data = evaluateFreelanceClientRisk({ client: detail.client, opportunity: opp });
      const lines = [
        `Client Risk Report (${data.client_id} — ${data.client_name}): risk_level=${data.risk_level} | evidence=${data.evidence_completeness} | trust_score_invented=${data.trust_score_invented}`,
        `Confirmed facts: ${data.confirmed_facts.length} | Risk signals: ${data.risk_signals.length} | Unknown fields: ${data.unknown_information.length}`,
        ...data.risk_signals.map(r => `[${r.severity.toUpperCase()}] ${r.code}: ${r.evidence}`),
      ];
      return { exitCode: 0, json, data, lines };
    }
    throw new Error(`Unknown client subcommand "${action}". Expected: add, update, list, show, risk.`);
  }

  if (group === 'proposal') {
    if (action === 'create') {
      const oppId = positional[2];
      const text = readTextOrFile(flags, '--text', '--text-file', cwd);
      if (!oppId || !text) throw new Error('Usage: veycraft freelance proposal create <opp_id> (--text <t> | --text-file <f>) [options]');
      const data = createProposal(root, {
        opportunity_id: oppId,
        text,
        offered_price: flags['--price'],
        pricing_model: flags['--model'] || 'fixed',
        currency: flags['--currency'] || 'USD',
        expected_delivery_days: flags['--days'],
        expected_delivery_at: flags['--delivery-at'],
        deliverables: splitList(flags['--deliverables'], multi['--deliverable']),
        exclusions: splitList(flags['--exclusions'], multi['--exclusion']),
        clarification_questions: splitList(flags['--questions'], multi['--question']),
        negotiation_notes: splitList(flags['--negotiation-notes'], multi['--negotiation-note']),
        notes: flags['--notes'] || '',
      }, { home, nowIso });
      return { exitCode: 0, json, data, lines: [`Created proposal ${data.id} (v${data.current_version}, status=${data.status}, approval_required=true).`] };
    }
    if (action === 'revise') {
      const propId = positional[2];
      if (!propId) throw new Error('Usage: veycraft freelance proposal revise <prop_id> [--text t | --text-file f] [--price n] [--days n]');
      const patch = {};
      if (flags['--text'] !== undefined || flags['--text-file'] !== undefined) patch.text = readTextOrFile(flags, '--text', '--text-file', cwd);
      if (flags['--price'] !== undefined) patch.offered_price = flags['--price'];
      if (flags['--days'] !== undefined) patch.expected_delivery_days = flags['--days'];
      if (flags['--currency'] !== undefined) patch.currency = flags['--currency'];
      if (flags['--model'] !== undefined) patch.pricing_model = flags['--model'];
      if (flags['--deliverables'] !== undefined || multi['--deliverable']) patch.deliverables = splitList(flags['--deliverables'], multi['--deliverable']);
      if (flags['--exclusions'] !== undefined || multi['--exclusion']) patch.exclusions = splitList(flags['--exclusions'], multi['--exclusion']);
      if (flags['--notes'] !== undefined) patch.notes = flags['--notes'];
      const data = reviseProposal(root, propId, patch, { home, nowIso });
      const lines = [
        `Revised proposal ${data.proposal.id} -> v${data.proposal.current_version} (status=${data.proposal.status}).`,
        ...(data.approval_invalidated ? ['Prior approval invalidated by edit. Re-run `proposal review` and explicit `proposal approve`.'] : []),
      ];
      return { exitCode: 0, json, data, lines };
    }
    if (action === 'list') {
      const items = listProposals(root, { status: flags['--status'] || null, opportunityId: flags['--opp'] || null, home });
      const lines = items.length === 0
        ? ['No freelance proposals recorded yet.']
        : items.map(p => `${p.id} | ${p.status} | v${p.current_version} | opp=${p.opportunity_id} | ${p.currency} ${p.offered_price ?? 'n/a'} | approved=${p.approval.approved}`);
      return { exitCode: 0, json, data: { count: items.length, proposals: items }, lines };
    }
    if (action === 'show') {
      const propId = positional[2];
      if (!propId) throw new Error('Usage: veycraft freelance proposal show <prop_id>');
      const data = getProposalDetail(root, propId, { home });
      const p = data.proposal;
      const lines = [
        `${p.id} (v${p.current_version}) | status=${p.status} | approved=${p.approval.approved}`,
        `Opportunity: ${p.opportunity_id} (${data.opportunity?.title || ''}) | Price: ${p.currency} ${p.offered_price ?? 'n/a'} (${p.pricing_model}) | Delivery: ${p.expected_delivery_days ?? 'n/a'}d`,
      ];
      return { exitCode: 0, json, data, lines };
    }
    if (action === 'review') {
      const propId = positional[2];
      if (!propId) throw new Error('Usage: veycraft freelance proposal review <prop_id>');
      const data = prepareProposalReview(root, propId, { home, nowIso });
      const lines = [
        `Proposal Review Card: ${data.proposal_id} (v${data.version}) -> "${data.opportunity_title}" [${data.platform}]`,
        `Price: ${data.currency} ${data.offered_price ?? 'unstated'} (${data.pricing_model}) | Delivery: ${data.expected_delivery_days ?? 'unstated'}d | dry_run=${data.dry_run}`,
        `Approval Payload SHA-256: ${data.approval_payload_sha256}`,
        `Next Action (explicit human approval required): ${data.approve_command}`,
      ];
      return { exitCode: 0, json, data, lines };
    }
    if (action === 'approve') {
      const propId = positional[2];
      if (!propId) throw new Error('Usage: veycraft freelance proposal approve <prop_id> --payload-sha <sha256>');
      const data = approveProposal(root, propId, { payloadSha: flags['--payload-sha'] || null, home, nowIso });
      return { exitCode: 0, json, data, lines: [`Approved proposal ${propId} (SHA-256 ${data.approval_payload_sha256.slice(0, 12)}...). ${data.note}`] };
    }
    if (action === 'submit') {
      const propId = positional[2];
      if (!propId) throw new Error('Usage: veycraft freelance proposal submit <prop_id> --receipt "<proof>"');
      const data = recordProposalSubmission(root, propId, { receipt: flags['--receipt'] || null, home, nowIso });
      const lines = data.dry_run
        ? [`DRY_RUN active: ${data.message}`]
        : [`Recorded verified submission for proposal ${propId} (receipt stored).`];
      return { exitCode: 0, json, data, lines };
    }
    if (action === 'status') {
      const propId = positional[2];
      const toStatus = flags['--to'];
      if (!propId || !toStatus) throw new Error('Usage: veycraft freelance proposal status <prop_id> --to <status> [--reason r]');
      const data = updateProposalStatus(root, propId, toStatus, { reason: flags['--reason'] || null, notes: flags['--notes'] || '', home, nowIso });
      return { exitCode: 0, json, data, lines: [`Proposal ${propId}: ${data.changed ? `${data.from_status} -> ${data.to_status}` : `already ${toStatus}`}`] };
    }
    throw new Error(`Unknown proposal subcommand "${action}". Expected: create, revise, list, show, review, approve, submit, status.`);
  }

  if (group === 'response') {
    if (action === 'add') {
      const oppId = positional[2];
      if (!oppId || !flags['--summary']) throw new Error('Usage: veycraft freelance response add <opp_id> --summary <s> [--type ...] [--follow-up YYYY-MM-DD]');
      const data = recordConversationResponse(root, {
        opportunity_id: oppId,
        proposal_id: flags['--proposal'] || null,
        direction: flags['--direction'] || 'inbound',
        channel: flags['--channel'] || null,
        summary: flags['--summary'],
        response_type: flags['--type'] || 'other',
        reason: flags['--reason'] || null,
        follow_up_due_at: flags['--follow-up'] || null,
        follow_up_draft: flags['--follow-up-draft'] || null,
      }, { home, nowIso });
      return { exitCode: 0, json, data, lines: [`Recorded ${data.direction} response ${data.id} (${data.response_type}) for ${oppId}.`] };
    }
    if (action === 'list') {
      const items = listConversations(root, { opportunityId: flags['--opp'] || null, home });
      const lines = items.length === 0
        ? ['No responses or conversations recorded yet.']
        : items.map(c => `${c.id} | ${c.recorded_at.slice(0, 10)} | ${c.direction} | ${c.response_type} | opp=${c.opportunity_id} | ${c.summary}`);
      return { exitCode: 0, json, data: { count: items.length, conversations: items }, lines };
    }
    throw new Error(`Unknown response subcommand "${action}". Expected: add, list.`);
  }

  if (group === 'followup') {
    if (action === 'list' || !action) {
      const items = listPendingFollowUps(root, { nowIso, home });
      const lines = items.length === 0
        ? ['No pending freelance follow-ups.']
        : items.map(f => `${f.conversation_id} | ${f.status.toUpperCase()} | due=${(f.due_at || '').slice(0, 10)} | ${f.opportunity_id} (${f.opportunity_title}) | ${f.summary}`);
      return { exitCode: 0, json, data: { count: items.length, followups: items }, lines };
    }
    if (action === 'schedule') {
      const oppId = positional[2];
      if (!oppId || !flags['--due']) throw new Error('Usage: veycraft freelance followup schedule <opp_id> --due YYYY-MM-DD [--summary s] [--draft d]');
      const data = scheduleFollowUp(root, {
        opportunity_id: oppId,
        proposal_id: flags['--proposal'] || null,
        due_at: flags['--due'],
        summary: flags['--summary'] || null,
        draft_text: flags['--draft'] || null,
        channel: flags['--channel'] || 'platform',
      }, { home, nowIso });
      return { exitCode: 0, json, data, lines: [`Scheduled follow-up ${data.id} for ${oppId} due ${data.follow_up.due_at.slice(0, 10)}.`] };
    }
    if (action === 'complete') {
      const convId = positional[2];
      if (!convId) throw new Error('Usage: veycraft freelance followup complete <conv_id> [--status completed|cancelled]');
      const data = completeFollowUp(root, convId, { status: flags['--status'] || 'completed', home, nowIso });
      return { exitCode: 0, json, data, lines: [`Follow-up ${convId} marked ${data.follow_up.status}.`] };
    }
    throw new Error(`Unknown followup subcommand "${action}". Expected: list, schedule, complete.`);
  }

  if (group === 'evaluate') {
    const oppId = positional[1];
    if (!oppId) throw new Error('Usage: veycraft freelance evaluate <opp_id> [--json]');
    const data = evaluateFreelanceOpportunity(root, oppId, { persist: true, home, nowIso });
    const lines = [
      `Evaluation ${data.opportunity_id}: Fit ${data.fit_score_0_100}/100 (${data.recommendation}) | Client risk=${data.client_risk.risk_level}`,
      `Skills matched: ${data.skill_match.matched_skills.map(s => s.skill).join(', ') || 'none'} | Missing/unverified: ${data.skill_match.missing_qualifications.map(s => s.skill).join(', ') || 'none'}`,
      `Budget: ${data.budget_feasibility.status} | Deadline: ${data.deadline_assessment.status} | Suspicious flags: ${data.suspicious_requirements.length}`,
      ...data.reasoning.map(r => `- ${r}`),
    ];
    return { exitCode: 0, json, data, lines };
  }

  if (group === 'draft') {
    const oppId = positional[1];
    if (!oppId) throw new Error('Usage: veycraft freelance draft <opp_id> [--price n] [--days n] [--currency USD] [--save] [--proposal prop_id] [--json]');
    const data = generateFreelanceProposalBrief(root, oppId, {
      price: flags['--price'] !== undefined ? Number(flags['--price']) : null,
      days: flags['--days'] !== undefined ? Number(flags['--days']) : null,
      currency: flags['--currency'] || null,
      pricingModel: flags['--model'] || null,
      save: Boolean(flags['--save']),
      reviseProposalId: flags['--proposal'] || null,
      home,
      nowIso,
    });
    const lines = [
      `Proposal Intelligence Draft for ${data.opportunity_id} ("${data.opportunity_title}") — Fit ${data.fit_score_0_100}/100 (${data.recommendation})`,
      `Estimate (${data.estimate.basis}): ${data.estimate.currency} ${data.estimate.suggested_price ?? 'owner_quote_needed'} (${data.estimate.pricing_model}), ${data.estimate.suggested_delivery_days}d`,
      `Deliverables: ${data.deliverables.length} | Exclusions: ${data.exclusions.length} | Clarification questions: ${data.clarification_questions.length}`,
      ...(data.saved_proposal_id ? [`Saved versioned draft: ${data.saved_proposal_id} (v${data.saved_proposal_version}, approval_required=true)`] : []),
      `Next Action: ${data.next_action}`,
    ];
    return { exitCode: 0, json, data, lines };
  }

  throw new Error(`Unknown freelance command "${group}". Run \`veycraft freelance help\` for usage.`);
}
