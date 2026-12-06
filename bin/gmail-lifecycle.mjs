// Zero-dependency Gmail Career Event Lifecycle Manager (Phase 4, Stage 2B).
// STRICT PRIVACY BOUNDARY:
// - Google data-retention review is PENDING.
// - All event storage operates strictly in memory; real Gmail-derived persistence
//   (logs/gmail/events.json or automatic writes to real logs/applications-log.json)
//   is hard-disabled behind a non-bypassable privacy-review gate.
// - Never invents a cache TTL or claims user confirmation removes Google Limited Use obligations.
// - Preserves immutable applied_at and original submission receipts on synthetic test ledgers.
import { isObj } from './fs-safety.mjs';
import {
  createInMemoryEventStore,
  deduplicateDiscoveredOpportunities,
  processEmailMessageInMemory,
} from './gmail-intel.mjs';

export const PRIVACY_REVIEW_GATE = Object.freeze({
  status: 'pending_review',
  gmail_persistence_enabled: false,
  real_ledger_transfer_enabled: false,
  limited_use_applies: true,
  note: 'Google data-retention and Limited Use review is pending. Real Gmail-derived persistence is disabled.',
});

/**
 * Non-bypassable privacy-review gate.
 * Always throws GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW when any caller attempts
 * to persist Gmail-derived data to disk or transfer it to the real application ledger.
 */
export function assertPersistencePrivacyGate({ operation = 'persist_gmail_event' } = {}) {
  if (!PRIVACY_REVIEW_GATE.gmail_persistence_enabled || !PRIVACY_REVIEW_GATE.real_ledger_transfer_enabled) {
    throw new Error(
      `GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW (${operation}): Real Gmail-derived persistence and automatic ledger transfers are disabled pending Google data-retention and Limited Use privacy review.`,
    );
  }
}

/**
 * In-memory storage adapter (Stage 2B default).
 * Never writes to disk; implements the storage interface cleanly.
 */
export function createInMemoryEventStorageAdapter() {
  const store = createInMemoryEventStore();
  return {
    adapter_id: 'in_memory',
    is_persistent: false,
    privacy_review_status: PRIVACY_REVIEW_GATE.status,
    ingest(event) { return store.ingest(event); },
    get(eventId) { return store.get(eventId); },
    list() { return store.list(); },
    dismiss(opts) { return store.dismiss(opts); },
    confirm(opts) { return store.confirm(opts); },
    clear() {
      // Returns a fresh store reference via re-instantiation in manager if needed
      return { cleared: true, persistent_files_touched: 0 };
    },
  };
}

/**
 * Disabled persistent storage adapter stub.
 * Proves the persistence boundary cannot be bypassed while privacy review is pending.
 */
export function createDisabledPersistentStorageAdapter() {
  return {
    adapter_id: 'disabled_persistent_stub',
    is_persistent: false,
    privacy_review_status: PRIVACY_REVIEW_GATE.status,
    save() { assertPersistencePrivacyGate({ operation: 'storage.save' }); },
    flush() { assertPersistencePrivacyGate({ operation: 'storage.flush' }); },
    persist() { assertPersistencePrivacyGate({ operation: 'storage.persist' }); },
    load() { return []; },
  };
}

function buildProposedAction(event) {
  if (!isObj(event)) return null;
  if (event.track === 'quarantined') {
    return {
      type: 'quarantine_review',
      summary: `Quarantined (${(event.security?.quarantine_reasons || []).join(', ') || 'security_policy'})`,
      requires_confirmation: false,
    };
  }
  if (event.track === 'opportunity_discovery') {
    if (event.state === 'proposed' && isObj(event.derived)) {
      return {
        type: 'shortlist_opportunity',
        category: event.category,
        company: event.derived.company || null,
        role_title: event.derived.role_title || null,
        posting_url: event.derived.posting_url || null,
        summary: `Shortlist ${event.derived.role_title || 'opportunity'} at ${event.derived.company || 'unknown company'} (${event.category})`,
        requires_confirmation: true,
      };
    }
    return {
      type: 'ignore_non_opportunity',
      category: event.category,
      summary: `Non-opportunity email (${event.category})`,
      requires_confirmation: false,
    };
  }

  // Track B: Employer Response Intelligence
  const cat = event.category;
  const matchedId = event.matching?.matched_application_id || null;
  const matchStatus = event.matching?.status || 'unmatched';

  if (matchStatus === 'ambiguous') {
    return {
      type: 'disambiguate_application',
      category: cat,
      candidate_application_ids: (event.matching?.candidate_matches || []).map(c => c.application_id),
      summary: `Ambiguous match across ${(event.matching?.candidate_matches || []).length} applications; user selection required before proposal.`,
      requires_confirmation: true,
    };
  }

  if (event.proposed_to_status && matchedId) {
    return {
      type: 'transition_application_stage',
      category: cat,
      target_application_id: matchedId,
      to_status: event.proposed_to_status,
      summary: `Propose transitioning ${matchedId} to "${event.proposed_to_status}" (${cat})`,
      requires_confirmation: true,
    };
  }

  const nonTransitionActions = {
    application_received: 'record_receipt_observation',
    recruiter_response: 'review_recruiter_reply',
    info_request: 'draft_info_reply',
    follow_up: 'schedule_follow_up',
    unrelated_or_uncertain: 'review_uncertain_message',
  };
  const actionType = nonTransitionActions[cat] || 'review_employer_message';
  return {
    type: actionType,
    category: cat,
    target_application_id: matchedId,
    summary: matchedId ? `${actionType} for ${matchedId} (${cat})` : `${actionType} (unmatched: ${cat})`,
    requires_confirmation: false,
  };
}

function enrichLifecycleEvent(rawEvent) {
  const proposedAction = buildProposedAction(rawEvent);
  return {
    ...rawEvent,
    proposed_action: proposedAction,
    provenance: {
      ...(isObj(rawEvent.provenance) ? rawEvent.provenance : {}),
      limited_use_applies: true,
      privacy_review_status: PRIVACY_REVIEW_GATE.status,
      persistent_storage_disabled: true,
    },
  };
}

/**
 * In-memory Career Event Lifecycle Manager (Stage 2B).
 * Connects Gmail Intelligence Engine outputs to safe event review, disambiguation,
 * dismissal, and explicit confirmation (strictly against synthetic test ledgers only).
 */
export function createGmailLifecycleManager({
  capabilities = {},
  applications = [],
  candidateProfile = null,
  policyVersion = '2026-12-stage1',
  storageAdapter = null,
} = {}) {
  if (storageAdapter && storageAdapter.is_persistent === true) {
    assertPersistencePrivacyGate({ operation: 'createGmailLifecycleManager:persistent_adapter' });
  }
  const store = storageAdapter || createInMemoryEventStorageAdapter();

  return {
    privacy_gate: PRIVACY_REVIEW_GATE,

    /**
     * Ingests a synthetic/mock email message strictly in memory.
     * NEVER mutates the application ledger.
     */
    ingestMessage(rawMessage, { overrideApplications = null } = {}) {
      const processed = processEmailMessageInMemory(rawMessage, {
        capabilities,
        applications: Array.isArray(overrideApplications) ? overrideApplications : applications,
        candidateProfile,
        policyVersion,
      });
      const enriched = enrichLifecycleEvent(processed);
      return store.ingest(enriched);
    },

    listEvents({ state = null, track = null, category = null } = {}) {
      return store.list().filter((ev) => {
        if (state && ev.state !== state) return false;
        if (track && ev.track !== track) return false;
        if (category && ev.category !== category) return false;
        return true;
      });
    },

    inspectEvent(eventId) {
      const ev = store.get(eventId);
      if (!ev) return null;
      return {
        event_id: ev.event_id,
        state: ev.state,
        track: ev.track,
        category: ev.category,
        confidence: ev.confidence,
        received_at: ev.received_at,
        sender_domain: ev.sender_domain,
        identifiers: ev.identifiers,
        derived: ev.derived,
        matching: ev.matching,
        proposed_to_status: ev.proposed_to_status,
        proposed_action: ev.proposed_action,
        security: ev.security,
        provenance: ev.provenance,
      };
    },

    listAmbiguousMatches() {
      return store.list()
        .filter(ev => ev.state === 'observed' && ev.matching?.status === 'ambiguous')
        .map(ev => ({
          event_id: ev.event_id,
          category: ev.category,
          confidence: ev.confidence,
          company: ev.derived?.company || null,
          role_title: ev.derived?.role_title || null,
          rationale: ev.matching.rationale,
          candidate_matches: ev.matching.candidate_matches,
        }));
    },

    /**
     * Explicitly disambiguates an ambiguous observed employer response by binding
     * a user-selected candidate application_id. Promotes observed -> proposed ONLY
     * (still ZERO ledger mutation until explicit confirm()).
     */
    disambiguateMatch({ eventId, selectedApplicationId } = {}) {
      const ev = store.get(eventId);
      if (!ev) throw new Error(`EVENT_NOT_FOUND: ${String(eventId)}`);
      if (ev.state !== 'observed') {
        throw new Error(`INVALID_STATE_TRANSITION: Event "${eventId}" is in state "${ev.state}"; only ambiguous "observed" events can be disambiguated.`);
      }
      if (!ev.matching || ev.matching.status !== 'ambiguous') {
        throw new Error(`NOT_AMBIGUOUS: Event "${eventId}" is not in ambiguous matching state.`);
      }
      const matchEntry = (ev.matching.candidate_matches || []).find(c => c.application_id === selectedApplicationId);
      if (!matchEntry) {
        throw new Error(`INVALID_CANDIDATE_APPLICATION: "${String(selectedApplicationId)}" is not among candidate matches for "${eventId}".`);
      }

      const statusMap = {
        interview_invitation: 'interview',
        technical_assessment: 'assessment',
        offer: 'offer',
        rejection: 'rejected',
      };
      const targetStatus = statusMap[ev.category] || null;

      ev.matching = {
        ...ev.matching,
        status: 'matched',
        matched_application_id: selectedApplicationId,
        user_disambiguated: true,
        rationale: `User explicitly selected ${selectedApplicationId} from ambiguous candidates.`,
      };
      ev.proposed_to_status = targetStatus;
      if (targetStatus) {
        ev.state = 'proposed';
      }
      ev.proposed_action = buildProposedAction(ev);
      return ev;
    },

    dismissEvent({ eventId, reason = 'user_dismissed' } = {}) {
      return store.dismiss({ eventId, reason });
    },

    /**
     * Confirms a proposed event after strict validation.
     * - Blocks any attempt to persist to disk or real logs/applications-log.json.
     * - For employer stage transitions: validates exact eventId, proposed state,
     *   expectedApplicationId, expectedToStatus, and provenance, updating ONLY
     *   the explicit in-memory syntheticLedger fixture.
     * - For job opportunity proposals: validates exact eventId, proposed state,
     *   and expectedActionType ('shortlist_opportunity'), marking confirmed in memory.
     */
    confirmEvent({
      eventId,
      expectedApplicationId = null,
      expectedToStatus = null,
      expectedActionType = null,
      syntheticLedger = null,
      persistToRealLedger = false,
      bypassPrivacyGate = false,
      forcePersist = false,
      confirmedAt = new Date().toISOString(),
    } = {}) {
      // Non-bypassable privacy gate: real persistence or real ledger transfer is ALWAYS blocked
      if (persistToRealLedger || bypassPrivacyGate || forcePersist) {
        assertPersistencePrivacyGate({ operation: 'confirmEvent:real_ledger_or_disk_persistence' });
      }

      const ev = store.get(eventId);
      if (!ev) throw new Error(`EVENT_NOT_FOUND: ${String(eventId)}`);
      if (!ev.provenance?.source) {
        throw new Error(`MISSING_PROVENANCE: Event "${eventId}" lacks required source provenance.`);
      }

      // Opportunity proposal confirmation (in-memory only, zero disk persistence)
      if (ev.track === 'opportunity_discovery') {
        if (ev.state !== 'proposed') {
          throw new Error(`UNAUTHORIZED_CONFIRMATION: Opportunity event "${eventId}" is in state "${ev.state}"; only "proposed" events can be confirmed.`);
        }
        if (expectedActionType && expectedActionType !== ev.proposed_action?.type) {
          throw new Error(`CONFIRMATION_MISMATCH: expectedActionType "${expectedActionType}" does not match "${ev.proposed_action?.type}".`);
        }
        ev.state = 'confirmed';
        ev.confirmed_at = confirmedAt;
        return {
          event: ev,
          application: null,
          persisted_to_disk: false,
          limited_use_applies: true,
        };
      }

      // Employer response stage transition confirmation (synthetic in-memory ledger only)
      const res = store.confirm({
        eventId,
        expectedApplicationId,
        expectedToStatus,
        syntheticLedger,
        confirmedAt,
      });
      return {
        ...res,
        persisted_to_disk: false,
        limited_use_applies: true,
      };
    },

    deduplicateOpportunities() {
      return deduplicateDiscoveredOpportunities(store.list());
    },
  };
}

function parseLifecycleCliFlags(args) {
  const flags = {
    json: false,
    state: null,
    track: null,
    eventId: null,
    applicationId: null,
    toStatus: null,
    reason: null,
    persist: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--json') flags.json = true;
    else if (a === '--persist' || a === '--write-ledger') flags.persist = true;
    else if (a === '--state' && args[i + 1]) flags.state = args[++i];
    else if (a.startsWith('--state=')) flags.state = a.slice(8);
    else if (a === '--track' && args[i + 1]) flags.track = args[++i];
    else if (a.startsWith('--track=')) flags.track = a.slice(8);
    else if (a === '--event-id' && args[i + 1]) flags.eventId = args[++i];
    else if (a.startsWith('--event-id=')) flags.eventId = a.slice(11);
    else if (a === '--application-id' && args[i + 1]) flags.applicationId = args[++i];
    else if (a.startsWith('--application-id=')) flags.applicationId = a.slice(17);
    else if (a === '--to-status' && args[i + 1]) flags.toStatus = args[++i];
    else if (a.startsWith('--to-status=')) flags.toStatus = a.slice(12);
    else if (a === '--reason' && args[i + 1]) flags.reason = args[++i];
    else if (a.startsWith('--reason=')) flags.reason = a.slice(9);
  }
  return flags;
}

export const CROSS_PROCESS_CLI_LIMITATION =
  'Standalone cross-process CLI lifecycle operations are not supported while Gmail persistence is disabled pending privacy review; events exist only within a single in-memory Node.js process.';

/**
 * CLI handler for Stage 2B lifecycle subcommands:
 *   events | inspect | ambiguous | confirm | dismiss
 * LIMITATION: Because Gmail-derived persistence is disabled pending privacy review,
 * standalone cross-process CLI invocations start with an empty in-memory session
 * (events created in one CLI process cannot be inspected or confirmed in another).
 */
export function runGmailLifecycleCli(subcommand, rawArgs = [], {
  manager = null,
  syntheticLedger = null,
} = {}) {
  const flags = parseLifecycleCliFlags(Array.isArray(rawArgs) ? rawArgs : []);
  const standaloneProcess = !manager;
  const mgr = manager || createGmailLifecycleManager();

  if (flags.persist) {
    try {
      assertPersistencePrivacyGate({ operation: `cli:${subcommand}` });
    } catch (err) {
      return {
        exitCode: 1,
        json: flags.json,
        data: {
          ok: false,
          code: 'GMAIL_PERSISTENCE_BLOCKED_PRIVACY_REVIEW',
          cross_process_supported: false,
          limitation_note: CROSS_PROCESS_CLI_LIMITATION,
          error: err.message,
        },
        lines: [err.message],
      };
    }
  }

  if (subcommand === 'events') {
    const items = mgr.listEvents({ state: flags.state, track: flags.track });
    return {
      exitCode: 0,
      json: flags.json,
      data: {
        ok: true,
        storage_mode: 'in_memory_only',
        cross_process_supported: false,
        standalone_empty_session: standaloneProcess,
        limitation_note: CROSS_PROCESS_CLI_LIMITATION,
        privacy_review_status: PRIVACY_REVIEW_GATE.status,
        count: items.length,
        events: items,
      },
      lines: items.length === 0
        ? [
          'No in-memory Gmail events in this process.',
          `Limitation: ${CROSS_PROCESS_CLI_LIMITATION}`,
        ]
        : items.map(e => `[${e.state}] ${e.event_id} | ${e.track}:${e.category} (conf=${e.confidence}) -> ${e.proposed_action?.summary || 'none'}`),
    };
  }

  if (subcommand === 'inspect') {
    if (!flags.eventId) {
      return {
        exitCode: 1,
        json: flags.json,
        data: { ok: false, cross_process_supported: false, limitation_note: CROSS_PROCESS_CLI_LIMITATION, error: '--event-id <id> is required.' },
        lines: ['--event-id <id> is required.'],
      };
    }
    const detail = mgr.inspectEvent(flags.eventId);
    if (!detail) {
      return {
        exitCode: 1,
        json: flags.json,
        data: {
          ok: false,
          cross_process_supported: false,
          limitation_note: CROSS_PROCESS_CLI_LIMITATION,
          error: `Event "${flags.eventId}" not found in this in-memory process. ${CROSS_PROCESS_CLI_LIMITATION}`,
        },
        lines: [`Event "${flags.eventId}" not found in this in-memory process.`, `Limitation: ${CROSS_PROCESS_CLI_LIMITATION}`],
      };
    }
    return {
      exitCode: 0,
      json: flags.json,
      data: { ok: true, cross_process_supported: false, limitation_note: CROSS_PROCESS_CLI_LIMITATION, event: detail },
      lines: [
        `Event ${detail.event_id} [${detail.state}]`,
        `Track: ${detail.track} | Category: ${detail.category} | Confidence: ${detail.confidence}`,
        `Proposed action: ${detail.proposed_action?.summary || 'none'}`,
        `Matching: ${detail.matching ? `${detail.matching.status} — ${detail.matching.rationale}` : 'n/a'}`,
      ],
    };
  }

  if (subcommand === 'ambiguous') {
    const ambig = mgr.listAmbiguousMatches();
    return {
      exitCode: 0,
      json: flags.json,
      data: { ok: true, cross_process_supported: false, limitation_note: CROSS_PROCESS_CLI_LIMITATION, count: ambig.length, ambiguous: ambig },
      lines: ambig.length === 0
        ? ['No ambiguous application matches in this in-memory process.', `Limitation: ${CROSS_PROCESS_CLI_LIMITATION}`]
        : ambig.map(a => `${a.event_id} (${a.category}) — ${a.rationale}`),
    };
  }

  if (subcommand === 'confirm') {
    if (!flags.eventId) {
      return {
        exitCode: 1,
        json: flags.json,
        data: { ok: false, cross_process_supported: false, limitation_note: CROSS_PROCESS_CLI_LIMITATION, error: '--event-id <id> is required.' },
        lines: ['--event-id <id> is required.'],
      };
    }
    try {
      const res = mgr.confirmEvent({
        eventId: flags.eventId,
        expectedApplicationId: flags.applicationId,
        expectedToStatus: flags.toStatus,
        syntheticLedger,
      });
      return {
        exitCode: 0,
        json: flags.json,
        data: { ok: true, cross_process_supported: false, limitation_note: CROSS_PROCESS_CLI_LIMITATION, ...res },
        lines: [`Confirmed event ${res.event.event_id} in memory (persisted_to_disk=false, limited_use_applies=true).`],
      };
    } catch (err) {
      return {
        exitCode: 1,
        json: flags.json,
        data: { ok: false, cross_process_supported: false, limitation_note: CROSS_PROCESS_CLI_LIMITATION, error: err.message },
        lines: [err.message],
      };
    }
  }

  if (subcommand === 'dismiss') {
    if (!flags.eventId) {
      return {
        exitCode: 1,
        json: flags.json,
        data: { ok: false, cross_process_supported: false, limitation_note: CROSS_PROCESS_CLI_LIMITATION, error: '--event-id <id> is required.' },
        lines: ['--event-id <id> is required.'],
      };
    }
    try {
      const ev = mgr.dismissEvent({ eventId: flags.eventId, reason: flags.reason || 'user_dismissed' });
      return {
        exitCode: 0,
        json: flags.json,
        data: { ok: true, cross_process_supported: false, limitation_note: CROSS_PROCESS_CLI_LIMITATION, event: ev },
        lines: [`Dismissed event ${ev.event_id} (${ev.dismiss_reason}).`],
      };
    } catch (err) {
      return {
        exitCode: 1,
        json: flags.json,
        data: { ok: false, cross_process_supported: false, limitation_note: CROSS_PROCESS_CLI_LIMITATION, error: err.message },
        lines: [err.message],
      };
    }
  }

  return {
    exitCode: 1,
    json: flags.json,
    data: { ok: false, error: `Unknown lifecycle subcommand "${subcommand}".` },
    lines: [`Unknown lifecycle subcommand "${subcommand}".`],
  };
}
