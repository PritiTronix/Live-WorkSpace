import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractApiErrorMessage,
  toLocalDatetimeInputValue,
  localDatetimeInputToIso,
  filterEligibleTicketMembers,
  resolveSeveritySlaTargets,
} from './ticketModalPureHelpers.js';

test('toLocalDatetimeInputValue and localDatetimeInputToIso preserve UTC instant without shift', () => {
  const originalIso = '2026-12-07T10:30:00.000Z';
  const localVal = toLocalDatetimeInputValue(originalIso);
  assert.match(localVal, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  const roundtripIso = localDatetimeInputToIso(localVal);
  assert.equal(roundtripIso, originalIso);
  assert.equal(localDatetimeInputToIso(''), null);
  assert.equal(toLocalDatetimeInputValue(null), '');
});

test('filterEligibleTicketMembers excludes inactive, suspended, and read-only viewers', () => {
  const members = [
    { id: 'u1', full_name: 'Active Dev', role: 'developer', is_active: true },
    { id: 'u1', full_name: 'Active Dev Duplicate', role: 'developer', is_active: true },
    { id: 'u2', full_name: 'Suspended', role: 'developer', status: 'suspended' },
    { id: 'u3', full_name: 'Inactive', role: 'developer', is_active: false },
    { id: 'u4', full_name: 'Org Viewer', role: 'viewer', is_active: true },
    { id: 'u5', full_name: 'Project Viewer', role: 'manager', project_role: 'viewer', is_active: true },
    { id: 'u6', full_name: 'Viewer Contributor', role: 'viewer', project_role: 'developer', is_active: true },
    { id: 'u7', full_name: 'Lead Viewer Role', role: 'viewer', project_role: 'viewer', is_active: true },
  ];

  const eligible = filterEligibleTicketMembers(members, { projectLeadId: 'u7', excludeViewers: true });
  const ids = eligible.map((m) => m.id);
  assert.deepEqual(ids, ['u1', 'u6', 'u7']);
});

test('resolveSeveritySlaTargets uses frozen ticket snapshot and workspace config without fabricating targets', () => {
  const ticketWithSnapshot = {
    severity: 'critical',
    sla_policy_snapshot: JSON.stringify({
      configured: true,
      policy_source: 'project_override',
      targets: {
        blocker: { response_value: 10, response_unit: 'minutes', resolution_value: 90, resolution_unit: 'minutes' },
        critical: { response_value: 20, response_unit: 'minutes', resolution_value: 3, resolution_unit: 'hours' },
      },
    }),
  };

  const blockerTargets = resolveSeveritySlaTargets('blocker', { ticket: ticketWithSnapshot });
  assert.equal(blockerTargets.configured, true);
  assert.equal(blockerTargets.responseMinutes, 10);
  assert.equal(blockerTargets.resolutionMinutes, 90);
  assert.equal(blockerTargets.source, 'project_override');

  const unconfigured = resolveSeveritySlaTargets('blocker', {
    ticket: { severity: 'blocker' },
    slaConfig: { configured: false },
    slaPolicies: [{ id: 'sla_p0', response_time_minutes: 15, resolution_time_minutes: 120 }],
  });
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.responseMinutes, null);
  assert.equal(unconfigured.resolutionMinutes, null);
});

test('extractApiErrorMessage extracts FastAPI detail and error payloads safely', () => {
  assert.equal(
    extractApiErrorMessage({ response: { data: { detail: { message: 'Custom error' } } } }),
    'Custom error'
  );
  assert.equal(
    extractApiErrorMessage({ response: { data: { error: { message: 'Wrapped error' } } } }),
    'Wrapped error'
  );
  assert.equal(
    extractApiErrorMessage({ response: { data: { detail: 'Plain detail' } } }),
    'Plain detail'
  );
  assert.equal(extractApiErrorMessage({}, 'Fallback'), 'Fallback');
});
