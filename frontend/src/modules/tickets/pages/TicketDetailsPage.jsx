import React, { useState, useEffect, useCallback, useMemo, useRef, useContext } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { AuthContext } from '../../../context/AuthContext';
import { ticketsService, createTicketsWebSocket } from '../../../services/ticketsService';
import { authService, resolveApiUrl } from '../../../services/api';
import { STATUS_CONFIG, SEVERITY_CONFIG, TICKET_STATUSES, TICKET_SEVERITIES } from '../constants/ticketConstants';
import {
  isOrganizationOwner,
  getUserRoleInTicketOrg,
  getVerifyCloseActionState,
  getTicketGovernanceActionState,
  canUserEditTicket,
  canUserChangeTicketSeverity,
  canUserPostInternalComment,
  getValidStatusTransitions,
} from '../utils/ticketPermissions';
import { isEffectiveProjectViewer } from '../../roles-permissions/constants/roleDefinitions';
import { TicketCommentBox } from '../components/TicketCommentBox';
import { TicketCommentFeed } from '../components/TicketCommentFeed';
import { TicketAttachmentsCard } from '../components/TicketAttachmentsCard';
import { TicketHandoffTimeline } from '../components/TicketHandoffTimeline';
import { PassOrReassignModal } from '../components/PassOrReassignModal';
import { HoldTicketModal } from '../components/HoldTicketModal';
import { CloseTicketModal } from '../components/CloseTicketModal';
import { ReopenTicketModal } from '../components/ReopenTicketModal';
import { EditTicketModal } from '../components/EditTicketModal';
import { StatusChangeModal } from '../components/StatusChangeModal';
import { SeverityChangeModal } from '../components/SeverityChangeModal';
import { ReassignTicketModal } from '../components/ReassignTicketModal';
import { RelatedTaskCard } from '../components/RelatedTaskCard';
import { Modal } from '../../../components/common/Modal';
import { RcaFormModal } from '../../rca/components/RcaFormModal';
import { canUserEditRca, getRcaStatusMeta } from '../../rca/utils/rcaPermissions';
import { SlaDetailBar, SlaTimerPill, SlaAlertBanner, SlaAlertDetailModal, getEffectiveSlaSnapshot } from '../../sla';

const EMPTY_HANDOFFS = [];
const EMPTY_ATTACHMENTS = [];

const formatAwaitingDuration = (totalSeconds) => {
  const secs = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hrs = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const remSecs = secs % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  if (mins > 0) return `${mins}m ${String(remSecs).padStart(2, '0')}s`;
  return `${remSecs}s`;
};

export const TicketDetailsPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();

  const [ticket, setTicket] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Status & Modal toggles
  const [isActionMenuOpen, setIsActionMenuOpen] = useState(false);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState('');

  // Modals state
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isStatusModalOpen, setIsStatusModalOpen] = useState(false);
  const [isSeverityModalOpen, setIsSeverityModalOpen] = useState(false);
  const [isPassModalOpen, setIsPassModalOpen] = useState(false);
  const [isReassignModalOpen, setIsReassignModalOpen] = useState(false);
  const [isHoldModalOpen, setIsHoldModalOpen] = useState(false);
  const [isCloseModalOpen, setIsCloseModalOpen] = useState(false);
  const [isVerifyCloseModalOpen, setIsVerifyCloseModalOpen] = useState(false);
  const [isReopenModalOpen, setIsReopenModalOpen] = useState(false);
  const [isRcaModalOpen, setIsRcaModalOpen] = useState(false);
  const [editingTicketRca, setEditingTicketRca] = useState(null);
  const [isDeclineModalOpen, setIsDeclineModalOpen] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  const [declineSubmitting, setDeclineSubmitting] = useState(false);
  const [declineError, setDeclineError] = useState(null);
  const [showSlaInspectModal, setShowSlaInspectModal] = useState(false);
  const [slaBannerDismissed, setSlaBannerDismissed] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [actionError, setActionError] = useState(null);
  const [isAccepting, setIsAccepting] = useState(false);
  const [isStartingWork, setIsStartingWork] = useState(false);

  const actionMenuRef = useRef(null);
  const isAcceptingRef = useRef(false);
  const isStartingWorkRef = useRef(false);
  const ticketRef = useRef(null);
  ticketRef.current = ticket;

  // Fetch Ticket Data
  const fetchTicket = useCallback(async (isInitial = false) => {
    try {
      if (isInitial) {
        setLoading(true);
      }
      setError(null);
      const data = await ticketsService.getTicket(id);
      setTicket(data);
      setTitleInput(data.title || '');
    } catch (err) {
      console.error('Failed to fetch ticket:', err);
      setError('Ticket not found or unable to load details.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    fetchTicket(true);
  }, [fetchTicket]);

  // Close menus on outside click or Escape
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (actionMenuRef.current && !actionMenuRef.current.contains(e.target)) {
        setIsActionMenuOpen(false);
      }
    };
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setIsActionMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // WebSocket & Local Event Live Updates (Ticket, Linked Task, Project Rename, RCA)
  useEffect(() => {
    const wsFn = createTicketsWebSocket || ticketsService?.createTicketsWebSocket;
    let cleanup = null;
    if (typeof wsFn === 'function') {
      const user = authService.getCurrentUserSync();
      const orgId = user?.organization_id || localStorage.getItem('organization_id') || localStorage.getItem('active_workspace_id') || '';
      cleanup = wsFn(orgId, (event) => {
        const eventType = (event?.type || event?.event || '').toLowerCase();
        const eventTicketId =
          event?.ticket_id ||
          event?.ticket?.id ||
          event?.data?.ticket_id ||
          event?.data?.ticket?.id ||
          event?.data?.id;
        const eventTaskId =
          event?.task_id ||
          event?.task?.id ||
          event?.data?.task_id ||
          event?.data?.task?.id;
        const eventProjectId =
          event?.project_id ||
          event?.project?.id ||
          event?.data?.project_id ||
          event?.data?.project?.id;

        const currentTicket = ticketRef.current;
        const relevantTicketEvents = [
          'ticket_updated',
          'ticket_status_changed',
          'ticket_severity_changed',
          'ticket_attachment_changed',
          'attachment_added',
          'attachment_deleted',
          'ticket_handoff',
          'ticket_assigned',
          'ticket_accepted',
          'ticket_declined',
          'ticket_ack_overdue',
          'ticket_comment_added',
          'comment_added',
          'rca_updated',
        ];
        if (relevantTicketEvents.includes(eventType) && eventTicketId === id) {
          if (event?.data?.ticket && event.data.ticket.id === id) {
            setTicket((prev) => ({
              ...event.data.ticket,
              can_verify_close:
                typeof event.data.ticket.can_verify_close === 'boolean'
                  ? event.data.ticket.can_verify_close
                  : prev?.can_verify_close,
              can_manage_ticket:
                typeof event.data.ticket.can_manage_ticket === 'boolean'
                  ? event.data.ticket.can_manage_ticket
                  : prev?.can_manage_ticket,
            }));
          }
          fetchTicket();
          return;
        }

        if (
          ['task_updated', 'task_status_changed', 'task_deleted'].includes(eventType) &&
          currentTicket?.task_id &&
          eventTaskId === currentTicket.task_id
        ) {
          fetchTicket();
          return;
        }

        if (
          eventType === 'project_updated' &&
          eventProjectId &&
          (eventProjectId === currentTicket?.project_id || eventProjectId === currentTicket?.task?.project_id)
        ) {
          fetchTicket();
        }
      });
    }

    const handleLocalTaskUpdate = (e) => {
      const changedTaskId = e?.detail?.id || e?.detail?.task_id;
      if (ticketRef.current?.task_id && (!changedTaskId || changedTaskId === ticketRef.current.task_id)) {
        fetchTicket();
      }
    };
    window.addEventListener('task-updated', handleLocalTaskUpdate);
    window.addEventListener('task-deleted', handleLocalTaskUpdate);

    return () => {
      window.removeEventListener('task-updated', handleLocalTaskUpdate);
      window.removeEventListener('task-deleted', handleLocalTaskUpdate);
      if (typeof cleanup === 'function') cleanup();
      else if (cleanup && typeof cleanup.close === 'function') cleanup.close();
    };
  }, [id, fetchTicket]);

  // Running clock for pending acknowledgment banner
  useEffect(() => {
    if ((ticket?.ack_status || '').toLowerCase() !== 'pending') return undefined;
    setNowTick(Date.now());
    const timer = setInterval(() => {
      setNowTick(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [ticket?.ack_status, ticket?.assigned_at]);

  // Action: Acknowledge Ticket (preserves status without auto-starting work)
  const handleAcceptTicket = async () => {
    if (isAcceptingRef.current) return;
    isAcceptingRef.current = true;
    setIsAccepting(true);
    setIsActionMenuOpen(false);
    setActionError(null);
    try {
      let currentVersion = ticket?.version;
      if (currentVersion === undefined || currentVersion === null) {
        const fresh = await ticketsService.getTicket(id);
        if (fresh) {
          setTicket(fresh);
          currentVersion = fresh.version ?? 0;
        } else {
          currentVersion = 0;
        }
      }
      const updated = await ticketsService.acceptTicket(id, {
        version: currentVersion,
        assignment_key: ticket?.assignment_key,
      });
      setTicket(updated);
      await fetchTicket();
    } catch (err) {
      console.error('Accept ticket error:', err);
      const errMsg =
        err.response?.data?.error?.message ||
        err.response?.data?.detail?.message ||
        err.response?.data?.detail ||
        err.message ||
        'Failed to acknowledge ticket assignment.';
      setActionError(errMsg);
      await fetchTicket();
    } finally {
      isAcceptingRef.current = false;
      setIsAccepting(false);
    }
  };

  // Action: Start Work (Open / Passed -> In Progress after acknowledgment)
  const handleStartWork = async () => {
    if (isStartingWorkRef.current) return;
    isStartingWorkRef.current = true;
    setIsStartingWork(true);
    setIsActionMenuOpen(false);
    setActionError(null);
    try {
      let currentVersion = ticket?.version;
      if (currentVersion === undefined || currentVersion === null) {
        const fresh = await ticketsService.getTicket(id);
        if (fresh) {
          setTicket(fresh);
          currentVersion = fresh.version ?? 0;
        } else {
          currentVersion = 0;
        }
      }
      const updated = await ticketsService.startWork(id, { version: currentVersion });
      setTicket(updated);
      await fetchTicket();
    } catch (err) {
      console.error('Start work error:', err);
      const errMsg =
        err.response?.data?.error?.message ||
        err.response?.data?.detail?.message ||
        err.response?.data?.detail ||
        err.message ||
        'Failed to start work on ticket.';
      setActionError(errMsg);
      await fetchTicket();
    } finally {
      isStartingWorkRef.current = false;
      setIsStartingWork(false);
    }
  };

  // Action: Decline Pending Handover / Assignment
  const handleOpenDeclineModal = () => {
    setDeclineReason('');
    setDeclineError(null);
    setIsDeclineModalOpen(true);
  };

  const handleDeclineSubmit = async (e) => {
    e.preventDefault();
    const trimmed = declineReason.trim();
    if (trimmed.length < 3 || trimmed.length > 300) {
      setDeclineError('Decline reason must be between 3 and 300 characters.');
      return;
    }
    setDeclineSubmitting(true);
    setDeclineError(null);
    setActionError(null);
    try {
      const updated = await ticketsService.declineTicket(id, {
        reason: trimmed,
        version: ticket?.version ?? 0,
        assignment_key: ticket?.assignment_key,
      });
      setTicket(updated);
      setIsDeclineModalOpen(false);
      setDeclineReason('');
      await fetchTicket();
    } catch (err) {
      console.error('Decline ticket error:', err);
      const errMsg =
        err.response?.data?.error?.message ||
        err.response?.data?.detail?.message ||
        err.response?.data?.detail ||
        err.message ||
        'Failed to decline ticket.';
      setDeclineError(typeof errMsg === 'string' ? errMsg : 'Failed to decline ticket.');
      await fetchTicket();
    } finally {
      setDeclineSubmitting(false);
    }
  };

  // Action: Resume Ticket
  const handleResumeTicket = async () => {
    setIsActionMenuOpen(false);
    setActionError(null);
    try {
      const currentVersion = ticket?.version ?? 0;
      const updated = await ticketsService.resumeTicket(id, { version: currentVersion });
      setTicket(updated);
      fetchTicket();
    } catch (err) {
      console.error('Resume ticket error:', err);
      const errMsg =
        err.response?.data?.error?.message ||
        err.response?.data?.detail?.message ||
        err.response?.data?.detail ||
        err.message ||
        'Failed to resume ticket.';
      setActionError(errMsg);
      fetchTicket();
    }
  };

  // Update Title
  const handleSaveTitle = async () => {
    if (!titleInput.trim() || titleInput === ticket.title) {
      setIsEditingTitle(false);
      return;
    }
    try {
      setTicket(prev => ({ ...prev, title: titleInput.trim() }));
      setIsEditingTitle(false);
      await ticketsService.updateTicket(id, { title: titleInput.trim() });
      fetchTicket();
    } catch (err) {
      console.error('Failed to update title:', err);
      fetchTicket();
    }
  };

  // Check SLA Status
  const isBreached = useMemo(() => {
    if (!ticket) return false;
    if (typeof ticket.is_breached === 'boolean') return ticket.is_breached;
    if (['resolved', 'closed'].includes(ticket.status)) return false;
    if (!ticket.deadline) return false;
    return new Date(ticket.deadline) < new Date();
  }, [ticket]);

  // Current user context
  const authContext = useContext(AuthContext);
  const currentUser = authContext?.user || authService.getCurrentUserSync();
  const currentUserId = currentUser?.id;
  const isOwner = isOrganizationOwner(currentUser, ticket);
  const isTicketViewer = isEffectiveProjectViewer(currentUser, ticket?.project || null);

  const currentStatus = (ticket?.status || 'open').toLowerCase();
  const isAssignee = ticket?.assignee_id === currentUserId;
  const isUnassigned = !ticket?.assignee_id;
  const ackStatus = (ticket?.ack_status || 'accepted').toLowerCase();
  const ackIsPending =
    ackStatus === 'pending' &&
    Boolean(ticket?.assignee_id) &&
    !['resolved', 'closed'].includes(currentStatus);
  const awaitingReassignment = Boolean(
    ticket?.awaiting_reassignment || (ackStatus === 'declined' && isUnassigned)
  );

  const awaitingSecondsLive = useMemo(() => {
    if (!ackIsPending) return 0;
    if (ticket?.assigned_at) {
      const startedMs = new Date(ticket.assigned_at).getTime();
      if (!Number.isNaN(startedMs)) {
        return Math.max(0, Math.floor((nowTick - startedMs) / 1000));
      }
    }
    return ticket?.awaiting_seconds ?? 0;
  }, [ackIsPending, ticket?.assigned_at, ticket?.awaiting_seconds, nowTick]);

  const ackIsOverdue = Boolean(
    ackIsPending &&
      (ticket?.is_overdue ||
        (ticket?.ack_limit_minutes != null && awaitingSecondsLive >= ticket.ack_limit_minutes * 60))
  );

  const assignedSinceLabel = useMemo(() => {
    if (!ticket?.assigned_at) return '';
    return new Date(ticket.assigned_at).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }, [ticket?.assigned_at]);
  const canEditTicket = canUserEditTicket(currentUser, ticket);
  const canChangeSeverity = canUserChangeTicketSeverity(currentUser, ticket);
  const validStatusTransitions = useMemo(
    () => getValidStatusTransitions(currentUser, ticket),
    [currentUser, ticket]
  );

  // Latest handoff determination
  const latestHandoff = useMemo(() => {
    if (!ticket?.handoffs || ticket.handoffs.length === 0) return null;
    return [...ticket.handoffs].sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
  }, [ticket?.handoffs]);

  const slaSnapshot = useMemo(() => getEffectiveSlaSnapshot(ticket), [ticket]);

  const intendedRecipientId = latestHandoff ? latestHandoff.to_user_id : ticket?.assignee_id;
  const handoffSenderId = latestHandoff ? latestHandoff.from_user_id : null;
  const isHandoffRecipient = Boolean(currentUserId && intendedRecipientId && currentUserId === intendedRecipientId);
  const isHandoffSender = Boolean(currentUserId && handoffSenderId && currentUserId === handoffSenderId);

  // -------------------------------------------------------------------------
  // Lifecycle Rules & Tooltip Computations (Backend Alignment)
  // -------------------------------------------------------------------------

  // 1. Acknowledge ticket assignment (preserves current non-terminal status)
  let acceptEnabled = false;
  let acceptDisabledReason = '';
  if (currentStatus === 'closed') {
    acceptDisabledReason = 'Closed tickets cannot be acknowledged.';
  } else if (currentStatus === 'resolved') {
    acceptDisabledReason = 'Resolved tickets cannot be acknowledged.';
  } else if (ackStatus === 'declined' || (!ticket?.assignee_id && ticket?.declined_by_id)) {
    acceptDisabledReason = 'Declined tickets must be reassigned before acknowledgment.';
  } else if (ackStatus === 'pending' && isAssignee) {
    acceptEnabled = true;
  } else if (currentStatus === 'open' && isUnassigned && ackStatus !== 'declined' && !ticket?.declined_by_id) {
    acceptEnabled = true;
  } else if (ackStatus === 'accepted') {
    acceptDisabledReason = 'Current assignment has already been acknowledged.';
  } else if (currentStatus === 'passed') {
    acceptDisabledReason = isHandoffSender
      ? 'You passed this ticket. Only the recipient can acknowledge it.'
      : `Passed to ${ticket?.assignee?.full_name || 'another colleague'}. Only the recipient can acknowledge it.`;
  } else {
    acceptDisabledReason = `Assigned to ${ticket?.assignee?.full_name || 'another member'}. Only the assigned user can acknowledge receipt.`;
  }

  // 1b. Start Work (open / passed -> in_progress, requires prior acknowledgment)
  let startWorkEnabled = false;
  let startWorkDisabledReason = '';
  if (currentStatus === 'open' || currentStatus === 'passed') {
    if (ackStatus === 'declined' || (!ticket?.assignee_id && ticket?.declined_by_id)) {
      startWorkDisabledReason = 'Declined ticket must be reassigned and acknowledged before starting work.';
    } else if (ackStatus === 'pending') {
      startWorkDisabledReason = isAssignee
        ? 'Acknowledge this assignment before starting work.'
        : 'Waiting for assignee acknowledgment before work can begin.';
    } else if (currentStatus === 'open' && isUnassigned) {
      startWorkDisabledReason = 'Claim and acknowledge this ticket before starting work.';
    } else if (currentStatus === 'open' && isAssignee && ackStatus === 'accepted') {
      startWorkEnabled = true;
    } else if (currentStatus === 'passed' && isHandoffRecipient && isAssignee && ackStatus === 'accepted') {
      startWorkEnabled = true;
    } else {
      startWorkDisabledReason = 'Only the acknowledged assignee can start work on this ticket.';
    }
  } else if (currentStatus === 'in_progress' || currentStatus === 'wip') {
    startWorkDisabledReason = 'Ticket is already in progress.';
  } else if (currentStatus === 'on_hold') {
    startWorkDisabledReason = 'Ticket is on hold. Use Resume work to continue.';
  } else if (currentStatus === 'closed') {
    startWorkDisabledReason = 'Closed tickets cannot be started.';
  } else if (currentStatus === 'resolved') {
    startWorkDisabledReason = 'Resolved tickets cannot be started.';
  }

  // 2. Pass to colleague (in_progress -> passed, only assignee)
  let passEnabled = false;
  let passDisabledReason = '';
  if (currentStatus === 'in_progress' || currentStatus === 'wip') {
    if (isAssignee) {
      passEnabled = true;
    } else {
      passDisabledReason = 'Only the current assignee can pass this ticket to a colleague.';
    }
  } else if (currentStatus === 'open') {
    passDisabledReason = "You can't pass an open ticket. Start work into In Progress first.";
  } else if (currentStatus === 'passed') {
    passDisabledReason = 'Ticket is already passed to a colleague. The recipient must acknowledge and start work first.';
  } else if (currentStatus === 'on_hold') {
    passDisabledReason = 'Resume this ticket from hold before passing it to a colleague.';
  } else if (currentStatus === 'closed') {
    passDisabledReason = 'Cannot pass a closed ticket.';
  } else if (currentStatus === 'resolved') {
    passDisabledReason = 'Cannot pass a resolved ticket.';
  }

  // 3. Put on hold (in_progress -> on_hold, only assignee)
  let holdEnabled = false;
  let holdDisabledReason = '';
  if (currentStatus === 'in_progress' || currentStatus === 'wip') {
    if (isAssignee) {
      holdEnabled = true;
    } else {
      holdDisabledReason = 'Only the current assignee can place this ticket on hold.';
    }
  } else if (currentStatus === 'on_hold') {
    holdDisabledReason = 'Ticket is already on hold.';
  } else if (currentStatus === 'open') {
    holdDisabledReason = 'Only in-progress tickets can be placed on hold.';
  } else if (currentStatus === 'passed') {
    holdDisabledReason = 'Passed tickets must enter In Progress via Start Work before placing on hold.';
  } else if (currentStatus === 'closed') {
    holdDisabledReason = 'Cannot place a closed ticket on hold.';
  } else if (currentStatus === 'resolved') {
    holdDisabledReason = 'Cannot place a resolved ticket on hold.';
  }

  // 4. Resume (on_hold -> in_progress: only assignee)
  let resumeEnabled = false;
  let resumeDisabledReason = '';
  if (currentStatus === 'on_hold') {
    if (isAssignee) {
      resumeEnabled = true;
    } else {
      resumeDisabledReason = 'Only the assigned user can resume work from on hold.';
    }
  } else if (currentStatus === 'passed') {
    resumeDisabledReason = 'Passed tickets use Acknowledge Assignment and Start Work, not Resume.';
  } else if (currentStatus === 'in_progress' || currentStatus === 'wip') {
    resumeDisabledReason = 'Ticket is already in progress.';
  } else if (currentStatus === 'open') {
    resumeDisabledReason = 'Open tickets use Start Work, not Resume.';
  } else if (currentStatus === 'closed') {
    resumeDisabledReason = 'Closed tickets cannot be resumed.';
  } else if (currentStatus === 'resolved') {
    resumeDisabledReason = 'Resolved tickets cannot be resumed.';
  }

  // 5 & 6. Verify & close / Close ticket (Owner, Manager, and Team Lead within authorized scope)
  const {
    canVerifyOrClose,
    isVerifyCloseEligible,
    closeEnabled,
    closeDisabledReason,
  } = getVerifyCloseActionState(currentUser, ticket, { isHandoffRecipient });

  // 7 & 8. Ticket-level Governance (Owner, or Manager / Team Lead who created the ticket)
  const {
    canGovern: canGovernTicket,
    reopenEnabled,
    reopenDisabledReason,
    reassignEnabled,
    reassignDisabledReason,
  } = getTicketGovernanceActionState(currentUser, ticket);

  // Helper to render action items with accessible tooltip
  const renderActionItem = ({
    label,
    icon,
    enabled,
    disabledReason,
    highlight = false,
    onClick,
  }) => {
    return (
      <div key={label} className="relative group">
        <button
          type="button"
          role="menuitem"
          disabled={!enabled}
          aria-disabled={!enabled}
          title={!enabled ? disabledReason : label}
          onClick={enabled ? onClick : undefined}
          className={`w-full text-left px-3 py-2 rounded-lg text-body-sm font-medium flex items-center justify-between transition-all ${
            highlight && enabled
              ? 'bg-status-resolved/15 text-status-resolved hover:bg-status-resolved/25 font-semibold'
              : enabled
              ? 'hover:bg-canvas-lavender text-text-primary'
              : 'opacity-40 cursor-not-allowed text-text-muted hover:bg-transparent'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="material-symbols-outlined text-lg shrink-0">{icon}</span>
            <span className="truncate">{label}</span>
          </div>
          {!enabled && (
            <span
              className="material-symbols-outlined text-xs text-text-muted shrink-0"
              title={disabledReason}
            >
              lock
            </span>
          )}
        </button>

        {/* Hover / Focus Tooltip for disabled reasons */}
        {!enabled && disabledReason && (
          <div
            role="tooltip"
            className="pointer-events-none absolute right-full top-1/2 -translate-y-1/2 mr-2 w-56 p-2 rounded-lg bg-inverse-surface text-inverse-on-surface text-xs shadow-xl opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity z-50 leading-relaxed font-normal"
          >
            {disabledReason}
            <div className="absolute top-1/2 -right-1 -translate-y-1/2 border-4 border-transparent border-l-inverse-surface" />
          </div>
        )}
      </div>
    );
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-96 text-text-secondary">
        <span className="material-symbols-outlined text-4xl animate-spin text-btn-primary mb-3">sync</span>
        <p className="font-label-md text-label-md">Loading ticket specifications...</p>
      </div>
    );
  }

  if (error || !ticket) {
    return (
      <div className="p-space-xl max-w-2xl mx-auto my-12 bg-surface-card rounded-xl shadow-sm text-center space-y-4">
        <span className="material-symbols-outlined text-5xl text-severity-blocker">error_outline</span>
        <h2 className="font-headline-md text-headline-md text-text-primary">Ticket Not Found</h2>
        <p className="font-body-md text-body-md text-text-secondary">{error || 'The requested ticket does not exist.'}</p>
        <button
          onClick={() => navigate('/workspace/tickets')}
          className="px-4 py-2 bg-btn-primary text-on-primary font-label-md text-label-md rounded-lg shadow-sm"
        >
          Return to Tickets
        </button>
      </div>
    );
  }

  const severityInfo = SEVERITY_CONFIG[ticket.severity] || SEVERITY_CONFIG.minor;
  const statusInfo = STATUS_CONFIG[ticket.status] || STATUS_CONFIG.open;

  // Status display label: "Passed to <name>" when passed, else standard label
  const displayStatusLabel = ticket.status === 'passed'
    ? `Passed to ${ticket.assignee?.full_name || ticket.assignee?.email || 'colleague'}`
    : (statusInfo.label || ticket.status);

  const ticketProjectId = ticket.project?.id || ticket.project_id || null;
  const ticketProjectName = ticket.project?.name || ticket.project?.title || null;
  const rcaRecord = ticket.rca_record || null;
  const rcaTrigger = rcaRecord?.root_cause || ticket.rca_trigger || null;
  const rcaMitigation = rcaRecord?.immediate_mitigation || ticket.rca_mitigation || null;
  const rcaActionItems =
    (Array.isArray(rcaRecord?.preventative_actions) && rcaRecord.preventative_actions.length > 0
      ? rcaRecord.preventative_actions.join('; ')
      : null) ||
    ticket.rca_action_items ||
    null;
  const hasRcaData = Boolean(rcaRecord || rcaTrigger || rcaMitigation || rcaActionItems);
  const rcaStatusLabel = rcaRecord?.status
    ? rcaRecord.status.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
    : hasRcaData
    ? 'Recorded'
    : 'Not Recorded';

  const showSlaAlertBanner = Boolean(
    ticket &&
      !slaBannerDismissed &&
      (slaSnapshot.isBreached || slaSnapshot.isApproaching)
  );
  const ticketAlertObj = showSlaAlertBanner
    ? {
        id: `${slaSnapshot.isBreached ? 'sla_breach' : 'sla_warning'}:${ticket.id}`,
        alert_type: slaSnapshot.isBreached ? 'sla_breach' : 'sla_warning',
        ticket_id: ticket.id,
        ticket_number: ticket.ticket_number,
        title: ticket.title,
        severity: ticket.severity,
        status: ticket.status,
        project_id: ticket.project_id,
        project_name: ticketProjectName,
        project_key: ticket.project?.key,
        assignee_name: ticket.assignee?.full_name || ticket.assignee?.email || null,
        deadline: slaSnapshot.resolutionDeadline,
        remaining_seconds: slaSnapshot.remainingSeconds,
        overrun_seconds: slaSnapshot.overrunSeconds,
        overrun_duration: ticket.sla_summary?.overrun_duration || ticket.overrun_duration,
        elapsed_pct: slaSnapshot.elapsedPct,
        message: slaSnapshot.isBreached
          ? `Resolution timeline for ${ticket.ticket_number} exceeded its target deadline.`
          : `${ticket.ticket_number} is approaching its resolution SLA deadline.`,
        target_route: `/workspace/tickets/${ticket.id}`,
        sla_summary: ticket.sla_summary,
      }
    : null;

  return (
    <div className="flex flex-col w-full min-h-screen bg-canvas-main pb-space-2xl">
      {/* SLA Warning / Breach Ambient Banner (Prompt 51) */}
      {ticketAlertObj && (
        <div className="px-space-lg pt-space-md max-w-7xl w-full mx-auto">
          <SlaAlertBanner
            alert={ticketAlertObj}
            onInspect={() => setShowSlaInspectModal(true)}
            onDismiss={slaSnapshot.isBreached ? undefined : () => setSlaBannerDismissed(true)}
          />
        </div>
      )}

      {/* Primary Workspace Content */}
      <div className="p-space-lg max-w-7xl w-full mx-auto space-y-space-lg">
        {/* Pending Acknowledgment Banner */}
        {ackIsPending && (
          <div
            role="status"
            aria-live="polite"
            className={`p-4 rounded-xl shadow-sm border flex flex-col sm:flex-row sm:items-center justify-between gap-4 ${
              ackIsOverdue
                ? 'bg-severity-blocker/10 border-severity-blocker/30'
                : 'bg-amber-500/10 border-amber-500/30'
            }`}
          >
            <div className="flex items-start gap-3 min-w-0">
              <div
                className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                  ackIsOverdue
                    ? 'bg-severity-blocker text-on-error'
                    : 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                }`}
              >
                <span className="material-symbols-outlined text-lg">
                  {ackIsOverdue ? 'schedule' : 'hourglass_top'}
                </span>
              </div>
              <div className="min-w-0">
                {isAssignee ? (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-label-lg text-label-lg font-bold text-text-primary">
                        Acknowledgment Required
                      </p>
                      {ackIsOverdue && (
                        <span className="px-2 py-0.5 rounded-full bg-severity-blocker text-on-error font-label-sm text-label-sm font-bold uppercase">
                          Overdue
                        </span>
                      )}
                    </div>
                    <p className="font-body-sm text-body-sm text-text-secondary mt-0.5">
                      {ticket.assigner?.full_name || ticket.assigner?.email
                        ? `Assigned by ${ticket.assigner.full_name || ticket.assigner.email} · `
                        : ''}
                      Awaiting for{' '}
                      <span className="font-mono font-semibold text-text-primary">
                        {formatAwaitingDuration(awaitingSecondsLive)}
                      </span>
                      {ticket.ack_limit_minutes != null ? ` (limit: ${ticket.ack_limit_minutes}m)` : ''}
                    </p>
                  </>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-label-lg text-label-lg font-bold text-text-primary">
                        {assignedSinceLabel
                          ? `Awaiting acknowledgment since ${assignedSinceLabel}`
                          : 'Awaiting acknowledgment'}
                      </p>
                      {ackIsOverdue && (
                        <span className="px-2 py-0.5 rounded-full bg-severity-blocker text-on-error font-label-sm text-label-sm font-bold uppercase">
                          Overdue
                        </span>
                      )}
                    </div>
                    <p className="font-body-sm text-body-sm text-text-secondary mt-0.5">
                      Assigned to {ticket.assignee?.full_name || ticket.assignee?.email || 'assignee'} · Elapsed:{' '}
                      <span className="font-mono font-semibold text-text-primary">
                        {formatAwaitingDuration(awaitingSecondsLive)}
                      </span>
                    </p>
                  </>
                )}
              </div>
            </div>

            {isAssignee && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleOpenDeclineModal}
                  disabled={isAccepting}
                  className="h-9 px-3.5 rounded-lg border border-severity-blocker/40 bg-surface-card hover:bg-severity-blocker/10 text-severity-blocker font-label-md text-label-md font-semibold transition-colors disabled:opacity-50"
                >
                  Decline Assignment
                </button>
                <button
                  type="button"
                  onClick={handleAcceptTicket}
                  disabled={isAccepting}
                  className="h-9 px-4 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-on-primary font-label-md text-label-md font-semibold shadow-sm transition-colors flex items-center gap-1.5 disabled:opacity-60"
                >
                  <span className="material-symbols-outlined text-base">check_circle</span>
                  <span>{isAccepting ? 'Acknowledging...' : 'Acknowledge Assignment'}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* Declined / Awaiting Reassignment Banner */}
        {awaitingReassignment && (
          <div
            data-testid="ticket-awaiting-reassignment-banner"
            className="p-4 rounded-xl border bg-amber-500/10 border-severity-blocker/35 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
          >
            <div className="flex items-start gap-3 min-w-0">
              <div className="w-9 h-9 rounded-lg bg-severity-blocker/15 text-severity-blocker flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-lg">assignment_return</span>
              </div>
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-label-lg text-label-lg font-bold text-text-primary">
                    Awaiting Reassignment
                  </p>
                  <span className="px-2 py-0.5 rounded-full bg-severity-blocker/15 text-severity-blocker font-label-sm text-[11px] font-bold uppercase">
                    Declined
                  </span>
                </div>
                <p className="font-body-sm text-body-sm text-text-secondary">
                  Declined by{' '}
                  <span className="font-semibold text-text-primary">
                    {ticket.declined_by?.full_name || ticket.declined_by?.email || 'previous assignee'}
                  </span>
                  {ticket.ack_at
                    ? ` on ${new Date(ticket.ack_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
                    : ''}
                  {ticket.decline_reason ? ` — "${ticket.decline_reason}"` : ''}
                </p>
              </div>
            </div>

            {reassignEnabled && (
              <button
                type="button"
                data-testid="ticket-reassign-banner-btn"
                onClick={() => setIsReassignModalOpen(true)}
                className="h-9 px-4 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md font-semibold shadow-sm transition-colors flex items-center gap-1.5 shrink-0 cursor-pointer"
              >
                <span className="material-symbols-outlined text-base">assignment_ind</span>
                <span>Reassign Ticket</span>
              </button>
            )}
          </div>
        )}

        {/* Error Notification Banner (Handles 403 & 409) */}
        {actionError && (
          <div
            role="alert"
            aria-live="polite"
            className="p-4 rounded-xl bg-error-container text-on-error-container font-body-sm text-body-sm flex items-start justify-between gap-3 shadow-md border border-severity-blocker/30 animate-in fade-in"
          >
            <div className="flex items-start gap-2.5">
              <span className="material-symbols-outlined text-xl text-severity-blocker shrink-0 mt-0.5">
                error
              </span>
              <div>
                <p className="font-semibold text-text-primary">Action Failed</p>
                <p className="text-text-secondary mt-0.5">{actionError}</p>
                <p className="text-xs text-text-muted mt-1">Ticket state has been refreshed from the server.</p>
              </div>
            </div>
            <button
              onClick={() => setActionError(null)}
              className="p-1 rounded-md text-text-muted hover:text-text-primary hover:bg-canvas-lavender transition-colors"
              aria-label="Dismiss error notification"
            >
              <span className="material-symbols-outlined text-base">close</span>
            </button>
          </div>
        )}

        {/* Header & Action Row */}
        <div className="bg-surface-card rounded-xl p-space-lg shadow-sm space-y-space-md">
          {/* Breadcrumb + Ticket ID + Tags */}
          <div className="flex flex-wrap items-center justify-between gap-space-md">
            <div className="flex flex-wrap items-center gap-2 text-text-secondary">
              <div className="flex items-center gap-1.5 font-label-md text-label-md text-text-muted">
                <Link to="/workspace/tickets" className="hover:text-primary cursor-pointer transition-colors">
                  Tickets
                </Link>
                <span className="material-symbols-outlined text-xs">chevron_right</span>
                <span className="text-primary font-bold">{ticket.ticket_number}</span>
              </div>
              <span className="text-text-muted text-xs">•</span>

              {/* Severity Pill */}
              <div className={`flex items-center gap-1 px-2.5 py-0.5 rounded-full ${severityInfo.bgBadge} ${severityInfo.textBadge} font-label-sm text-label-sm font-semibold capitalize`}>
                <span className={`w-1.5 h-1.5 rounded-full ${severityInfo.dot}`}></span>
                {severityInfo.shortLabel}
              </div>

              {/* Status Pill (Displays "Passed to <name>" when passed) */}
              <div className={`flex items-center gap-1 px-2.5 py-0.5 rounded-full ${statusInfo.bg} ${statusInfo.text} font-label-sm text-label-sm font-semibold`}>
                <span className={`w-1.5 h-1.5 rounded-full ${statusInfo.dot}`}></span>
                <span>{displayStatusLabel}</span>
              </div>

              {ticketProjectName && (
                ticketProjectId ? (
                  <Link
                    to={`/workspace/projects/${ticketProjectId}/overview`}
                    className="px-2 py-0.5 rounded-md bg-canvas-lavender text-text-secondary hover:text-primary font-label-sm text-label-sm font-medium transition-colors"
                  >
                    {ticketProjectName}
                  </Link>
                ) : (
                  <span className="px-2 py-0.5 rounded-md bg-canvas-lavender text-text-secondary font-label-sm text-label-sm font-medium">
                    {ticketProjectName}
                  </span>
                )
              )}
            </div>

            {/* Quick Top Actions */}
            <div className="flex flex-wrap items-center gap-space-xs relative">
              {canEditTicket && (
                <button
                  type="button"
                  onClick={() => setIsEditModalOpen(true)}
                  className="h-9 px-3.5 rounded-lg bg-canvas-lavender hover:bg-surface-container text-text-primary font-label-md text-label-md flex items-center gap-1.5 transition-colors shadow-sm"
                >
                  <span className="material-symbols-outlined text-base">edit</span>
                  <span>Edit</span>
                </button>
              )}

              {startWorkEnabled && (
                <button
                  type="button"
                  data-testid="ticket-start-work-btn"
                  onClick={handleStartWork}
                  disabled={isStartingWork}
                  className="h-9 px-3.5 rounded-lg bg-status-wip hover:opacity-95 text-on-primary font-label-md text-label-md flex items-center gap-1.5 transition-colors shadow-sm font-semibold disabled:opacity-60 cursor-pointer"
                >
                  <span className="material-symbols-outlined text-base">play_circle</span>
                  <span>{isStartingWork ? 'Starting...' : 'Start Work'}</span>
                </button>
              )}

              {validStatusTransitions.length > 0 && (
                <button
                  type="button"
                  onClick={() => setIsStatusModalOpen(true)}
                  className="h-9 px-3.5 rounded-lg bg-canvas-lavender hover:bg-surface-container text-text-primary font-label-md text-label-md flex items-center gap-1.5 transition-colors shadow-sm"
                >
                  <span className="material-symbols-outlined text-base">published_with_changes</span>
                  <span>Status</span>
                </button>
              )}

              {/* Lifecycle Actions Dropdown (Replaces free Change Status dropdown) */}
              <div className="relative inline-block" ref={actionMenuRef}>
                <button
                  type="button"
                  id="ticket-actions-trigger"
                  aria-haspopup="menu"
                  aria-expanded={isActionMenuOpen}
                  onClick={() => setIsActionMenuOpen((prev) => !prev)}
                  className="h-9 px-3.5 rounded-lg bg-btn-primary hover:bg-btn-primary/90 text-on-primary font-label-md text-label-md flex items-center gap-1.5 transition-colors shadow-sm font-semibold"
                >
                  <span className="material-symbols-outlined text-base">bolt</span>
                  <span>Actions</span>
                  <span className="material-symbols-outlined text-xs">
                    {isActionMenuOpen ? 'expand_less' : 'expand_more'}
                  </span>
                </button>

                {isActionMenuOpen && (
                  <div
                    role="menu"
                    aria-labelledby="ticket-actions-trigger"
                    className="absolute right-0 mt-1 w-64 bg-surface-card rounded-xl shadow-xl border border-border-subtle p-1.5 z-40 animate-in fade-in zoom-in-95 duration-150 space-y-1"
                  >
                    <div className="px-2.5 py-1 text-[11px] font-bold text-text-muted uppercase tracking-wider border-b border-border-subtle pb-1">
                      Available Actions
                    </div>

                    {/* Acknowledge assignment */}
                    {renderActionItem({
                      label: isAccepting ? 'Acknowledging...' : 'Acknowledge Assignment',
                      icon: 'check_circle',
                      enabled: acceptEnabled && !isAccepting,
                      disabledReason: isAccepting ? 'Acknowledgment in progress...' : acceptDisabledReason,
                      onClick: handleAcceptTicket,
                    })}

                    {/* Decline assignment (pending only) */}
                    {ackIsPending && isAssignee && renderActionItem({
                      label: 'Decline Assignment',
                      icon: 'cancel',
                      enabled: !isAccepting && !declineSubmitting,
                      disabledReason: '',
                      onClick: () => {
                        setIsActionMenuOpen(false);
                        handleOpenDeclineModal();
                      },
                    })}

                    {/* Start Work (open / passed after acknowledgment) */}
                    {renderActionItem({
                      label: isStartingWork ? 'Starting work...' : 'Start Work',
                      icon: 'play_circle',
                      enabled: startWorkEnabled && !isStartingWork,
                      disabledReason: isStartingWork ? 'Starting work...' : startWorkDisabledReason,
                      onClick: handleStartWork,
                    })}

                    {/* Pass to colleague */}
                    {renderActionItem({
                      label: 'Pass to colleague',
                      icon: 'forward',
                      enabled: passEnabled,
                      disabledReason: passDisabledReason,
                      onClick: () => {
                        setIsActionMenuOpen(false);
                        setIsPassModalOpen(true);
                      },
                    })}

                    {/* Put on hold */}
                    {renderActionItem({
                      label: 'Put on hold',
                      icon: 'pause_circle',
                      enabled: holdEnabled,
                      disabledReason: holdDisabledReason,
                      onClick: () => {
                        setIsActionMenuOpen(false);
                        setIsHoldModalOpen(true);
                      },
                    })}

                    {/* Resume work */}
                    {renderActionItem({
                      label: 'Resume work',
                      icon: 'play_arrow',
                      enabled: resumeEnabled,
                      disabledReason: resumeDisabledReason,
                      onClick: handleResumeTicket,
                    })}

                    {/* Governance Actions Section */}
                    {(canVerifyOrClose || canGovernTicket) && (
                      <div className="px-2.5 pt-2 py-0.5 text-[11px] font-bold text-text-muted uppercase tracking-wider border-t border-border-subtle">
                        Governance Actions
                      </div>
                    )}

                    {/* Verify & close (Owner, Manager, and Team Lead when eligible) */}
                    {canVerifyOrClose && isVerifyCloseEligible &&
                      renderActionItem({
                        label: 'Verify & close',
                        icon: 'verified',
                        enabled: true,
                        disabledReason: '',
                        highlight: true,
                        onClick: () => {
                          setIsActionMenuOpen(false);
                          setIsVerifyCloseModalOpen(true);
                        },
                      })}

                    {/* Close ticket (Owner, Manager, and Team Lead when not in verify & close mode) */}
                    {canVerifyOrClose && !isVerifyCloseEligible &&
                      renderActionItem({
                        label: 'Close ticket',
                        icon: 'close_fullscreen',
                        enabled: closeEnabled,
                        disabledReason: closeDisabledReason,
                        onClick: () => {
                          setIsActionMenuOpen(false);
                          setIsCloseModalOpen(true);
                        },
                      })}

                    {/* Reopen ticket (Owner, or Creator Manager / Team Lead) */}
                    {canGovernTicket &&
                      renderActionItem({
                        label: 'Reopen ticket',
                        icon: 'restart_alt',
                        enabled: reopenEnabled,
                        disabledReason: reopenDisabledReason,
                        onClick: () => {
                          setIsActionMenuOpen(false);
                          setIsReopenModalOpen(true);
                        },
                      })}

                    {/* Reassign (Owner, or Creator Manager / Team Lead; any ticket that is not closed) */}
                    {canGovernTicket &&
                      renderActionItem({
                        label: isOwner ? 'Reassign (Owner)' : 'Reassign ticket',
                        icon: 'assignment_ind',
                        enabled: reassignEnabled,
                        disabledReason: reassignDisabledReason,
                        onClick: () => {
                          setIsActionMenuOpen(false);
                          setIsReassignModalOpen(true);
                        },
                      })}
                  </div>
                )}
              </div>

              {/* Change Severity Modal Trigger (No direct dropdown bypass) */}
              {canChangeSeverity && (
                <button
                  type="button"
                  onClick={() => setIsSeverityModalOpen(true)}
                  className="h-9 px-3.5 rounded-lg bg-canvas-lavender hover:bg-surface-container text-text-primary font-label-md text-label-md flex items-center gap-1.5 transition-colors shadow-sm"
                >
                  <span className="material-symbols-outlined text-base">priority_high</span>
                  <span>Severity</span>
                </button>
              )}

              {/* Back to list */}
              <button
                type="button"
                onClick={() => navigate('/workspace/tickets')}
                className="h-9 px-3 rounded-lg bg-canvas-lavender hover:bg-surface-container text-text-secondary flex items-center justify-center transition-colors shadow-sm"
                title="Return to tickets list"
              >
                <span className="material-symbols-outlined text-lg">close</span>
              </button>
            </div>
          </div>

          {/* Main Ticket Title & Editable Row */}
          <div className="flex items-start justify-between gap-space-md pt-space-xs">
            <div className="flex items-baseline gap-space-sm group flex-1">
              {isEditingTitle ? (
                <div className="flex items-center gap-2 w-full max-w-2xl">
                  <input
                    type="text"
                    value={titleInput}
                    onChange={(e) => setTitleInput(e.target.value)}
                    className="w-full text-headline-lg font-headline-lg text-text-primary px-3 py-1 bg-canvas-lavender rounded-lg border border-primary outline-none"
                    autoFocus
                  />
                  <button
                    onClick={handleSaveTitle}
                    className="px-3 py-1.5 bg-btn-primary text-on-primary rounded-lg font-label-sm text-label-sm"
                  >
                    Save
                  </button>
                  <button
                    onClick={() => {
                      setTitleInput(ticket.title);
                      setIsEditingTitle(false);
                    }}
                    className="px-3 py-1.5 bg-canvas-lavender text-text-secondary rounded-lg font-label-sm text-label-sm"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <>
                  <h1 className="font-headline-lg text-headline-lg text-text-primary tracking-tight">
                    {ticket.title}
                  </h1>
                  {canEditTicket && (
                    <button
                      onClick={() => setIsEditingTitle(true)}
                      className="p-1 text-text-muted hover:text-primary transition-colors opacity-80 group-hover:opacity-100"
                      title="Edit title"
                    >
                      <span className="material-symbols-outlined text-lg">edit</span>
                    </button>
                  )}
                </>
              )}
            </div>

            <div className="hidden xl:flex items-center gap-3 shrink-0 text-text-secondary font-body-sm text-body-sm bg-canvas-lavender/60 px-3 py-1.5 rounded-lg">
              <span className="flex items-center gap-1">
                <span className="material-symbols-outlined text-base text-text-muted">schedule</span>
                Created: {new Date(ticket.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </span>
              <SlaTimerPill ticket={ticket} />
            </div>
          </div>
        </div>

        {/* Asymmetric Bento Grid: Left (Technical Context & Feed) | Right (Metadata, Attachments, Audit Log) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-space-lg items-start">
          {/* LEFT COLUMN: 8 Columns */}
          <div className="lg:col-span-8 space-y-space-lg">
            {/* SLA Milestone Flow & Dual-Timer Bar (Prompt 49) */}
            <SlaDetailBar ticket={ticket} />

            {/* Root Cause Analysis (RCA) Container */}
            <div className="bg-surface-card rounded-xl p-space-lg shadow-sm space-y-space-md">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="w-7 h-7 rounded-lg bg-primary-container text-on-primary-container flex items-center justify-center">
                    <span className="material-symbols-outlined text-base">clinical_notes</span>
                  </span>
                  <div>
                    <h3 className="font-headline-sm text-headline-sm text-text-primary">Formal Root Cause Analysis (RCA)</h3>
                    <span className="font-body-sm text-body-sm text-text-muted">Distinct from informal triage chatter</span>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {Number(rcaRecord?.current_version || 0) > 0 && (
                    <span className="px-2 py-0.5 rounded-md bg-surface-container text-primary font-mono text-xs font-bold">
                      v{rcaRecord.current_version}
                    </span>
                  )}
                  <span
                    className={`px-2.5 py-0.5 rounded-full font-label-sm text-label-sm font-semibold ${
                      rcaRecord
                        ? getRcaStatusMeta(rcaRecord.status).badgeClass
                        : hasRcaData
                        ? 'bg-status-on-hold/15 text-status-on-hold'
                        : 'bg-canvas-lavender text-text-secondary'
                    }`}
                  >
                    {rcaStatusLabel}
                  </span>
                  {rcaRecord?.id && (
                    <Link
                      to={`/workspace/rca/${rcaRecord.id}`}
                      className="px-3 py-1 rounded-lg bg-surface-container hover:bg-surface-container-high text-primary font-label-sm text-label-sm font-semibold transition-colors"
                    >
                      View Full RCA →
                    </Link>
                  )}
                </div>
              </div>
              {hasRcaData ? (
                <div className="p-space-md rounded-xl bg-canvas-lavender/60 space-y-3 font-body-sm text-body-sm text-text-primary">
                  {rcaRecord?.title && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-border-subtle/70">
                      <span className="font-label-md text-label-md text-text-primary font-bold">
                        {rcaRecord.title}
                      </span>
                      <div className="flex items-center gap-3 text-xs text-text-muted">
                        {rcaRecord.author_name && <span>Author: {rcaRecord.author_name}</span>}
                        {rcaRecord.approved_by_name && (
                          <span className="text-status-resolved font-medium">
                            Approved by {rcaRecord.approved_by_name}
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                  <div>
                    <span className="font-label-md text-label-md text-text-primary font-bold">Root Cause / Trigger:</span>
                    <p className="text-text-secondary mt-0.5 whitespace-pre-wrap">
                      {rcaTrigger || 'Not recorded'}
                    </p>
                  </div>
                  <div>
                    <span className="font-label-md text-label-md text-text-primary font-bold">Immediate Mitigation:</span>
                    <p className="text-text-secondary mt-0.5 whitespace-pre-wrap">
                      {rcaMitigation || 'Not recorded'}
                    </p>
                  </div>
                  <div>
                    <span className="font-label-md text-label-md text-text-primary font-bold">Preventive Actions:</span>
                    <p className="text-text-secondary mt-0.5 whitespace-pre-wrap">
                      {rcaActionItems || 'Not recorded'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border-subtle/70">
                    <span className="text-xs text-text-muted">
                      {Array.isArray(rcaRecord?.five_whys) && rcaRecord.five_whys.length > 0
                        ? `${rcaRecord.five_whys.length} Five Whys steps recorded`
                        : 'No Five Whys steps recorded yet'}
                    </span>
                    <div className="flex items-center gap-2">
                      {rcaRecord &&
                        canUserEditRca(currentUser, rcaRecord, ticket.project) && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingTicketRca({
                                ...rcaRecord,
                                ticket_id: ticket.id,
                                ticket_number: ticket.ticket_number,
                                ticket_title: ticket.title,
                                project_name: ticketProjectName,
                                project_key: ticket.project?.key,
                              });
                              setIsRcaModalOpen(true);
                            }}
                            className="px-3 py-1.5 rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-sm text-label-sm font-semibold"
                          >
                            Edit Draft RCA
                          </button>
                        )}
                      {!rcaRecord && !isTicketViewer && (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingTicketRca(null);
                            setIsRcaModalOpen(true);
                          }}
                          className="px-3 py-1.5 rounded-lg bg-btn-primary text-on-primary font-label-sm text-label-sm font-semibold hover:bg-primary-hover"
                        >
                          Create Formal RCA
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="p-space-md rounded-xl bg-canvas-lavender/60 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 font-body-sm text-body-sm">
                  <p className="text-text-secondary">
                    No formal Root Cause Analysis (RCA) has been recorded for this ticket yet.
                  </p>
                  <div className="flex items-center gap-3 shrink-0">
                    {!isTicketViewer && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingTicketRca(null);
                          setIsRcaModalOpen(true);
                        }}
                        className="px-3.5 py-1.5 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-sm text-label-sm font-semibold transition-colors"
                      >
                        Create Formal RCA
                      </button>
                    )}
                    <Link
                      to="/workspace/rca"
                      className="font-label-md text-label-md text-primary font-semibold hover:underline shrink-0"
                    >
                      Open RCA Workspace →
                    </Link>
                  </div>
                </div>
              )}
            </div>

            {/* Handoff History Timeline */}
            <TicketHandoffTimeline
              ticketId={id}
              initialHandoffs={ticket.handoffs || EMPTY_HANDOFFS}
              skipInitialFetch
            />

            {/* Assignment & Acknowledgment Cycles History */}
            {Array.isArray(ticket.assignment_histories) && ticket.assignment_histories.length > 0 && (
              <div
                data-testid="ticket-assignment-cycles"
                className="bg-surface-card rounded-xl p-space-lg shadow-sm space-y-space-sm"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="material-symbols-outlined text-primary text-xl">assignment_turned_in</span>
                    <h3 className="font-headline-sm text-headline-sm text-text-primary">
                      Assignment &amp; Acknowledgment History
                    </h3>
                  </div>
                  <span className="px-2 py-0.5 rounded-full bg-canvas-lavender text-text-secondary font-label-sm text-label-sm font-semibold">
                    {ticket.assignment_histories.length} cycle{ticket.assignment_histories.length === 1 ? '' : 's'}
                  </span>
                </div>

                <div className="divide-y divide-border-subtle/60">
                  {ticket.assignment_histories.map((cyc) => {
                    const outcomeLower = String(cyc.outcome || 'pending').toLowerCase();
                    const outcomeBadge =
                      outcomeLower === 'accepted'
                        ? 'bg-status-resolved/15 text-status-resolved'
                        : outcomeLower === 'declined'
                        ? 'bg-severity-blocker/15 text-severity-blocker'
                        : outcomeLower === 'pending'
                        ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        : 'bg-surface-container text-text-muted';
                    return (
                      <div key={cyc.id} className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono font-semibold text-text-muted">
                              Cycle #{cyc.cycle_number}
                            </span>
                            <span className="font-semibold text-text-primary">
                              {cyc.assignee?.full_name || cyc.assignee?.email || 'Member'}
                            </span>
                            <span className={`px-2 py-0.5 rounded-full font-semibold capitalize ${outcomeBadge}`}>
                              {outcomeLower}
                            </span>
                            {cyc.was_overdue && (
                              <span className="px-2 py-0.5 rounded-full bg-severity-blocker/15 text-severity-blocker font-semibold">
                                Overdue
                              </span>
                            )}
                          </div>
                          {cyc.decline_reason && (
                            <p className="text-text-secondary">
                              Decline reason: <span className="text-text-primary">{cyc.decline_reason}</span>
                            </p>
                          )}
                        </div>
                        <div className="text-text-muted font-mono shrink-0 text-[11px]">
                          {cyc.assigned_at
                            ? `Assigned ${new Date(cyc.assigned_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
                            : ''}
                          {cyc.responded_at
                            ? ` • ${outcomeLower === 'declined' ? 'Declined' : 'Responded'} ${new Date(cyc.responded_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
                            : ''}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Discussion & Triage Feed */}
            <div className="bg-surface-card rounded-xl p-space-lg shadow-sm space-y-space-lg">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-primary text-xl">forum</span>
                  <h3 className="font-headline-sm text-headline-sm text-text-primary">Discussion &amp; Triage Feed</h3>
                  <span className="px-2 py-0.5 rounded-full bg-canvas-lavender text-text-secondary font-label-sm text-label-sm font-semibold">
                    {ticket.comments?.length || 0} items
                  </span>
                </div>
              </div>

              {/* Feed items */}
              <TicketCommentFeed
                comments={ticket.comments}
                ticketId={id}
                onAttachmentDeleted={fetchTicket}
              />

              {/* Comment Composer */}
              {!isTicketViewer && (
                <TicketCommentBox
                  ticketId={id}
                  onCommentAdded={fetchTicket}
                  canPostInternal={canUserPostInternalComment(currentUser, ticket)}
                />
              )}
            </div>
          </div>

          {/* RIGHT COLUMN: 4 Columns (Metadata, Artifacts, Audit Trail) */}
          <div className="lg:col-span-4 space-y-space-lg">
            {/* Related Task Card */}
            <RelatedTaskCard
              ticket={ticket}
              canEdit={canEditTicket}
              onTicketUpdated={(updated) => {
                setTicket(updated);
                fetchTicket();
              }}
            />

            {/* Structured Metadata Card */}
            <div className="bg-surface-card rounded-xl p-space-lg shadow-sm space-y-space-md">
              <div className="flex items-center justify-between border-b border-border-subtle pb-space-sm">
                <h2 className="font-headline-sm text-headline-sm text-text-primary flex items-center gap-2">
                  <span className="material-symbols-outlined text-primary text-xl">info</span>
                  Ticket Metadata
                </h2>
              </div>
              <div className="space-y-space-md font-body-sm text-body-sm">
                {/* Current Status */}
                <div className="flex items-center justify-between">
                  <span className="text-text-secondary">Current Status</span>
                  <span className={`px-2.5 py-0.5 rounded-full ${statusInfo.bg} ${statusInfo.text} font-label-sm text-label-sm font-semibold flex items-center gap-1`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${statusInfo.dot}`}></span>
                    <span>{displayStatusLabel}</span>
                  </span>
                </div>

                {/* Reported By */}
                <div className="flex items-center justify-between">
                  <span className="text-text-secondary">Reported By</span>
                  <div className="flex items-center gap-2">
                    <div className="w-6 h-6 rounded-full bg-secondary-container text-on-secondary-container flex items-center justify-center font-label-sm text-label-sm font-semibold">
                      {ticket.reporter?.full_name ? ticket.reporter.full_name.slice(0, 2).toUpperCase() : '?'}
                    </div>
                    <span className="font-label-md text-label-md text-text-primary">
                      {ticket.reporter?.full_name || 'Unknown'}
                    </span>
                  </div>
                </div>

                {/* Assigned To (Kept in sync) */}
                <div className="flex items-center justify-between">
                  <span className="text-text-secondary">Assigned To</span>
                  <div className="flex items-center gap-2">
                    <div className="w-6 h-6 rounded-full bg-primary-container text-on-primary-container flex items-center justify-center font-label-sm text-label-sm font-semibold">
                      {ticket.assignee?.full_name ? ticket.assignee.full_name.slice(0, 2).toUpperCase() : 'UN'}
                    </div>
                    <span className="font-label-md text-label-md text-text-primary font-medium">
                      {awaitingReassignment
                        ? 'Unassigned (Awaiting Reassignment)'
                        : ticket.assignee?.full_name || 'Unassigned'}
                    </span>
                  </div>
                </div>

                {/* Acknowledgment Status */}
                <div className="flex items-center justify-between">
                  <span className="text-text-secondary">Acknowledgment</span>
                  <span
                    className={`font-label-sm text-label-sm font-semibold ${
                      ackStatus === 'declined'
                        ? 'text-severity-blocker'
                        : ackStatus === 'pending'
                        ? 'text-amber-700 dark:text-amber-300'
                        : 'text-status-resolved'
                    }`}
                  >
                    {ackStatus === 'declined'
                      ? 'Declined'
                      : ackStatus === 'pending'
                      ? 'Pending'
                      : ticket.ack_at
                      ? `Accepted (${new Date(ticket.ack_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })})`
                      : 'Accepted'}
                  </span>
                </div>

                {/* Work Started */}
                <div className="flex items-center justify-between">
                  <span className="text-text-secondary">Work Started</span>
                  <span className="font-mono text-text-primary">
                    {ticket.work_started_at
                      ? new Date(ticket.work_started_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })
                      : 'Not started'}
                  </span>
                </div>

                {/* Project */}
                <div className="flex items-center justify-between gap-3">
                  <span className="text-text-secondary shrink-0">Project</span>
                  {ticketProjectId && ticketProjectName ? (
                    <Link
                      to={`/workspace/projects/${ticketProjectId}/overview`}
                      className="font-label-md text-label-md text-primary font-semibold hover:underline text-right truncate"
                    >
                      {ticketProjectName}
                    </Link>
                  ) : (
                    <span className="font-label-md text-label-md text-text-muted italic text-right">
                      {ticketProjectName || 'No project associated'}
                    </span>
                  )}
                </div>

                {/* Created Time */}
                <div className="flex items-center justify-between">
                  <span className="text-text-secondary">Created Date</span>
                  <span className="font-mono text-text-primary">
                    {new Date(ticket.created_at).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}
                  </span>
                </div>

                {/* Last Updated */}
                <div className="flex items-center justify-between">
                  <span className="text-text-secondary">Last Updated</span>
                  <span className="font-mono text-status-wip font-semibold">
                    {ticket.updated_at
                      ? new Date(ticket.updated_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                      : ticket.created_at
                      ? new Date(ticket.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                      : '—'}
                  </span>
                </div>

                {/* Expected Deadline */}
                <div className="flex items-center justify-between">
                  <span className="text-text-secondary">Target Deadline</span>
                  <span className={`font-mono font-bold ${isBreached ? 'text-severity-blocker' : 'text-text-primary'}`}>
                    {ticket.deadline ? new Date(ticket.deadline).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : 'None'}
                  </span>
                </div>

                {/* Severity */}
                <div className="flex items-center justify-between">
                  <span className="text-text-secondary">Severity Tier</span>
                  <span className={`px-2 py-0.5 rounded ${severityInfo.bgBadge} ${severityInfo.textBadge} font-label-sm text-label-sm font-bold uppercase`}>
                    {severityInfo.shortLabel}
                  </span>
                </div>
              </div>
            </div>

            {/* Attachments & Artifacts */}
            <TicketAttachmentsCard
              ticketId={id}
              project={ticket.project}
              canUpload={!isTicketViewer}
              initialAttachments={ticket.attachments || EMPTY_ATTACHMENTS}
              onAttachmentChange={fetchTicket}
              skipInitialFetch
            />

            {/* Audit Log & Event Trail */}
            <div className="bg-surface-card rounded-xl p-space-lg shadow-sm space-y-space-md">
              <div className="flex items-center justify-between border-b border-border-subtle pb-space-sm">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-primary text-xl">history</span>
                  <h2 className="font-headline-sm text-headline-sm text-text-primary">Audit Log &amp; Event Trail</h2>
                </div>
                <span className="font-label-sm text-label-sm text-text-muted">Live Stream</span>
              </div>

              <div className="space-y-space-md relative before:absolute before:left-3 before:top-2 before:bottom-2 before:w-0.5 before:bg-canvas-lavender">
                {(!ticket.activities || ticket.activities.length === 0) ? (
                  <p className="text-xs text-text-muted py-2 pl-6">No historical audit logs recorded yet.</p>
                ) : (
                  ticket.activities.map((act) => (
                    <div key={act.id} className="flex items-start gap-3 relative">
                      <div className="w-6 h-6 rounded-full bg-btn-primary text-on-primary flex items-center justify-center shrink-0 z-10 shadow-sm">
                        <span className="material-symbols-outlined text-xs">sync_alt</span>
                      </div>
                      <div className="space-y-1 min-w-0">
                        <p className="font-body-sm text-body-sm text-text-primary leading-tight">
                          <strong className="font-semibold">{act.action}</strong>:{' '}
                          {act.action === 'reassigned' && (act.new_value?.startsWith('usr_') || act.old_value?.startsWith('usr_'))
                            ? `Reassigned to ${ticket.assignee?.full_name || ticket.assignee?.display_name || 'team member'}`
                            : (act.new_value?.includes('usr_') || act.old_value?.includes('usr_'))
                              ? (act.new_value || act.old_value || 'Lifecycle update').replace(/usr_[a-zA-Z0-9_-]+/g, ticket.assignee?.full_name || 'team member')
                              : (act.new_value || act.old_value || 'Lifecycle update')}
                        </p>
                        <p className="font-mono text-xs text-text-muted">
                          {new Date(act.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} • {act.actor?.full_name || act.actor?.display_name || 'User Action'}
                        </p>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ===================================================================== */}
      {/* Action Modals */}
      {/* ===================================================================== */}

      {/* Edit Ticket Modal (Prompt 42) */}
      <EditTicketModal
        isOpen={isEditModalOpen}
        onClose={() => setIsEditModalOpen(false)}
        ticket={ticket}
        onUpdated={(updated) => {
          setTicket(updated);
          fetchTicket();
        }}
      />

      {/* Status Change Modal (Prompt 43) */}
      <StatusChangeModal
        isOpen={isStatusModalOpen}
        onClose={() => setIsStatusModalOpen(false)}
        ticket={ticket}
        onUpdated={(updated) => {
          setTicket(updated);
          fetchTicket();
        }}
        onError={(msg) => {
          setActionError(msg);
          fetchTicket();
        }}
      />

      {/* Severity Change Modal (Prompt 44) */}
      <SeverityChangeModal
        isOpen={isSeverityModalOpen}
        onClose={() => setIsSeverityModalOpen(false)}
        ticket={ticket}
        onUpdated={(updated) => {
          setTicket(updated);
          fetchTicket();
        }}
        onError={(msg) => {
          setActionError(msg);
          fetchTicket();
        }}
      />

      {/* Pass to Colleague Modal (Manual Handover) */}
      <PassOrReassignModal
        isOpen={isPassModalOpen}
        onClose={() => setIsPassModalOpen(false)}
        ticket={ticket}
        mode="pass"
        onSuccess={(updated) => {
          setTicket(updated);
          fetchTicket();
        }}
        onError={(msg) => {
          setActionError(msg);
        }}
      />

      {/* Governance Reassign Modal (Prompt 45) */}
      <ReassignTicketModal
        isOpen={isReassignModalOpen}
        onClose={() => setIsReassignModalOpen(false)}
        ticket={ticket}
        onSuccess={(updated) => {
          setTicket(updated);
          fetchTicket();
        }}
        onError={(msg) => {
          setActionError(msg);
        }}
      />

      {/* Put on Hold Modal */}
      <HoldTicketModal
        isOpen={isHoldModalOpen}
        onClose={() => setIsHoldModalOpen(false)}
        ticket={ticket}
        onSuccess={(updated) => {
          setTicket(updated);
          fetchTicket();
        }}
        onError={(msg) => {
          setActionError(msg);
          fetchTicket();
        }}
      />

      {/* Verify & Close Modal (Owner Only) */}
      <CloseTicketModal
        isOpen={isVerifyCloseModalOpen}
        onClose={() => setIsVerifyCloseModalOpen(false)}
        ticket={ticket}
        isVerifyClose={true}
        onUpdated={(updated) => {
          setTicket(updated);
          fetchTicket();
        }}
        onError={(msg) => {
          setActionError(msg);
          fetchTicket();
        }}
      />

      {/* Close Ticket Modal (Owner Only) */}
      <CloseTicketModal
        isOpen={isCloseModalOpen}
        onClose={() => setIsCloseModalOpen(false)}
        ticket={ticket}
        isVerifyClose={false}
        onUpdated={(updated) => {
          setTicket(updated);
          fetchTicket();
        }}
        onError={(msg) => {
          setActionError(msg);
          fetchTicket();
        }}
      />

      {/* Reopen Ticket Modal (Owner Only) */}
      <ReopenTicketModal
        isOpen={isReopenModalOpen}
        onClose={() => setIsReopenModalOpen(false)}
        ticket={ticket}
        onUpdated={(updated) => {
          setTicket(updated);
          fetchTicket();
        }}
        onError={(msg) => {
          setActionError(msg);
          fetchTicket();
        }}
      />

      {/* Formal RCA Create / Edit Modal */}
      <RcaFormModal
        isOpen={isRcaModalOpen}
        onClose={() => {
          setIsRcaModalOpen(false);
          setEditingTicketRca(null);
        }}
        existingRca={editingTicketRca}
        preselectedTicket={
          editingTicketRca
            ? null
            : {
                id: ticket.id,
                ticket_number: ticket.ticket_number,
                title: ticket.title,
                severity: ticket.severity,
                created_at: ticket.created_at,
                project_id: ticketProjectId,
                project_name: ticketProjectName,
                project_key: ticket.project?.key,
                rca_trigger: ticket.rca_trigger,
                rca_mitigation: ticket.rca_mitigation,
                rca_action_items: ticket.rca_action_items,
              }
        }
        onSuccess={() => {
          fetchTicket();
        }}
      />

      {/* Decline Ticket Handover Modal */}
      <Modal
        isOpen={isDeclineModalOpen}
        onClose={() => {
          if (!declineSubmitting) {
            setIsDeclineModalOpen(false);
            setDeclineError(null);
          }
        }}
        title="Decline Ticket Assignment"
        size="md"
      >
        <form onSubmit={handleDeclineSubmit} className="space-y-4">
          <p className="font-body-sm text-body-sm text-text-secondary">
            Declining unassigns this ticket and notifies{' '}
            <span className="font-semibold text-text-primary">
              {ticket.assigner?.full_name || ticket.assigner?.email || 'your assigner and project lead'}
            </span>{' '}
            for reassignment while keeping the ticket status unchanged.
          </p>

          {declineError && (
            <div
              role="alert"
              className="p-3 rounded-lg bg-error-container text-on-error-container text-xs border border-severity-blocker/30"
            >
              {declineError}
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label
                htmlFor="decline-reason-input"
                className="font-label-md text-label-md text-text-primary font-semibold"
              >
                Reason for declining <span className="text-severity-blocker">*</span>
              </label>
              <span className="font-mono text-xs text-text-muted">
                {declineReason.trim().length}/300
              </span>
            </div>
            <textarea
              id="decline-reason-input"
              rows={4}
              maxLength={300}
              required
              value={declineReason}
              onChange={(e) => {
                setDeclineReason(e.target.value);
                if (declineError) setDeclineError(null);
              }}
              placeholder="Explain why you cannot take ownership of this ticket (3 to 300 characters)..."
              className="w-full rounded-lg border border-border-subtle bg-canvas-main p-3 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted outline-none focus:border-primary"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={declineSubmitting}
              onClick={() => {
                setIsDeclineModalOpen(false);
                setDeclineError(null);
              }}
              className="h-9 px-4 rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-md text-label-md transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={declineSubmitting || declineReason.trim().length < 3}
              className="h-9 px-4 rounded-lg bg-severity-blocker hover:opacity-90 text-on-error font-label-md text-label-md font-semibold transition-opacity disabled:opacity-50"
            >
              {declineSubmitting ? 'Declining...' : 'Confirm Decline'}
            </button>
          </div>
        </form>
      </Modal>
      <SlaAlertDetailModal
        alert={ticketAlertObj}
        isOpen={showSlaInspectModal}
        onClose={() => setShowSlaInspectModal(false)}
      />
    </div>
  );
};

export default TicketDetailsPage;
