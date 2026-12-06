/**
 * Canonical Organization Role Definitions
 * Aligned with backend organization role families:
 * owner, admin, manager, lead, member, viewer.
 * Preserves display compatibility for legacy persisted roles (project_manager, employee, developer).
 */

export const CANONICAL_ORG_ROLES = [
  {
    id: 'owner',
    label: 'Organization Owner',
    shortLabel: 'Owner',
    tier: 'Tier 1',
    hierarchyRank: 100,
    badgeClass: 'bg-[#6040F0] text-white',
    description:
      'Full control over workspace settings, SLA policies, member administration, Owner role assignments, projects, RCA approvals, and ticket governance.',
    highlights: [
      'Manage workspace identity, branding, and SLA policies',
      'Assign any organization role, including Organization Owner',
      'Verify, close, reopen, and reassign any organization ticket',
    ],
  },
  {
    id: 'admin',
    label: 'Administrator',
    shortLabel: 'Admin',
    tier: 'Tier 1',
    hierarchyRank: 80,
    badgeClass: 'bg-[#eeecff] dark:bg-[#2e2f41] text-[#6040F0] dark:text-[#cabeff]',
    description:
      'Manages workspace settings, SLA policies, notifications, team invitations, join requests, non-Owner role assignments, projects, and RCA approvals.',
    highlights: [
      'Configure workspace settings, notifications, and SLA rules',
      'Invite members, review join requests, and assign non-Owner roles',
      'Create, edit, and delete projects and approve formal RCAs',
    ],
  },
  {
    id: 'manager',
    label: 'Manager',
    shortLabel: 'Manager',
    tier: 'Tier 2',
    hierarchyRank: 60,
    badgeClass: 'bg-[#3888F8]/10 text-[#3888F8]',
    description:
      'Creates and archives projects, delegates tasks, pins discussions, approves formal RCAs, verifies and closes eligible tickets, and manages tickets they originally created.',
    highlights: [
      'Create and archive workspace projects',
      'Verify and close eligible tickets within authorized projects',
      'Reopen and reassign tickets they originally created',
    ],
  },
  {
    id: 'lead',
    label: 'Team Lead',
    shortLabel: 'Team Lead',
    tier: 'Tier 2',
    hierarchyRank: 60,
    badgeClass: 'bg-[#28C078]/10 text-[#28C078]',
    description:
      'Creates and archives projects, delegates tasks, pins discussions, approves formal RCAs, verifies and closes eligible tickets, and manages tickets they originally created.',
    highlights: [
      'Approve formal Root Cause Analysis (RCA) reports',
      'Verify and close eligible tickets within authorized projects',
      'Reopen and reassign tickets they originally created',
    ],
  },
  {
    id: 'member',
    label: 'Member',
    shortLabel: 'Member',
    tier: 'Tier 3',
    hierarchyRank: 40,
    badgeClass: 'bg-[#F5F4FC] dark:bg-[#242542] text-[#5C5C70] dark:text-[#cabeff]',
    description:
      'Standard workspace contributor. Collaborates across organization-visible and assigned restricted projects, creates tasks and tickets, and handles assigned ticket workflows.',
    highlights: [
      'Create and update tasks they own or are assigned to',
      'Report tickets and execute assigned ticket workflow actions',
      'Participate in discussions, upload files, and draft RCAs',
    ],
  },
  {
    id: 'viewer',
    label: 'Viewer',
    shortLabel: 'Viewer',
    tier: 'Tier 4',
    hierarchyRank: 20,
    badgeClass: 'bg-[#9C9CA9]/15 text-[#5C5C70] dark:text-[#a0a0b8]',
    description:
      'Lowest tier in the organization role hierarchy. Excluded from workspace administration, member management, project creation and archival, SLA policies, RCA approvals, and ticket governance.',
    highlights: [
      'View workspace settings, SLA overview, analytics, and audit logs',
      'Access organization-visible and assigned restricted projects',
      'No administrative, role-management, or ticket governance privileges',
    ],
  },
];

const LEGACY_ROLE_META = {
  project_manager: {
    id: 'project_manager',
    label: 'Project Manager (Legacy)',
    shortLabel: 'Project Manager',
    canonicalFamily: 'manager',
    tier: 'Legacy',
    badgeClass: 'bg-[#F8A040]/15 text-[#B86A00] dark:text-[#F8A040]',
    description:
      'Legacy persisted role with ticket verification and creator-scoped ticket governance; reassign to Manager for full project and RCA management parity.',
    highlights: [
      'Verify, close, and govern self-created tickets within authorized projects',
    ],
  },
  employee: {
    id: 'employee',
    label: 'Employee (Legacy)',
    shortLabel: 'Employee',
    canonicalFamily: 'member',
    tier: 'Legacy',
    badgeClass: 'bg-[#F5F4FC] dark:bg-[#242542] text-[#5C5C70] dark:text-[#cabeff]',
    description: 'Legacy role identifier with standard Member permissions.',
    highlights: CANONICAL_ORG_ROLES.find((r) => r.id === 'member').highlights,
  },
  developer: {
    id: 'developer',
    label: 'Developer (Legacy)',
    shortLabel: 'Developer',
    canonicalFamily: 'member',
    tier: 'Legacy',
    badgeClass: 'bg-[#F5F4FC] dark:bg-[#242542] text-[#5C5C70] dark:text-[#cabeff]',
    description: 'Legacy role identifier with standard Member-level collaboration access.',
    highlights: CANONICAL_ORG_ROLES.find((r) => r.id === 'member').highlights,
  },
};

export function getOrgRoleMeta(roleId, backendRoleDefs = null) {
  const clean = String(roleId || 'member').trim().toLowerCase();
  const canonical = CANONICAL_ORG_ROLES.find((r) => r.id === clean);
  if (canonical) {
    const backendMatch = Array.isArray(backendRoleDefs)
      ? backendRoleDefs.find((b) => b.id === clean)
      : null;
    return backendMatch
      ? {
          ...canonical,
          label: backendMatch.label || canonical.label,
          description: backendMatch.description || canonical.description,
          highlights: backendMatch.highlights || canonical.highlights,
          tier: backendMatch.tier || canonical.tier,
          hierarchyRank: backendMatch.hierarchy_rank ?? canonical.hierarchyRank,
        }
      : canonical;
  }
  if (LEGACY_ROLE_META[clean]) {
    return LEGACY_ROLE_META[clean];
  }
  return {
    id: clean,
    label: clean
      .split('_')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' '),
    shortLabel: clean,
    tier: 'Custom',
    badgeClass: 'bg-[#F5F4FC] dark:bg-[#242542] text-[#5C5C70] dark:text-[#cabeff]',
    description: 'Organization role.',
    highlights: [],
  };
}

/**
 * Determine whether the caller can open/submit role changes for targetMember.
 */
export function canEditMemberRole(callerUser, targetMember) {
  if (!callerUser || !targetMember) return false;
  const callerRole = String(callerUser.role || '').trim().toLowerCase();
  if (callerRole !== 'owner' && callerRole !== 'admin') {
    return false;
  }
  const targetRole = String(targetMember.role || '').trim().toLowerCase();
  if (callerRole === 'admin') {
    // Admin cannot change their own role or modify an Owner
    if (callerUser.id && targetMember.id && callerUser.id === targetMember.id) {
      return false;
    }
    if (targetRole === 'owner') {
      return false;
    }
  }
  return true;
}

/**
 * Return the list of canonical organization roles the caller is authorized to assign.
 * Respects backend rbacData.assignable_roles when available.
 */
export function getAssignableOrgRoles(callerRole, backendAssignableRoles = null) {
  const cleanCaller = String(callerRole || '').trim().toLowerCase();
  if (cleanCaller !== 'owner' && cleanCaller !== 'admin') {
    return [];
  }

  if (Array.isArray(backendAssignableRoles) && backendAssignableRoles.length > 0) {
    return backendAssignableRoles.map((r) => getOrgRoleMeta(r.id, backendAssignableRoles));
  }

  const allowedIds =
    cleanCaller === 'owner'
      ? ['owner', 'admin', 'manager', 'lead', 'member', 'viewer']
      : ['admin', 'manager', 'lead', 'member', 'viewer'];

  return allowedIds.map((id) => getOrgRoleMeta(id));
}

/**
 * Return the canonical organization roles offered in the Invite Member modal.
 * Only Owner or Admin can invite; neither invites Owners via the invite modal.
 */
export function getInvitableOrgRoles(callerRole) {
  const cleanCaller = String(callerRole || '').trim().toLowerCase();
  if (cleanCaller !== 'owner' && cleanCaller !== 'admin') {
    return [];
  }
  return ['admin', 'manager', 'lead', 'member', 'viewer'].map((id) => getOrgRoleMeta(id));
}

/**
 * Match a member's persisted role against a canonical role filter option.
 */
export function matchesRoleFilter(memberRole, filterRole) {
  if (!filterRole || filterRole === 'all') return true;
  const cleanMember = String(memberRole || 'member').trim().toLowerCase();
  const cleanFilter = String(filterRole).trim().toLowerCase();
  if (cleanMember === cleanFilter) return true;
  if (cleanFilter === 'manager' && (cleanMember === 'project_manager' || cleanMember === 'project-manager')) {
    return true;
  }
  if (cleanFilter === 'member' && (cleanMember === 'employee' || cleanMember === 'developer')) {
    return true;
  }
  return false;
}
