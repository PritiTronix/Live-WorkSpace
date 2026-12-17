import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MANDATORY_ACK_CONNECTED_REVALIDATE_MS,
  MANDATORY_ACK_POLL_INTERVAL_MS,
  DECLINE_REASON_MIN_LENGTH,
  DECLINE_REASON_MAX_LENGTH,
  getAssignmentIdentity,
  getPendingQueueSignature,
  sortPendingAckQueue,
  mergeAndDedupePendingAcks,
  reconcilePendingAcksFromServer,
  resolveAckSubmissionFailure,
  isMandatoryAckEventRelevant,
  resolveMandatoryModalKeyAction,
  validateDeclineReason,
} from './mandatoryAckQueue.js';

test('sortPendingAckQueue orders pending items deterministically (FIFO by assigned_at, then created_at, then id)', () => {
  const items = [
    { ticket_id: 't_b', assigned_at: '2026-12-07T10:05:00Z', created_at: '2026-12-07T09:00:00Z' },
    { ticket_id: 't_c', assigned_at: '2026-12-07T10:01:00Z', created_at: '2026-12-07T09:30:00Z' },
    { ticket_id: 't_a', assigned_at: '2026-12-07T10:05:00Z', created_at: '2026-12-07T09:00:00Z' },
  ];

  const sorted = sortPendingAckQueue(items);
  assert.deepEqual(
    sorted.map((i) => i.ticket_id),
    ['t_c', 't_a', 't_b']
  );
});

test('mergeAndDedupePendingAcks deduplicates by assignment identity and keeps latest version', () => {
  const dup1 = {
    ticket_id: 't_1',
    assignee_id: 'u_2',
    assigned_at: '2026-12-07T10:00:00Z',
    assignment_key: 't_1:u_2:2026-12-07T10:00:00Z',
    version: 1,
    title: 'Stale title',
  };
  const dup2 = {
    ticket_id: 't_1',
    assignee_id: 'u_2',
    assigned_at: '2026-12-07T10:00:00Z',
    assignment_key: 't_1:u_2:2026-12-07T10:00:00Z',
    version: 2,
    title: 'Updated title',
  };
  const distinctReassignment = {
    ticket_id: 't_1',
    assignee_id: 'u_2',
    assigned_at: '2026-12-07T11:00:00Z',
    assignment_key: 't_1:u_2:2026-12-07T11:00:00Z',
    version: 4,
    title: 'Reassigned again',
  };

  const merged = mergeAndDedupePendingAcks([dup1, distinctReassignment, dup2]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].title, 'Updated title');
  assert.equal(merged[1].title, 'Reassigned again');
  assert.equal(getAssignmentIdentity(dup1), 't_1:u_2:2026-12-07T10:00:00Z');
});

test('reconcilePendingAcksFromServer enforces org isolation and removes non-pending or closed items', () => {
  const serverItems = [
    { ticket_id: 't_valid', organization_id: 'org_1', ack_status: 'pending', status: 'open', assigned_at: '2026-12-07T10:00:00Z' },
    { ticket_id: 't_other_org', organization_id: 'org_2', ack_status: 'pending', status: 'open', assigned_at: '2026-12-07T10:01:00Z' },
    { ticket_id: 't_closed', organization_id: 'org_1', ack_status: 'pending', status: 'closed', assigned_at: '2026-12-07T10:02:00Z' },
    { ticket_id: 't_accepted', organization_id: 'org_1', ack_status: 'accepted', status: 'in_progress', assigned_at: '2026-12-07T10:03:00Z' },
  ];

  const reconciled = reconcilePendingAcksFromServer({ serverItems, currentOrgId: 'org_1' });
  assert.deepEqual(reconciled.map((i) => i.ticket_id), ['t_valid']);
});

test('resolveAckSubmissionFailure closes/advances only when server confirms invalidation, and keeps modal open with error otherwise', () => {
  // Case 1: Already acknowledged in another tab / reassigned / deleted -> server no longer returns ticket
  const invalidated = resolveAckSubmissionFailure({
    error: { response: { status: 409, data: { detail: { message: 'Already accepted' } } } },
    serverItems: [
      { ticket_id: 't_next', organization_id: 'org_1', ack_status: 'pending', status: 'open' },
    ],
    submittedTicketId: 't_1',
    currentOrgId: 'org_1',
  });
  assert.equal(invalidated.resolvedAsInvalidated, true);
  assert.equal(invalidated.errorMessage, null);
  assert.deepEqual(invalidated.queue.map((i) => i.ticket_id), ['t_next']);

  // Case 2: Version conflict due to concurrent metadata edit -> ticket still pending on server
  const retryable = resolveAckSubmissionFailure({
    error: { response: { status: 409, data: { detail: { message: 'Ticket has been modified by another concurrent action.' } } } },
    serverItems: [
      { ticket_id: 't_1', organization_id: 'org_1', ack_status: 'pending', status: 'open', version: 3 },
    ],
    submittedTicketId: 't_1',
    currentOrgId: 'org_1',
  });
  assert.equal(retryable.resolvedAsInvalidated, false);
  assert.equal(retryable.errorMessage, 'Ticket has been modified by another concurrent action.');
  assert.equal(retryable.queue[0].version, 3);
});

test('isMandatoryAckEventRelevant scopes events by user, organization, and actionable event types', () => {
  assert.equal(
    isMandatoryAckEventRelevant({
      eventPayload: { event: 'mandatory_ack_sync', data: { organization_id: 'org_1' } },
      currentUserId: 'u_2',
      currentOrgId: 'org_1',
    }),
    true
  );

  // Cross-org WS event must be ignored
  assert.equal(
    isMandatoryAckEventRelevant({
      eventPayload: { event: 'mandatory_ack_sync', data: { organization_id: 'org_2' } },
      currentUserId: 'u_2',
      currentOrgId: 'org_1',
    }),
    false
  );

  // Informational comment notification must not trigger blocking modal sync
  assert.equal(
    isMandatoryAckEventRelevant({
      eventPayload: { event: 'new_notification', notification: { type: 'comment' } },
      currentUserId: 'u_2',
      currentOrgId: 'org_1',
    }),
    false
  );

  // Cross-tab BroadcastChannel sync for same user/org triggers revalidation
  assert.equal(
    isMandatoryAckEventRelevant({
      eventPayload: { type: 'revalidate_pending_acks', userId: 'u_2', organizationId: 'org_1' },
      currentUserId: 'u_2',
      currentOrgId: 'org_1',
    }),
    true
  );
});

test('resolveMandatoryModalKeyAction prevents Escape dismissal, blocks workspace shortcuts, and traps Tab focus', () => {
  const esc = resolveMandatoryModalKeyAction({ key: 'Escape' });
  assert.equal(esc.preventDefault, true);
  assert.equal(esc.stopPropagation, true);
  assert.equal(esc.action, 'block_escape');

  const searchShortcut = resolveMandatoryModalKeyAction({ key: 'k', ctrlKey: true });
  assert.equal(searchShortcut.preventDefault, true);
  assert.equal(searchShortcut.action, 'block_shortcut');

  const helpShortcut = resolveMandatoryModalKeyAction({ key: '?' });
  assert.equal(helpShortcut.preventDefault, true);
  assert.equal(helpShortcut.action, 'block_shortcut');

  // Forward Tab wraps from last element (index 1 of 2) back to 0
  const tabWrap = resolveMandatoryModalKeyAction({ key: 'Tab', shiftKey: false, activeIndex: 1, totalFocusable: 2 });
  assert.equal(tabWrap.preventDefault, true);
  assert.equal(tabWrap.action, 'focus_index');
  assert.equal(tabWrap.targetIndex, 0);

  // Shift+Tab wraps from first element (index 0 of 2) back to 1
  const shiftTabWrap = resolveMandatoryModalKeyAction({ key: 'Tab', shiftKey: true, activeIndex: 0, totalFocusable: 2 });
  assert.equal(shiftTabWrap.preventDefault, true);
  assert.equal(shiftTabWrap.action, 'focus_index');
  assert.equal(shiftTabWrap.targetIndex, 1);
});

test('getPendingQueueSignature avoids unnecessary rerenders on unchanged polls and detects changes', () => {
  assert.ok(MANDATORY_ACK_POLL_INTERVAL_MS >= 10000);
  assert.ok(MANDATORY_ACK_CONNECTED_REVALIDATE_MS >= 30000);

  const itemA = {
    ticket_id: 't_1',
    assignment_key: 't_1:u_2:2026-12-07T10:00:00Z',
    version: 1,
    status: 'open',
    ack_status: 'pending',
    title: 'Ingress outage',
    severity: 'critical',
    deadline: '2026-12-07T14:00:00Z',
    is_overdue: false,
  };
  const sig1 = getPendingQueueSignature([itemA]);
  const sig2 = getPendingQueueSignature([{ ...itemA }]);
  const sig3 = getPendingQueueSignature([{ ...itemA, version: 2 }]);
  assert.equal(sig1, sig2);
  assert.notEqual(sig1, sig3);
});

test('validateDeclineReason enforces 3..300 trimmed character boundaries', () => {
  assert.equal(DECLINE_REASON_MIN_LENGTH, 3);
  assert.equal(DECLINE_REASON_MAX_LENGTH, 300);

  assert.equal(validateDeclineReason('').valid, false);
  assert.equal(validateDeclineReason('   \t\n ').valid, false);
  assert.equal(validateDeclineReason('  ab  ').valid, false);
  assert.equal(validateDeclineReason('abc').valid, true);
  assert.equal(validateDeclineReason('  Out of timezone coverage  ').trimmed, 'Out of timezone coverage');

  const maxExact = 'x'.repeat(300);
  assert.equal(validateDeclineReason(`  ${maxExact}  `).valid, true);
  assert.equal(validateDeclineReason(`  ${maxExact}  `).length, 300);
  assert.equal(validateDeclineReason('x'.repeat(301)).valid, false);
});

test('resolveAckSubmissionFailure distinguishes reassigned assignment_key from stale active assignment', () => {
  const res = resolveAckSubmissionFailure({
    error: { response: { data: { error: { message: 'Stale assignment' } } } },
    serverItems: [
      {
        ticket_id: 't_1',
        assignment_key: 't_1:u_2:cycle2',
        status: 'open',
        ack_status: 'pending',
        organization_id: 'org_1',
      },
    ],
    submittedTicketId: 't_1',
    submittedAssignmentKey: 't_1:u_2:cycle1',
    currentOrgId: 'org_1',
  });
  assert.equal(res.resolvedAsInvalidated, true);
  assert.equal(res.queue.length, 1);
  assert.equal(res.queue[0].assignment_key, 't_1:u_2:cycle2');
});
