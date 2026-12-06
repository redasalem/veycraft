// Zero-dependency Freelance Project Delivery Lifecycle, Bookkeeping-Only Payments,
// and Deterministic Business Analytics & Reporting Engine (Phase 4).
// Uses Node.js built-in modules only. Strictly bookkeeping only: zero payment processing,
// zero wallet custody, zero external financial API calls.
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { writeAtomic } from './fs-safety.mjs';
import { MIN_SAMPLE_SIZE } from './career-intelligence.mjs';
import {
  PROJECT_STATUSES,
  PROJECT_TRANSITIONS,
  PAYMENT_STATUSES,
  MILESTONE_STATUSES,
  TASK_STATUSES,
  REVISION_SCOPE_IMPACTS,
  REVISION_STATUSES,
  EVIDENCE_TYPES,
  PRICING_MODELS,
  OPPORTUNITY_TRANSITIONS,
  loadFreelanceStore,
  mutateFreelanceStore,
  getFreelanceAnalyticsDir,
  computeEntityId,
  makeStatusEvent,
  normalizeIsoTimestamp,
  normalizeCurrency,
  isNonEmptyString,
} from './freelance-store.mjs';

const PROJECT_STATUS_SET = new Set(PROJECT_STATUSES);
const PAYMENT_STATUS_SET = new Set(PAYMENT_STATUSES);

// ---------------- Project Delivery Lifecycle ----------------

export function createProjectFromProposal(root, input = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!isNonEmptyString(input.proposal_id)) throw new Error('proposal_id is required to create a delivery project.');

  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proposal = store.proposals.find(p => p.id === input.proposal_id);
    if (!proposal) throw new Error(`Proposal not found: "${input.proposal_id}".`);
    if (proposal.status !== 'accepted') {
      throw new Error(`Proposal "${proposal.id}" must be in status "accepted" before creating a project (current status: "${proposal.status}").`);
    }
    const existing = store.projects.find(pj => pj.proposal_id === proposal.id);
    if (existing) {
      throw new Error(`Project "${existing.id}" already exists for proposal "${proposal.id}".`);
    }
    const opp = store.opportunities.find(o => o.id === proposal.opportunity_id);
    if (!opp) throw new Error(`Parent opportunity "${proposal.opportunity_id}" not found.`);

    const agreedPrice = input.agreed_price !== undefined && input.agreed_price !== null && input.agreed_price !== ''
      ? Number(input.agreed_price)
      : proposal.offered_price;
    if (agreedPrice !== null && (!Number.isFinite(agreedPrice) || agreedPrice < 0)) {
      throw new Error(`Invalid agreed_price "${input.agreed_price}".`);
    }
    const currency = normalizeCurrency(input.currency || proposal.currency || 'USD', 'USD');
    const pricingModel = input.pricing_model || proposal.pricing_model || 'fixed';
    if (!PRICING_MODELS.includes(pricingModel)) {
      throw new Error(`Invalid pricing_model "${pricingModel}".`);
    }
    const startAt = normalizeIsoTimestamp(input.start_at || ts, { field: 'start_at', allowNull: false });

    let estimatedDeliveryAt = normalizeIsoTimestamp(input.estimated_delivery_at, { field: 'estimated_delivery_at', allowNull: true });
    if (!estimatedDeliveryAt && proposal.expected_delivery_at) {
      estimatedDeliveryAt = proposal.expected_delivery_at;
    } else if (!estimatedDeliveryAt && proposal.expected_delivery_days) {
      estimatedDeliveryAt = new Date(Date.parse(startAt) + proposal.expected_delivery_days * 24 * 60 * 60 * 1000).toISOString();
    }

    let revisionLimit = null;
    if (input.revision_limit !== undefined && input.revision_limit !== null && input.revision_limit !== '') {
      revisionLimit = Number(input.revision_limit);
      if (!Number.isInteger(revisionLimit) || revisionLimit < 0) {
        throw new Error(`Invalid revision_limit "${input.revision_limit}". Must be integer >= 0.`);
      }
    }

    const scopeSummary = isNonEmptyString(input.scope_summary)
      ? input.scope_summary.trim()
      : `Agreed delivery for "${opp.title}" (${opp.platform})`;
    const deliverables = Array.isArray(input.deliverables) && input.deliverables.length > 0
      ? input.deliverables.map(s => String(s).trim()).filter(Boolean)
      : [...proposal.deliverables];
    const exclusions = Array.isArray(input.exclusions) && input.exclusions.length > 0
      ? input.exclusions.map(s => String(s).trim()).filter(Boolean)
      : [...proposal.exclusions];

    const id = computeEntityId('fproj', `${proposal.id}::${startAt}`);
    const project = {
      id,
      opportunity_id: opp.id,
      proposal_id: proposal.id,
      client_id: proposal.client_id || opp.client_id || null,
      title: isNonEmptyString(input.title) ? input.title.trim() : opp.title,
      platform: opp.platform,
      category: opp.category,
      status: 'onboarding',
      agreement: {
        scope_summary: scopeSummary,
        deliverables,
        exclusions,
        agreed_price: agreedPrice,
        currency,
        pricing_model: pricingModel,
        start_at: startAt,
        estimated_delivery_at: estimatedDeliveryAt,
        actual_delivery_at: null,
        revision_limit: revisionLimit,
        terms_notes: String(input.terms_notes || '').trim(),
      },
      milestones: [],
      tasks: [],
      revisions: [],
      completion_evidence: [],
      status_history: [makeStatusEvent(null, 'onboarding', { at: ts, source: 'project_create', notes: `Created from accepted proposal ${proposal.id}` })],
      closure: null,
      created_at: ts,
      updated_at: ts,
    };

    store.projects.push(project);

    if (opp.status !== 'won' && (OPPORTUNITY_TRANSITIONS[opp.status] || []).includes('won')) {
      const prev = opp.status;
      opp.status = 'won';
      opp.status_history.push(makeStatusEvent(prev, 'won', { at: ts, source: 'project_create', notes: `Project ${id} started` }));
      opp.provenance.updated_at = ts;
    }

    return project;
  });

  return result;
}

export function transitionProject(root, projectId, toStatus, {
  notes = '',
  actualDeliveryAt = null,
  source = 'cli',
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!PROJECT_STATUS_SET.has(toStatus)) {
    throw new Error(`Invalid project status "${toStatus}". Allowed: ${PROJECT_STATUSES.join(', ')}.`);
  }
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proj = store.projects.find(p => p.id === projectId);
    if (!proj) throw new Error(`Project not found: "${projectId}".`);
    if (proj.status === toStatus) return { changed: false, project: proj };
    const allowed = PROJECT_TRANSITIONS[proj.status] || [];
    if (!allowed.includes(toStatus)) {
      throw new Error(`Invalid project transition "${proj.status}" -> "${toStatus}". Allowed: ${allowed.join(', ') || '(terminal)'}.`);
    }
    const prev = proj.status;
    proj.status = toStatus;
    if (actualDeliveryAt) {
      proj.agreement.actual_delivery_at = normalizeIsoTimestamp(actualDeliveryAt, { field: 'actual_delivery_at', allowNull: false });
    } else if ((toStatus === 'delivered' || toStatus === 'completed') && !proj.agreement.actual_delivery_at) {
      proj.agreement.actual_delivery_at = ts;
    }
    proj.status_history.push(makeStatusEvent(prev, toStatus, { at: ts, source, notes }));
    proj.updated_at = ts;
    return { changed: true, from_status: prev, to_status: toStatus, project: proj };
  });
  return result;
}

export function addProjectMilestone(root, projectId, input = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!isNonEmptyString(input.title)) throw new Error('Milestone title is required.');
  const amount = input.amount !== undefined && input.amount !== null && input.amount !== '' ? Number(input.amount) : null;
  if (amount !== null && (!Number.isFinite(amount) || amount < 0)) throw new Error(`Invalid milestone amount "${input.amount}".`);
  const dueAt = normalizeIsoTimestamp(input.due_at, { field: 'due_at', allowNull: true });
  const status = input.status || 'pending';
  if (!MILESTONE_STATUSES.includes(status)) throw new Error(`Invalid milestone status "${status}".`);

  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proj = store.projects.find(p => p.id === projectId);
    if (!proj) throw new Error(`Project not found: "${projectId}".`);
    const id = `ms_${proj.milestones.length + 1}_${crypto.randomBytes(3).toString('hex')}`;
    const milestone = {
      id,
      title: input.title.trim(),
      due_at: dueAt,
      amount,
      currency: normalizeCurrency(input.currency || proj.agreement.currency || 'USD', 'USD'),
      status,
      completed_at: ['approved', 'paid'].includes(status) ? ts : null,
      notes: String(input.notes || '').trim(),
    };
    proj.milestones.push(milestone);
    proj.updated_at = ts;
    return milestone;
  });
  return result;
}

export function updateProjectMilestone(root, projectId, milestoneId, patch = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proj = store.projects.find(p => p.id === projectId);
    if (!proj) throw new Error(`Project not found: "${projectId}".`);
    const ms = proj.milestones.find(m => m.id === milestoneId);
    if (!ms) throw new Error(`Milestone "${milestoneId}" not found in project "${projectId}".`);
    if (patch.status !== undefined) {
      if (!MILESTONE_STATUSES.includes(patch.status)) throw new Error(`Invalid milestone status "${patch.status}".`);
      ms.status = patch.status;
      if (['approved', 'paid'].includes(patch.status) && !ms.completed_at) ms.completed_at = ts;
    }
    if (patch.title !== undefined && isNonEmptyString(patch.title)) ms.title = patch.title.trim();
    if (patch.due_at !== undefined) ms.due_at = normalizeIsoTimestamp(patch.due_at, { field: 'due_at', allowNull: true });
    if (patch.amount !== undefined) {
      const a = patch.amount === null ? null : Number(patch.amount);
      if (a !== null && (!Number.isFinite(a) || a < 0)) throw new Error(`Invalid amount "${patch.amount}".`);
      ms.amount = a;
    }
    if (patch.notes !== undefined) ms.notes = String(patch.notes).trim();
    proj.updated_at = ts;
    return ms;
  });
  return result;
}

export function addProjectTask(root, projectId, input = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!isNonEmptyString(input.title)) throw new Error('Task title is required.');
  const status = input.status || 'todo';
  if (!TASK_STATUSES.includes(status)) throw new Error(`Invalid task status "${status}".`);

  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proj = store.projects.find(p => p.id === projectId);
    if (!proj) throw new Error(`Project not found: "${projectId}".`);
    if (input.milestone_id && !proj.milestones.some(m => m.id === input.milestone_id)) {
      throw new Error(`Milestone "${input.milestone_id}" not found in project "${projectId}".`);
    }
    const task = {
      id: `tsk_${proj.tasks.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      milestone_id: input.milestone_id || null,
      title: input.title.trim(),
      status,
      deliverable_ref: isNonEmptyString(input.deliverable_ref) ? input.deliverable_ref.trim() : null,
      completed_at: status === 'done' ? ts : null,
    };
    proj.tasks.push(task);
    proj.updated_at = ts;
    return task;
  });
  return result;
}

export function updateProjectTask(root, projectId, taskId, patch = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proj = store.projects.find(p => p.id === projectId);
    if (!proj) throw new Error(`Project not found: "${projectId}".`);
    const task = proj.tasks.find(t => t.id === taskId);
    if (!task) throw new Error(`Task "${taskId}" not found in project "${projectId}".`);
    if (patch.status !== undefined) {
      if (!TASK_STATUSES.includes(patch.status)) throw new Error(`Invalid task status "${patch.status}".`);
      task.status = patch.status;
      task.completed_at = patch.status === 'done' ? ts : null;
    }
    if (patch.deliverable_ref !== undefined) {
      task.deliverable_ref = isNonEmptyString(patch.deliverable_ref) ? patch.deliverable_ref.trim() : null;
    }
    proj.updated_at = ts;
    return task;
  });
  return result;
}

export function addProjectRevision(root, projectId, input = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!isNonEmptyString(input.feedback)) throw new Error('Client revision feedback is required.');
  const scopeImpact = input.scope_impact || 'unknown';
  if (!REVISION_SCOPE_IMPACTS.includes(scopeImpact)) {
    throw new Error(`Invalid scope_impact "${scopeImpact}". Allowed: ${REVISION_SCOPE_IMPACTS.join(', ')}.`);
  }

  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proj = store.projects.find(p => p.id === projectId);
    if (!proj) throw new Error(`Project not found: "${projectId}".`);
    if (['completed', 'cancelled'].includes(proj.status)) {
      throw new Error(`Cannot log revision on terminal project "${projectId}" (status=${proj.status}).`);
    }
    const round = proj.revisions.length + 1;
    const revision = {
      id: `rev_${round}_${crypto.randomBytes(3).toString('hex')}`,
      round,
      requested_at: ts,
      feedback: input.feedback.trim(),
      scope_impact: scopeImpact,
      status: 'open',
      resolved_at: null,
    };
    proj.revisions.push(revision);

    if (['in_review', 'delivered'].includes(proj.status)) {
      const prev = proj.status;
      proj.status = 'revision_requested';
      proj.status_history.push(makeStatusEvent(prev, 'revision_requested', { at: ts, source: 'project_revision', notes: `Revision round ${round} logged (${scopeImpact})` }));
    }
    proj.updated_at = ts;

    const limit = proj.agreement.revision_limit;
    const exceedsLimit = limit !== null && round > limit;
    const warnings = [];
    if (exceedsLimit) {
      warnings.push(`Revision round ${round} exceeds agreed revision_limit (${limit}). Consider change-order approval before work.`);
    }
    if (scopeImpact === 'out_of_scope') {
      warnings.push('Marked as out_of_scope: confirm scope expansion & pricing approval before starting work.');
    }
    return { revision, exceeds_revision_limit: exceedsLimit, warnings };
  });
  return result;
}

export function resolveProjectRevision(root, projectId, revisionId, { status = 'addressed', home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!REVISION_STATUSES.includes(status)) throw new Error(`Invalid revision status "${status}".`);
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proj = store.projects.find(p => p.id === projectId);
    if (!proj) throw new Error(`Project not found: "${projectId}".`);
    const rev = proj.revisions.find(r => r.id === revisionId);
    if (!rev) throw new Error(`Revision "${revisionId}" not found in project "${projectId}".`);
    rev.status = status;
    rev.resolved_at = status === 'open' ? null : ts;
    proj.updated_at = ts;
    return rev;
  });
  return result;
}

export function addCompletionEvidence(root, projectId, input = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const type = input.type || 'other';
  if (!EVIDENCE_TYPES.includes(type)) throw new Error(`Invalid evidence type "${type}". Allowed: ${EVIDENCE_TYPES.join(', ')}.`);
  if (!isNonEmptyString(input.reference)) throw new Error('Completion evidence reference (file path, commit hash, URL, or receipt) is required.');
  if (!isNonEmptyString(input.summary)) throw new Error('Completion evidence summary is required.');

  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proj = store.projects.find(p => p.id === projectId);
    if (!proj) throw new Error(`Project not found: "${projectId}".`);
    const item = {
      id: `evd_${proj.completion_evidence.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      type,
      reference: input.reference.trim(),
      summary: input.summary.trim(),
      verified_at: ts,
    };
    proj.completion_evidence.push(item);
    proj.updated_at = ts;
    return item;
  });
  return result;
}

export function closeProject(root, projectId, {
  outcome = 'completed',
  clientSatisfactionNote = '',
  lessonsLearned = '',
  actualDeliveryAt = null,
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!['completed', 'cancelled', 'disputed'].includes(outcome)) {
    throw new Error('Project closure outcome must be "completed", "cancelled", or "disputed".');
  }
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proj = store.projects.find(p => p.id === projectId);
    if (!proj) throw new Error(`Project not found: "${projectId}".`);
    if (['completed', 'cancelled'].includes(proj.status)) {
      throw new Error(`Project "${projectId}" is already closed (status=${proj.status}).`);
    }
    const allowed = PROJECT_TRANSITIONS[proj.status] || [];
    if (!allowed.includes(outcome)) {
      throw new Error(`Cannot close project "${projectId}" as "${outcome}" from status "${proj.status}". Allowed transitions: ${allowed.join(', ')}.`);
    }
    const prev = proj.status;
    proj.status = outcome;
    if (outcome === 'completed') {
      proj.agreement.actual_delivery_at = actualDeliveryAt
        ? normalizeIsoTimestamp(actualDeliveryAt, { field: 'actual_delivery_at', allowNull: false })
        : (proj.agreement.actual_delivery_at || ts);
    }
    proj.closure = {
      closed_at: ts,
      outcome,
      client_satisfaction_note: String(clientSatisfactionNote || '').trim(),
      lessons_learned: String(lessonsLearned || '').trim(),
    };
    proj.status_history.push(makeStatusEvent(prev, outcome, { at: ts, source: 'project_close', notes: lessonsLearned || `Project closed (${outcome})` }));
    proj.updated_at = ts;

    const paymentSummary = summarizeProjectPayments(store, projectId);
    const warnings = [];
    if (outcome === 'completed' && proj.completion_evidence.length === 0) {
      warnings.push('Project closed as completed with 0 completion evidence items recorded.');
    }
    for (const [cur, bal] of Object.entries(paymentSummary.by_currency)) {
      if (bal.outstanding > 0) {
        warnings.push(`Outstanding bookkeeping balance remains: ${cur} ${bal.outstanding}.`);
      }
    }
    return { project: proj, payment_summary: paymentSummary, warnings };
  });
  return result;
}

export function listProjects(root, { status = null, platform = null, home = os.homedir() } = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  let items = store.projects;
  if (status) items = items.filter(p => p.status === status.trim().toLowerCase());
  if (platform) items = items.filter(p => p.platform.toLowerCase() === platform.trim().toLowerCase());
  return items;
}

export function getProjectDetail(root, projectId, { home = os.homedir() } = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  const project = store.projects.find(p => p.id === projectId);
  if (!project) throw new Error(`Project not found: "${projectId}".`);
  const opportunity = store.opportunities.find(o => o.id === project.opportunity_id) || null;
  const proposal = store.proposals.find(pr => pr.id === project.proposal_id) || null;
  const client = project.client_id ? store.clients.find(c => c.id === project.client_id) || null : null;
  const payments = store.payments.filter(py => py.project_id === projectId);
  const paymentSummary = summarizeProjectPayments(store, projectId);
  return { project, opportunity, proposal, client, payments, payment_summary: paymentSummary };
}

// ---------------- Bookkeeping-Only Payment Records ----------------

export function summarizeProjectPayments(store, projectId) {
  const records = store.payments.filter(py => py.project_id === projectId && py.status !== 'cancelled');
  const byCurrency = {};
  for (const py of records) {
    if (!byCurrency[py.currency]) {
      byCurrency[py.currency] = { total_billed: 0, paid: 0, outstanding: 0, overdue: 0, scheduled: 0 };
    }
    const bucket = byCurrency[py.currency];
    bucket.total_billed = roundMoney(bucket.total_billed + py.amount);
    bucket.paid = roundMoney(bucket.paid + py.amount_paid);
    const rem = roundMoney(Math.max(0, py.amount - py.amount_paid));
    bucket.outstanding = roundMoney(bucket.outstanding + rem);
    if (py.status === 'overdue') bucket.overdue = roundMoney(bucket.overdue + rem);
    if (py.status === 'scheduled') bucket.scheduled = roundMoney(bucket.scheduled + rem);
  }
  return { bookkeeping_only: true, record_count: records.length, by_currency: byCurrency };
}

function roundMoney(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function addPaymentRecord(root, input = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  if (!isNonEmptyString(input.project_id)) throw new Error('project_id is required.');
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error(`Invalid payment amount "${input.amount}". Must be > 0.`);

  const status = input.status || 'scheduled';
  if (!PAYMENT_STATUS_SET.has(status)) {
    throw new Error(`Invalid payment status "${status}". Allowed: ${PAYMENT_STATUSES.join(', ')}.`);
  }

  let amountPaid = input.amount_paid !== undefined && input.amount_paid !== null && input.amount_paid !== ''
    ? Number(input.amount_paid)
    : (status === 'paid' ? amount : 0);
  if (!Number.isFinite(amountPaid) || amountPaid < 0 || amountPaid > amount) {
    throw new Error(`Invalid amount_paid "${amountPaid}". Must be between 0 and amount (${amount}).`);
  }

  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const proj = store.projects.find(p => p.id === input.project_id);
    if (!proj) throw new Error(`Project not found: "${input.project_id}".`);
    if (input.milestone_id && !proj.milestones.some(m => m.id === input.milestone_id)) {
      throw new Error(`Milestone "${input.milestone_id}" not found in project "${proj.id}".`);
    }
    const currency = normalizeCurrency(input.currency || proj.agreement.currency || 'USD', 'USD');
    const id = computeEntityId('fpay', `${proj.id}::${ts}::${crypto.randomBytes(4).toString('hex')}`);
    const payment = {
      id,
      project_id: proj.id,
      milestone_id: input.milestone_id || null,
      amount: roundMoney(amount),
      amount_paid: roundMoney(amountPaid),
      currency,
      status,
      bookkeeping_only: true,
      invoiced_at: normalizeIsoTimestamp(input.invoiced_at || (status === 'invoiced' ? ts : null), { field: 'invoiced_at', allowNull: true }),
      due_at: normalizeIsoTimestamp(input.due_at, { field: 'due_at', allowNull: true }),
      paid_at: normalizeIsoTimestamp(input.paid_at || (status === 'paid' ? ts : null), { field: 'paid_at', allowNull: true }),
      method_note: String(input.method_note || '').trim(),
      reference_note: String(input.reference_note || '').trim(),
      created_at: ts,
      updated_at: ts,
    };
    store.payments.push(payment);

    if (status === 'paid' && payment.milestone_id) {
      const ms = proj.milestones.find(m => m.id === payment.milestone_id);
      if (ms) {
        ms.status = 'paid';
        if (!ms.completed_at) ms.completed_at = ts;
      }
    }
    return payment;
  });
  return result;
}

export function updatePaymentRecord(root, paymentId, patch = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const { result } = mutateFreelanceStore(root, { home, nowIso: ts }, store => {
    const py = store.payments.find(p => p.id === paymentId);
    if (!py) throw new Error(`Payment record not found: "${paymentId}".`);
    if (patch.status !== undefined) {
      if (!PAYMENT_STATUS_SET.has(patch.status)) throw new Error(`Invalid payment status "${patch.status}".`);
      py.status = patch.status;
    }
    if (patch.amount_paid !== undefined) {
      const ap = Number(patch.amount_paid);
      if (!Number.isFinite(ap) || ap < 0 || ap > py.amount) {
        throw new Error(`Invalid amount_paid "${patch.amount_paid}". Must be between 0 and ${py.amount}.`);
      }
      py.amount_paid = roundMoney(ap);
      if (ap === py.amount && patch.status === undefined) py.status = 'paid';
      else if (ap > 0 && ap < py.amount && patch.status === undefined) py.status = 'partial';
    } else if (patch.status === 'paid') {
      py.amount_paid = py.amount;
    }
    if (patch.invoiced_at !== undefined) py.invoiced_at = normalizeIsoTimestamp(patch.invoiced_at, { field: 'invoiced_at', allowNull: true });
    if (patch.due_at !== undefined) py.due_at = normalizeIsoTimestamp(patch.due_at, { field: 'due_at', allowNull: true });
    if (patch.paid_at !== undefined) py.paid_at = normalizeIsoTimestamp(patch.paid_at, { field: 'paid_at', allowNull: true });
    else if (py.status === 'paid' && !py.paid_at) py.paid_at = ts;
    if (patch.method_note !== undefined) py.method_note = String(patch.method_note).trim();
    if (patch.reference_note !== undefined) py.reference_note = String(patch.reference_note).trim();
    py.updated_at = ts;

    if (py.status === 'paid' && py.milestone_id) {
      const proj = store.projects.find(p => p.id === py.project_id);
      const ms = proj?.milestones.find(m => m.id === py.milestone_id);
      if (ms) {
        ms.status = 'paid';
        if (!ms.completed_at) ms.completed_at = ts;
      }
    }
    return py;
  });
  return result;
}

export function listPayments(root, { projectId = null, status = null, currency = null, home = os.homedir() } = {}) {
  const { store } = loadFreelanceStore(root, { home, allowEmpty: true });
  let items = store.payments;
  if (projectId) items = items.filter(p => p.project_id === projectId);
  if (status) items = items.filter(p => p.status === status.trim().toLowerCase());
  if (currency) items = items.filter(p => p.currency === normalizeCurrency(currency));
  return items;
}

// ---------------- Deterministic Business Analytics & Reports ----------------

const SUBMITTED_PROPOSAL_STATUSES = new Set(['submitted', 'shortlisted', 'negotiating', 'accepted', 'rejected', 'withdrawn', 'expired']);
const DECIDED_PROPOSAL_STATUSES = new Set(['accepted', 'rejected', 'expired']);

export function computeFreelanceAnalytics(root, {
  write = false,
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const resolvedRoot = path.resolve(root);
  const ts = normalizeIsoTimestamp(nowIso, { field: 'nowIso', allowNull: false });
  const { store } = loadFreelanceStore(resolvedRoot, { home, allowEmpty: true });

  const submittedProposals = store.proposals.filter(p => SUBMITTED_PROPOSAL_STATUSES.has(p.status));
  const acceptedProposals = submittedProposals.filter(p => p.status === 'accepted');
  const rejectedProposals = submittedProposals.filter(p => p.status === 'rejected');
  const expiredProposals = submittedProposals.filter(p => p.status === 'expired');
  const decidedProposals = submittedProposals.filter(p => DECIDED_PROPOSAL_STATUSES.has(p.status));
  const pendingResponseProposals = submittedProposals.filter(p => ['submitted', 'shortlisted', 'negotiating'].includes(p.status));

  const conversionRatePct = submittedProposals.length > 0
    ? roundMoney((acceptedProposals.length / submittedProposals.length) * 100)
    : null;
  const decidedAcceptanceRatePct = decidedProposals.length > 0
    ? roundMoney((acceptedProposals.length / decidedProposals.length) * 100)
    : null;

  // Multi-currency recorded financials (never silently mix currencies!)
  const financialsByCurrency = {};
  const ensureFin = cur => {
    if (!financialsByCurrency[cur]) {
      financialsByCurrency[cur] = {
        bookkeeping_only: true,
        projects_with_agreed_price: 0,
        agreed_project_value_total: 0,
        average_project_value: null,
        total_billed: 0,
        revenue_received_paid: 0,
        outstanding_balance: 0,
        overdue_balance: 0,
      };
    }
    return financialsByCurrency[cur];
  };

  let projectsMissingPrice = 0;
  for (const proj of store.projects) {
    if (proj.status === 'cancelled') continue;
    const cur = proj.agreement.currency || 'USD';
    const fin = ensureFin(cur);
    if (typeof proj.agreement.agreed_price === 'number') {
      fin.projects_with_agreed_price += 1;
      fin.agreed_project_value_total = roundMoney(fin.agreed_project_value_total + proj.agreement.agreed_price);
    } else {
      projectsMissingPrice += 1;
    }
  }

  for (const py of store.payments) {
    if (py.status === 'cancelled') continue;
    const fin = ensureFin(py.currency);
    fin.total_billed = roundMoney(fin.total_billed + py.amount);
    fin.revenue_received_paid = roundMoney(fin.revenue_received_paid + py.amount_paid);
    const rem = roundMoney(Math.max(0, py.amount - py.amount_paid));
    fin.outstanding_balance = roundMoney(fin.outstanding_balance + rem);
    if (py.status === 'overdue' || (rem > 0 && py.due_at && Date.parse(py.due_at) < Date.parse(ts))) {
      fin.overdue_balance = roundMoney(fin.overdue_balance + rem);
    }
  }

  for (const fin of Object.values(financialsByCurrency)) {
    fin.average_project_value = fin.projects_with_agreed_price > 0
      ? roundMoney(fin.agreed_project_value_total / fin.projects_with_agreed_price)
      : null;
  }

  // Estimates & projections (strictly separated from recorded facts!)
  const openPipelineByCurrency = {};
  for (const p of pendingResponseProposals) {
    if (typeof p.offered_price !== 'number') continue;
    openPipelineByCurrency[p.currency] = roundMoney((openPipelineByCurrency[p.currency] || 0) + p.offered_price);
  }
  const unbilledAgreedByCurrency = {};
  for (const [cur, fin] of Object.entries(financialsByCurrency)) {
    const diff = roundMoney(Math.max(0, fin.agreed_project_value_total - fin.total_billed));
    if (diff > 0) unbilledAgreedByCurrency[cur] = diff;
  }

  // Actual vs estimated delivery time
  let evalDeliveryCount = 0;
  let incompleteDeliveryCount = 0;
  let totalEstDays = 0;
  let totalActDays = 0;
  let onTimeCount = 0;
  let lateCount = 0;
  const DAY_MS = 24 * 60 * 60 * 1000;

  for (const proj of store.projects) {
    const startMs = proj.agreement.start_at ? Date.parse(proj.agreement.start_at) : NaN;
    const estMs = proj.agreement.estimated_delivery_at ? Date.parse(proj.agreement.estimated_delivery_at) : NaN;
    const actMs = proj.agreement.actual_delivery_at ? Date.parse(proj.agreement.actual_delivery_at) : NaN;
    if (Number.isFinite(startMs) && Number.isFinite(estMs) && Number.isFinite(actMs)) {
      const estDays = Math.max(0, (estMs - startMs) / DAY_MS);
      const actDays = Math.max(0, (actMs - startMs) / DAY_MS);
      evalDeliveryCount += 1;
      totalEstDays += estDays;
      totalActDays += actDays;
      if (actDays <= estDays + 0.01) onTimeCount += 1;
      else lateCount += 1;
    } else if (['delivered', 'completed'].includes(proj.status)) {
      incompleteDeliveryCount += 1;
    }
  }

  // Breakdown by platform and by category
  const buildBreakdown = keyFn => {
    const map = {};
    const ensure = k => {
      if (!map[k]) {
        map[k] = {
          opportunities: 0,
          proposals_submitted: 0,
          proposals_accepted: 0,
          acceptance_rate_pct: null,
          projects: 0,
          revenue_received_by_currency: {},
        };
      }
      return map[k];
    };
    const oppKeyById = new Map();
    for (const o of store.opportunities) {
      const k = keyFn(o) || 'unknown';
      oppKeyById.set(o.id, k);
      ensure(k).opportunities += 1;
    }
    for (const p of submittedProposals) {
      const k = oppKeyById.get(p.opportunity_id) || 'unknown';
      const b = ensure(k);
      b.proposals_submitted += 1;
      if (p.status === 'accepted') b.proposals_accepted += 1;
    }
    const projKeyById = new Map();
    for (const pj of store.projects) {
      const k = oppKeyById.get(pj.opportunity_id) || keyFn(pj) || 'unknown';
      projKeyById.set(pj.id, k);
      ensure(k).projects += 1;
    }
    for (const py of store.payments) {
      if (py.status === 'cancelled' || py.amount_paid <= 0) continue;
      const k = projKeyById.get(py.project_id) || 'unknown';
      const b = ensure(k);
      b.revenue_received_by_currency[py.currency] = roundMoney((b.revenue_received_by_currency[py.currency] || 0) + py.amount_paid);
    }
    for (const b of Object.values(map)) {
      b.acceptance_rate_pct = b.proposals_submitted > 0
        ? roundMoney((b.proposals_accepted / b.proposals_submitted) * 100)
        : null;
    }
    return map;
  };

  const byPlatform = buildBreakdown(x => x.platform);
  const byCategory = buildBreakdown(x => x.category);

  // Rejection & loss reasons
  const reasonCounts = {};
  for (const o of store.opportunities) {
    if (!['rejected', 'lost', 'skipped'].includes(o.status)) continue;
    const rawReason = o.rejection_reason || o.lost_reason || 'unspecified';
    reasonCounts[rawReason] = (reasonCounts[rawReason] || 0) + 1;
  }
  const rejectionAndLossReasons = Object.entries(reasonCounts)
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

  // Incomplete data notes
  const incompleteNotes = [];
  const currencies = Object.keys(financialsByCurrency);
  if (currencies.length > 1) {
    incompleteNotes.push(`Multiple currencies detected (${currencies.join(', ')}); totals are grouped per currency without invented FX conversions.`);
  }
  if (projectsMissingPrice > 0) {
    incompleteNotes.push(`${projectsMissingPrice} active/completed project(s) have no recorded agreed_price and are excluded from average_project_value.`);
  }
  if (incompleteDeliveryCount > 0) {
    incompleteNotes.push(`${incompleteDeliveryCount} delivered/completed project(s) lack both estimated_delivery_at and actual_delivery_at and are excluded from delivery-time variance.`);
  }
  if (submittedProposals.length < MIN_SAMPLE_SIZE) {
    incompleteNotes.push(`Submitted proposal sample size (${submittedProposals.length}) is below MIN_SAMPLE_SIZE (${MIN_SAMPLE_SIZE}); interpret conversion rates cautiously.`);
  }
  if (reasonCounts.unspecified) {
    incompleteNotes.push(`${reasonCounts.unspecified} rejected/lost/skipped opportunity record(s) have no recorded reason.`);
  }

  const analytics = {
    schema_version: '1.0',
    generated_at: ts,
    bookkeeping_only: true,
    sample_sufficiency: {
      submitted_n: submittedProposals.length,
      decided_n: decidedProposals.length,
      min_threshold: MIN_SAMPLE_SIZE,
      sufficient: submittedProposals.length >= MIN_SAMPLE_SIZE,
    },
    recorded_facts: {
      opportunities_total: store.opportunities.length,
      clients_total: store.clients.length,
      proposals: {
        total: store.proposals.length,
        draft_or_review: store.proposals.filter(p => ['draft', 'ready_for_approval'].includes(p.status)).length,
        approved_unsent: store.proposals.filter(p => p.status === 'approved').length,
        submitted_total: submittedProposals.length,
        accepted: acceptedProposals.length,
        rejected: rejectedProposals.length,
        expired: expiredProposals.length,
        pending_response: pendingResponseProposals.length,
        conversion_rate_pct: conversionRatePct,
        decided_acceptance_rate_pct: decidedAcceptanceRatePct,
      },
      projects: {
        total: store.projects.length,
        active: store.projects.filter(p => ['onboarding', 'active', 'in_review', 'revision_requested', 'delivered', 'on_hold'].includes(p.status)).length,
        completed: store.projects.filter(p => p.status === 'completed').length,
        cancelled: store.projects.filter(p => p.status === 'cancelled').length,
        disputed: store.projects.filter(p => p.status === 'disputed').length,
      },
      financials_by_currency: financialsByCurrency,
      delivery_time: {
        evaluated_projects: evalDeliveryCount,
        incomplete_projects: incompleteDeliveryCount,
        avg_estimated_days: evalDeliveryCount > 0 ? roundMoney(totalEstDays / evalDeliveryCount) : null,
        avg_actual_days: evalDeliveryCount > 0 ? roundMoney(totalActDays / evalDeliveryCount) : null,
        avg_variance_days: evalDeliveryCount > 0 ? roundMoney((totalActDays - totalEstDays) / evalDeliveryCount) : null,
        on_time_count: onTimeCount,
        late_count: lateCount,
      },
      by_platform: byPlatform,
      by_category: byCategory,
      rejection_and_loss_reasons: rejectionAndLossReasons,
    },
    estimates_and_projections: {
      note: 'Estimates only — never count open proposals or unbilled agreements as received revenue.',
      open_proposal_pipeline_by_currency: openPipelineByCurrency,
      unbilled_agreed_contract_value_by_currency: unbilledAgreedByCurrency,
    },
    incomplete_data_notes: incompleteNotes,
  };

  let writtenFiles = null;
  if (write) {
    const outDir = getFreelanceAnalyticsDir(resolvedRoot);
    const jsonPath = path.join(outDir, 'freelance-analytics.json');
    const mdPath = path.join(outDir, 'freelance-report.md');
    writeAtomic(jsonPath, `${JSON.stringify(analytics, null, 2)}\n`, { boundary: resolvedRoot, home });
    writeAtomic(mdPath, `${renderFreelanceReportMarkdown(analytics)}\n`, { boundary: resolvedRoot, home });
    writtenFiles = {
      json: path.relative(resolvedRoot, jsonPath).replace(/\\/g, '/'),
      markdown: path.relative(resolvedRoot, mdPath).replace(/\\/g, '/'),
    };
  }

  return { analytics, written_files: writtenFiles };
}

export function renderFreelanceReportMarkdown(analytics) {
  const rf = analytics.recorded_facts;
  const lines = [
    '# Veycraft — Freelance Business & Delivery Report',
    '',
    `- Generated: ${analytics.generated_at}`,
    `- Sample sufficiency: submitted_n=${analytics.sample_sufficiency.submitted_n} (min_threshold=${analytics.sample_sufficiency.min_threshold}, sufficient=${analytics.sample_sufficiency.sufficient})`,
    '- Payment scope: Bookkeeping records only (zero payment processing or custody).',
    '',
    '## 1. Recorded Facts — Pipeline & Conversion',
    '',
    '| Metric | Recorded Value |',
    '|---|---|',
    `| Opportunities tracked | ${rf.opportunities_total} |`,
    `| Clients tracked | ${rf.clients_total} |`,
    `| Proposals submitted | ${rf.proposals.submitted_total} |`,
    `| Proposals accepted | ${rf.proposals.accepted} |`,
    `| Proposals rejected / expired | ${rf.proposals.rejected} / ${rf.proposals.expired} |`,
    `| Overall conversion rate | ${rf.proposals.conversion_rate_pct !== null ? `${rf.proposals.conversion_rate_pct}%` : 'n/a'} |`,
    `| Active / Completed projects | ${rf.projects.active} / ${rf.projects.completed} |`,
    '',
    '## 2. Recorded Financials by Currency (Bookkeeping Only)',
    '',
  ];

  const currencies = Object.keys(rf.financials_by_currency);
  if (currencies.length === 0) {
    lines.push('_No recorded project agreements or bookkeeping payment entries yet._');
  } else {
    lines.push('| Currency | Agreed Value | Avg Project Value | Billed | Paid Revenue | Outstanding | Overdue |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const cur of currencies.sort()) {
      const f = rf.financials_by_currency[cur];
      lines.push(`| ${cur} | ${f.agreed_project_value_total} | ${f.average_project_value ?? 'n/a'} | ${f.total_billed} | ${f.revenue_received_paid} | ${f.outstanding_balance} | ${f.overdue_balance} |`);
    }
  }

  lines.push('', '## 3. Delivery Performance (Actual vs. Estimated)', '');
  const dt = rf.delivery_time;
  if (dt.evaluated_projects === 0) {
    lines.push('_No completed/delivered projects with both estimated and actual delivery dates yet._');
  } else {
    lines.push(`- Evaluated projects: ${dt.evaluated_projects} (incomplete excluded: ${dt.incomplete_projects})`);
    lines.push(`- Avg estimated vs actual: ${dt.avg_estimated_days}d vs ${dt.avg_actual_days}d (variance: ${dt.avg_variance_days > 0 ? `+${dt.avg_variance_days}` : dt.avg_variance_days}d)`);
    lines.push(`- On-time / Late: ${dt.on_time_count} / ${dt.late_count}`);
  }

  lines.push('', '## 4. Performance by Platform', '');
  const platforms = Object.keys(rf.by_platform);
  if (platforms.length === 0) {
    lines.push('_No platform records yet._');
  } else {
    lines.push('| Platform | Opportunities | Submitted | Accepted | Acceptance Rate | Projects |');
    lines.push('|---|---|---|---|---|---|');
    for (const pl of platforms.sort()) {
      const b = rf.by_platform[pl];
      lines.push(`| ${pl} | ${b.opportunities} | ${b.proposals_submitted} | ${b.proposals_accepted} | ${b.acceptance_rate_pct !== null ? `${b.acceptance_rate_pct}%` : 'n/a'} | ${b.projects} |`);
    }
  }

  lines.push('', '## 5. Rejection & Loss Reasons', '');
  if (rf.rejection_and_loss_reasons.length === 0) {
    lines.push('_No rejected, lost, or skipped opportunities recorded._');
  } else {
    for (const r of rf.rejection_and_loss_reasons) {
      lines.push(`- ${r.reason}: ${r.count}`);
    }
  }

  lines.push('', '## 6. Estimates & Incomplete Data Caveats', '');
  lines.push(`- Open proposal pipeline (unconfirmed estimate): ${JSON.stringify(analytics.estimates_and_projections.open_proposal_pipeline_by_currency)}`);
  lines.push(`- Unbilled agreed contract value (estimate): ${JSON.stringify(analytics.estimates_and_projections.unbilled_agreed_contract_value_by_currency)}`);
  if (analytics.incomplete_data_notes.length > 0) {
    for (const note of analytics.incomplete_data_notes) lines.push(`- Caveat: ${note}`);
  } else {
    lines.push('- No incomplete-data caveats detected.');
  }

  return lines.join('\n');
}
