import React, { useState, useEffect, useRef, useMemo, useContext } from 'react';
import { Modal } from '../../../components/common/Modal';
import { AuthContext } from '../../../context/AuthContext';
import { authService } from '../../../services/api';
import { ticketsService } from '../../../services/ticketsService';
import { STATUS_CONFIG } from '../constants/ticketConstants';
import {
  getReviewerRoleLabel,
  getValidStatusTransitions,
} from '../utils/ticketPermissions';
import {
  extractApiErrorMessage,
  fetchEligibleTicketMembers,
} from '../utils/ticketModalHelpers';

const REOPEN_CLASSIFICATIONS = [
  { value: 'regression', label: 'Regression or Recurring Symptom' },
  { value: 'ineffective_fix', label: 'Fix Ineffective in Production' },
  { value: 'incomplete_verification', label: 'Incomplete Test Verification' },
  { value: 'secondary_effects', label: 'Secondary Side-Effects Detected' },
];

/**
 * Screen 66B: Change Ticket Status Modal (Prompt 43)
 * Displays ONLY valid, authorized transitions from the ticket's current status and routes
 * every transition through dedicated backend lifecycle endpoints (/accept, /hold, /resume, /pass, /decline, /close, /reopen).
 */
export const StatusChangeModal = ({
  isOpen,
  onClose,
  ticket,
  initialTargetStatus = '',
  onUpdated,
  onError,
}) => {
  const authContext = useContext(AuthContext);
  const currentUser = authContext?.user || authService.getCurrentUserSync();
  const currentUserId = currentUser?.id || currentUser?.sub;

  const [selectedKey, setSelectedKey] = useState('');
  const [reason, setReason] = useState('');
  const [remarks, setRemarks] = useState('');
  const [reopenClassification, setReopenClassification] = useState('');
  const [members, setMembers] = useState([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [selectedRecipientId, setSelectedRecipientId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  const submittingRef = useRef(false);

  const validTransitions = useMemo(
    () => getValidStatusTransitions(currentUser, ticket),
    [currentUser, ticket]
  );

  const selectedTransition = useMemo(
    () => validTransitions.find((t) => t.key === selectedKey) || null,
    [validTransitions, selectedKey]
  );

  useEffect(() => {
    if (!isOpen || !ticket) return;

    submittingRef.current = false;
    setSubmitting(false);
    setError(null);
    setReason('');
    setRemarks('');
    setReopenClassification('');
    setSelectedRecipientId('');

    const normalizedInitial = String(initialTargetStatus || '').toLowerCase();
    const matchingInitial = normalizedInitial
      ? validTransitions.find(
          (t) => t.key === normalizedInitial || t.targetStatus === normalizedInitial || t.action === normalizedInitial
        )
      : null;

    setSelectedKey(matchingInitial?.key || validTransitions[0]?.key || '');
  }, [isOpen, ticket?.id, initialTargetStatus, validTransitions]);

  useEffect(() => {
    if (!isOpen || !ticket || selectedTransition?.action !== 'pass') return;
    let cancelled = false;
    setLoadingMembers(true);
    fetchEligibleTicketMembers(ticket, { excludeViewers: true })
      .then((list) => {
        if (cancelled) return;
        const eligibleForPass = list.filter((m) => m.id !== currentUserId);
        setMembers(eligibleForPass);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(extractApiErrorMessage(err, 'Failed to load eligible project members.'));
          setMembers([]);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingMembers(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, ticket?.id, ticket?.project_id, selectedTransition?.action, currentUserId]);

  if (!isOpen || !ticket) return null;

  const currentStatusKey = String(ticket.status || 'open').toLowerCase();
  const currentStatusMeta = STATUS_CONFIG[currentStatusKey] || STATUS_CONFIG.open;
  const reviewerRoleLabel = getReviewerRoleLabel(currentUser, ticket);
  const rcaStatus = ticket.rca_record?.status ? String(ticket.rca_record.status).toLowerCase() : null;

  const trimmedReason = reason.trim();
  const trimmedRemarks = remarks.trim();

  const validateSelectedTransition = () => {
    if (!selectedTransition) return 'Select an authorized status transition.';
    if (selectedTransition.action === 'hold') {
      if (trimmedReason.length < 3) return 'Hold reason is mandatory (minimum 3 characters).';
      if (trimmedReason.length > 500) return 'Hold reason cannot exceed 500 characters.';
    }
    if (selectedTransition.action === 'decline') {
      if (trimmedReason.length < 3 || trimmedReason.length > 300) {
        return 'Decline reason must be between 3 and 300 characters.';
      }
    }
    if (selectedTransition.action === 'pass') {
      if (!selectedRecipientId) return 'Select an active colleague to pass this ticket to.';
      if (trimmedReason.length < 10 || trimmedReason.length > 1000) {
        return 'Handover message must be between 10 and 1000 characters.';
      }
    }
    if (selectedTransition.action === 'reopen') {
      if (!reopenClassification) return 'Select a classification reason for reopening.';
    }
    return null;
  };

  const validationError = validateSelectedTransition();
  const hasUnsavedChanges = Boolean(trimmedReason || trimmedRemarks || reopenClassification || selectedRecipientId);

  const handleSubmit = async (e) => {
    if (e) e.preventDefault();
    if (submittingRef.current || submitting) return;

    if (validationError) {
      setError(validationError);
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    try {
      let updated = null;
      const version = ticket.version;

      if (selectedTransition.action === 'accept') {
        updated = await ticketsService.acceptTicket(ticket.id, {
          version,
          assignment_key: ticket.assignment_key,
        });
      } else if (selectedTransition.action === 'start_work') {
        updated = await ticketsService.startWork(ticket.id, { version });
      } else if (selectedTransition.action === 'resume') {
        updated = await ticketsService.resumeTicket(ticket.id, { version });
      } else if (selectedTransition.action === 'hold') {
        const combinedReason = trimmedRemarks
          ? `${trimmedReason} — ${trimmedRemarks}`
          : trimmedReason;
        updated = await ticketsService.holdTicket(ticket.id, {
          reason: combinedReason.slice(0, 500),
          version,
        });
      } else if (selectedTransition.action === 'decline') {
        updated = await ticketsService.declineTicket(ticket.id, {
          reason: trimmedReason,
          version,
          assignment_key: ticket.assignment_key,
        });
      } else if (selectedTransition.action === 'pass') {
        updated = await ticketsService.passTicket(ticket.id, {
          to_user_id: selectedRecipientId,
          message: trimmedReason,
          version,
        });
      } else if (selectedTransition.action === 'close') {
        const defaultNote = selectedTransition.isVerifyClose
          ? `Verified and closed by ${reviewerRoleLabel.toLowerCase()}.`
          : `Closed by ${reviewerRoleLabel.toLowerCase()}.`;
        const summary = trimmedRemarks || defaultNote;
        updated = await ticketsService.closeTicket(ticket.id, {
          message: summary,
          resolution_summary: summary,
          version,
        });
      } else if (selectedTransition.action === 'reopen') {
        const fullMessage = [reopenClassification, trimmedRemarks].filter(Boolean).join(': ');
        updated = await ticketsService.reopenTicket(ticket.id, {
          message: fullMessage,
          reason: reopenClassification,
          classification: reopenClassification,
          telemetry_notes: trimmedRemarks || undefined,
          version,
        });
      }

      onUpdated?.(updated);
      onClose?.();
    } catch (err) {
      const msg = extractApiErrorMessage(err, 'Failed to update ticket status.');
      setError(msg);
      onError?.(msg);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Change Ticket Status"
      subtitle="Update operational state through authorized lifecycle workflows and notify stakeholders."
      icon="published_with_changes"
      size="lg"
      hasUnsavedChanges={hasUnsavedChanges}
      footer={
        <div className="flex items-center justify-end gap-space-sm w-full">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="h-10 px-space-md bg-surface-card hover:bg-canvas-main text-text-primary font-label-md text-label-md rounded-lg border border-border-subtle shadow-sm transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitting || validTransitions.length === 0 || Boolean(validationError)}
            className={`h-10 px-space-lg font-label-md text-label-md rounded-lg shadow-sm transition-all flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed ${
              selectedTransition?.buttonClass || 'bg-btn-primary text-on-primary'
            }`}
          >
            <span className="material-symbols-outlined text-base">
              {submitting ? 'sync' : selectedTransition?.icon || 'published_with_changes'}
            </span>
            <span>
              {submitting ? 'Updating...' : selectedTransition?.actionLabel || 'Confirm Status Change'}
            </span>
          </button>
        </div>
      }
    >
      <div className="space-y-space-md">
        {/* Ticket Context Strip */}
        <div className="p-space-sm rounded-lg bg-canvas-lavender flex flex-col gap-1 shadow-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="font-label-sm text-label-sm text-text-muted font-mono">
              TICKET REF: {ticket.ticket_number}
            </span>
            <span className={`px-2.5 py-0.5 rounded-full font-label-sm text-label-sm font-semibold ${currentStatusMeta.badge}`}>
              Current: {currentStatusMeta.label}
            </span>
          </div>
          <p className="font-label-md text-label-md text-text-primary truncate">{ticket.title}</p>
        </div>

        {error && (
          <div
            role="alert"
            aria-live="polite"
            className="p-3 rounded-lg bg-error-container text-on-error-container font-body-sm text-body-sm flex items-start gap-2"
          >
            <span className="material-symbols-outlined text-base shrink-0 mt-0.5">error</span>
            <span className="font-semibold">{error}</span>
          </div>
        )}

        {/* Transition Selector */}
        {validTransitions.length === 0 ? (
          <div className="p-space-md rounded-xl bg-surface-container-low border border-border-subtle flex items-start gap-3">
            <span className="material-symbols-outlined text-text-muted text-xl mt-0.5">lock</span>
            <div className="space-y-1">
              <p className="font-label-md text-label-md text-text-primary font-semibold">
                No Authorized Status Transitions Available
              </p>
              <p className="font-body-sm text-body-sm text-text-secondary leading-relaxed">
                From <strong className="text-text-primary">{currentStatusMeta.label}</strong>, no lifecycle actions are currently permitted for your role or assignment state.
              </p>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-space-md">
            <div className="space-y-2">
              <label className="font-label-md text-label-md text-text-primary block">
                Transition To New State <span className="text-severity-blocker">*</span>
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-space-xs">
                {validTransitions.map((opt) => {
                  const isSelected = selectedKey === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => {
                        setSelectedKey(opt.key);
                        setError(null);
                      }}
                      className={`p-space-sm rounded-lg text-left transition-all border flex items-center gap-2.5 ${
                        isSelected
                          ? `${opt.selectedBgClass} border-primary shadow-sm`
                          : 'bg-surface-card hover:bg-canvas-lavender border-border-subtle'
                      }`}
                    >
                      <span className={`w-3 h-3 rounded-full shrink-0 ${opt.dotClass}`} />
                      <div className="flex flex-col min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className={`font-label-md text-label-md font-semibold truncate ${isSelected ? opt.badgeTextClass : 'text-text-primary'}`}>
                            {opt.label}
                          </span>
                          {isSelected && (
                            <span className="material-symbols-outlined text-sm text-primary shrink-0">
                              check_circle
                            </span>
                          )}
                        </div>
                        <span className="font-body-sm text-body-sm text-text-muted truncate">
                          {opt.subtitle}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Contextual Parameters for Selected Transition */}
            {selectedTransition?.action === 'hold' && (
              <div className="p-space-md rounded-xl bg-canvas-lavender space-y-space-md border border-border-subtle">
                <div className="flex items-center gap-2 text-status-on-hold font-label-md text-label-md font-semibold">
                  <span className="material-symbols-outlined text-base">rule</span>
                  <span>Required On-Hold Parameters</span>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="status-hold-reason" className="font-label-md text-label-md text-text-primary block">
                    Reason for Pause <span className="text-severity-blocker">*</span>
                  </label>
                  <input
                    id="status-hold-reason"
                    type="text"
                    maxLength={500}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="e.g. Blocked on 3rd-party vendor or awaiting customer logs..."
                    className="w-full h-10 px-space-md bg-surface-card rounded-lg border border-border-subtle font-body-md text-body-md text-text-primary outline-none focus:border-primary"
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="status-hold-remarks" className="font-label-md text-label-md text-text-primary block">
                    Additional Remarks
                  </label>
                  <textarea
                    id="status-hold-remarks"
                    rows={2}
                    value={remarks}
                    onChange={(e) => setRemarks(e.target.value)}
                    placeholder="External ticket IDs, blockers, or follow-up notes..."
                    className="w-full p-space-sm bg-surface-card rounded-lg border border-border-subtle font-body-sm text-body-sm text-text-primary outline-none focus:border-primary resize-none"
                  />
                </div>
              </div>
            )}

            {selectedTransition?.action === 'pass' && (
              <div className="p-space-md rounded-xl bg-canvas-lavender space-y-space-md border border-border-subtle">
                <div className="flex items-center gap-2 text-primary font-label-md text-label-md font-semibold">
                  <span className="material-symbols-outlined text-base">forward</span>
                  <span>Handover Details</span>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="status-pass-recipient" className="font-label-md text-label-md text-text-primary block">
                    Target Colleague <span className="text-severity-blocker">*</span>
                  </label>
                  <select
                    id="status-pass-recipient"
                    value={selectedRecipientId}
                    onChange={(e) => setSelectedRecipientId(e.target.value)}
                    disabled={loadingMembers}
                    className="w-full h-10 px-space-md bg-surface-card rounded-lg border border-border-subtle font-body-sm text-body-sm text-text-primary outline-none focus:border-primary"
                    required
                  >
                    <option value="">
                      {loadingMembers ? 'Loading active members...' : 'Select an active project member...'}
                    </option>
                    {members.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.full_name || m.display_name || m.email} ({m.role || 'member'})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label htmlFor="status-pass-message" className="font-label-md text-label-md text-text-primary">
                      Handover Message <span className="text-severity-blocker">*</span>
                    </label>
                    <span className="font-mono text-xs text-text-muted">
                      {trimmedReason.length}/1000 (min 10)
                    </span>
                  </div>
                  <textarea
                    id="status-pass-message"
                    rows={3}
                    maxLength={1000}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="Provide handover context, findings, and next steps (min 10 characters)..."
                    className="w-full p-space-sm bg-surface-card rounded-lg border border-border-subtle font-body-sm text-body-sm text-text-primary outline-none focus:border-primary resize-none"
                    required
                  />
                </div>
              </div>
            )}

            {selectedTransition?.action === 'decline' && (
              <div className="p-space-md rounded-xl bg-canvas-lavender space-y-space-sm border border-border-subtle">
                <div className="flex items-center justify-between">
                  <label htmlFor="status-decline-reason" className="font-label-md text-label-md text-text-primary">
                    Reason for Declining <span className="text-severity-blocker">*</span>
                  </label>
                  <span className="font-mono text-xs text-text-muted">{trimmedReason.length}/300</span>
                </div>
                <textarea
                  id="status-decline-reason"
                  rows={3}
                  maxLength={300}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Explain why you cannot take ownership (3 to 300 characters)..."
                  className="w-full p-space-sm bg-surface-card rounded-lg border border-border-subtle font-body-sm text-body-sm text-text-primary outline-none focus:border-primary resize-none"
                  required
                />
              </div>
            )}

            {selectedTransition?.action === 'reopen' && (
              <div className="p-space-md rounded-xl bg-canvas-lavender space-y-space-md border border-border-subtle">
                <div className="space-y-1.5">
                  <label htmlFor="status-reopen-classification" className="font-label-md text-label-md text-text-primary block">
                    Required Reason for Reopening <span className="text-severity-blocker">*</span>
                  </label>
                  <select
                    id="status-reopen-classification"
                    value={reopenClassification}
                    onChange={(e) => setReopenClassification(e.target.value)}
                    className="w-full h-10 px-space-md bg-surface-card rounded-lg border border-border-subtle font-body-sm text-body-sm text-text-primary outline-none focus:border-primary"
                    required
                  >
                    <option value="">Select classification...</option>
                    {REOPEN_CLASSIFICATIONS.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="status-reopen-notes" className="font-label-md text-label-md text-text-primary block">
                    Incident Details &amp; Telemetry Notes
                  </label>
                  <textarea
                    id="status-reopen-notes"
                    rows={2}
                    value={remarks}
                    onChange={(e) => setRemarks(e.target.value)}
                    placeholder="Provide regression details or alert context..."
                    className="w-full p-space-sm bg-surface-card rounded-lg border border-border-subtle font-body-sm text-body-sm text-text-primary outline-none focus:border-primary resize-none"
                  />
                </div>
              </div>
            )}

            {selectedTransition?.action === 'close' && (
              <div className="p-space-md rounded-xl bg-canvas-lavender space-y-space-sm border border-border-subtle">
                <div className="flex items-center justify-between">
                  <span className="font-label-md text-label-md text-text-primary font-semibold">
                    {selectedTransition.isVerifyClose ? 'Verify & Close Summary' : 'Closure Summary'}
                  </span>
                  {rcaStatus && (
                    <span className="px-2 py-0.5 rounded-full bg-surface-card text-text-secondary font-label-sm text-label-sm capitalize border border-border-subtle">
                      RCA: {rcaStatus.replace('_', ' ')}
                    </span>
                  )}
                </div>
                <textarea
                  rows={3}
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  placeholder={`Optional verification notes (defaults to "${selectedTransition.isVerifyClose ? `Verified and closed by ${reviewerRoleLabel.toLowerCase()}.` : `Closed by ${reviewerRoleLabel.toLowerCase()}.`}")`}
                  className="w-full p-space-sm bg-surface-card rounded-lg border border-border-subtle font-body-sm text-body-sm text-text-primary outline-none focus:border-primary resize-none"
                />
              </div>
            )}

            {/* Governance / SLA Impact Notice */}
            {selectedTransition?.action === 'accept' && (
              <div className="p-space-sm rounded-lg bg-status-resolved/10 flex items-start gap-2">
                <span className="material-symbols-outlined text-base text-status-resolved mt-0.5 shrink-0">
                  verified_user
                </span>
                <p className="font-body-sm text-body-sm text-text-secondary leading-snug">
                  Acknowledging records receipt and stops the assignment acknowledgment clock without changing ticket status or satisfying First-Response SLA.
                </p>
              </div>
            )}
            {selectedTransition?.action === 'start_work' && (
              <div className="p-space-sm rounded-lg bg-status-wip/10 flex items-start gap-2">
                <span className="material-symbols-outlined text-base text-status-wip mt-0.5 shrink-0">
                  play_circle
                </span>
                <p className="font-body-sm text-body-sm text-text-secondary leading-snug">
                  Starting work moves this ticket to In Progress and records your work-start timestamp independently of First-Response SLA.
                </p>
              </div>
            )}
            {selectedTransition?.action === 'hold' && (
              <div className="p-space-sm rounded-lg bg-status-on-hold/10 flex items-start gap-2">
                <span className="material-symbols-outlined text-base text-status-on-hold mt-0.5 shrink-0">
                  timer_pause
                </span>
                <p className="font-body-sm text-body-sm text-text-secondary leading-snug">
                  This transition pauses operational SLA resolution timers (when pause-on-hold is enabled) and records an immutable ledger entry.
                </p>
              </div>
            )}
            {selectedTransition?.action === 'resume' && (
              <div className="p-space-sm rounded-lg bg-surface-container flex items-start gap-2">
                <span className="material-symbols-outlined text-base text-primary mt-0.5 shrink-0">
                  timer
                </span>
                <p className="font-body-sm text-body-sm text-text-secondary leading-snug">
                  Resuming extends SLA deadlines by the paused working duration and records a lifecycle audit event.
                </p>
              </div>
            )}
            {selectedTransition?.action === 'accept' && (
              <div className="p-space-sm rounded-lg bg-surface-container flex items-start gap-2">
                <span className="material-symbols-outlined text-base text-primary mt-0.5 shrink-0">
                  verified_user
                </span>
                <p className="font-body-sm text-body-sm text-text-secondary leading-snug">
                  Accepting records your acknowledgment and first-response timestamp while preserving existing SLA targets.
                </p>
              </div>
            )}
          </form>
        )}
      </div>
    </Modal>
  );
};

export default StatusChangeModal;
