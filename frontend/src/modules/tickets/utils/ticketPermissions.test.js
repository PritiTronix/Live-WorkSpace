import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canUserDeleteTicket,
  canUserVerifyOrCloseTicket,
  canUserGovernTicket,
  canUserEditTicket,
  canUserChangeTicketSeverity,
  canUserPostInternalComment,
  getValidStatusTransitions,
  getVerifyCloseActionState,
  getTicketGovernanceActionState,
  getReviewerRoleLabel,
} from './ticketPermissions.js';

const baseProject = {
  id: 'proj_1',
  organization_id: 'org_1',
  lead_id: 'usr_proj_lead',
  visibility: 'organization',
};

test('canUserVerifyOrCloseTicket allows Owner, Manager, Project Manager, and Team Lead', () => {
  const ticket = { id: 't_1', project: baseProject, status: 'passed' };

  assert.equal(canUserVerifyOrCloseTicket({ id: 'u_own', role: 'owner' }, ticket), true);
  assert.equal(canUserVerifyOrCloseTicket({ id: 'u_mgr', role: 'manager' }, ticket), true);
  assert.equal(canUserVerifyOrCloseTicket({ id: 'u_pm', role: 'project_manager' }, ticket), true);
  assert.equal(canUserVerifyOrCloseTicket({ id: 'u_lead', role: 'lead' }, ticket), true);
  assert.equal(canUserVerifyOrCloseTicket({ id: 'usr_proj_lead', role: 'member' }, ticket), true);

  assert.equal(canUserVerifyOrCloseTicket({ id: 'u_mem', role: 'member' }, ticket), false);
  assert.equal(canUserVerifyOrCloseTicket({ id: 'u_adm', role: 'admin' }, ticket), false);
  assert.equal(canUserVerifyOrCloseTicket({ id: 'u_emp', role: 'employee' }, ticket), false);
  assert.equal(canUserVerifyOrCloseTicket({ id: 'u_vw', role: 'viewer' }, ticket), false);
});

test('canUserVerifyOrCloseTicket respects authoritative server flag and restricted projects', () => {
  const restrictedTicket = {
    id: 't_2',
    project: { ...baseProject, visibility: 'restricted' },
    status: 'passed',
  };

  assert.equal(canUserVerifyOrCloseTicket({ id: 'u_mgr', role: 'manager' }, restrictedTicket), false);
  assert.equal(
    canUserVerifyOrCloseTicket(
      { id: 'u_mgr', role: 'manager' },
      { ...restrictedTicket, can_verify_close: true }
    ),
    true
  );
  assert.equal(
    canUserVerifyOrCloseTicket(
      { id: 'u_own', role: 'owner' },
      { ...restrictedTicket, can_verify_close: true }
    ),
    true
  );
});

test('getVerifyCloseActionState aligns UI eligibility with backend workflow state', () => {
  const manager = { id: 'u_mgr', role: 'manager' };

  // Passed to manager -> Verify & close eligible
  const passedToMgr = getVerifyCloseActionState(
    manager,
    { id: 't_1', status: 'passed', assignee_id: 'u_mgr', project: baseProject },
    { isHandoffRecipient: true }
  );
  assert.equal(passedToMgr.canVerifyOrClose, true);
  assert.equal(passedToMgr.isVerifyCloseEligible, true);
  assert.equal(passedToMgr.closeEnabled, true);

  // In progress assigned to someone else -> NOT eligible
  const inpOther = getVerifyCloseActionState(
    manager,
    { id: 't_2', status: 'in_progress', assignee_id: 'u_other', project: baseProject }
  );
  assert.equal(inpOther.canVerifyOrClose, true);
  assert.equal(inpOther.isVerifyCloseEligible, false);
  assert.equal(inpOther.closeEnabled, false);

  // Open ticket -> disabled
  const openState = getVerifyCloseActionState(
    manager,
    { id: 't_3', status: 'open', assignee_id: 'u_mgr', project: baseProject }
  );
  assert.equal(openState.isVerifyCloseEligible, false);
  assert.equal(openState.closeEnabled, false);

  // Legacy resolved -> close enabled
  const resolvedState = getVerifyCloseActionState(
    manager,
    { id: 't_4', status: 'resolved', assignee_id: 'u_other', project: baseProject }
  );
  assert.equal(resolvedState.isVerifyCloseEligible, false);
  assert.equal(resolvedState.closeEnabled, true);

  // Unauthorized member -> hidden
  const memberState = getVerifyCloseActionState(
    { id: 'u_mem', role: 'member' },
    { id: 't_5', status: 'passed', assignee_id: 'u_mem', project: baseProject },
    { isHandoffRecipient: true }
  );
  assert.equal(memberState.canVerifyOrClose, false);
  assert.equal(memberState.isVerifyCloseEligible, false);
  assert.equal(memberState.closeEnabled, false);
});

test('getReviewerRoleLabel formats Owner, Manager, and Team Lead accurately', () => {
  const ticket = { id: 't_1', project: baseProject };
  assert.equal(getReviewerRoleLabel({ id: 'u1', role: 'owner' }, ticket), 'Organization Owner');
  assert.equal(getReviewerRoleLabel({ id: 'u2', role: 'manager' }, ticket), 'Manager');
  assert.equal(getReviewerRoleLabel({ id: 'u3', role: 'project_manager' }, ticket), 'Manager');
  assert.equal(getReviewerRoleLabel({ id: 'u4', role: 'lead' }, ticket), 'Team Lead');
  assert.equal(getReviewerRoleLabel({ id: 'usr_proj_lead', role: 'member' }, ticket), 'Team Lead');
});

test('canUserGovernTicket allows Owner and creator Manager/Team Lead only', () => {
  const createdByMgr = { id: 't_mgr', reporter_id: 'u_mgr', project: baseProject, status: 'closed' };
  const createdByLead = { id: 't_lead', reporter_id: 'u_lead', project: baseProject, status: 'closed' };
  const createdByProjLead = { id: 't_pl', reporter_id: 'usr_proj_lead', project: baseProject, status: 'closed' };
  const createdByMember = { id: 't_mem', reporter_id: 'u_mem', project: baseProject, status: 'closed' };

  // Owner always allowed
  assert.equal(canUserGovernTicket({ id: 'u_own', role: 'owner' }, createdByMember), true);
  assert.equal(canUserGovernTicket({ id: 'u_own', role: 'owner' }, createdByMgr), true);

  // Manager / PM / Team Lead allowed when they created the ticket
  assert.equal(canUserGovernTicket({ id: 'u_mgr', role: 'manager' }, createdByMgr), true);
  assert.equal(
    canUserGovernTicket({ id: 'u_pm', role: 'project_manager' }, { ...createdByMgr, reporter_id: 'u_pm' }),
    true
  );
  assert.equal(canUserGovernTicket({ id: 'u_lead', role: 'lead' }, createdByLead), true);
  assert.equal(canUserGovernTicket({ id: 'usr_proj_lead', role: 'member' }, createdByProjLead), true);

  // Non-creator Manager / Team Lead denied governance (though Verify & Close still allowed)
  assert.equal(canUserGovernTicket({ id: 'u_mgr', role: 'manager' }, createdByMember), false);
  assert.equal(canUserGovernTicket({ id: 'u_lead', role: 'lead' }, createdByMgr), false);
  assert.equal(canUserVerifyOrCloseTicket({ id: 'u_mgr', role: 'manager' }, createdByMember), true);

  // Ordinary roles denied even if they created the ticket
  assert.equal(canUserGovernTicket({ id: 'u_mem', role: 'member' }, createdByMember), false);
  assert.equal(canUserGovernTicket({ id: 'u_emp', role: 'employee' }, { ...createdByMember, reporter_id: 'u_emp' }), false);
  assert.equal(canUserGovernTicket({ id: 'u_dev', role: 'developer' }, { ...createdByMember, reporter_id: 'u_dev' }), false);
  assert.equal(canUserGovernTicket({ id: 'u_vw', role: 'viewer' }, { ...createdByMember, reporter_id: 'u_vw' }), false);
  assert.equal(canUserGovernTicket({ id: 'u_adm', role: 'admin' }, { ...createdByMember, reporter_id: 'u_adm' }), false);

  // Restricted project requires membership / server flag
  const restricted = {
    id: 't_rest',
    reporter_id: 'u_mgr',
    project: { ...baseProject, visibility: 'restricted' },
    status: 'closed',
  };
  assert.equal(canUserGovernTicket({ id: 'u_mgr', role: 'manager' }, restricted), false);
  assert.equal(
    canUserGovernTicket({ id: 'u_mgr', role: 'manager' }, { ...restricted, can_manage_ticket: true }),
    true
  );
});

test('getTicketGovernanceActionState enables Reopen and Reassign according to status and role', () => {
  const mgr = { id: 'u_mgr', role: 'manager' };

  const closedOwn = getTicketGovernanceActionState(mgr, {
    id: 't1',
    reporter_id: 'u_mgr',
    status: 'closed',
    project: baseProject,
  });
  assert.equal(closedOwn.canGovern, true);
  assert.equal(closedOwn.reopenEnabled, true);
  assert.equal(closedOwn.reassignEnabled, false);

  const openOwn = getTicketGovernanceActionState(mgr, {
    id: 't2',
    reporter_id: 'u_mgr',
    status: 'open',
    project: baseProject,
  });
  assert.equal(openOwn.canGovern, true);
  assert.equal(openOwn.reopenEnabled, false);
  assert.equal(openOwn.reassignEnabled, true);

  const closedOther = getTicketGovernanceActionState(mgr, {
    id: 't3',
    reporter_id: 'u_other',
    status: 'closed',
    project: baseProject,
  });
  assert.equal(closedOther.canGovern, false);
  assert.equal(closedOther.reopenEnabled, false);
  assert.equal(closedOther.reassignEnabled, false);
});

test('getUserRoleInTicketOrg & permission helpers revoke role when membership is downgraded or suspended', () => {
  const createdByMgr = { id: 't_rev', reporter_id: 'u_mgr', project: baseProject, status: 'closed' };

  const downgradedManager = {
    id: 'u_mgr',
    role: 'manager',
    organization_id: 'org_1',
    memberships: [{ organization_id: 'org_1', role: 'member', status: 'active' }],
  };
  assert.equal(canUserGovernTicket(downgradedManager, createdByMgr), false);
  assert.equal(canUserVerifyOrCloseTicket(downgradedManager, createdByMgr), false);

  const suspendedManager = {
    id: 'u_mgr',
    role: 'manager',
    organization_id: 'org_1',
    memberships: [{ organization_id: 'org_1', role: 'manager', status: 'suspended' }],
  };
  assert.equal(canUserGovernTicket(suspendedManager, createdByMgr), false);
  assert.equal(canUserVerifyOrCloseTicket(suspendedManager, createdByMgr), false);
});

test('canUserDeleteTicket and project-level viewer enforce final Batch 1 policies', () => {
  const openTicket = { id: 't_open', reporter_id: 'u_mem', assignee_id: 'u_mgr', project: baseProject };
  const restrictedTicket = {
    id: 't_sec',
    reporter_id: 'u_lead',
    project: { ...baseProject, visibility: 'restricted', members: [{ user_id: 'u_lead', role: 'lead' }] },
  };
  const projectViewerAdmin = {
    id: 't_pva',
    project: { ...baseProject, members: [{ user_id: 'u_adm', role: 'viewer' }] },
  };

  assert.equal(canUserDeleteTicket({ id: 'u_own', role: 'owner' }, restrictedTicket), true);
  assert.equal(canUserDeleteTicket({ id: 'u_adm', role: 'admin' }, openTicket), true);
  assert.equal(canUserDeleteTicket({ id: 'u_adm', role: 'admin' }, restrictedTicket), false);
  assert.equal(canUserDeleteTicket({ id: 'u_adm', role: 'admin' }, projectViewerAdmin), false);
  assert.equal(canUserDeleteTicket({ id: 'u_mgr', role: 'manager' }, openTicket), false);
  assert.equal(canUserDeleteTicket({ id: 'usr_proj_lead', role: 'lead' }, openTicket), false);
  assert.equal(canUserDeleteTicket({ id: 'u_mem', role: 'member' }, openTicket), false);
  assert.equal(canUserDeleteTicket({ id: 'u_vw', role: 'viewer' }, openTicket), false);

  // Project-level viewer remains read-only for verify/close even with org manager role
  assert.equal(
    canUserVerifyOrCloseTicket(
      { id: 'u_mgr', role: 'manager' },
      { id: 't_pv', status: 'passed', project: { ...baseProject, members: [{ user_id: 'u_mgr', role: 'viewer' }] } }
    ),
    false
  );
});

test('canUserEditTicket and canUserChangeTicketSeverity enforce Viewer, restricted project, and closed rules', () => {
  const openTicket = { id: 't_e1', status: 'open', project: baseProject };
  const closedTicket = { id: 't_e2', status: 'closed', project: baseProject };
  const restrictedTicket = {
    id: 't_e3',
    status: 'wip',
    project: { ...baseProject, visibility: 'restricted', members: [{ user_id: 'u_mem', role: 'member' }] },
  };

  assert.equal(canUserEditTicket({ id: 'u_mem', role: 'member' }, openTicket), true);
  assert.equal(canUserEditTicket({ id: 'u_vw', role: 'viewer' }, openTicket), false);
  assert.equal(canUserEditTicket({ id: 'u_mgr', role: 'manager' }, restrictedTicket), false);
  assert.equal(canUserEditTicket({ id: 'u_mem', role: 'member' }, restrictedTicket), true);
  assert.equal(canUserEditTicket({ id: 'u_own', role: 'owner' }, restrictedTicket), true);

  assert.equal(canUserChangeTicketSeverity({ id: 'u_mem', role: 'member' }, openTicket), true);
  assert.equal(canUserChangeTicketSeverity({ id: 'u_mem', role: 'member' }, closedTicket), false);
  assert.equal(canUserChangeTicketSeverity({ id: 'u_vw', role: 'viewer' }, openTicket), false);
});

test('getValidStatusTransitions returns strictly authorized lifecycle transitions', () => {
  const member = { id: 'u_mem', role: 'member' };
  const mgrCreator = { id: 'u_mgr', role: 'manager' };
  const nonCreatorMgr = { id: 'u_mgr2', role: 'manager' };
  const viewer = { id: 'u_vw', role: 'viewer' };

  const openUnassigned = { id: 't1u', status: 'open', ack_status: 'accepted', assignee_id: null, project: baseProject };
  assert.deepEqual(
    getValidStatusTransitions(member, openUnassigned).map((t) => ({ key: t.key, action: t.action })),
    [{ key: 'acknowledge', action: 'accept' }]
  );

  // Open assigned (accepted) to member -> can Start Work to wip
  const openAssigned = { id: 't1', status: 'open', ack_status: 'accepted', assignee_id: 'u_mem', project: baseProject };
  assert.deepEqual(
    getValidStatusTransitions(member, openAssigned).map((t) => ({ key: t.key, action: t.action })),
    [{ key: 'wip', action: 'start_work' }]
  );
  assert.deepEqual(getValidStatusTransitions(nonCreatorMgr, openAssigned), []);
  assert.deepEqual(getValidStatusTransitions(viewer, openAssigned), []);

  // Open pending assignment -> can acknowledge (preserving open) or decline
  const openPending = { id: 't1p', status: 'open', ack_status: 'pending', assignee_id: 'u_mem', project: baseProject };
  assert.deepEqual(
    getValidStatusTransitions(member, openPending).map((t) => ({ key: t.key, action: t.action })),
    [
      { key: 'acknowledge', action: 'accept' },
      { key: 'decline', action: 'decline' },
    ]
  );

  // WIP assigned to mgrCreator -> can hold, pass, and verify & close
  const wipCreator = {
    id: 't2',
    status: 'wip',
    assignee_id: 'u_mgr',
    reporter_id: 'u_mgr',
    project: baseProject,
  };
  assert.deepEqual(
    getValidStatusTransitions(mgrCreator, wipCreator).map((t) => t.key),
    ['on_hold', 'passed', 'closed']
  );

  // On hold assigned to member -> only resume to wip
  const onHold = { id: 't3', status: 'on_hold', assignee_id: 'u_mem', project: baseProject };
  assert.deepEqual(
    getValidStatusTransitions(member, onHold).map((t) => t.key),
    ['wip']
  );

  // Closed ticket -> only Owner or creator Manager/Lead can reopen
  const closed = { id: 't4', status: 'closed', reporter_id: 'u_mgr', project: baseProject };
  assert.deepEqual(
    getValidStatusTransitions(mgrCreator, closed).map((t) => t.key),
    ['open']
  );
  assert.deepEqual(getValidStatusTransitions(nonCreatorMgr, closed), []);

  // Pending assignee in wip/on_hold cannot access hold, pass, close, or resume until acknowledged
  const pendingWip = {
    id: 't5',
    status: 'wip',
    ack_status: 'pending',
    assignee_id: 'u_mgr',
    reporter_id: 'u_mgr',
    project: baseProject,
  };
  assert.deepEqual(
    getValidStatusTransitions(mgrCreator, pendingWip).map((t) => t.key),
    ['acknowledge', 'decline']
  );

  const pendingOnHold = {
    id: 't6',
    status: 'on_hold',
    ack_status: 'pending',
    assignee_id: 'u_mem',
    project: baseProject,
  };
  assert.deepEqual(
    getValidStatusTransitions(member, pendingOnHold).map((t) => t.key),
    ['acknowledge', 'decline']
  );

  const pendingPassedOwner = {
    id: 't7',
    status: 'passed',
    ack_status: 'pending',
    assignee_id: 'u_mgr',
    reporter_id: 'u_mgr',
    project: baseProject,
    handoffs: [{ kind: 'pass', to_user_id: 'u_mgr' }],
  };
  assert.deepEqual(
    getValidStatusTransitions(mgrCreator, pendingPassedOwner).map((t) => ({ key: t.key, action: t.action })),
    [
      { key: 'acknowledge', action: 'accept' },
      { key: 'decline', action: 'decline' },
    ]
  );

  // After acknowledging passed ticket, recipient can Start Work (wip) + Verify & Close, never Decline
  const acceptedPassedOwner = {
    ...pendingPassedOwner,
    ack_status: 'accepted',
  };
  assert.deepEqual(
    getValidStatusTransitions(mgrCreator, acceptedPassedOwner, { isHandoffRecipient: true }).map((t) => ({
      key: t.key,
      action: t.action,
    })),
    [
      { key: 'wip', action: 'start_work' },
      { key: 'closed', action: 'close' },
    ]
  );
});

test('declined tickets allow non-creator manager reassignment while blocking contributor status changes', () => {
  const nonCreatorMgr = { id: 'u_mgr2', role: 'manager' };
  const declinedTicket = {
    id: 't_dec',
    status: 'open',
    ack_status: 'declined',
    awaiting_reassignment: true,
    assignee_id: null,
    reporter_id: 'u_other',
    project: baseProject,
  };
  const gov = getTicketGovernanceActionState(nonCreatorMgr, declinedTicket);
  assert.equal(gov.canGovern, true);
  assert.equal(gov.reassignEnabled, true);
  assert.deepEqual(getValidStatusTransitions(nonCreatorMgr, declinedTicket), []);
  assert.deepEqual(getValidStatusTransitions({ id: 'u_mem', role: 'member' }, declinedTicket), []);
});

test('canUserPostInternalComment permits responders/managers and blocks viewers, restricted non-members, and ordinary reporters', () => {
  const ticket = {
    id: 't_int',
    reporter_id: 'u_rep',
    assignee_id: 'u_dev',
    project: baseProject,
  };
  assert.equal(canUserPostInternalComment({ id: 'u_own', role: 'owner' }, ticket), true);
  assert.equal(canUserPostInternalComment({ id: 'u_mgr', role: 'manager' }, ticket), true);
  assert.equal(canUserPostInternalComment({ id: 'usr_proj_lead', role: 'member' }, ticket), true);
  assert.equal(canUserPostInternalComment({ id: 'u_dev', role: 'developer' }, ticket), true);
  assert.equal(canUserPostInternalComment({ id: 'u_col', role: 'member' }, ticket), true);

  // Ordinary non-assignee reporter & viewers blocked
  assert.equal(canUserPostInternalComment({ id: 'u_rep', role: 'member' }, ticket), false);
  assert.equal(canUserPostInternalComment({ id: 'u_vw', role: 'viewer' }, ticket), false);

  // Project viewer (even org manager) blocked
  const pvTicket = {
    ...ticket,
    project: { ...baseProject, members: [{ user_id: 'u_mgr', role: 'viewer' }] },
  };
  assert.equal(canUserPostInternalComment({ id: 'u_mgr', role: 'manager' }, pvTicket), false);

  // Restricted project non-member manager blocked
  const restTicket = {
    ...ticket,
    project: { ...baseProject, visibility: 'restricted', members: [{ user_id: 'u_dev', role: 'developer' }] },
  };
  assert.equal(canUserPostInternalComment({ id: 'u_mgr', role: 'manager' }, restTicket), false);
  assert.equal(canUserPostInternalComment({ id: 'u_dev', role: 'developer' }, restTicket), true);
});
