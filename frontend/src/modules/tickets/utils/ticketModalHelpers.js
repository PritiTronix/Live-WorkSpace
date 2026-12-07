import { projectsService } from '../../../services/projectsService';
import { membersService } from '../../../services/membersService';
import {
  extractApiErrorMessage,
  toLocalDatetimeInputValue,
  localDatetimeInputToIso,
  formatAttachmentBytes,
  filterEligibleTicketMembers,
  resolveSeveritySlaTargets,
} from './ticketModalPureHelpers';

export {
  extractApiErrorMessage,
  toLocalDatetimeInputValue,
  localDatetimeInputToIso,
  formatAttachmentBytes,
  filterEligibleTicketMembers,
  resolveSeveritySlaTargets,
};

/**
 * Fetch active, eligible members for a ticket's project (or organization if no project).
 * Excludes inactive/suspended accounts and effective read-only viewers.
 */
export async function fetchEligibleTicketMembers(
  ticket,
  { excludeViewers = true } = {}
) {
  const projectId = ticket?.project_id || ticket?.project?.id;
  const projectLeadId = ticket?.project?.lead_id || null;
  let rawList = [];

  if (projectId) {
    const data = await projectsService.getProjectMembers(projectId);
    const membersArray = Array.isArray(data)
      ? data
      : data?.members || data?.items || data?.users || data?.data || [];
    rawList = membersArray
      .map((m) => {
        const u = m?.user || m;
        if (!u || !u.id) return null;
        return {
          ...u,
          project_role: m?.role ? String(m.role).trim().toLowerCase() : null,
          role: u.role || m?.role || 'member',
        };
      })
      .filter(Boolean);
  } else {
    const data = await membersService.listMembers();
    rawList = Array.isArray(data)
      ? data
      : data?.users || data?.items || data?.members || data?.data || [];
  }

  return filterEligibleTicketMembers(rawList, { projectLeadId, excludeViewers });
}
