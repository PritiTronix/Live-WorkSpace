import React from 'react';
import {
  canUserEditTicket,
  canUserChangeTicketSeverity,
  canUserGovernTicket,
  canUserVerifyOrCloseTicket,
  getTicketGovernanceActionState,
  getValidStatusTransitions,
} from '../utils/ticketPermissions';

/**
 * Centralized RBAC-gated ticket quick action buttons for list, board, project, and priority views.
 */
export const TicketQuickActions = ({
  currentUser,
  ticket,
  onOpenModal,
  variant = 'icon', // 'icon' | 'pill'
  showCloseReopen = false,
  onNavigateDetails = null,
}) => {
  if (!ticket) return null;

  const canEdit = canUserEditTicket(currentUser, ticket);
  const canSeverity = canUserChangeTicketSeverity(currentUser, ticket);
  const transitions = getValidStatusTransitions(currentUser, ticket);
  const canChangeStatus = transitions.length > 0;
  const { reassignEnabled } = getTicketGovernanceActionState(currentUser, ticket);
  const canGovern = canUserGovernTicket(currentUser, ticket);
  const canVerifyClose = canUserVerifyOrCloseTicket(currentUser, ticket);
  const statusLower = String(ticket.status || 'open').toLowerCase();
  const isTerminal = statusLower === 'closed' || statusLower === 'resolved';

  if (variant === 'pill') {
    return (
      <div className="flex flex-wrap items-center gap-space-xs" onClick={(e) => e.stopPropagation()}>
        {canEdit && (
          <button
            type="button"
            onClick={() => onOpenModal('edit', ticket)}
            className="h-8 px-2.5 bg-canvas-main hover:bg-surface-container rounded font-label-sm text-label-sm text-text-secondary hover:text-text-primary transition-colors"
          >
            Edit
          </button>
        )}
        {canChangeStatus && (
          <button
            type="button"
            onClick={() => onOpenModal('status', ticket)}
            className="h-8 px-2.5 bg-canvas-main hover:bg-surface-container rounded font-label-sm text-label-sm text-text-secondary hover:text-primary transition-colors"
          >
            Status
          </button>
        )}
        {canSeverity && (
          <button
            type="button"
            onClick={() => onOpenModal('severity', ticket)}
            className="h-8 px-2.5 bg-canvas-main hover:bg-surface-container rounded font-label-sm text-label-sm text-text-secondary hover:text-severity-critical transition-colors"
          >
            Severity
          </button>
        )}
        {reassignEnabled && (
          <button
            type="button"
            onClick={() => onOpenModal('reassign', ticket)}
            className="h-8 px-2.5 bg-canvas-main hover:bg-surface-container rounded font-label-sm text-label-sm text-text-secondary hover:text-primary transition-colors"
          >
            Reassign
          </button>
        )}
        {canEdit && (
          <button
            type="button"
            onClick={() => onOpenModal('deadline', ticket)}
            className="h-8 px-2.5 bg-canvas-main hover:bg-surface-container rounded font-label-sm text-label-sm text-text-secondary hover:text-text-primary transition-colors"
          >
            Deadline
          </button>
        )}
        {showCloseReopen &&
          (isTerminal
            ? canGovern && (
                <button
                  type="button"
                  onClick={() => onOpenModal('reopen', ticket)}
                  className="h-8 px-2.5 bg-canvas-main hover:bg-surface-container rounded font-label-sm text-label-sm text-primary"
                >
                  Reopen
                </button>
              )
            : canVerifyClose && (
                <button
                  type="button"
                  onClick={() => onOpenModal('close', ticket)}
                  className="h-8 px-2.5 bg-canvas-main hover:bg-surface-container rounded font-label-sm text-label-sm text-text-muted hover:text-severity-blocker"
                >
                  Close
                </button>
              ))}
        {onNavigateDetails && (
          <button
            type="button"
            onClick={() => onNavigateDetails(ticket)}
            className="h-8 px-2.5 bg-canvas-main hover:bg-surface-container rounded font-label-sm text-label-sm text-text-secondary hover:text-text-primary transition-colors"
            title="View ticket details"
          >
            Details
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="inline-flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
      {canEdit && (
        <button
          type="button"
          onClick={() => onOpenModal('edit', ticket)}
          className="p-1.5 rounded hover:bg-canvas-lavender text-text-muted hover:text-primary transition-colors"
          title={`Edit ${ticket.ticket_number}`}
          aria-label={`Edit ticket ${ticket.ticket_number}`}
        >
          <span className="material-symbols-outlined text-[17px]">edit</span>
        </button>
      )}
      {canChangeStatus && (
        <button
          type="button"
          onClick={() => onOpenModal('status', ticket)}
          className="p-1.5 rounded hover:bg-canvas-lavender text-text-muted hover:text-primary transition-colors"
          title={`Change status for ${ticket.ticket_number}`}
          aria-label={`Change status for ticket ${ticket.ticket_number}`}
        >
          <span className="material-symbols-outlined text-[17px]">published_with_changes</span>
        </button>
      )}
      {canSeverity && (
        <button
          type="button"
          onClick={() => onOpenModal('severity', ticket)}
          className="p-1.5 rounded hover:bg-canvas-lavender text-text-muted hover:text-severity-critical transition-colors"
          title={`Change severity for ${ticket.ticket_number}`}
          aria-label={`Change severity for ticket ${ticket.ticket_number}`}
        >
          <span className="material-symbols-outlined text-[17px]">priority_high</span>
        </button>
      )}
      {reassignEnabled && (
        <button
          type="button"
          onClick={() => onOpenModal('reassign', ticket)}
          className="p-1.5 rounded hover:bg-canvas-lavender text-text-muted hover:text-primary transition-colors"
          title={`Reassign ${ticket.ticket_number}`}
          aria-label={`Reassign ticket ${ticket.ticket_number}`}
        >
          <span className="material-symbols-outlined text-[17px]">assignment_ind</span>
        </button>
      )}
      {onNavigateDetails && (
        <button
          type="button"
          onClick={() => onNavigateDetails(ticket)}
          className="p-1.5 rounded hover:bg-canvas-lavender text-text-muted hover:text-text-primary transition-colors"
          aria-label={`View details for ticket ${ticket.ticket_number}`}
          title="View ticket details"
        >
          <span className="material-symbols-outlined text-[18px]">chevron_right</span>
        </button>
      )}
    </div>
  );
};

export default TicketQuickActions;
