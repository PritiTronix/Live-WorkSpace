import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRcaCreatePayload,
  buildRcaUpdatePayload,
  canUserApproveRca,
  canUserAuthorRca,
  canUserCloseRca,
  canUserEditRca,
  canUserReturnRcaToDraft,
  canUserSubmitRca,
  validateRcaForm,
  validateReturnFeedback,
} from './rcaPermissions.js';

const openProject = {
  id: 'proj_1',
  organization_id: 'org_1',
  lead_id: 'u_proj_lead',
  visibility: 'organization',
  members: [{ user_id: 'u_vdev', role: 'developer' }],
};

const restrictedProject = {
  id: 'proj_sec',
  organization_id: 'org_1',
  lead_id: 'u_proj_lead',
  visibility: 'restricted',
  members: [{ user_id: 'u_member', role: 'developer' }],
};

test('buildRcaCreatePayload uses exact backend schema keys including timeline, five_whys, preventative_actions', () => {
  const payload = buildRcaCreatePayload(
    {
      ticket_id: 'tkt_1',
      title: '  Auth Timeout RCA  ',
      severity: 'CRITICAL',
      incident_date: '2026-12-01T10:00',
      impact_summary: '  502 errors for 10m  ',
      timeline: '  10:00 Alert | 10:10 Mitigated  ',
      root_cause: '  Pool exhausted  ',
      immediate_mitigation: '  Restarted pool  ',
      five_whys: ['  Why 1  ', '', '  Why 2  '],
      preventative_actions: ['  Add alert  ', '   '],
    },
    { submitForReview: true }
  );

  assert.equal(payload.ticket_id, 'tkt_1');
  assert.equal(payload.title, 'Auth Timeout RCA');
  assert.equal(payload.severity, 'critical');
  assert.equal(payload.timeline, '10:00 Alert | 10:10 Mitigated');
  assert.deepEqual(payload.five_whys, ['Why 1', 'Why 2']);
  assert.deepEqual(payload.preventative_actions, ['Add alert']);
  assert.equal(payload.submit_for_review, true);
  assert.equal('preventive_action' in payload, false);

  const upd = buildRcaUpdatePayload({
    title: 'Updated RCA',
    severity: 'blocker',
    timeline: '10:00 Alert | 10:12 Restored',
    root_cause: 'Root cause',
    immediate_mitigation: 'Mitigation',
    five_whys: ['Why 1'],
    preventative_actions: ['Action 1'],
  });
  assert.equal('ticket_id' in upd, false);
  assert.equal(upd.timeline, '10:00 Alert | 10:12 Restored');
  assert.deepEqual(upd.preventative_actions, ['Action 1']);
});

test('validateReturnFeedback requires meaningful reviewer feedback', () => {
  assert.equal(validateReturnFeedback('').isValid, false);
  assert.equal(validateReturnFeedback('   ').isValid, false);
  assert.equal(validateReturnFeedback('fix').isValid, false);
  assert.equal(
    validateReturnFeedback('Please add load test verification criteria.').isValid,
    true
  );
});

test('validateRcaForm enforces required fields and submission completeness', () => {
  const draftBad = validateRcaForm({
    ticket_id: '',
    title: 'ab',
    root_cause: '',
    immediate_mitigation: '',
    five_whys: [''],
    preventative_actions: [''],
  });
  assert.equal(draftBad.isValid, false);
  assert.ok(draftBad.errors.ticket_id);
  assert.ok(draftBad.errors.title);
  assert.ok(draftBad.errors.root_cause);
  assert.ok(draftBad.errors.immediate_mitigation);

  const draftOk = validateRcaForm({
    ticket_id: 'tkt_1',
    title: 'Valid RCA Title',
    root_cause: 'Connection pool saturation',
    immediate_mitigation: 'Scaled gateway pods',
    five_whys: [''],
    preventative_actions: [''],
  });
  assert.equal(draftOk.isValid, true);

  const submitMissingWhys = validateRcaForm(
    {
      ticket_id: 'tkt_1',
      title: 'Valid RCA Title',
      root_cause: 'Connection pool saturation',
      immediate_mitigation: 'Scaled gateway pods',
      five_whys: ['  '],
      preventative_actions: ['Add alert'],
    },
    { requireCompleteForSubmit: true }
  );
  assert.equal(submitMissingWhys.isValid, false);
  assert.ok(submitMissingWhys.errors.five_whys);
});

test('RCA permission helpers enforce leadership approval, viewer boundaries, and status lifecycle', () => {
  const owner = { id: 'u_owner', role: 'owner', organization_id: 'org_1' };
  const admin = { id: 'u_admin', role: 'admin', organization_id: 'org_1' };
  const mgr = { id: 'u_mgr', role: 'manager', organization_id: 'org_1' };
  const lead = { id: 'u_lead', role: 'lead', organization_id: 'org_1' };
  const member = { id: 'u_member', role: 'member', organization_id: 'org_1' };
  const otherMember = { id: 'u_other', role: 'member', organization_id: 'org_1' };
  const viewer = { id: 'u_viewer', role: 'viewer', organization_id: 'org_1' };
  const viewerDev = { id: 'u_vdev', role: 'viewer', organization_id: 'org_1' };

  assert.equal(canUserAuthorRca(viewer, openProject), false);
  assert.equal(canUserAuthorRca(viewerDev, openProject), true);
  assert.equal(canUserAuthorRca(admin, restrictedProject), false);

  const draftRca = { id: 'r1', status: 'draft', author_id: 'u_member', project: openProject };
  assert.equal(canUserEditRca(member, draftRca, openProject), true);
  assert.equal(canUserEditRca(otherMember, draftRca, openProject), false);
  assert.equal(canUserEditRca(lead, draftRca, openProject), true);
  assert.equal(canUserSubmitRca(member, draftRca, openProject), true);
  assert.equal(canUserApproveRca(owner, draftRca, openProject), false);

  const reviewRca = { id: 'r1', status: 'under_review', author_id: 'u_member', project: openProject };
  assert.equal(canUserEditRca(member, reviewRca, openProject), false);
  assert.equal(canUserReturnRcaToDraft(member, reviewRca, openProject), false);
  assert.equal(canUserReturnRcaToDraft(lead, reviewRca, openProject), true);
  assert.equal(canUserReturnRcaToDraft(mgr, reviewRca, openProject), true);
  assert.equal(canUserReturnRcaToDraft(viewer, reviewRca, openProject), false);
  assert.equal(canUserApproveRca(owner, reviewRca, openProject), true);
  assert.equal(canUserApproveRca(admin, reviewRca, openProject), true);
  assert.equal(canUserApproveRca(mgr, reviewRca, openProject), true);
  assert.equal(canUserApproveRca(lead, reviewRca, openProject), true);
  assert.equal(canUserApproveRca(member, reviewRca, openProject), false);
  assert.equal(canUserApproveRca(viewer, reviewRca, openProject), false);
  assert.equal(canUserApproveRca(viewerDev, reviewRca, openProject), false);
  assert.equal(canUserApproveRca(admin, reviewRca, restrictedProject), false);

  const approvedRca = { id: 'r1', status: 'approved', author_id: 'u_member', project: openProject };
  assert.equal(canUserEditRca(owner, approvedRca, openProject), false);
  assert.equal(canUserReturnRcaToDraft(owner, approvedRca, openProject), false);
  assert.equal(canUserCloseRca(lead, approvedRca, openProject), true);
  assert.equal(canUserCloseRca(member, approvedRca, openProject), false);
});
