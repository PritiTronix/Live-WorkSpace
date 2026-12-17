import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  CheckCircle2,
  Clock,
  FolderKanban,
  LogOut,
  RefreshCw,
  ShieldAlert,
  UserCheck,
  WifiOff,
  XCircle,
} from 'lucide-react';
import { lockScroll, unlockScroll } from '../../utils/scrollLock';
import { SEVERITY_CONFIG, STATUS_CONFIG } from '../../modules/tickets/constants/ticketConstants';
import {
  DECLINE_REASON_MAX_LENGTH,
  DECLINE_REASON_MIN_LENGTH,
  formatAwaitingDuration,
  resolveMandatoryModalKeyAction,
  validateDeclineReason,
} from '../../utils/mandatoryAckQueue';

function formatTimestamp(isoString) {
  if (!isoString) return null;
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function getAssignmentKindLabel(kind) {
  const clean = String(kind || 'assign').toLowerCase();
  if (clean === 'reassign') return 'Reassigned';
  if (clean === 'pass') return 'Passed';
  return 'Assigned';
}

export const MandatoryTicketAckModal = ({
  item,
  totalPending = 1,
  loadStatus = 'ready',
  loadError = null,
  serverClockOffsetMs = 0,
  isSubmitting = false,
  submittingAction = null,
  isRevalidating = false,
  submitError = null,
  isLogoutModalOpen = false,
  onAcknowledge,
  onDecline,
  onRevalidate,
  onRequestLogout,
}) => {
  const modalRef = useRef(null);
  const previousFocusRef = useRef(null);
  const logoutTriggerRef = useRef(null);
  const submitBtnRef = useRef(null);
  const declineInputRef = useRef(null);
  const retryBtnRef = useRef(null);
  const titleId = useId();
  const descId = useId();
  const declineReasonId = useId();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [isDecliningMode, setIsDecliningMode] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  const [declineTouched, setDeclineTouched] = useState(false);

  const isVerificationError = !item && loadStatus === 'error';
  const isOpen = Boolean(item) || isVerificationError;

  // Reset inline decline form whenever active assignment changes or modal closes
  useEffect(() => {
    setIsDecliningMode(false);
    setDeclineReason('');
    setDeclineTouched(false);
  }, [item?.ticket_id, item?.assignment_key]);

  // Focus textarea smoothly when entering Decline Assignment view
  useEffect(() => {
    if (isDecliningMode && declineInputRef.current) {
      declineInputRef.current.focus();
    }
  }, [isDecliningMode]);

  // Live 1-second tick for elapsed awaiting duration while an assignment is displayed
  useEffect(() => {
    if (!item) return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [item?.ticket_id, item?.assigned_at]);

  // Scroll lock & focus save/restore across the lifetime of the blocking overlay
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return undefined;

    previousFocusRef.current = document.activeElement;
    lockScroll();

    return () => {
      unlockScroll();
      const prev = previousFocusRef.current;
      if (prev && document.body.contains(prev) && typeof prev.focus === 'function') {
        prev.focus();
      }
    };
  }, [isOpen]);

  // Isolate background Live Workspace (#root) for the entire open lifetime without ever
  // marking an ancestor of this portal modal inert (preserves modal & Sign Out Modal stacking).
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return undefined;

    const rootEl = document.getElementById('root');
    if (!rootEl || (modalRef.current && rootEl.contains(modalRef.current))) {
      return undefined;
    }

    const prevAriaHidden = rootEl.getAttribute('aria-hidden');
    const prevInert = rootEl.hasAttribute('inert');

    rootEl.setAttribute('aria-hidden', 'true');
    rootEl.setAttribute('inert', '');

    return () => {
      if (prevAriaHidden === null) {
        rootEl.removeAttribute('aria-hidden');
      } else {
        rootEl.setAttribute('aria-hidden', prevAriaHidden);
      }
      if (!prevInert) {
        rootEl.removeAttribute('inert');
      }
    };
  }, [isOpen]);

  // Move focus onto primary action when modal opens, switches item, or LogoutModal closes
  useEffect(() => {
    if (!isOpen || isLogoutModalOpen || typeof document === 'undefined') return undefined;

    const focusTimer = setTimeout(() => {
      const preferredTarget = submitBtnRef.current || retryBtnRef.current;
      if (preferredTarget && !preferredTarget.disabled) {
        preferredTarget.focus();
        return;
      }
      if (!modalRef.current) return;
      const focusable = modalRef.current.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length > 0) {
        focusable[0].focus();
      } else {
        modalRef.current.focus?.();
      }
    }, 20);

    return () => clearTimeout(focusTimer);
  }, [isOpen, isLogoutModalOpen, item?.assignment_key, isVerificationError]);

  // Strict non-dismissal & focus-trap keyboard handler
  useEffect(() => {
    if (!isOpen || isLogoutModalOpen || typeof window === 'undefined') return undefined;

    const handleKeyDownCapture = (e) => {
      let focusable = [];
      let activeIndex = -1;

      if (e.key === 'Tab' && modalRef.current) {
        focusable = Array.from(
          modalRef.current.querySelectorAll(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        activeIndex = modalRef.current.contains(document.activeElement)
          ? focusable.indexOf(document.activeElement)
          : -1;
      }

      const decision = resolveMandatoryModalKeyAction({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        activeIndex,
        totalFocusable: focusable.length,
      });

      if (decision.preventDefault) e.preventDefault();
      if (decision.stopPropagation) e.stopPropagation();
      if (
        decision.action === 'focus_index' &&
        typeof decision.targetIndex === 'number' &&
        focusable[decision.targetIndex]
      ) {
        focusable[decision.targetIndex].focus();
      }
    };

    window.addEventListener('keydown', handleKeyDownCapture, true);
    return () => window.removeEventListener('keydown', handleKeyDownCapture, true);
  }, [isOpen, isLogoutModalOpen]);

  if (!isOpen || typeof document === 'undefined') return null;

  const modalContent = isVerificationError ? (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
      data-testid="mandatory-ticket-ack-error-modal"
      className="fixed inset-0 z-[110] flex items-center justify-center p-3 sm:p-4 md:p-6"
    >
      <div
        className="fixed inset-0 bg-[#141529]/70 backdrop-blur-md"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        aria-hidden="true"
      />

      <div
        ref={modalRef}
        tabIndex={-1}
        className="relative z-10 w-full max-w-md max-h-[90vh] max-h-[90dvh] flex flex-col bg-surface-card text-text-primary rounded-2xl shadow-2xl border border-border-subtle overflow-hidden outline-none"
      >
        <div className="px-4 sm:px-6 py-4 border-b border-border-subtle flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-error-container/70 text-severity-blocker flex items-center justify-center shrink-0">
              <WifiOff className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-error-container text-severity-blocker font-label-sm text-[11px] font-bold uppercase tracking-wide mb-1">
                Verification Required
              </span>
              <h2 id={titleId} className="font-headline text-headline-sm text-text-primary">
                Unable to Verify Pending Actions
              </h2>
            </div>
          </div>

          <button
            ref={logoutTriggerRef}
            type="button"
            onClick={() => onRequestLogout?.(logoutTriggerRef)}
            disabled={isRevalidating}
            data-testid="mandatory-ack-signout-btn"
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-secondary hover:text-text-primary font-label-sm text-xs font-semibold transition-colors shrink-0 disabled:opacity-50 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>

        <div id={descId} className="px-4 sm:px-6 py-4 space-y-3">
          <p className="font-body-sm text-sm text-text-secondary leading-relaxed">
            Live Workspace could not confirm whether you have mandatory ticket assignments awaiting acknowledgment.
          </p>
          {loadError && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-error-container border border-severity-blocker/30 text-xs sm:text-sm text-text-primary"
            >
              {loadError}
            </div>
          )}
        </div>

        <div className="px-4 sm:px-6 py-4 border-t border-border-subtle bg-canvas-main/60 flex items-center justify-end gap-2">
          <button
            ref={retryBtnRef}
            type="button"
            onClick={onRevalidate}
            disabled={isRevalidating}
            data-testid="mandatory-ack-retry-verify-btn"
            className="w-full sm:w-auto px-5 py-2.5 min-h-[44px] rounded-xl bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-sm font-semibold shadow-sm transition-all flex items-center justify-center gap-2 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${isRevalidating ? 'animate-spin' : ''}`} />
            <span>{isRevalidating ? 'Retrying...' : 'Retry Verification'}</span>
          </button>
        </div>
      </div>
    </div>
  ) : (() => {
    const severityKey = String(item.severity || 'major').toLowerCase();
    const severityMeta = SEVERITY_CONFIG[severityKey] || SEVERITY_CONFIG.major;
    const statusKey = String(item.status || 'open').toLowerCase();
    const statusMeta = STATUS_CONFIG[statusKey] || STATUS_CONFIG.open;

    const assignedAtMs = item.assigned_at ? Date.parse(item.assigned_at) : NaN;
    const liveAwaitingSeconds = Number.isFinite(assignedAtMs)
      ? Math.max(
          Number(item.awaiting_seconds || 0),
          Math.floor((nowMs + serverClockOffsetMs - assignedAtMs) / 1000)
        )
      : Number(item.awaiting_seconds || 0);

    const isOverdue = Boolean(
      item.is_overdue ||
        (item.ack_limit_minutes != null && liveAwaitingSeconds >= Number(item.ack_limit_minutes) * 60)
    );

    const assignedAtLabel = formatTimestamp(item.assigned_at);
    const deadlineLabel = formatTimestamp(item.deadline || item.response_deadline);
    const assignmentKindLabel = getAssignmentKindLabel(item.assignment_kind);
    const declineValidation = validateDeclineReason(declineReason);
    const showDeclineValidationError = declineTouched && !declineValidation.valid;
    const isAckSubmitting = isSubmitting && submittingAction !== 'decline';
    const isDeclineSubmitting = isSubmitting && submittingAction === 'decline';

    const handleConfirmDecline = () => {
      setDeclineTouched(true);
      if (!declineValidation.valid || isSubmitting) return;
      onDecline?.(declineValidation.trimmed);
    };

    return (
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-testid="mandatory-ticket-ack-modal"
        className="fixed inset-0 z-[110] flex items-center justify-center p-3 sm:p-4 md:p-6"
      >
        {/* Non-dismissible backdrop: outside clicks intentionally do nothing */}
        <div
          className="fixed inset-0 bg-[#141529]/70 backdrop-blur-md"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          aria-hidden="true"
        />

        <div
          ref={modalRef}
          tabIndex={-1}
          className="relative z-10 w-full max-w-xl max-h-[90vh] max-h-[90dvh] flex flex-col bg-surface-card text-text-primary rounded-2xl shadow-2xl border border-border-subtle overflow-hidden outline-none"
        >
          {/* Sticky Header (No Close Button; Logout Always Available) */}
          <div className="px-4 sm:px-6 py-4 border-b border-border-subtle bg-surface-card sticky top-0 z-20 flex-shrink-0">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-error-container/70 text-severity-blocker flex items-center justify-center shrink-0 mt-0.5">
                  <ShieldAlert className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 mb-1">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-error-container text-severity-blocker font-label-sm text-[11px] font-bold uppercase tracking-wide">
                      Mandatory Action Required
                    </span>
                    {totalPending > 1 && (
                      <span
                        data-testid="mandatory-ack-queue-badge"
                        className="inline-flex items-center px-2 py-0.5 rounded-full bg-canvas-lavender text-primary font-label-sm text-[11px] font-semibold"
                      >
                        1 of {totalPending} Pending
                      </span>
                    )}
                    {isOverdue && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-severity-blocker text-on-error font-label-sm text-[11px] font-bold uppercase">
                        <AlertTriangle className="w-3 h-3" />
                        Overdue
                      </span>
                    )}
                  </div>
                  <h2
                    id={titleId}
                    className="font-headline text-headline-sm sm:text-headline-md text-text-primary leading-snug"
                  >
                    Acknowledge Ticket Assignment
                  </h2>
                </div>
              </div>

              <button
                ref={logoutTriggerRef}
                type="button"
                onClick={() => onRequestLogout?.(logoutTriggerRef)}
                disabled={isSubmitting}
                data-testid="mandatory-ack-signout-btn"
                className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-secondary hover:text-text-primary font-label-sm text-xs font-semibold transition-colors shrink-0 disabled:opacity-50 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Sign Out</span>
              </button>
            </div>
          </div>

          {/* Scrollable Body */}
          <div
            id={descId}
            className="px-4 sm:px-6 py-4 sm:py-5 overflow-y-auto overscroll-contain flex-1 space-y-4"
          >
            <p className="font-body-sm text-body-sm text-text-secondary leading-relaxed">
              You have an active ticket assignment requiring acknowledgment before continuing in Live Workspace.
            </p>

            {/* Ticket Identity & Severity Summary Card */}
            <div className="p-4 rounded-xl bg-canvas-main border border-border-subtle space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-bold px-2.5 py-1 rounded-md bg-surface-card border border-border-subtle text-text-primary">
                    {item.ticket_number}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full font-label-sm text-xs font-semibold ${severityMeta.bgBadge} ${severityMeta.textBadge}`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${severityMeta.dot}`} />
                    {severityMeta.label}
                  </span>
                  <span
                    className={`inline-flex items-center px-2.5 py-0.5 rounded-full font-label-sm text-xs font-medium ${statusMeta.badge}`}
                  >
                    {statusMeta.label}
                  </span>
                </div>
                <span className="font-label-sm text-xs font-semibold text-primary px-2 py-0.5 rounded-md bg-canvas-lavender">
                  {assignmentKindLabel}
                </span>
              </div>

              <h3 className="font-headline-sm text-base sm:text-lg font-semibold text-text-primary break-words">
                {item.title}
              </h3>
            </div>

            {/* Assignment Metadata Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-3 rounded-xl bg-surface-container-low border border-border-subtle/80 flex items-start gap-2.5">
                <FolderKanban className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="font-label-sm text-[11px] uppercase tracking-wider text-text-muted">
                    Project
                  </p>
                  <p className="font-label-md text-sm font-semibold text-text-primary truncate">
                    {item.project_name}
                    {item.project_key ? ` (${item.project_key})` : ''}
                  </p>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-surface-container-low border border-border-subtle/80 flex items-start gap-2.5">
                <UserCheck className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="font-label-sm text-[11px] uppercase tracking-wider text-text-muted">
                    Assigned By
                  </p>
                  <p className="font-label-md text-sm font-semibold text-text-primary truncate">
                    {item.assigned_by_name || item.assigned_by_email || 'Workspace Member'}
                  </p>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-surface-container-low border border-border-subtle/80 flex items-start gap-2.5">
                <Clock className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="font-label-sm text-[11px] uppercase tracking-wider text-text-muted">
                    Assignment Time
                  </p>
                  <p className="font-label-md text-sm font-semibold text-text-primary">
                    {assignedAtLabel || 'Recently assigned'}
                  </p>
                  <p className="font-body-sm text-xs text-text-secondary mt-0.5">
                    Awaiting:{' '}
                    <span className="font-mono font-semibold text-text-primary">
                      {formatAwaitingDuration(liveAwaitingSeconds)}
                    </span>
                    {item.ack_limit_minutes != null ? ` (SLA target: ${item.ack_limit_minutes}m)` : ''}
                  </p>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-surface-container-low border border-border-subtle/80 flex items-start gap-2.5">
                <CalendarClock className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="font-label-sm text-[11px] uppercase tracking-wider text-text-muted">
                    Ticket Deadline
                  </p>
                  <p className="font-label-md text-sm font-semibold text-text-primary">
                    {deadlineLabel || 'No deadline specified'}
                  </p>
                </div>
              </div>
            </div>

            {/* Relevant Assignment / Handoff Context */}
            {(item.assignment_context || item.description) && (
              <div className="p-3.5 rounded-xl bg-canvas-lavender/60 border border-border-subtle space-y-2">
                {item.assignment_context && (
                  <div>
                    <p className="font-label-sm text-[11px] uppercase tracking-wider text-text-muted mb-1">
                      {assignmentKindLabel} Note
                    </p>
                    <p className="font-body-sm text-sm text-text-primary whitespace-pre-wrap break-words leading-relaxed">
                      {item.assignment_context}
                    </p>
                  </div>
                )}
                {item.description && (
                  <div>
                    <p className="font-label-sm text-[11px] uppercase tracking-wider text-text-muted mb-1">
                      Ticket Summary
                    </p>
                    <p className="font-body-sm text-xs sm:text-sm text-text-secondary whitespace-pre-wrap break-words line-clamp-4 leading-relaxed">
                      {item.description}
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* Inline Decline Reason Form */}
            {isDecliningMode && (
              <div
                data-testid="mandatory-decline-form"
                className="p-4 rounded-xl bg-error-container/35 border border-severity-blocker/30 space-y-3"
              >
                <div className="space-y-1">
                  <label
                    htmlFor={declineReasonId}
                    className="block font-label-md text-sm font-semibold text-text-primary"
                  >
                    Decline Reason <span className="text-severity-blocker">*</span>
                  </label>
                  <p className="font-body-sm text-xs text-text-secondary leading-relaxed">
                    Declining removes you as assignee and notifies your manager or assigner for reassignment without changing ticket status.
                  </p>
                </div>

                <textarea
                  ref={declineInputRef}
                  id={declineReasonId}
                  data-testid="mandatory-decline-reason-input"
                  rows={3}
                  value={declineReason}
                  disabled={isSubmitting}
                  onChange={(e) => {
                    setDeclineReason(e.target.value);
                    if (!declineTouched) setDeclineTouched(true);
                  }}
                  onBlur={() => setDeclineTouched(true)}
                  placeholder={`Provide a clear reason (${DECLINE_REASON_MIN_LENGTH}–${DECLINE_REASON_MAX_LENGTH} characters)...`}
                  aria-invalid={showDeclineValidationError}
                  className={`w-full rounded-xl border bg-surface-card px-3.5 py-2.5 text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 transition-colors resize-none disabled:opacity-60 ${
                    showDeclineValidationError
                      ? 'border-severity-blocker focus:ring-severity-blocker/30'
                      : 'border-border-subtle focus:border-primary focus:ring-primary/20'
                  }`}
                />

                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    {showDeclineValidationError ? (
                      <p
                        role="alert"
                        data-testid="mandatory-decline-validation-error"
                        className="text-severity-blocker font-medium"
                      >
                        {declineValidation.error}
                      </p>
                    ) : (
                      <span className="text-text-muted">
                        Minimum {DECLINE_REASON_MIN_LENGTH} trimmed characters required
                      </span>
                    )}
                  </div>
                  <span
                    data-testid="mandatory-decline-char-counter"
                    className={`font-mono shrink-0 ${
                      declineValidation.length > DECLINE_REASON_MAX_LENGTH
                        ? 'text-severity-blocker font-semibold'
                        : 'text-text-muted'
                    }`}
                  >
                    {declineValidation.length} / {DECLINE_REASON_MAX_LENGTH}
                  </span>
                </div>
              </div>
            )}

            {/* Honest Error Banner */}
            {submitError && (
              <div
                role="alert"
                aria-live="assertive"
                data-testid="mandatory-ack-error"
                className="p-3.5 rounded-xl bg-error-container border border-severity-blocker/30 text-on-error-container flex items-start gap-2.5"
              >
                <AlertTriangle className="w-4 h-4 text-severity-blocker shrink-0 mt-0.5" />
                <div className="text-xs sm:text-sm space-y-0.5">
                  <p className="font-semibold text-text-primary">
                    {isDecliningMode
                      ? 'Decline Could Not Be Completed'
                      : 'Acknowledgment Could Not Be Completed'}
                  </p>
                  <p className="text-text-secondary">{submitError}</p>
                </div>
              </div>
            )}
          </div>

          {/* Sticky Footer */}
          <div className="px-4 sm:px-6 py-4 border-t border-border-subtle bg-canvas-main/60 sticky bottom-0 z-20 flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex items-center gap-2 text-xs text-text-secondary">
              {isRevalidating ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-primary shrink-0" />
                  <span>Syncing assignment status with server...</span>
                </>
              ) : isDecliningMode ? (
                <span>Your reason will be logged in ticket history and sent for reassignment.</span>
              ) : (
                <span>Acknowledging confirms assignment receipt without automatically starting work.</span>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
              {submitError && (
                <button
                  type="button"
                  onClick={onRevalidate}
                  disabled={isSubmitting || isRevalidating}
                  className="px-3.5 py-2.5 min-h-[44px] rounded-xl border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-md text-sm font-semibold transition-colors disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw className={`w-4 h-4 ${isRevalidating ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
              )}

              {isDecliningMode ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      if (isSubmitting) return;
                      setIsDecliningMode(false);
                      setDeclineTouched(false);
                    }}
                    disabled={isSubmitting}
                    data-testid="mandatory-decline-back-btn"
                    className="px-4 py-2.5 min-h-[44px] rounded-xl border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-md text-sm font-semibold transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>Back</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleConfirmDecline}
                    disabled={isSubmitting || !declineValidation.valid}
                    data-testid="mandatory-decline-confirm-btn"
                    className="w-full sm:w-auto px-5 py-2.5 min-h-[44px] rounded-xl bg-severity-blocker hover:opacity-95 text-on-error font-label-md text-sm font-semibold shadow-sm transition-all flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {isDeclineSubmitting ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        <span>Declining...</span>
                      </>
                    ) : (
                      <>
                        <XCircle className="w-4 h-4" />
                        <span>Confirm Decline</span>
                      </>
                    )}
                  </button>
                </>
              ) : (
                <>
                  {typeof onDecline === 'function' && (
                    <button
                      type="button"
                      onClick={() => {
                        if (isSubmitting) return;
                        setIsDecliningMode(true);
                        setDeclineTouched(false);
                      }}
                      disabled={isSubmitting}
                      data-testid="mandatory-ack-decline-btn"
                      className="w-full sm:w-auto px-4 py-2.5 min-h-[44px] rounded-xl border border-severity-blocker/35 bg-surface-card hover:bg-error-container/50 text-severity-blocker font-label-md text-sm font-semibold transition-all flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                    >
                      <XCircle className="w-4 h-4" />
                      <span>Decline Assignment</span>
                    </button>
                  )}

                  <button
                    ref={submitBtnRef}
                    type="button"
                    onClick={onAcknowledge}
                    disabled={isSubmitting}
                    data-testid="mandatory-ack-submit-btn"
                    className="w-full sm:w-auto px-5 py-2.5 min-h-[44px] rounded-xl bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-sm font-semibold shadow-sm transition-all flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {isAckSubmitting ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        <span>Acknowledging...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Acknowledge Assignment</span>
                      </>
                    )}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  })();

  return createPortal(modalContent, document.body);
};

export default MandatoryTicketAckModal;
