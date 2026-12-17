/**
 * Pure queue, deduplication, reconciliation, and synchronization helpers
 * for Global Mandatory Ticket Assignment Action Alerts.
 */

export const MANDATORY_ACK_CHANNEL_NAME = 'live-workspace-mandatory-ack';
export const MANDATORY_ACK_POLL_INTERVAL_MS = 15000;
export const MANDATORY_ACK_CONNECTED_REVALIDATE_MS = 60000;

/**
 * Compute a lightweight structural signature for a pending queue so unchanged
 * periodic revalidations do not trigger unnecessary React state updates/rerenders.
 */
export function getPendingQueueSignature(items = []) {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items
    .map((item) =>
      [
        getAssignmentIdentity(item),
        item?.version ?? 0,
        item?.status ?? '',
        item?.ack_status ?? '',
        item?.title ?? '',
        item?.severity ?? '',
        item?.deadline ?? '',
        item?.is_overdue ? '1' : '0',
      ].join('|')
    )
    .join(';;');
}

/**
 * Derive a stable assignment identity key so the same assignment event is deduplicated
 * while a distinct subsequent reassignment of the same ticket creates a new identity.
 */
export function getAssignmentIdentity(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.assignment_key && typeof item.assignment_key === 'string') {
    return item.assignment_key;
  }
  const ticketId = item.ticket_id || item.id || '';
  const assigneeId = item.assignee_id || '';
  const tsPart = item.assigned_at || item.updated_at || item.created_at || `v${item.version ?? 0}`;
  return `${ticketId}:${assigneeId}:${tsPart}`;
}

function parseEpochMs(isoValue) {
  if (!isoValue) return Number.MAX_SAFE_INTEGER;
  const parsed = Date.parse(isoValue);
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

/**
 * Sort pending assignments deterministically (FIFO: oldest assignment first,
 * breaking ties by created_at and ticket ID).
 */
export function sortPendingAckQueue(items = []) {
  if (!Array.isArray(items)) return [];
  return [...items].sort((a, b) => {
    const aAssigned = parseEpochMs(a?.assigned_at || a?.created_at);
    const bAssigned = parseEpochMs(b?.assigned_at || b?.created_at);
    if (aAssigned !== bAssigned) return aAssigned - bAssigned;

    const aCreated = parseEpochMs(a?.created_at);
    const bCreated = parseEpochMs(b?.created_at);
    if (aCreated !== bCreated) return aCreated - bCreated;

    const aId = String(a?.ticket_id || a?.id || '');
    const bId = String(b?.ticket_id || b?.id || '');
    return aId.localeCompare(bId);
  });
}

/**
 * Deduplicate pending items by assignment identity and sort deterministically.
 */
export function mergeAndDedupePendingAcks(items = []) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const byIdentity = new Map();

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const ticketId = raw.ticket_id || raw.id;
    if (!ticketId) continue;

    const key = getAssignmentIdentity(raw);
    const existing = byIdentity.get(key);
    if (!existing) {
      byIdentity.set(key, raw);
      continue;
    }

    const existingVersion = Number(existing.version ?? 0);
    const nextVersion = Number(raw.version ?? 0);
    if (nextVersion >= existingVersion) {
      byIdentity.set(key, raw);
    }
  }

  return sortPendingAckQueue(Array.from(byIdentity.values()));
}

/**
 * Reconcile authoritative backend items strictly against the active organization.
 */
export function reconcilePendingAcksFromServer({ serverItems = [], currentOrgId = null } = {}) {
  if (!Array.isArray(serverItems)) return [];
  const scoped = serverItems.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if ((item.ack_status || 'pending').toLowerCase() !== 'pending') return false;
    const st = (item.status || '').toLowerCase();
    if (st === 'resolved' || st === 'closed') return false;
    if (currentOrgId && item.organization_id && item.organization_id !== currentOrgId) {
      return false;
    }
    return true;
  });
  return mergeAndDedupePendingAcks(scoped);
}

/**
 * Extract a human-readable error message from an Axios/API error without inventing details.
 */
export function extractAckErrorMessage(error, fallback = 'Failed to acknowledge ticket assignment.') {
  if (!error) return fallback;
  const data = error?.response?.data;
  if (typeof data?.error?.message === 'string' && data.error.message.trim()) {
    return data.error.message.trim();
  }
  if (typeof data?.detail?.message === 'string' && data.detail.message.trim()) {
    return data.detail.message.trim();
  }
  if (typeof data?.detail === 'string' && data.detail.trim()) {
    return data.detail.trim();
  }
  if (typeof data?.message === 'string' && data.message.trim()) {
    return data.message.trim();
  }
  if (typeof error?.message === 'string' && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

/**
 * After a failed accept submission, determine from authoritative server revalidation
 * whether the assignment was already resolved/invalidated (safe to close/advance)
 * or remains pending for the current user (keep modal open with error).
 */
export function resolveAckSubmissionFailure({
  error,
  serverItems,
  submittedTicketId,
  submittedAssignmentKey = null,
  currentOrgId = null,
}) {
  const nextQueue = reconcilePendingAcksFromServer({
    serverItems: Array.isArray(serverItems) ? serverItems : [],
    currentOrgId,
  });

  const stillPending = nextQueue.some((item) => {
    if (submittedAssignmentKey && item.assignment_key) {
      return item.assignment_key === submittedAssignmentKey;
    }
    return (item.ticket_id || item.id) === submittedTicketId;
  });

  if (!stillPending && Array.isArray(serverItems)) {
    return {
      queue: nextQueue,
      resolvedAsInvalidated: true,
      errorMessage: null,
    };
  }

  return {
    queue: nextQueue,
    resolvedAsInvalidated: false,
    errorMessage: extractAckErrorMessage(error),
  };
}

/**
 * Determine whether an incoming WebSocket or BroadcastChannel event should trigger
 * backend revalidation of pending mandatory acknowledgments.
 */
export function isMandatoryAckEventRelevant({
  eventPayload,
  currentUserId = null,
  currentOrgId = null,
} = {}) {
  if (!eventPayload || typeof eventPayload !== 'object') return false;

  const evName = String(eventPayload.event || eventPayload.type || '').toLowerCase();
  const data = eventPayload.data && typeof eventPayload.data === 'object' ? eventPayload.data : {};

  const eventOrgId =
    data.organization_id ||
    eventPayload.organization_id ||
    eventPayload.organizationId ||
    data.ticket?.project?.organization_id ||
    null;
  if (currentOrgId && eventOrgId && eventOrgId !== currentOrgId) {
    return false;
  }

  const targetUserId =
    data.user_id ||
    eventPayload.user_id ||
    eventPayload.userId ||
    eventPayload.recipient_id ||
    null;
  if (currentUserId && targetUserId && targetUserId !== currentUserId) {
    return false;
  }

  if (
    evName === 'mandatory_ack_sync' ||
    evName === 'revalidate_pending_acks' ||
    evName === 'ticket_created' ||
    evName === 'ticket_updated' ||
    evName === 'ticket_deleted' ||
    evName === 'ticket_handoff' ||
    evName === 'ticket_status_changed' ||
    evName === 'ticket_severity_changed' ||
    evName === 'project_updated'
  ) {
    return true;
  }

  if (evName === 'new_notification' && eventPayload.notification) {
    const nType = String(eventPayload.notification.type || '').toLowerCase();
    return (
      nType === 'ticket_assigned' ||
      nType === 'ticket_accepted' ||
      nType === 'ticket_declined'
    );
  }

  return false;
}

export const DECLINE_REASON_MIN_LENGTH = 3;
export const DECLINE_REASON_MAX_LENGTH = 300;

/**
 * Validate trimmed decline reason length (3..300 characters) shared across
 * MandatoryTicketAckModal and TicketDetailsPage inline decline forms.
 */
export function validateDeclineReason(reason) {
  const trimmed = String(reason ?? '').trim();
  const length = trimmed.length;
  if (length === 0) {
    return {
      valid: false,
      trimmed,
      length,
      error: 'Please provide a reason for declining this assignment.',
    };
  }
  if (length < DECLINE_REASON_MIN_LENGTH) {
    return {
      valid: false,
      trimmed,
      length,
      error: `Decline reason must be at least ${DECLINE_REASON_MIN_LENGTH} characters.`,
    };
  }
  if (length > DECLINE_REASON_MAX_LENGTH) {
    return {
      valid: false,
      trimmed,
      length,
      error: `Decline reason cannot exceed ${DECLINE_REASON_MAX_LENGTH} characters.`,
    };
  }
  return { valid: true, trimmed, length, error: null };
}

/**
 * Format elapsed awaiting seconds cleanly (e.g. "45s", "12m 30s", "2h 15m").
 */
export function formatAwaitingDuration(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

/**
 * Determine how a keydown event should be handled while the mandatory blocking modal
 * owns focus. Prevents Escape dismissal, blocks global workspace shortcuts, and
 * computes cyclic Tab/Shift+Tab focus-trap target indices.
 */
export function resolveMandatoryModalKeyAction({
  key,
  ctrlKey = false,
  metaKey = false,
  shiftKey = false,
  activeIndex = -1,
  totalFocusable = 0,
}) {
  if (key === 'Escape') {
    return { preventDefault: true, stopPropagation: true, action: 'block_escape' };
  }

  if (((ctrlKey || metaKey) && String(key || '').toLowerCase() === 'k') || key === '?') {
    return { preventDefault: true, stopPropagation: true, action: 'block_shortcut' };
  }

  if (key === 'Tab') {
    if (totalFocusable <= 0) {
      return { preventDefault: true, stopPropagation: false, action: 'trap_empty', targetIndex: -1 };
    }
    if (shiftKey) {
      if (activeIndex <= 0) {
        return {
          preventDefault: true,
          stopPropagation: false,
          action: 'focus_index',
          targetIndex: totalFocusable - 1,
        };
      }
      return { preventDefault: false, stopPropagation: false, action: 'allow_tab' };
    }
    if (activeIndex < 0 || activeIndex >= totalFocusable - 1) {
      return {
        preventDefault: true,
        stopPropagation: false,
        action: 'focus_index',
        targetIndex: 0,
      };
    }
    return { preventDefault: false, stopPropagation: false, action: 'allow_tab' };
  }

  return { preventDefault: false, stopPropagation: false, action: 'none' };
}
