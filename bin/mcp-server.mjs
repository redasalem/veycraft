#!/usr/bin/env node
// Zero-dependency Native MCP Server (stdio, newline-delimited JSON-RPC 2.0) for Veycraft.
// Uses Node.js built-in modules only. Strictly read-only & offline by default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import {
  resolveGlobalRoot,
  isGlobalRoot,
  readPackageMeta,
  loadSkillManifest,
  readSkillByName,
  evaluateDoctorSnapshot,
  auditCvFile,
  matchNaturalLanguageRoute,
  verifyArtifactTarget,
  evaluatePreSubmitWithDraft,
} from './core-ops.mjs';
import {
  summarizeCareerWorkspace,
  runCareerAnalyticsForWorkspace,
  computeCareerWorkflowQueue,
  MIN_SAMPLE_SIZE,
} from './career-intelligence.mjs';
import { evaluateUniversalRuntime } from './runtime-capabilities.mjs';
import { isObj, isWithinDir, refuseSymlink } from './fs-safety.mjs';
import {
  loadFreelanceStore,
  summarizeFreelanceWorkspace,
  listPendingFollowUps,
  FREELANCE_STORE_REL,
} from './freelance-store.mjs';
import { computeFreelanceAnalytics } from './freelance-delivery.mjs';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const MAX_LINE_BYTES = 2 * 1024 * 1024; // 2 MB per JSON-RPC frame

const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
};

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const RESOURCE_LIST = Object.freeze([
  {
    uri: 'veycraft://manifest',
    name: 'skills-manifest',
    title: 'Veycraft Skills Manifest',
    description: 'Machine-readable index of all Veycraft workflow skills and triggers.',
    mimeType: 'application/json',
  },
  {
    uri: 'veycraft://registry',
    name: 'skills-registry',
    title: 'Veycraft Skills Registry',
    description: 'Natural-language intent router and skill discovery index.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'veycraft://invariants',
    name: 'guardrail-invariants',
    title: 'Veycraft Safety Invariants',
    description: 'Canonical non-negotiable local safety and approval guardrails.',
    mimeType: 'text/plain',
  },
]);

const RESOURCE_TEMPLATES = Object.freeze([
  {
    uriTemplate: 'veycraft://skill/{name}',
    name: 'skill-playbook',
    title: 'Veycraft Skill Playbook',
    description: 'Load a specific allowlisted Veycraft skill Markdown playbook by manifest name.',
    mimeType: 'text/markdown',
  },
]);

export const PROMPT_ALLOWLIST = Object.freeze([
  {
    name: 'demo',
    title: 'Veycraft 15s Offline Sandbox Demo',
    description: 'Run the zero-risk offline sandbox simulation using examples/sandbox-demo/ without personal data or browser login.',
    workflowRelPath: '.agent/workflows/demo.md',
    arguments: [],
  },
  {
    name: 'quick-tailor',
    title: 'Fast-Start Single CV & JD Tailoring',
    description: 'Tailor one real CV against a single job description with verified facts and native PDF output.',
    workflowRelPath: '.agent/workflows/quick-tailor.md',
    arguments: [
      { name: 'role_or_url', description: 'Optional target job title or HTTPS posting URL.', required: false },
    ],
  },
  {
    name: 'daily-run',
    title: 'Full Approval-Gated Daily Job Run',
    description: 'Execute readiness gates, job discovery/triage, CV tailoring, and non-submitting staging up to human APPROVE.',
    workflowRelPath: '.agent/workflows/daily-run.md',
    arguments: [],
  },
  {
    name: 'tailor-cv',
    title: 'Truthful ATS Resume Tailoring',
    description: 'Tailor an ATS-ready resume PDF/DOCX for a single job URL or pasted JD with zero fabricated metrics.',
    workflowRelPath: '.agent/workflows/tailor-cv.md',
    arguments: [
      { name: 'url', description: 'Optional HTTPS job posting URL.', required: false },
    ],
  },
  {
    name: 'marketing-init',
    title: 'Product/Service/Personal Marketing Context Init',
    description: 'Initialize a Dunford 5-step grounded product-context.md under logs/marketing/<slug>/.',
    workflowRelPath: '.agent/workflows/marketing-init.md',
    arguments: [
      { name: 'entity', description: 'Optional product, service, or personal brand slug/name.', required: false },
    ],
  },
  {
    name: 'setup',
    title: 'Workspace Onboarding & Readiness Audit',
    description: 'Initialize or audit context/cv.md, preferences.yaml, legal/comp answers, and Playwright/CDP session.',
    workflowRelPath: '.agent/workflows/setup.md',
    arguments: [],
  },
]);

const PROMPT_MAP = new Map(PROMPT_ALLOWLIST.map((p) => [p.name, p]));

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'veycraft_doctor',
    title: 'Veycraft Workspace Doctor (Offline)',
    description: 'Inspect local Veycraft workspace readiness, config integrity, Chrome/MCP setup, and link syntax/SSRF hygiene strictly offline without mutating files or making network calls. Use at session start or when diagnosing missing context/config files. Do NOT use for per-application caps, deduplication, or blacklist checks (use veycraft_pre_submit instead).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        strict: { type: 'boolean', description: 'Treat readiness or link warnings as strict checks.' },
        global: { type: 'boolean', description: 'Inspect the global ~/.veycraft root instead of the workspace root.' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        version: { type: 'string', description: 'Installed Veycraft CLI package version.' },
        offline_mode: { type: 'boolean', description: 'True when executed strictly offline without network probes.' },
        git_pre_commit_shield: { type: 'boolean', description: 'Whether the local Git pre-commit PII shield hook is active.' },
        link_audit: { type: 'object', description: 'Offline link syntax and SSRF hygiene check results.' },
        runtime_capabilities: { type: 'object', description: 'Read-only Universal Runtime capability contract & adaptive user guidance (Host capabilities remain unknown unless explicitly supplied).' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'veycraft_route',
    title: 'Veycraft Natural-Language Intent Router',
    description: 'Route a natural-language career or freelance request to the smallest matching set of Veycraft workflow skills, readiness rules, required inputs, and offline fallbacks. Use first whenever translating a user request into skills. Do NOT use to read the full body of a known skill (use veycraft_get_skill instead).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 2000, description: 'Natural-language request or task description to route.' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        intent: { type: 'string', description: 'Resolved canonical workflow intent identifier.' },
        confidence_score: { type: 'number', description: 'Deterministic routing match confidence score (0-100).' },
        skills: { type: 'array', items: { type: 'string' }, description: 'Ordered minimal list of skill names to load.' },
        workflow: { type: ['string', 'null'], description: 'Optional matching workflow document path.' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'veycraft_audit',
    title: 'Veycraft CV Hygiene Audit',
    description: 'Score an existing or baseline CV file (.md, .txt, .html, .htm, .docx, .pdf) inside the workspace for AI cliches, prose em-dashes, quantified impact metrics, length, placeholders, and PII/secret leaks. Use for initial CV quality audits before tailoring. Do NOT use to verify tailored per-job deliverables against a ground-truth facts file (use veycraft_verify instead).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', minLength: 1, description: 'Workspace-relative or in-workspace path to the CV file to audit.' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        total_score: { type: 'number', description: 'Overall CV hygiene score (0-100).' },
        cliches_found: { type: 'array', items: { type: 'string' }, description: 'Detected banned AI cliche phrases.' },
        em_dash_count: { type: 'integer', description: 'Count of prose em-dash characters detected.' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'veycraft_verify',
    title: 'Veycraft Tailored Artifact Verifier',
    description: 'Verify tailored CV/application output artifacts (.pdf, .docx, .html, .txt, .md) or output folders inside the workspace for unrendered {{placeholders}}, banned cliches, and fabricated metrics or forbidden skills against an optional facts_path file. Use after tailoring a deliverable before review or submission. Do NOT use for general baseline CV scoring (use veycraft_audit instead).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', minLength: 1, description: 'Workspace-relative or in-workspace file or directory to verify.' },
        facts_path: { type: 'string', minLength: 1, description: 'Optional path to a verified facts JSON/YAML file inside the workspace.' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean', description: 'True when all verification checks pass with zero blocking findings.' },
        errors: { type: 'array', items: { type: 'string' }, description: 'Blocking compliance or placeholder findings.' },
        warnings: { type: 'array', items: { type: 'string' }, description: 'Non-blocking advisory warnings.' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'veycraft_pre_submit',
    title: 'Veycraft Pre-Submit Guardrail Evaluator',
    description: 'Evaluate non-negotiable per-application pre-submit gates (dry_run, 60-day deduplication, employer/domain blacklist, daily/platform/warm-up caps, active hours, and optional outreach draft word cap and hygiene) immediately before filling or submitting an application. Do NOT use for general workspace setup diagnostics (use veycraft_doctor instead).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        platform: { type: 'string', description: 'Target platform name (e.g., linkedin, greenhouse, workable).' },
        company: { type: 'string', description: 'Target employer name.' },
        title: { type: 'string', description: 'Target role title.' },
        url: { type: 'string', description: 'Canonical job posting URL.' },
        job_id: { type: 'string', description: 'Canonical job identifier.' },
        draft: { type: 'string', description: 'Optional workspace path to a draft outreach/cover-letter file.' },
        text: { type: 'string', description: 'Optional inline draft text to check for length, cliches, and placeholders.' },
        max_words: { type: 'integer', minimum: 1, maximum: 5000, description: 'Maximum allowed word count for draft/text (defaults to 75 when provided).' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        allowed: { type: 'boolean', description: 'True only when all pre-submit safety gates pass.' },
        blocked_reasons: { type: 'array', items: { type: 'string' }, description: 'Gate violation reasons blocking submission.' },
        dry_run: { type: 'boolean', description: 'Active dry_run guardrail state.' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'veycraft_career_summary',
    title: 'Veycraft Career Ledger Summary',
    description: 'Read aggregate local v2 career ledger metrics (submitted applications, funnel status counts, CV version registry counts, and optional offline analytics with MIN_N=5 sufficiency guardrails). Use for reporting and pipeline overview. Do NOT use to decide the next prioritized task or blocker to act on (use veycraft_career_next instead).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        period: { type: 'string', minLength: 3, maxLength: 16, description: 'Optional analytics period filter: "all", ISO week "YYYY-Www", or month "YYYY-MM".' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'object', description: 'Aggregate owner application counts, funnel stages, and overdue follow-up totals.' },
        analytics: { type: ['object', 'null'], description: 'Optional period-filtered analytics with MIN_N=5 sufficiency flags.' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'veycraft_career_next',
    title: 'Veycraft Next Workflow Action Queue',
    description: 'Compute deterministic prioritized next-step actions across active runs, needs_review items, pending interviews/assessments, 7-day follow-ups, and setup blockers from local workspace logs. Use when deciding what action to perform next. Do NOT use for aggregate funnel statistics (use veycraft_career_summary instead).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        job_id: { type: 'string', description: 'Optional job ID to scope next-action recommendations.' },
        persona_id: { type: 'string', description: 'Optional persona ID filter.' },
        language: { type: 'string', description: 'Optional language code (defaults to en).' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        actions: { type: 'array', items: { type: 'object' }, description: 'Prioritized read-only workflow action queue items.' },
        blockers: { type: 'array', items: { type: 'object' }, description: 'Detected setup or guardrail blockers requiring owner input.' },
        runtime_capabilities: { type: 'object', description: 'Read-only Universal Runtime capability contract & adaptive user guidance for the next workflow step.' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'veycraft_get_skill',
    title: 'Veycraft Skill Playbook Reader',
    description: 'Read an allowlisted Veycraft Markdown skill playbook (full text or a single targeted heading section to minimize token usage) registered in skills/skills-manifest.json. Use after veycraft_route identifies the exact skill name(s) needed. Do NOT pass natural-language queries here (use veycraft_route first).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', minLength: 1, description: 'Exact skill name from skills/skills-manifest.json.' },
        section: { type: 'string', minLength: 1, maxLength: 120, description: 'Optional H2/H3 heading substring (e.g., "Step-by-Step" or "Anti-Patterns") to return only matching section(s).' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Canonical manifest skill name.' },
        uri: { type: 'string', description: 'Allowlisted veycraft://skill/{name} resource URI.' },
        content: { type: 'string', description: 'Requested skill Markdown body or matched section text.' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'veycraft_freelance_summary',
    title: 'Veycraft Freelance Mission Control Summary (Offline)',
    description: 'Read aggregate local Freelance Mission Control metrics (opportunities, proposals, projects, bookkeeping payments and follow-ups) strictly offline without mutating files or making network calls. Use for freelance pipeline and bookkeeping overview. Do NOT use for payment processing, sending proposals, or cross-currency conversion (payments are bookkeeping_only).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        include_analytics: { type: 'boolean', description: 'Include optional offline freelance analytics (defaults to true).' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        store_exists: { type: 'boolean', description: 'True when logs/freelance/mission-control.json exists.' },
        bookkeeping_only: { type: 'boolean', description: 'Always true; payments are local records only.' },
        read_only: { type: 'boolean', description: 'Always true; this tool never writes files.' },
        opportunities: { type: 'object', description: 'Opportunity count and status breakdown.' },
        proposals: { type: 'object', description: 'Pending approval and awaiting reply proposal counts.' },
        active_contracts: { type: 'object', description: 'Active and completed engagement counts.' },
        payments: { type: 'object', description: 'Bookkeeping payment totals grouped per currency.' },
        follow_ups: { type: 'array', items: { type: 'object' }, description: 'Pending client follow-ups.' },
        sample_sufficiency: { type: 'object', description: 'MIN_N=5 sample sufficiency guardrail flags.' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'veycraft_marketing_summary',
    title: 'Veycraft Marketing Campaign Summary (Offline)',
    description: 'Read aggregate local marketing campaign metrics from logs/marketing/*/campaigns.json strictly offline without mutating files or making network calls. Use for channel and UTM performance overview with MIN_N=5 guardrails. Do NOT use to publish posts, send outreach, or judge low-N channels as conclusive (check sufficient / early_signal_low_n).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        entity_slug: { type: 'string', minLength: 1, maxLength: 120, description: 'Optional single marketing entity slug under logs/marketing/ (path traversal is rejected).' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        marketing_dir_exists: { type: 'boolean', description: 'True when logs/marketing/ exists.' },
        read_only: { type: 'boolean', description: 'Always true; this tool never writes files.' },
        min_sample_size: { type: 'integer', description: 'MIN_N threshold (5) for sufficient channel samples.' },
        entities_count: { type: 'integer', description: 'Number of marketing entities scanned.' },
        totals: { type: 'object', description: 'Aggregate published, staged/draft, and failed_unconfirmed counts.' },
        by_platform: { type: 'object', description: 'Per-platform counts with MIN_N sufficiency flags.' },
        utm_metrics: { type: 'object', description: 'Reach vs conversion metrics and UTM breakdowns.' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'veycraft_unified_next',
    title: 'Veycraft Unified Next Actions (Jobs + Freelance + Marketing)',
    description: 'Aggregate deterministically prioritized next actions across jobs, freelance, and marketing domains from local logs strictly offline without mutating files or making network calls. Use to decide the single next thing to act on. Do NOT use for aggregate statistics alone (use veycraft_career_summary, veycraft_freelance_summary, or veycraft_marketing_summary instead).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        job_id: { type: 'string', description: 'Optional job ID to scope unified next actions.' },
        persona_id: { type: 'string', description: 'Optional persona ID filter.' },
        language: { type: 'string', description: 'Optional language code: "en" or "ar" (defaults to en).', enum: ['en', 'ar'] },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum actions to return (1..100, defaults to 50).' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        read_only: { type: 'boolean', description: 'Always true; this tool never writes files.' },
        counts_by_domain: { type: 'object', description: 'Action counts per domain (jobs, freelance, marketing).' },
        blockers: { type: 'array', items: { type: 'object' }, description: 'Detected blockers requiring owner input.' },
        actions: { type: 'array', items: { type: 'object' }, description: 'Deterministically sorted actions by priority_rank (1 highest).' },
        runtime_capabilities: { type: 'object', description: 'Read-only Universal Runtime capability contract & adaptive guidance.' },
      },
      additionalProperties: true,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
]);

class JsonRpcError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.name = 'JsonRpcError';
    this.code = code;
    this.data = data;
  }
}

function validateArgsAgainstSchema(args, schema) {
  if (!isObj(args)) {
    throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'Tool arguments must be a JSON object.');
  }
  const properties = schema.properties || {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown tool argument: "${key}".`);
      }
    }
  }
  if (Array.isArray(schema.required)) {
    for (const reqKey of schema.required) {
      if (args[reqKey] === undefined || args[reqKey] === null) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Missing required argument: "${reqKey}".`);
      }
    }
  }
  for (const [key, spec] of Object.entries(properties)) {
    const val = args[key];
    if (val === undefined) continue;
    if (spec.type === 'string') {
      if (typeof val !== 'string') {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Argument "${key}" must be a string.`);
      }
      if (spec.minLength !== undefined && val.length < spec.minLength) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Argument "${key}" must have length >= ${spec.minLength}.`);
      }
      if (spec.maxLength !== undefined && val.length > spec.maxLength) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Argument "${key}" must have length <= ${spec.maxLength}.`);
      }
      if (Array.isArray(spec.enum) && !spec.enum.includes(val)) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Argument "${key}" must be one of: ${spec.enum.join(', ')}.`);
      }
    } else if (spec.type === 'boolean') {
      if (typeof val !== 'boolean') {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Argument "${key}" must be a boolean.`);
      }
    } else if (spec.type === 'integer') {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Argument "${key}" must be an integer.`);
      }
      if (spec.minimum !== undefined && val < spec.minimum) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Argument "${key}" must be >= ${spec.minimum}.`);
      }
      if (spec.maximum !== undefined && val > spec.maximum) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Argument "${key}" must be <= ${spec.maximum}.`);
      }
    }
  }
}

function resolveStaticRepoFile(relPath, { root, source }) {
  const roots = [];
  if (root) roots.push(path.resolve(root));
  if (source && path.resolve(source) !== path.resolve(root || '')) roots.push(path.resolve(source));
  for (const base of roots) {
    const candidate = path.join(base, relPath);
    if (fs.existsSync(candidate)) {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INTERNAL_ERROR, `Refusing non-regular file for ${relPath}.`);
      }
      return fs.readFileSync(candidate, 'utf8');
    }
  }
  throw new JsonRpcError(JSON_RPC_ERRORS.INTERNAL_ERROR, `Resource file missing: ${relPath}`);
}

function emptyFreelanceSummary() {
  return {
    store_exists: false,
    store_rel: FREELANCE_STORE_REL,
    bookkeeping_only: true,
    read_only: true,
    opportunities: { total: 0, by_status: {} },
    proposals: { total: 0, pending_approval: 0, awaiting_reply: 0, by_status: {} },
    active_contracts: { total: 0, active: 0, completed: 0, by_status: {} },
    payments: { bookkeeping_only: true, total_records: 0, totals_by_currency: {} },
    follow_ups: [],
    sample_sufficiency: { min_sample_size: MIN_SAMPLE_SIZE, submitted_n: 0, sufficient: false },
    analytics: null,
  };
}

function countByStatus(items) {
  const out = {};
  for (const item of items || []) {
    const s = String(item.status || 'unknown');
    out[s] = (out[s] || 0) + 1;
  }
  return out;
}

function paymentsByCurrency(store) {
  const totals = {};
  const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
  for (const py of store.payments || []) {
    if (py.status === 'cancelled') continue;
    const cur = String(py.currency || 'USD');
    if (!totals[cur]) totals[cur] = { total_billed: 0, paid: 0, outstanding: 0, overdue: 0, scheduled: 0 };
    const b = totals[cur];
    b.total_billed = round(b.total_billed + (py.amount || 0));
    b.paid = round(b.paid + (py.amount_paid || 0));
    const rem = round(Math.max(0, (py.amount || 0) - (py.amount_paid || 0)));
    b.outstanding = round(b.outstanding + rem);
    if (py.status === 'overdue') b.overdue = round(b.overdue + rem);
    if (py.status === 'scheduled') b.scheduled = round(b.scheduled + rem);
  }
  return totals;
}

function buildFreelanceSummary(root, { home, includeAnalytics = true } = {}) {
  const resolvedRoot = path.resolve(root);
  const storePath = path.join(resolvedRoot, FREELANCE_STORE_REL);
  if (!fs.existsSync(storePath)) return emptyFreelanceSummary();
  const { exists, store } = loadFreelanceStore(resolvedRoot, { home, allowEmpty: true });
  if (!exists) return emptyFreelanceSummary();
  const workspace = summarizeFreelanceWorkspace(resolvedRoot, { home });
  const followUps = listPendingFollowUps(resolvedRoot, { home });
  let analytics = null;
  let totalsByCurrency = paymentsByCurrency(store);
  let submittedN = (store.proposals || []).filter((p) => ['submitted', 'shortlisted', 'negotiating', 'accepted', 'rejected', 'withdrawn', 'expired'].includes(p.status)).length;
  if (includeAnalytics) {
    const computed = computeFreelanceAnalytics(resolvedRoot, { home, write: false });
    analytics = computed.analytics;
    if (analytics?.recorded_facts?.financials_by_currency) {
      totalsByCurrency = {};
      for (const [cur, fin] of Object.entries(analytics.recorded_facts.financials_by_currency)) {
        totalsByCurrency[cur] = {
          total_billed: fin.total_billed ?? 0,
          paid: fin.revenue_received_paid ?? 0,
          outstanding: fin.outstanding_balance ?? 0,
          overdue: fin.overdue_balance ?? 0,
          agreed_project_value_total: fin.agreed_project_value_total ?? 0,
          bookkeeping_only: true,
        };
      }
    }
    submittedN = analytics?.sample_sufficiency?.submitted_n ?? submittedN;
  }
  const proposalsByStatus = countByStatus(store.proposals);
  const pendingApproval = ['draft', 'ready_for_approval', 'approved'].reduce((n, s) => n + (proposalsByStatus[s] || 0), 0);
  const awaitingReply = ['submitted', 'shortlisted', 'negotiating'].reduce((n, s) => n + (proposalsByStatus[s] || 0), 0);
  const projectsByStatus = countByStatus(store.projects);
  const activeProjects = (store.projects || []).filter((p) => ['onboarding', 'active', 'in_review', 'revision_requested', 'delivered', 'on_hold'].includes(p.status)).length;
  return {
    store_exists: true,
    store_rel: FREELANCE_STORE_REL,
    bookkeeping_only: true,
    read_only: true,
    opportunities: { total: store.opportunities.length, by_status: countByStatus(store.opportunities) },
    proposals: { total: store.proposals.length, pending_approval: pendingApproval, awaiting_reply: awaitingReply, by_status: proposalsByStatus },
    active_contracts: { total: store.projects.length, active: activeProjects, completed: projectsByStatus.completed || 0, by_status: projectsByStatus },
    payments: { bookkeeping_only: true, total_records: store.payments.length, totals_by_currency: totalsByCurrency },
    follow_ups: followUps,
    sample_sufficiency: {
      min_sample_size: MIN_SAMPLE_SIZE,
      min_n: MIN_SAMPLE_SIZE,
      submitted_n: submittedN,
      sufficient: submittedN >= MIN_SAMPLE_SIZE,
    },
    summary: workspace,
    analytics,
  };
}

function marketingCampaignsFromFile(filePath) {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (Array.isArray(parsed)) return parsed;
  if (isObj(parsed) && Array.isArray(parsed.campaigns)) return parsed.campaigns;
  return [];
}

function numMetric(campaign, key) {
  const m = isObj(campaign.metrics) ? campaign.metrics : {};
  const v = m[key] !== undefined ? m[key] : campaign[key];
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function utmParam(campaign, key) {
  const raw = String(campaign.utm_url || campaign.url || '');
  if (!raw) return null;
  try {
    const u = new URL(raw, 'https://example.invalid');
    return u.searchParams.get(key) || null;
  } catch {
    return null;
  }
}

function buildMarketingSummary(root, { home, entitySlug = null } = {}) {
  const resolvedRoot = path.resolve(root);
  if (entitySlug !== null && entitySlug !== undefined && entitySlug !== '') {
    const slug = String(entitySlug);
    if (slug.includes('..') || slug.includes('/') || slug.includes('\\') || slug.includes('%') || slug.includes('\0') || slug.includes(':')) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid entity_slug: "${slug}".`);
    }
  }
  const marketingDir = path.join(resolvedRoot, 'logs', 'marketing');
  const emptyTotals = { total: 0, published: 0, draft: 0, scheduled: 0, dry_run_staged: 0, staged: 0, failed_unconfirmed: 0 };
  if (!fs.existsSync(marketingDir)) {
    return {
      marketing_dir_exists: false,
      read_only: true,
      min_sample_size: MIN_SAMPLE_SIZE,
      min_n: MIN_SAMPLE_SIZE,
      entities_count: 0,
      entities: [],
      totals: { ...emptyTotals },
      by_platform: {},
      utm_metrics: {
        reach: { impressions: 0, likes: 0 },
        conversion: { clicks: 0, replies: 0, signups_or_leads: 0 },
        by_utm_source: {},
        by_utm_medium: {},
        by_utm_campaign: {},
      },
    };
  }
  refuseSymlink(marketingDir, resolvedRoot, home);
  let entityDirs = [];
  if (entitySlug) {
    const dir = path.join(marketingDir, String(entitySlug));
    if (!isWithinDir(dir, marketingDir)) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid entity_slug: "${entitySlug}".`);
    }
    if (fs.existsSync(dir)) entityDirs = [dir];
  } else {
    entityDirs = fs.readdirSync(marketingDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(marketingDir, e.name))
      .sort();
  }
  const byPlatform = {};
  const totals = { ...emptyTotals };
  const entities = [];
  const reach = { impressions: 0, likes: 0 };
  const conversion = { clicks: 0, replies: 0, signups_or_leads: 0 };
  const byUtmSource = {};
  const byUtmMedium = {};
  const byUtmCampaign = {};
  const bumpUtm = (map, key, c) => {
    if (!key) return;
    if (!map[key]) map[key] = { impressions: 0, likes: 0, clicks: 0, replies: 0, signups_or_leads: 0, campaigns: 0 };
    const b = map[key];
    b.impressions += numMetric(c, 'impressions');
    b.likes += numMetric(c, 'likes');
    b.clicks += numMetric(c, 'clicks');
    b.replies += numMetric(c, 'replies');
    b.signups_or_leads += numMetric(c, 'signups_or_leads');
    b.campaigns += 1;
  };
  for (const entityDir of entityDirs) {
    if (!isWithinDir(entityDir, marketingDir)) continue;
    refuseSymlink(entityDir, resolvedRoot, home);
    const slug = path.basename(entityDir);
    const campaignsPath = path.join(entityDir, 'campaigns.json');
    let campaigns = [];
    if (fs.existsSync(campaignsPath)) {
      if (!isWithinDir(campaignsPath, marketingDir)) continue;
      refuseSymlink(campaignsPath, resolvedRoot, home);
      try {
        campaigns = marketingCampaignsFromFile(campaignsPath);
      } catch {
        campaigns = [];
      }
    }
    const entityTotals = { total: campaigns.length, published: 0, draft: 0, scheduled: 0, dry_run_staged: 0, staged: 0, failed_unconfirmed: 0 };
    for (const c of campaigns) {
      if (!isObj(c)) continue;
      const status = String(c.status || 'draft');
      const platform = String(c.platform || 'unknown') || 'unknown';
      if (!byPlatform[platform]) {
        byPlatform[platform] = {
          platform, total: 0, published: 0, published_count: 0, draft: 0, scheduled: 0, dry_run_staged: 0, staged: 0, failed_unconfirmed: 0,
          sufficient: false, early_signal_low_n: true, signal: 'early_signal_low_n',
        };
      }
      const bp = byPlatform[platform];
      bp.total += 1;
      totals.total += 1;
      entityTotals.total = entityTotals.total; // already counted
      if (status === 'published') { bp.published += 1; bp.published_count += 1; totals.published += 1; entityTotals.published += 1; }
      else if (status === 'draft') { bp.draft += 1; bp.staged += 1; totals.draft += 1; totals.staged += 1; entityTotals.draft += 1; entityTotals.staged += 1; }
      else if (status === 'scheduled') { bp.scheduled += 1; bp.staged += 1; totals.scheduled += 1; totals.staged += 1; entityTotals.scheduled += 1; entityTotals.staged += 1; }
      else if (status === 'dry_run_staged') { bp.dry_run_staged += 1; bp.staged += 1; totals.dry_run_staged += 1; totals.staged += 1; entityTotals.dry_run_staged += 1; entityTotals.staged += 1; }
      else if (status === 'failed_unconfirmed') { bp.failed_unconfirmed += 1; totals.failed_unconfirmed += 1; entityTotals.failed_unconfirmed += 1; }
      reach.impressions += numMetric(c, 'impressions');
      reach.likes += numMetric(c, 'likes');
      conversion.clicks += numMetric(c, 'clicks');
      conversion.replies += numMetric(c, 'replies');
      conversion.signups_or_leads += numMetric(c, 'signups_or_leads');
      bumpUtm(byUtmSource, utmParam(c, 'utm_source'), c);
      bumpUtm(byUtmMedium, utmParam(c, 'utm_medium'), c);
      bumpUtm(byUtmCampaign, utmParam(c, 'utm_campaign'), c);
    }
    entities.push({ entity_slug: slug, ...entityTotals, campaigns_count: campaigns.length });
  }
  for (const bp of Object.values(byPlatform)) {
    bp.sufficient = bp.published_count >= MIN_SAMPLE_SIZE;
    bp.early_signal_low_n = !bp.sufficient;
    bp.signal = bp.sufficient ? 'sufficient' : 'early_signal_low_n';
  }
  return {
    marketing_dir_exists: true,
    read_only: true,
    min_sample_size: MIN_SAMPLE_SIZE,
    min_n: MIN_SAMPLE_SIZE,
    entities_count: entities.length,
    entities,
    totals,
    by_platform: byPlatform,
    utm_metrics: {
      reach,
      conversion,
      impressions: reach.impressions,
      likes: reach.likes,
      clicks: conversion.clicks,
      replies: conversion.replies,
      signups_or_leads: conversion.signups_or_leads,
      by_utm_source: byUtmSource,
      by_utm_medium: byUtmMedium,
      by_utm_campaign: byUtmCampaign,
    },
  };
}

function collectMarketingCampaigns(root, { home } = {}) {
  const resolvedRoot = path.resolve(root);
  const marketingDir = path.join(resolvedRoot, 'logs', 'marketing');
  const out = [];
  if (!fs.existsSync(marketingDir)) return out;
  refuseSymlink(marketingDir, resolvedRoot, home);
  const entityDirs = fs.readdirSync(marketingDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(marketingDir, e.name))
    .sort();
  for (const entityDir of entityDirs) {
    if (!isWithinDir(entityDir, marketingDir)) continue;
    refuseSymlink(entityDir, resolvedRoot, home);
    const campaignsPath = path.join(entityDir, 'campaigns.json');
    if (!fs.existsSync(campaignsPath)) continue;
    refuseSymlink(campaignsPath, resolvedRoot, home);
    let campaigns = [];
    try { campaigns = marketingCampaignsFromFile(campaignsPath); } catch { campaigns = []; }
    for (const c of campaigns) {
      if (isObj(c)) out.push({ entity_slug: path.basename(entityDir), campaign: c });
    }
  }
  return out;
}

function buildUnifiedNext(root, { home, source, jobId = null, personaId = null, language = 'en', limit = 50 } = {}) {
  const resolvedRoot = path.resolve(root);
  const actions = [];
  let blockers = [];
  // Jobs domain
  try {
    const queue = computeCareerWorkflowQueue(resolvedRoot, {
      home,
      sourceRoot: source,
      jobId: jobId || null,
      personaId: personaId || null,
      language,
    });
    blockers = queue.blockers || [];
    const rankMap = { P0_BLOCKER: 1, P1_ACTIVE_RUN: 1, P2_PREPARATION: 2, P3_POST_APPLY: 3 };
    for (const a of queue.next_actions || []) {
      actions.push({
        domain: 'jobs',
        priority_rank: rankMap[a.priority] || 4,
        priority: a.priority,
        code: a.code,
        summary: a.summary,
        recommended_command: a.recommended_command || null,
        job_id: a.job_id || null,
        id: a.job_id || a.code,
      });
    }
  } catch {
    // Career queue failures surface as empty jobs domain; other domains still aggregate.
  }
  // Freelance domain
  const nowMs = Date.now();
  try {
    const storePath = path.join(resolvedRoot, FREELANCE_STORE_REL);
    if (fs.existsSync(storePath)) {
      const { store } = loadFreelanceStore(resolvedRoot, { home, allowEmpty: true });
      for (const py of store.payments || []) {
        const outstanding = Math.max(0, (py.amount || 0) - (py.amount_paid || 0));
        const isOverduePayment = py.status === 'overdue' || (outstanding > 0 && py.due_at && Date.parse(py.due_at) < nowMs);
        if (isOverduePayment && py.status !== 'cancelled') {
          actions.push({
            domain: 'freelance', priority_rank: 1, priority: 'P1_OVERDUE', code: 'overdue_payment',
            summary: `Overdue bookkeeping payment ${py.id} (${py.currency} ${outstanding} outstanding) for project ${py.project_id}.`,
            recommended_command: null, id: py.id, payment_id: py.id, project_id: py.project_id,
          });
        }
      }
      for (const fu of listPendingFollowUps(resolvedRoot, { home })) {
        if (fu.overdue) {
          actions.push({
            domain: 'freelance', priority_rank: 1, priority: 'P1_OVERDUE', code: 'overdue_follow_up',
            summary: `Overdue client follow-up for "${fu.opportunity_title || fu.opportunity_id}" (due ${fu.due_at || 'unknown'}).`,
            recommended_command: null, id: fu.conversation_id, conversation_id: fu.conversation_id, opportunity_id: fu.opportunity_id,
          });
        }
      }
      for (const p of store.proposals || []) {
        if (p.status === 'ready_for_approval' || p.status === 'approved') {
          actions.push({
            domain: 'freelance', priority_rank: 2, priority: 'P2_APPROVAL', code: 'proposal_awaiting_approve',
            summary: `Proposal ${p.id} is ${p.status} and awaiting APPROVE before submission.`,
            recommended_command: null, id: p.id, proposal_id: p.id, opportunity_id: p.opportunity_id,
          });
        } else if (p.status === 'draft') {
          actions.push({
            domain: 'freelance', priority_rank: 3, priority: 'P3_DRAFT', code: 'draft_proposal',
            summary: `Draft proposal ${p.id} needs completion/review.`,
            recommended_command: null, id: p.id, proposal_id: p.id, opportunity_id: p.opportunity_id,
          });
        }
      }
      for (const pj of store.projects || []) {
        if (pj.status === 'revision_requested' || pj.status === 'in_review') {
          actions.push({
            domain: 'freelance', priority_rank: 2, priority: 'P2_REVIEW', code: `project_${pj.status}`,
            summary: `Project ${pj.id} is ${pj.status} and needs owner/client action.`,
            recommended_command: null, id: pj.id, project_id: pj.id,
          });
        }
      }
      for (const o of store.opportunities || []) {
        if (o.status === 'shortlisted') {
          actions.push({
            domain: 'freelance', priority_rank: 3, priority: 'P3_SHORTLISTED', code: 'shortlisted_opportunity',
            summary: `Shortlisted opportunity ${o.id} ("${o.title}") awaits proposal drafting.`,
            recommended_command: null, id: o.id, opportunity_id: o.id,
          });
        }
      }
    }
  } catch {
    // Freelance aggregation is best-effort when store is corrupt; jobs/marketing still return.
  }
  // Marketing domain
  try {
    const marketing = buildMarketingSummary(resolvedRoot, { home });
    for (const { campaign, entity_slug: slug } of collectMarketingCampaigns(resolvedRoot, { home })) {
      const status = String(campaign.status || 'draft');
      const cid = String(campaign.id || campaign.title || slug);
      if (status === 'failed_unconfirmed') {
        actions.push({
          domain: 'marketing', priority_rank: 1, priority: 'P1_RECEIPT', code: 'failed_unconfirmed_receipt_verification',
          summary: `Marketing post ${cid} (${slug}/${campaign.platform || 'unknown'}) is failed_unconfirmed and needs receipt verification.`,
          recommended_command: null, id: cid, campaign_id: cid, entity_slug: slug, platform: campaign.platform || null,
        });
      } else if (status === 'dry_run_staged' || status === 'scheduled') {
        actions.push({
          domain: 'marketing', priority_rank: 2, priority: 'P2_APPROVE_PUBLISH', code: 'awaiting_approve_publish',
          summary: `Marketing post ${cid} (${slug}/${campaign.platform || 'unknown'}) is ${status} and awaiting APPROVE PUBLISH.`,
          recommended_command: null, id: cid, campaign_id: cid, entity_slug: slug, platform: campaign.platform || null,
        });
      } else if (status === 'draft') {
        actions.push({
          domain: 'marketing', priority_rank: 3, priority: 'P3_DRAFT', code: 'draft_campaign',
          summary: `Draft marketing post ${cid} (${slug}/${campaign.platform || 'unknown'}) needs completion.`,
          recommended_command: null, id: cid, campaign_id: cid, entity_slug: slug, platform: campaign.platform || null,
        });
      }
    }
    for (const [platform, bp] of Object.entries(marketing.by_platform || {})) {
      if (bp.published_count > 0 && bp.published_count < MIN_SAMPLE_SIZE) {
        actions.push({
          domain: 'marketing', priority_rank: 4, priority: 'P4_LOW_N', code: 'published_below_min_n',
          summary: `Published channel "${platform}" has ${bp.published_count} published post(s), below MIN_N=${MIN_SAMPLE_SIZE} (early_signal_low_n).`,
          recommended_command: null, id: `platform:${platform}`, platform,
        });
      }
    }
  } catch {
    // Marketing aggregation is best-effort.
  }
  actions.sort((a, b) =>
    (a.priority_rank - b.priority_rank)
    || String(a.domain).localeCompare(String(b.domain))
    || String(a.code).localeCompare(String(b.code))
    || String(a.id || '').localeCompare(String(b.id || ''))
    || String(a.summary || '').localeCompare(String(b.summary || '')));
  const lim = Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 50;
  const sliced = actions.slice(0, lim);
  const countsByDomain = { jobs: 0, freelance: 0, marketing: 0 };
  for (const a of sliced) {
    if (countsByDomain[a.domain] !== undefined) countsByDomain[a.domain] += 1;
  }
  const runtimeCapabilities = evaluateUniversalRuntime({
    root: resolvedRoot,
    home,
    env: process.env,
    platform: process.platform,
    hostCapabilities: null,
    stage: 'startup',
    lang: language === 'ar' ? 'ar' : 'en',
  });
  return {
    read_only: true,
    counts_by_domain: countsByDomain,
    total_actions: actions.length,
    blockers,
    actions: sliced,
    runtime_capabilities: runtimeCapabilities,
  };
}

export function createMcpDispatcher({
  root = process.cwd(),
  source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const workspaceRoot = path.resolve(root);
  const packageSource = path.resolve(source);
  const toolMap = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));

  async function executeTool(name, args) {
    switch (name) {
      case 'veycraft_doctor': {
        const useGlobal = Boolean(args.global);
        const effRoot = useGlobal ? resolveGlobalRoot(home, env, platform) : workspaceRoot;
        const snap = await evaluateDoctorSnapshot({
          root: effRoot,
          source: packageSource,
          home,
          isGlobal: useGlobal || isGlobalRoot(effRoot, home, env, platform),
          strict: Boolean(args.strict),
          offline: true,
          readOnly: true,
          env,
          platform,
        });
        const runtimeCapabilities = evaluateUniversalRuntime({
          root: effRoot,
          home,
          env,
          platform,
          hostCapabilities: null,
          stage: 'startup',
        });
        return {
          ...snap.payload,
          runtime_capabilities: runtimeCapabilities,
        };
      }
      case 'veycraft_route':
        return matchNaturalLanguageRoute(args.query);
      case 'veycraft_audit':
        return auditCvFile(args.path, {
          root: workspaceRoot,
          source: packageSource,
          home,
          cwd: workspaceRoot,
        });
      case 'veycraft_verify':
        return verifyArtifactTarget(args.path, {
          factsPath: args.facts_path || null,
          root: workspaceRoot,
          source: packageSource,
          home,
          cwd: workspaceRoot,
        });
      case 'veycraft_pre_submit':
        return evaluatePreSubmitWithDraft(workspaceRoot, {
          platform: args.platform ?? null,
          company: args.company ?? null,
          title: args.title ?? null,
          url: args.url ?? null,
          jobId: args.job_id ?? null,
          draft: args.draft ?? null,
          text: args.text ?? null,
          maxWords: args.max_words ?? 75,
        }, {
          home,
          source: packageSource,
          cwd: workspaceRoot,
        });
      case 'veycraft_career_summary': {
        const summary = summarizeCareerWorkspace(workspaceRoot, { home });
        if (!args.period) return summary;
        const analytics = runCareerAnalyticsForWorkspace(workspaceRoot, {
          home,
          period: args.period,
          write: false,
        });
        return { summary, analytics };
      }
      case 'veycraft_career_next': {
        const queue = computeCareerWorkflowQueue(workspaceRoot, {
          home,
          sourceRoot: packageSource,
          jobId: args.job_id || null,
          personaId: args.persona_id || null,
          language: args.language || 'en',
        });
        const runtimeLang = args.language === 'ar' ? 'ar' : 'en';
        const runtimeCapabilities = evaluateUniversalRuntime({
          root: workspaceRoot,
          home,
          env,
          platform,
          hostCapabilities: null,
          stage: 'startup',
          lang: runtimeLang,
        });
        return {
          ...queue,
          runtime_capabilities: runtimeCapabilities,
        };
      }
      case 'veycraft_freelance_summary':
        return buildFreelanceSummary(workspaceRoot, {
          home,
          includeAnalytics: args.include_analytics !== false,
        });
      case 'veycraft_marketing_summary':
        return buildMarketingSummary(workspaceRoot, {
          home,
          entitySlug: args.entity_slug || null,
        });
      case 'veycraft_unified_next':
        return buildUnifiedNext(workspaceRoot, {
          home,
          source: packageSource,
          jobId: args.job_id || null,
          personaId: args.persona_id || null,
          language: args.language || 'en',
          limit: args.limit !== undefined ? args.limit : 50,
        });
      case 'veycraft_get_skill':
        return readSkillByName(args.name, {
          root: workspaceRoot,
          source: packageSource,
          home,
          section: args.section || null,
        });
      default:
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown tool: ${name}`);
    }
  }

  function readAllowlistedResource(uri) {
    if (uri === 'veycraft://manifest') {
      const { manifestPath } = loadSkillManifest(workspaceRoot, packageSource);
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: fs.readFileSync(manifestPath, 'utf8'),
          },
        ],
      };
    }
    if (uri === 'veycraft://registry') {
      return {
        contents: [
          {
            uri,
            mimeType: 'text/markdown',
            text: resolveStaticRepoFile(path.join('skills', 'REGISTRY.md'), {
              root: workspaceRoot,
              source: packageSource,
            }),
          },
        ],
      };
    }
    if (uri === 'veycraft://invariants') {
      return {
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: resolveStaticRepoFile(path.join('config', 'invariants.txt'), {
              root: workspaceRoot,
              source: packageSource,
            }),
          },
        ],
      };
    }
    if (uri.startsWith('veycraft://skill/')) {
      const rawName = uri.slice('veycraft://skill/'.length);
      if (!rawName || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..') || rawName.includes('%')) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid skill resource URI: "${uri}".`);
      }
      let skillPayload;
      try {
        skillPayload = readSkillByName(rawName, {
          root: workspaceRoot,
          source: packageSource,
          home,
        });
      } catch (err) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, err.message);
      }
      return {
        contents: [
          {
            uri: skillPayload.uri,
            mimeType: 'text/markdown',
            text: skillPayload.content,
          },
        ],
      };
    }
    throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Disallowed or unknown resource URI: "${uri}".`);
  }

  function resolveAllowlistedPrompt(name, promptArgs) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'prompts/get requires a non-empty string params.name.');
    }
    if (name.includes('..') || name.includes('/') || name.includes('\\') || name.includes('%')) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid prompt name: "${name}".`);
    }
    const spec = PROMPT_MAP.get(name);
    if (!spec) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown or non-allowlisted prompt: "${name}".`);
    }
    let argPairs = [];
    if (promptArgs !== undefined && promptArgs !== null) {
      if (!isObj(promptArgs)) {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'prompts/get params.arguments must be an object.');
      }
      const allowedArgNames = new Set((spec.arguments || []).map((a) => a.name));
      for (const [k, v] of Object.entries(promptArgs)) {
        if (!allowedArgNames.has(k)) {
          throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown prompt argument "${k}" for "${name}".`);
        }
        if (typeof v !== 'string' || v.length > 500) {
          throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Prompt argument "${k}" must be a string <= 500 chars.`);
        }
        argPairs.push(`${k}: ${v}`);
      }
    }
    const text = resolveStaticRepoFile(spec.workflowRelPath, {
      root: workspaceRoot,
      source: packageSource,
    });
    const fullText = argPairs.length > 0 ? `${text}\n\n---\nContext arguments:\n${argPairs.join('\n')}\n` : text;
    return {
      description: spec.description,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: fullText,
          },
        },
      ],
    };
  }

  function formatErrorResponse(id, err) {
    const code = err instanceof JsonRpcError ? err.code : JSON_RPC_ERRORS.INTERNAL_ERROR;
    const message = err && err.message ? String(err.message) : 'Internal MCP server error.';
    const errorObj = { code, message };
    if (err instanceof JsonRpcError && err.data !== undefined) {
      errorObj.data = err.data;
    }
    return {
      jsonrpc: '2.0',
      id: id !== undefined ? id : null,
      error: errorObj,
    };
  }

  async function handleMessage(msg) {
    if (!isObj(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || msg.method.length === 0) {
      return formatErrorResponse(isObj(msg) && (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : null,
        new JsonRpcError(JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request.'));
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    if (hasId && msg.id !== null && typeof msg.id !== 'string' && typeof msg.id !== 'number') {
      return formatErrorResponse(null, new JsonRpcError(JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC request id.'));
    }

    const isNotification = !hasId;

    try {
      if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
        return null;
      }
      if (isNotification) {
        return null;
      }

      switch (msg.method) {
        case 'initialize': {
          if (msg.params !== undefined && !isObj(msg.params)) {
            throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'initialize params must be an object.');
          }
          const requestedVersion = msg.params && typeof msg.params.protocolVersion === 'string'
            ? msg.params.protocolVersion
            : SUPPORTED_PROTOCOL_VERSIONS[0];
          const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
            ? requestedVersion
            : SUPPORTED_PROTOCOL_VERSIONS[0];
          const pkgMeta = readPackageMeta(packageSource, packageSource);
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: negotiatedVersion,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
                prompts: { listChanged: false },
              },
              serverInfo: {
                name: 'veycraft',
                version: pkgMeta.version,
              },
              instructions: [
                'Veycraft local MCP server runs strictly offline and read-only.',
                'Never bypass dry_run: true or explicit human APPROVE gates.',
                'Follow the Universal Runtime Capability Contract (veycraft runtime --json): never guess unknown Host capabilities, never treat window_surfaced or cdp_connected as user-confirmed visibility, and never treat a visibility confirmation receipt as Submit approval.',
                'Only allowlisted public framework skills, manifest, registry, and safety invariants are exposed as resources; context/, logs/, .env, and browser-profile/ are never exposed via resources.',
              ].join(' '),
            },
          };
        }
        case 'ping':
          return { jsonrpc: '2.0', id: msg.id, result: {} };
        case 'tools/list':
          return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOL_DEFINITIONS } };
        case 'tools/call': {
          if (!isObj(msg.params) || typeof msg.params.name !== 'string' || msg.params.name.length === 0) {
            throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'tools/call requires params.name.');
          }
          const toolSpec = toolMap.get(msg.params.name);
          if (!toolSpec) {
            throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown tool: "${msg.params.name}".`);
          }
          const toolArgs = msg.params.arguments === undefined ? {} : msg.params.arguments;
          validateArgsAgainstSchema(toolArgs, toolSpec.inputSchema);
          try {
            const data = await executeTool(msg.params.name, toolArgs);
            const structured = isObj(data) ? data : { result: data };
            return {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(data, null, 2),
                  },
                ],
                structuredContent: structured,
              },
            };
          } catch (toolErr) {
            if (toolErr instanceof JsonRpcError) throw toolErr;
            return {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      ok: false,
                      error: toolErr && toolErr.message ? String(toolErr.message) : 'Tool execution error.',
                    }, null, 2),
                  },
                ],
              },
            };
          }
        }
        case 'resources/list':
          return { jsonrpc: '2.0', id: msg.id, result: { resources: RESOURCE_LIST } };
        case 'resources/templates/list':
          return { jsonrpc: '2.0', id: msg.id, result: { resourceTemplates: RESOURCE_TEMPLATES } };
        case 'resources/read': {
          if (!isObj(msg.params) || typeof msg.params.uri !== 'string' || msg.params.uri.length === 0) {
            throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'resources/read requires params.uri.');
          }
          const resourceResult = readAllowlistedResource(msg.params.uri);
          return { jsonrpc: '2.0', id: msg.id, result: resourceResult };
        }
        case 'prompts/list':
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              prompts: PROMPT_ALLOWLIST.map(({ name, title, description, arguments: promptArguments }) => ({
                name,
                title,
                description,
                arguments: promptArguments,
              })),
            },
          };
        case 'prompts/get': {
          if (!isObj(msg.params)) {
            throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'prompts/get requires params.');
          }
          const promptResult = resolveAllowlistedPrompt(msg.params.name, msg.params.arguments);
          return { jsonrpc: '2.0', id: msg.id, result: promptResult };
        }
        default:
          throw new JsonRpcError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: "${msg.method}".`);
      }
    } catch (err) {
      return formatErrorResponse(msg.id, err);
    }
  }

  return {
    handleMessage,
    formatErrorResponse,
  };
}

export function startMcpServer({
  root = process.cwd(),
  source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  interceptConsole = stdout === process.stdout,
} = {}) {
  // Bind raw stdout.write BEFORE intercepting console/stdout so only JSON-RPC frames hit stdout.
  const rawStdoutWrite = stdout.write.bind(stdout);
  const rawStderrWrite = stderr.write.bind(stderr);

  const originalConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    debug: console.debug,
  };
  const originalProcessStdoutWrite = process.stdout.write;

  function writeStderrLine(...args) {
    const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    try {
      rawStderrWrite(`${line}\n`);
    } catch {
      // Ignore stderr EPIPE during shutdown
    }
  }

  if (interceptConsole) {
    console.log = writeStderrLine;
    console.info = writeStderrLine;
    console.warn = writeStderrLine;
    console.debug = writeStderrLine;
    if (stdout === process.stdout) {
      process.stdout.write = (chunk, encoding, cb) => {
        if (typeof encoding === 'function') {
          return rawStderrWrite(chunk, encoding);
        }
        return rawStderrWrite(chunk, encoding, cb);
      };
    }
  }

  const dispatcher = createMcpDispatcher({ root, source, home, env, platform });
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let oversized = false;
  let closed = false;
  let queue = Promise.resolve();

  function emitFrame(obj) {
    if (!obj || closed) return;
    try {
      rawStdoutWrite(`${JSON.stringify(obj)}\n`, 'utf8');
    } catch {
      closed = true;
    }
  }

  function processRawLine(rawLine) {
    const line = (rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine).replace(/^\uFEFF/, '').trim();
    if (!line) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      emitFrame(dispatcher.formatErrorResponse(null, new JsonRpcError(JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error: invalid JSON.')));
      return;
    }
    queue = queue.then(async () => {
      if (closed) return;
      if (Array.isArray(parsed)) {
        emitFrame(dispatcher.formatErrorResponse(null, new JsonRpcError(JSON_RPC_ERRORS.INVALID_REQUEST, 'JSON-RPC batch requests are not supported.')));
        return;
      }
      const response = await dispatcher.handleMessage(parsed);
      if (response) emitFrame(response);
    }).catch((err) => {
      emitFrame(dispatcher.formatErrorResponse(null, err));
    });
  }

  return new Promise((resolve) => {
    function cleanup() {
      if (interceptConsole) {
        console.log = originalConsole.log;
        console.info = originalConsole.info;
        console.warn = originalConsole.warn;
        console.debug = originalConsole.debug;
        if (stdout === process.stdout) {
          process.stdout.write = originalProcessStdoutWrite;
        }
      }
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onEnd);
      stdout.removeListener('error', onStdoutError);
      if (interceptConsole) {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    }

    function finish() {
      if (closed) return;
      closed = true;
      queue.finally(() => {
        cleanup();
        resolve();
      });
    }

    function onStdoutError(err) {
      if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
        finish();
      }
    }

    function onSignal() {
      finish();
    }

    function onData(chunk) {
      if (closed) return;
      const str = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (!str) return;
      buffer += str;

      if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES && !buffer.includes('\n')) {
        oversized = true;
        buffer = '';
        emitFrame(dispatcher.formatErrorResponse(null, new JsonRpcError(JSON_RPC_ERRORS.INVALID_REQUEST, `Request frame exceeds ${MAX_LINE_BYTES} bytes.`)));
        return;
      }

      let newlineIdx;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (oversized) {
          oversized = false;
          continue;
        }
        if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
          emitFrame(dispatcher.formatErrorResponse(null, new JsonRpcError(JSON_RPC_ERRORS.INVALID_REQUEST, `Request frame exceeds ${MAX_LINE_BYTES} bytes.`)));
          continue;
        }
        processRawLine(line);
      }
    }

    function onEnd() {
      const tail = decoder.end();
      if (tail) buffer += tail;
      if (!oversized && buffer.trim()) {
        if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
          emitFrame(dispatcher.formatErrorResponse(null, new JsonRpcError(JSON_RPC_ERRORS.INVALID_REQUEST, `Request frame exceeds ${MAX_LINE_BYTES} bytes.`)));
        } else {
          processRawLine(buffer);
        }
      }
      buffer = '';
      // Wait for queued handlers to finish emitting frames before closing.
      queue.finally(() => {
        if (!closed) {
          closed = true;
          cleanup();
          resolve();
        }
      });
    }

    stdout.on('error', onStdoutError);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onEnd);
    if (interceptConsole) {
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
    }
    if (typeof stdin.resume === 'function') {
      stdin.resume();
    }
  });
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntrypoint()) {
  const customHome = process.env.VEYCRAFT_HOME && process.env.VEYCRAFT_HOME.trim();
  const root = customHome ? path.resolve(customHome) : process.cwd();
  startMcpServer({ root }).catch((err) => {
    process.stderr.write(`veycraft mcp fatal: ${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
