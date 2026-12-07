import React from 'react';
import {
  getEffectiveSlaSnapshot,
  formatDurationSeconds,
  formatTimestampInTz,
  SLA_STATES,
} from '../utils/slaHelpers';
import { useSlaClock } from '../hooks/useSlaClock';

/**
 * Medium Dual-Timer Box (Prompt 49 — Form Factor: Medium Card for Kanban & Queue Triage).
 * Displays Response SLA state, Resolution SLA countdown/overrun/pause, and progress bar.
 */
export const SlaTimerCard = ({
  ticket,
  nowMs: externalNowMs = null,
  fetchedAtMs = null,
  compact = false,
  className = '',
}) => {
  const needsLiveTick =
    externalNowMs === null &&
    Boolean(
      ticket &&
        !['resolved', 'closed'].includes((ticket.status || '').toLowerCase()) &&
        !(ticket.sla_summary?.is_paused) &&
        (ticket.sla_summary?.resolution_deadline || ticket.deadline)
    );
  const internalNowMs = useSlaClock(needsLiveTick, 1000);
  const nowMs = externalNowMs ?? internalNowMs;

  const snap = getEffectiveSlaSnapshot(ticket, nowMs, fetchedAtMs);
  const { meta } = snap;

  // Response SLA label
  let respLabel = 'Not Configured';
  let respClass = 'text-text-muted';
  let respIcon = 'hourglass_empty';
  if (snap.responseCompleted) {
    const respDur = formatDurationSeconds(ticket?.sla_summary?.response_elapsed_seconds, { showSeconds: false });
    if (snap.responseMet === false) {
      respLabel = respDur ? `Breached (${respDur})` : 'Response Late';
      respClass = 'text-severity-blocker';
      respIcon = 'warning';
    } else {
      respLabel = respDur ? `MET (${respDur})` : 'MET';
      respClass = 'text-status-resolved';
      respIcon = 'mark_chat_read';
    }
  } else if (snap.responseStatus === SLA_STATES.BREACHED) {
    respLabel = 'Response Breached';
    respClass = 'text-severity-blocker';
    respIcon = 'warning';
  } else if (snap.responseStatus === SLA_STATES.APPROACHING_BREACH) {
    const r = formatDurationSeconds(ticket?.sla_summary?.response_remaining_seconds);
    respLabel = r ? `${r} left` : 'Due soon';
    respClass = 'text-severity-critical';
    respIcon = 'hourglass_top';
  } else if (snap.responseStatus === SLA_STATES.WITHIN_SLA) {
    const r = formatDurationSeconds(ticket?.sla_summary?.response_remaining_seconds);
    respLabel = r ? `${r} left` : 'Active';
    respClass = 'text-status-resolved';
    respIcon = 'schedule';
  } else if (snap.responseStatus === SLA_STATES.SLA_NOT_APPLICABLE) {
    respLabel = 'N/A';
  }

  const barPct =
    snap.isBreached
      ? 100
      : snap.elapsedPct !== null && snap.elapsedPct !== undefined
      ? Math.max(4, Math.min(100, snap.elapsedPct))
      : snap.isCompleted && snap.resolutionDeadline
      ? 100
      : 0;

  return (
    <div className={`bg-surface-container-low rounded-lg ${compact ? 'p-2' : 'p-2.5'} space-y-1.5 ${className}`}>
      {/* Response SLA Row */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={`material-symbols-outlined text-[15px] ${respClass}`}>{respIcon}</span>
          <span className="font-label-sm text-label-sm text-text-secondary truncate">Response</span>
        </div>
        <span className={`font-mono text-label-sm font-bold whitespace-nowrap ${respClass}`}>
          {respLabel}
        </span>
      </div>

      {/* Resolution SLA Row */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={`material-symbols-outlined text-[15px] ${meta.pillText}`}>{meta.icon}</span>
          <span className="font-label-sm text-label-sm text-text-secondary truncate">Resolution</span>
        </div>
        <span className={`font-mono text-label-sm font-bold whitespace-nowrap ${meta.pillText}`}>
          {snap.displayText}
        </span>
      </div>

      {/* Progress Bar */}
      {(snap.resolutionDeadline || snap.isCompleted) && (
        <div className="w-full bg-surface-card h-1.5 rounded-full overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-300 ${meta.barBg}`}
            style={{ width: `${barPct}%` }}
          />
        </div>
      )}

      {/* Deadline Footer */}
      {!compact && snap.resolutionDeadline && (
        <div className="flex items-center justify-between text-[11px] font-mono text-text-muted pt-0.5">
          <span>{snap.isPaused ? 'Clock Frozen' : 'Deadline'}</span>
          <span>
            {formatTimestampInTz(snap.resolutionDeadline, snap.timezone, {
              includeDate: true,
              includeZone: false,
            })}
          </span>
        </div>
      )}
    </div>
  );
};

export default SlaTimerCard;
