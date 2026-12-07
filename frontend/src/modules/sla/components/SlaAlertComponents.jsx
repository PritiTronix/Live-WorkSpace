import React from 'react';
import { useNavigate } from 'react-router-dom';
import { formatDurationSeconds, formatTargetMinutes, formatTimestampInTz } from '../utils/slaHelpers';

/**
 * Reusable SLA Warning & Breach Banners (Prompt 51).
 * Renders exclusively from backend-authorized alert items.
 */
export const SlaAlertBanner = ({
  alert,
  onInspect,
  onDismiss,
  className = '',
}) => {
  const navigate = useNavigate();
  if (!alert) return null;

  const isBreach = alert.alert_type === 'sla_breach';
  const durationLabel = isBreach
    ? `Overdue by ${alert.overrun_duration || formatDurationSeconds(alert.overrun_seconds) || 'Overdue'}`
    : `${formatDurationSeconds(alert.remaining_seconds, { showSeconds: true }) || 'Soon'} remaining`;

  return (
    <div
      className={`w-full bg-surface-card rounded-xl p-space-md shadow-md relative overflow-hidden border ${
        isBreach ? 'border-severity-blocker/40' : 'border-status-on-hold/40'
      } ${className}`}
      role="alert"
    >
      <div
        className={`absolute left-0 top-0 bottom-0 w-1.5 ${
          isBreach ? 'bg-severity-blocker' : 'bg-status-on-hold'
        }`}
      />
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-space-md pl-2">
        <div className="flex items-start md:items-center gap-space-sm min-w-0">
          <div
            className={`w-10 h-10 rounded-xl flex-shrink-0 flex items-center justify-center ${
              isBreach
                ? 'bg-error-container text-severity-blocker'
                : 'bg-status-on-hold/15 text-status-on-hold'
            }`}
          >
            <span className="material-symbols-outlined text-[22px]">
              {isBreach ? 'warning' : 'hourglass_bottom'}
            </span>
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`px-2 py-0.5 rounded font-label-sm text-label-sm font-bold uppercase tracking-wider ${
                  isBreach
                    ? 'bg-severity-blocker text-on-error'
                    : 'bg-status-on-hold/15 text-status-on-hold'
                }`}
              >
                {isBreach ? 'Active SLA Breach' : 'Approaching Resolution SLA'}
              </span>
              <span className="font-mono font-headline-sm text-headline-sm text-text-primary">
                {alert.ticket_number}
              </span>
              <span
                className={`font-label-sm text-label-sm font-semibold px-2 py-0.5 rounded ${
                  isBreach
                    ? 'text-severity-blocker bg-error-container/60'
                    : 'text-status-on-hold bg-status-on-hold/10'
                }`}
              >
                {durationLabel}
              </span>
              {alert.project_name && (
                <span className="px-2 py-0.5 rounded bg-canvas-lavender text-text-secondary font-label-sm text-label-sm">
                  {alert.project_key ? `${alert.project_key} • ` : ''}
                  {alert.project_name}
                </span>
              )}
            </div>
            <p className="font-body-sm text-body-sm text-text-secondary mt-1 truncate">
              {alert.message}
              {alert.assignee_name ? ` • Assignee: ${alert.assignee_name}` : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-space-sm shrink-0">
          {onInspect && (
            <button
              type="button"
              onClick={() => onInspect(alert)}
              className="px-3 py-1.5 rounded-lg bg-surface-container hover:bg-surface-container-high text-primary font-label-md text-label-md flex items-center gap-1 transition-colors cursor-pointer"
            >
              <span className="material-symbols-outlined text-[16px]">analytics</span>
              <span>Inspect SLA</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => navigate(alert.target_route || `/workspace/tickets/${alert.ticket_id}`)}
            className={`px-3.5 py-1.5 rounded-lg font-label-md text-label-md flex items-center gap-1 shadow-sm transition-colors cursor-pointer ${
              isBreach
                ? 'bg-severity-blocker hover:opacity-90 text-on-error'
                : 'bg-btn-primary hover:bg-primary-hover text-on-primary'
            }`}
          >
            <span className="material-symbols-outlined text-[16px]">visibility</span>
            <span>View Ticket</span>
          </button>
          {onDismiss && (
            <button
              type="button"
              aria-label="Dismiss alert banner"
              onClick={() => onDismiss(alert.id)}
              className="p-1.5 rounded-lg text-text-muted hover:text-text-primary hover:bg-canvas-lavender transition-colors cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]">close</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

/**
 * SLA Warning / Breach Operational Inspection Modal (Prompt 51).
 * Displays strictly verified backend ticket, project, assignee, and dual-timer state.
 */
export const SlaAlertDetailModal = ({ alert, isOpen, onClose }) => {
  const navigate = useNavigate();
  if (!isOpen || !alert) return null;

  const isBreach = alert.alert_type === 'sla_breach';
  const summary = alert.sla_summary || {};
  const tz = summary.timezone || 'UTC';
  const targetResLabel = formatTargetMinutes(summary.resolution_target_minutes);
  const targetRespLabel = formatTargetMinutes(summary.response_target_minutes);
  const elapsedLabel = formatDurationSeconds(summary.elapsed_seconds) || '—';

  return (
    <div
      className="fixed inset-0 bg-inverse-surface/40 backdrop-blur-sm z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={isBreach ? 'SLA Breach Details' : 'SLA Warning Details'}
      onClick={onClose}
    >
      <div
        className="bg-surface-card w-full max-w-2xl rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className={`p-space-lg flex items-center justify-between ${
            isBreach
              ? 'bg-error-container text-on-error-container'
              : 'bg-surface-container-low text-text-primary'
          }`}
        >
          <div className="flex items-center gap-space-sm min-w-0">
            <div
              className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${
                isBreach
                  ? 'bg-severity-blocker text-on-error'
                  : 'bg-status-on-hold/20 text-status-on-hold'
              }`}
            >
              <span className="material-symbols-outlined text-[24px]">
                {isBreach ? 'emergency' : 'hourglass_top'}
              </span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-headline-md text-headline-md font-bold">
                  {isBreach ? 'Active SLA Breach' : 'Resolution SLA Warning'}
                </span>
                <span
                  className={`px-2 py-0.5 rounded-full text-xs font-bold uppercase ${
                    isBreach
                      ? 'bg-severity-blocker text-on-error'
                      : 'bg-status-on-hold/20 text-status-on-hold'
                  }`}
                >
                  {alert.severity}
                </span>
              </div>
              <p className="font-body-sm text-body-sm opacity-90 truncate mt-0.5">
                {alert.ticket_number} — {alert.title}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="w-8 h-8 rounded-lg bg-surface-card/40 hover:bg-surface-card text-text-primary flex items-center justify-center transition-colors cursor-pointer"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {/* Body */}
        <div className="p-space-lg overflow-y-auto space-y-space-md">
          {/* Key Telemetry Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-space-sm">
            <div className="p-space-md bg-canvas-main rounded-xl">
              <span className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider block">
                {isBreach ? 'Overdue Duration' : 'Remaining Window'}
              </span>
              <span
                className={`font-headline-md text-headline-md font-mono font-bold mt-1 block ${
                  isBreach ? 'text-severity-blocker' : 'text-status-on-hold'
                }`}
              >
                {isBreach
                  ? `+${alert.overrun_duration || formatDurationSeconds(alert.overrun_seconds) || 'Overdue'}`
                  : formatDurationSeconds(alert.remaining_seconds, { showSeconds: true }) || 'Soon'}
              </span>
              <span className="font-body-sm text-body-sm text-text-secondary">
                {targetResLabel ? `Target: ${targetResLabel}` : 'Deadline tracked'}
              </span>
            </div>

            <div className="p-space-md bg-canvas-main rounded-xl">
              <span className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider block">
                Resolution Deadline
              </span>
              <span className="font-headline-sm text-headline-sm font-mono font-bold text-text-primary mt-1 block">
                {alert.deadline
                  ? formatTimestampInTz(alert.deadline, tz, { includeDate: true, includeZone: true })
                  : 'Not set'}
              </span>
              <span className="font-body-sm text-body-sm text-text-secondary">
                Elapsed: {elapsedLabel}
              </span>
            </div>

            <div className="p-space-md bg-canvas-main rounded-xl">
              <span className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider block">
                Project &amp; Assignee
              </span>
              <span className="font-headline-sm text-headline-sm font-bold text-text-primary mt-1 block truncate">
                {alert.project_name || 'Workspace'}
              </span>
              <span className="font-body-sm text-body-sm text-text-secondary truncate block">
                {alert.assignee_name || 'Unassigned'}
              </span>
            </div>
          </div>

          {/* Dual SLA Progress */}
          <div className="bg-canvas-main p-space-md rounded-xl space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-label-md text-label-md text-text-secondary uppercase tracking-wider">
                SLA Policy &amp; Dual Milestones
              </span>
              <span className="font-mono text-text-muted">
                {summary.working_schedule || '24x7'} ({tz})
              </span>
            </div>

            <div className="space-y-2">
              <div className="flex justify-between text-xs">
                <span className="text-text-secondary">First Response SLA</span>
                <span className="font-semibold text-text-primary">
                  {summary.response_completed
                    ? summary.response_met === false
                      ? 'Completed (Late)'
                      : 'Met'
                    : targetRespLabel
                    ? `Target: ${targetRespLabel} (Pending)`
                    : 'Not Configured'}
                </span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="text-text-secondary">Resolution SLA</span>
                <span className={`font-semibold ${isBreach ? 'text-severity-blocker' : 'text-status-on-hold'}`}>
                  {alert.elapsed_pct != null ? `${Math.min(999, alert.elapsed_pct)}% elapsed` : isBreach ? 'Breached' : 'Approaching'}
                </span>
              </div>
              <div className="w-full bg-surface-container h-2 rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full ${isBreach ? 'bg-severity-blocker' : 'bg-status-on-hold'}`}
                  style={{
                    width: `${isBreach ? 100 : Math.min(100, Math.max(10, alert.elapsed_pct ?? 80))}%`,
                  }}
                />
              </div>
            </div>
          </div>

          <p className="font-body-sm text-body-sm text-text-secondary bg-canvas-lavender/60 p-3 rounded-xl">
            {alert.message}
          </p>
        </div>

        {/* Footer */}
        <div className="p-space-md bg-canvas-main border-t border-border-subtle flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => {
              onClose?.();
              navigate('/workspace/sla');
            }}
            className="px-3 py-2 rounded-lg text-primary hover:bg-surface-container font-label-md text-label-md transition-colors cursor-pointer"
          >
            Open SLA Overview
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg bg-canvas-lavender hover:bg-surface-container text-text-secondary font-label-md text-label-md transition-colors cursor-pointer"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => {
                onClose?.();
                navigate(alert.target_route || `/workspace/tickets/${alert.ticket_id}`);
              }}
              className="px-4 py-2 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md transition-colors cursor-pointer"
            >
              Go to Ticket Details
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
