/**
 * Shared Ticket Lifecycle Permission Helpers
 * Aligns frontend action visibility and eligibility with backend authorization rules.
 */
import {
  normalizeOrgRole,
  isEffectiveProjectViewer,
  isProjectAccessibleToUser,
} from '../../roles-permissions/constants/roleDefinitions.js';

export const VERIFY_CLOSE_ORG_ROLES = new Set([
  'owner',
  'manager',
  'project_manager',
  'lead',
]);

export const VERIFY_CLOSE_PROJECT_ROLES = new Set([
  'owner',
  'lead',
  'manager',
  'project_manager',
]);

/**
 * Resolve user's active role for the ticket's organization.
 */
export function getUserRoleInTicketOrg(currentUser, ticket) {
  if (!currentUser || typeof currentUser !== 'object') return '';
  const targetOrgId =
    ticket?.project?.organization_id ||
    ticket?.project?.organization?.id ||
    currentUser.organization_id;

  if (Array.isArray(currentUser.memberships) && targetOrgId) {
    const orgMemberships = currentUser.memberships.filter(
      (m) => m && (m.organization_id === targetOrgId || m.id === targetOrgId)
    );
    if (orgMemberships.length > 0) {
      const activeMembership = orgMemberships.find(
        (m) => !m.status || m.status === 'active'
      );
      return activeMembership?.role
        ? normalizeOrgRole(activeMembership.role)
        : '';
    }
  }
  return currentUser.role ? normalizeOrgRole(currentUser.role) : '';
}

/**
 * Check if user is an organization owner for the ticket's organization.
 */
export function isOrganizationOwner(currentUser, ticket) {
  if (!currentUser) return false;
  const orgRole = getUserRoleInTicketOrg(currentUser, ticket);
  return Boolean(
    orgRole === 'owner' ||
      currentUser.is_owner === true ||
      (ticket?.project?.organization?.owner_id &&
        currentUser.id &&
        ticket.project.organization.owner_id === currentUser.id)
  );
}

function hasManagerOrLeadScope(currentUser, ticket) {
  if (!currentUser || !ticket) return false;
  if (isOrganizationOwner(currentUser, ticket)) {
    return true;
  }

  const project = ticket.project || null;
  if (project && !isProjectAccessibleToUser(currentUser, project)) {
    return false;
  }

  const currentUserId = currentUser.id || currentUser.sub;
  const orgRole = getUserRoleInTicketOrg(currentUser, ticket);
  const isProjectLead = Boolean(
    currentUserId &&
      project?.lead_id &&
      project.lead_id === currentUserId
  );

  let pmRole = '';
  if (Array.isArray(project?.members) && currentUserId) {
    const pm = project.members.find((m) => (m?.user_id || m?.id) === currentUserId);
    pmRole = String(pm?.role || '').trim().toLowerCase();
  }

  // Project-level viewer remains read-only unless designated Project Lead
  if (pmRole === 'viewer' && !isProjectLead) {
    return false;
  }

  return VERIFY_CLOSE_ORG_ROLES.has(orgRole) || isProjectLead || VERIFY_CLOSE_PROJECT_ROLES.has(pmRole);
}

export function canUserDeleteTicket(currentUser, ticket) {
  if (!currentUser || !ticket) return false;
  if (isOrganizationOwner(currentUser, ticket)) return true;
  const orgRole = getUserRoleInTicketOrg(currentUser, ticket);
  if (orgRole !== 'admin') return false;
  if (ticket.project && !isProjectAccessibleToUser(currentUser, ticket.project)) return false;
  return !isEffectiveProjectViewer(currentUser, ticket.project || null);
}

/**
 * Check whether user is permitted to Verify & Close / Close the given ticket.
 * Matches backend roles: Owner, Manager ('manager', 'project_manager'), Team Lead ('lead' or project lead).
 * Respects restricted project visibility and authoritative server flag (`ticket.can_verify_close`).
 */
export function canUserVerifyOrCloseTicket(currentUser, ticket) {
  if (!currentUser || !ticket) return false;

  if (typeof ticket.can_verify_close === 'boolean') {
    return ticket.can_verify_close;
  }

  return hasManagerOrLeadScope(currentUser, ticket);
}

/**
 * Check whether user has ticket-level governance permissions (Reopen, Assign/Reassign, Edit).
 * Allowed for Organization Owner on any ticket in the org, or Manager / Team Lead
 * specifically for tickets they created (`ticket.reporter_id === currentUser.id`).
 * Ordinary members, employees, developers, viewers, and non-creator managers/leads are denied.
 */
export function canUserGovernTicket(currentUser, ticket) {
  if (!currentUser || !ticket) return false;

  if (typeof ticket.can_manage_ticket === 'boolean') {
    return ticket.can_manage_ticket;
  }

  if (isOrganizationOwner(currentUser, ticket)) {
    return true;
  }

  const ackStatus = String(ticket.ack_status || '').toLowerCase();
  const isDeclined = Boolean(ticket.awaiting_reassignment || ackStatus === 'declined');
  if (isDeclined && hasManagerOrLeadScope(currentUser, ticket)) {
    return true;
  }

  const currentUserId = currentUser.id || currentUser.sub;
  if (!currentUserId || ticket.reporter_id !== currentUserId) {
    return false;
  }

  return hasManagerOrLeadScope(currentUser, ticket);
}

/**
 * Compute Reopen and Reassign action visibility, availability, and disabled reasons.
 */
export function getTicketGovernanceActionState(currentUser, ticket) {
  const canGovern = canUserGovernTicket(currentUser, ticket);
  const currentStatus = String(ticket?.status || 'open').toLowerCase();

  let reopenEnabled = false;
  let reopenDisabledReason = '';
  if (!canGovern) {
    reopenDisabledReason =
      'Only the organization owner, or the manager or team lead who created this ticket, can reopen it.';
  } else if (currentStatus === 'closed' || currentStatus === 'resolved') {
    reopenEnabled = true;
  } else {
    reopenDisabledReason = 'Only closed or resolved tickets can be reopened.';
  }

  let reassignEnabled = false;
  let reassignDisabledReason = '';
  if (!canGovern) {
    reassignDisabledReason =
      'Only the organization owner, or the manager or team lead who created this ticket, can directly reassign it.';
  } else if (currentStatus === 'closed') {
    reassignDisabledReason = 'Cannot reassign a closed ticket. Reopen it first.';
  } else {
    reassignEnabled = true;
  }

  return {
    canGovern,
    reopenEnabled,
    reopenDisabledReason,
    reassignEnabled,
    reassignDisabledReason,
  };
}

/**
 * Compute Verify & Close and Close action availability and disabled reason.
 */
export function getVerifyCloseActionState(
  currentUser,
  ticket,
  { isHandoffRecipient = false } = {}
) {
  const canVerifyOrClose = canUserVerifyOrCloseTicket(currentUser, ticket);
  const currentStatus = String(ticket?.status || 'open').toLowerCase();
  const currentUserId = currentUser?.id;
  const isAssignee = Boolean(currentUserId && ticket?.assignee_id === currentUserId);

  const isVerifyCloseEligible =
    canVerifyOrClose &&
    ((currentStatus === 'passed' && (isAssignee || isHandoffRecipient)) ||
      ((currentStatus === 'in_progress' || currentStatus === 'wip') && isAssignee));

  let closeEnabled = false;
  let closeDisabledReason = '';

  if (!canVerifyOrClose) {
    closeDisabledReason =
      'Only the organization owner, managers, or team leads can verify and close tickets.';
  } else if (currentStatus === 'closed') {
    closeDisabledReason = 'Ticket is already closed.';
  } else if (currentStatus === 'resolved') {
    closeEnabled = true;
  } else if (currentStatus === 'open') {
    closeDisabledReason =
      'Cannot close an open ticket. Ticket must be in progress or passed to an authorized reviewer before closing.';
  } else if (!isVerifyCloseEligible) {
    closeDisabledReason =
      'You can only verify and close a ticket when it is passed to you or assigned to you in progress.';
  } else {
    closeEnabled = true;
  }

  return {
    canVerifyOrClose,
    isVerifyCloseEligible,
    closeEnabled,
    closeDisabledReason,
  };
}

/**
 * Return human-readable reviewer role label for audit/verification summaries.
 */
export function getReviewerRoleLabel(currentUser, ticket) {
  if (isOrganizationOwner(currentUser, ticket)) return 'Organization Owner';
  const currentUserId = currentUser?.id || currentUser?.sub;
  const orgRole = getUserRoleInTicketOrg(currentUser, ticket);
  if (orgRole === 'manager' || orgRole === 'project_manager') return 'Manager';
  if (
    orgRole === 'lead' ||
    (currentUserId && ticket?.project?.lead_id === currentUserId)
  ) {
    return 'Team Lead';
  }
  return 'Authorized Reviewer';
}

export function hasActiveTicketOrgMembership(currentUser, ticket) {
  if (!currentUser || typeof currentUser !== 'object') return false;
  const targetOrgId =
    ticket?.project?.organization_id ||
    ticket?.project?.organization?.id ||
    currentUser.organization_id;

  if (Array.isArray(currentUser.memberships) && targetOrgId) {
    const orgMemberships = currentUser.memberships.filter(
      (m) => m && (m.organization_id === targetOrgId || m.id === targetOrgId)
    );
    if (orgMemberships.length > 0) {
      return orgMemberships.some(
        (m) => !m.status || String(m.status).toLowerCase() === 'active'
      );
    }
  }
  return currentUser.is_active !== false;
}

/**
 * Check whether user is permitted to edit ticket metadata (title, description, task, deadline, attachments).
 * Aligns with backend `ensure_project_write_access` + restricted-project isolation + active membership.
 */
export function canUserEditTicket(currentUser, ticket) {
  if (!currentUser || !ticket) return false;
  if (!hasActiveTicketOrgMembership(currentUser, ticket)) return false;
  if (isOrganizationOwner(currentUser, ticket)) return true;
  if (ticket.project && !isProjectAccessibleToUser(currentUser, ticket.project)) {
    return false;
  }
  return !isEffectiveProjectViewer(currentUser, ticket.project || null);
}

/**
 * Check whether user is permitted to change ticket severity via the Severity Change modal.
 */
export function canUserChangeTicketSeverity(currentUser, ticket) {
  if (!canUserEditTicket(currentUser, ticket)) return false;
  const currentStatus = String(ticket?.status || 'open').toLowerCase();
  return currentStatus !== 'closed';
}

/**
 * Resolve whether `currentUser` is the intended recipient of the latest handoff on `ticket`.
 */
export function isUserLatestHandoffRecipient(currentUser, ticket) {
  const currentUserId = currentUser?.id || currentUser?.sub;
  if (!currentUserId || !ticket) return false;
  if (Array.isArray(ticket.handoffs) && ticket.handoffs.length > 0) {
    const latest = [...ticket.handoffs].sort(
      (a, b) => new Date(b.created_at) - new Date(a.created_at)
    )[0];
    return Boolean(latest?.to_user_id && latest.to_user_id === currentUserId);
  }
  return Boolean(ticket.assignee_id && ticket.assignee_id === currentUserId);
}

/**
 * Compute valid, authorized lifecycle transitions for the Status Change modal.
 * Strictly mirrors backend endpoints: /accept, /hold, /resume, /pass, /decline, /close, /reopen.
 */
export function getValidStatusTransitions(
  currentUser,
  ticket,
  { isHandoffRecipient } = {}
) {
  if (!currentUser || !ticket) return [];
  if (!canUserEditTicket(currentUser, ticket)) return [];

  const currentUserId = currentUser.id || currentUser.sub;
  const currentStatus = String(ticket.status || 'open').toLowerCase();
  const ackStatus = String(ticket.ack_status || 'accepted').toLowerCase();
  const isAssignee = Boolean(currentUserId && ticket.assignee_id === currentUserId);
  const isUnassigned = !ticket.assignee_id;
  const recipientFlag =
    typeof isHandoffRecipient === 'boolean'
      ? isHandoffRecipient
      : isUserLatestHandoffRecipient(currentUser, ticket);

  const {
    canVerifyOrClose,
    isVerifyCloseEligible,
    closeEnabled,
  } = getVerifyCloseActionState(currentUser, ticket, {
    isHandoffRecipient: recipientFlag,
  });

  const {
    canGovern,
    reopenEnabled,
  } = getTicketGovernanceActionState(currentUser, ticket);

  const transitions = [];

  if (currentStatus === 'open') {
    if (ackStatus === 'pending' && isAssignee) {
      transitions.push({
        key: 'acknowledge',
        action: 'accept',
        targetStatus: 'open',
        label: 'Acknowledge Assignment',
        actionLabel: 'Acknowledge Assignment',
        subtitle: 'Confirm receipt while preserving Open status',
        dotClass: 'bg-status-resolved',
        badgeTextClass: 'text-status-resolved',
        selectedBgClass: 'bg-status-resolved/10',
        buttonClass: 'bg-status-resolved hover:opacity-95 text-on-primary',
        icon: 'check_circle',
        requiresReason: false,
      });
      transitions.push({
        key: 'decline',
        action: 'decline',
        targetStatus: 'open',
        label: 'Decline Assignment',
        actionLabel: 'Decline Assignment',
        subtitle: 'Return ticket for reassignment',
        dotClass: 'bg-severity-blocker',
        badgeTextClass: 'text-severity-blocker',
        selectedBgClass: 'bg-severity-blocker/10',
        buttonClass: 'bg-severity-blocker hover:opacity-95 text-on-error',
        icon: 'cancel',
        requiresReason: true,
        minReasonLen: 3,
        maxReasonLen: 300,
      });
    } else if (ackStatus !== 'declined' && !ticket.declined_by_id && isUnassigned) {
      transitions.push({
        key: 'acknowledge',
        action: 'accept',
        targetStatus: 'open',
        label: 'Claim & Acknowledge',
        actionLabel: 'Claim & Acknowledge',
        subtitle: 'Claim unassigned ticket while preserving Open status',
        dotClass: 'bg-status-resolved',
        badgeTextClass: 'text-status-resolved',
        selectedBgClass: 'bg-status-resolved/10',
        buttonClass: 'bg-status-resolved hover:opacity-95 text-on-primary',
        icon: 'check_circle',
        requiresReason: false,
      });
    } else if (ackStatus === 'accepted' && isAssignee) {
      transitions.push({
        key: 'wip',
        action: 'start_work',
        targetStatus: 'wip',
        label: 'Work in Progress',
        actionLabel: 'Start Work',
        subtitle: 'Start active work on acknowledged ticket',
        dotClass: 'bg-status-wip',
        badgeTextClass: 'text-status-wip',
        selectedBgClass: 'bg-status-wip/10',
        buttonClass: 'bg-btn-primary hover:bg-primary-hover text-on-primary',
        icon: 'play_circle',
        requiresReason: false,
      });
    }
  } else if (currentStatus === 'in_progress' || currentStatus === 'wip') {
    if (ackStatus === 'pending' && isAssignee) {
      transitions.push({
        key: 'acknowledge',
        action: 'accept',
        targetStatus: 'wip',
        label: 'Acknowledge Assignment',
        actionLabel: 'Acknowledge Assignment',
        subtitle: 'Confirm receipt without altering status',
        dotClass: 'bg-status-resolved',
        badgeTextClass: 'text-status-resolved',
        selectedBgClass: 'bg-status-resolved/10',
        buttonClass: 'bg-status-resolved hover:opacity-95 text-on-primary',
        icon: 'check_circle',
        requiresReason: false,
      });
      transitions.push({
        key: 'decline',
        action: 'decline',
        targetStatus: 'open',
        label: 'Decline Assignment',
        actionLabel: 'Decline Assignment',
        subtitle: 'Return ticket for reassignment',
        dotClass: 'bg-severity-blocker',
        badgeTextClass: 'text-severity-blocker',
        selectedBgClass: 'bg-severity-blocker/10',
        buttonClass: 'bg-severity-blocker hover:opacity-95 text-on-error',
        icon: 'cancel',
        requiresReason: true,
        minReasonLen: 3,
        maxReasonLen: 300,
      });
    } else if (ackStatus !== 'declined') {
      if (isAssignee) {
        transitions.push({
          key: 'on_hold',
          action: 'hold',
          targetStatus: 'on_hold',
          label: 'On Hold',
          actionLabel: 'Put on Hold',
          subtitle: 'Temporarily blocked / pause SLA',
          dotClass: 'bg-status-on-hold',
          badgeTextClass: 'text-status-on-hold',
          selectedBgClass: 'bg-status-on-hold/10',
          buttonClass: 'bg-status-on-hold hover:opacity-95 text-on-primary',
          icon: 'pause_circle',
          requiresReason: true,
          minReasonLen: 3,
          maxReasonLen: 500,
        });
        transitions.push({
          key: 'passed',
          action: 'pass',
          targetStatus: 'passed',
          label: 'Pass to Colleague',
          actionLabel: 'Pass Ticket',
          subtitle: 'Hand over with context note',
          dotClass: 'bg-purple-500',
          badgeTextClass: 'text-purple-600 dark:text-purple-400',
          selectedBgClass: 'bg-purple-500/10',
          buttonClass: 'bg-btn-primary hover:bg-primary-hover text-on-primary',
          icon: 'forward',
          requiresTargetUser: true,
          requiresMessage: true,
          minMessageLen: 10,
          maxMessageLen: 1000,
        });
      }
      if (canVerifyOrClose && isVerifyCloseEligible && closeEnabled) {
        transitions.push({
          key: 'closed',
          action: 'close',
          targetStatus: 'closed',
          label: 'Closed (Verify & Close)',
          actionLabel: 'Verify & Close',
          subtitle: 'Confirm fix & finalize SLA',
          dotClass: 'bg-status-closed',
          badgeTextClass: 'text-status-resolved',
          selectedBgClass: 'bg-status-resolved/10',
          buttonClass: 'bg-emerald-600 hover:bg-emerald-700 text-white',
          icon: 'verified',
          isVerifyClose: true,
          requiresReason: false,
        });
      }
    }
  } else if (currentStatus === 'passed') {
    if (ackStatus === 'pending' && isAssignee) {
      transitions.push({
        key: 'acknowledge',
        action: 'accept',
        targetStatus: 'passed',
        label: 'Acknowledge Handover',
        actionLabel: 'Acknowledge Assignment',
        subtitle: 'Confirm receipt while preserving Passed status',
        dotClass: 'bg-status-resolved',
        badgeTextClass: 'text-status-resolved',
        selectedBgClass: 'bg-status-resolved/10',
        buttonClass: 'bg-status-resolved hover:opacity-95 text-on-primary',
        icon: 'check_circle',
        requiresReason: false,
      });
      transitions.push({
        key: 'decline',
        action: 'decline',
        targetStatus: 'passed',
        label: 'Decline Handover',
        actionLabel: 'Decline Assignment',
        subtitle: 'Unassign & flag for reassignment',
        dotClass: 'bg-severity-blocker',
        badgeTextClass: 'text-severity-blocker',
        selectedBgClass: 'bg-severity-blocker/10',
        buttonClass: 'bg-severity-blocker hover:opacity-95 text-on-error',
        icon: 'cancel',
        requiresReason: true,
        minReasonLen: 3,
        maxReasonLen: 300,
      });
    } else if (recipientFlag && ackStatus === 'accepted') {
      transitions.push({
        key: 'wip',
        action: 'start_work',
        targetStatus: 'wip',
        label: 'Work in Progress',
        actionLabel: 'Start Work',
        subtitle: 'Begin active work on acknowledged handover',
        dotClass: 'bg-status-wip',
        badgeTextClass: 'text-status-wip',
        selectedBgClass: 'bg-status-wip/10',
        buttonClass: 'bg-btn-primary hover:bg-primary-hover text-on-primary',
        icon: 'play_circle',
        requiresReason: false,
      });
    }
    if (canVerifyOrClose && isVerifyCloseEligible && closeEnabled && !(ackStatus === 'pending' && isAssignee)) {
      transitions.push({
        key: 'closed',
        action: 'close',
        targetStatus: 'closed',
        label: 'Closed (Verify & Close)',
        actionLabel: 'Verify & Close',
        subtitle: 'Verify handover & close',
        dotClass: 'bg-status-closed',
        badgeTextClass: 'text-status-resolved',
        selectedBgClass: 'bg-status-resolved/10',
        buttonClass: 'bg-emerald-600 hover:bg-emerald-700 text-white',
        icon: 'verified',
        isVerifyClose: true,
        requiresReason: false,
      });
    }
  } else if (currentStatus === 'on_hold') {
    if (ackStatus === 'pending' && isAssignee) {
      transitions.push({
        key: 'acknowledge',
        action: 'accept',
        targetStatus: 'on_hold',
        label: 'Acknowledge Assignment',
        actionLabel: 'Acknowledge Assignment',
        subtitle: 'Confirm receipt before resuming',
        dotClass: 'bg-status-resolved',
        badgeTextClass: 'text-status-resolved',
        selectedBgClass: 'bg-status-resolved/10',
        buttonClass: 'bg-status-resolved hover:opacity-95 text-on-primary',
        icon: 'check_circle',
        requiresReason: false,
      });
      transitions.push({
        key: 'decline',
        action: 'decline',
        targetStatus: 'on_hold',
        label: 'Decline Assignment',
        actionLabel: 'Decline Assignment',
        subtitle: 'Return ticket for reassignment',
        dotClass: 'bg-severity-blocker',
        badgeTextClass: 'text-severity-blocker',
        selectedBgClass: 'bg-severity-blocker/10',
        buttonClass: 'bg-severity-blocker hover:opacity-95 text-on-error',
        icon: 'cancel',
        requiresReason: true,
        minReasonLen: 3,
        maxReasonLen: 300,
      });
    } else if (isAssignee && ackStatus !== 'declined') {
      transitions.push({
        key: 'wip',
        action: 'resume',
        targetStatus: 'wip',
        label: 'Work in Progress',
        actionLabel: 'Resume Work',
        subtitle: 'Resume work & extend SLA',
        dotClass: 'bg-status-wip',
        badgeTextClass: 'text-status-wip',
        selectedBgClass: 'bg-status-wip/10',
        buttonClass: 'bg-btn-primary hover:bg-primary-hover text-on-primary',
        icon: 'play_arrow',
        requiresReason: false,
      });
    }
  } else if (currentStatus === 'resolved') {
    if (canVerifyOrClose && closeEnabled) {
      transitions.push({
        key: 'closed',
        action: 'close',
        targetStatus: 'closed',
        label: 'Closed',
        actionLabel: 'Close Ticket',
        subtitle: 'Finalize legacy resolved ticket',
        dotClass: 'bg-status-closed',
        badgeTextClass: 'text-status-closed',
        selectedBgClass: 'bg-status-closed/10',
        buttonClass: 'bg-btn-primary hover:bg-primary-hover text-on-primary',
        icon: 'check_circle',
        isVerifyClose: false,
        requiresReason: false,
      });
    }
    if (canGovern && reopenEnabled) {
      transitions.push({
        key: 'open',
        action: 'reopen',
        targetStatus: 'open',
        label: 'Open (Reopen)',
        actionLabel: 'Reopen Ticket',
        subtitle: 'Return to active triage',
        dotClass: 'bg-status-open',
        badgeTextClass: 'text-status-open',
        selectedBgClass: 'bg-status-open/10',
        buttonClass: 'bg-btn-primary hover:bg-primary-hover text-on-primary',
        icon: 'restart_alt',
        requiresReason: true,
      });
    }
  } else if (currentStatus === 'closed') {
    if (canGovern && reopenEnabled) {
      transitions.push({
        key: 'open',
        action: 'reopen',
        targetStatus: 'open',
        label: 'Open (Reopen)',
        actionLabel: 'Reopen Ticket',
        subtitle: 'Return closed ticket to triage',
        dotClass: 'bg-status-open',
        badgeTextClass: 'text-status-open',
        selectedBgClass: 'bg-status-open/10',
        buttonClass: 'bg-btn-primary hover:bg-primary-hover text-on-primary',
        icon: 'restart_alt',
        requiresReason: true,
      });
    }
  }

  return transitions;
}

/**
 * Check whether user may view or post internal responder notes on ticket.
 * Mirrors backend _evaluate_internal_comment_access:
 * - Org owners allowed
 * - Project/org viewers blocked
 * - Restricted-project non-members blocked
 * - Non-assignee, non-governance reporters blocked
 */
export function canUserPostInternalComment(currentUser, ticket) {
  if (!currentUser || !ticket) return false;
  if (isOrganizationOwner(currentUser, ticket)) return true;
  if (!hasActiveTicketOrgMembership(currentUser, ticket)) return false;

  const project = ticket.project || null;
  if (project) {
    if (!isProjectAccessibleToUser(currentUser, project)) return false;
    if (isEffectiveProjectViewer(currentUser, project)) return false;
  } else if (getUserRoleInTicketOrg(currentUser, ticket) === 'viewer') {
    return false;
  }

  const currentUserId = currentUser.id || currentUser.sub;
  const isGovernance = hasManagerOrLeadScope(currentUser, ticket);
  if (
    currentUserId &&
    ticket.reporter_id === currentUserId &&
    ticket.assignee_id !== currentUserId &&
    !isGovernance
  ) {
    return false;
  }
  return true;
}
