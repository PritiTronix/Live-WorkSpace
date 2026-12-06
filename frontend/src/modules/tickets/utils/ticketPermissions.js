/**
 * Shared Ticket Lifecycle Permission Helpers
 * Aligns frontend action visibility and eligibility with backend authorization rules.
 */

export const VERIFY_CLOSE_ORG_ROLES = new Set([
  'owner',
  'manager',
  'project_manager',
  'lead',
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
        ? String(activeMembership.role).trim().toLowerCase()
        : '';
    }
  }
  return String(currentUser.role || '').trim().toLowerCase();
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

  const currentUserId = currentUser.id || currentUser.sub;
  const orgRole = getUserRoleInTicketOrg(currentUser, ticket);
  const isProjectLead = Boolean(
    currentUserId &&
      ticket?.project?.lead_id &&
      ticket.project.lead_id === currentUserId
  );

  const isRestricted =
    String(ticket?.project?.visibility || 'organization').toLowerCase() === 'restricted';
  if (isRestricted && !isProjectLead) {
    return false;
  }

  return VERIFY_CLOSE_ORG_ROLES.has(orgRole) || isProjectLead;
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
