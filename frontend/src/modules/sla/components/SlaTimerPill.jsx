import React from 'react';
import { getEffectiveSlaSnapshot, formatTimestampInTz } from '../utils/slaHelpers';
import { useSlaClock } from '../hooks/useSlaClock';

/**
 * Compact Inline SLA Timer Pill (Prompt 49 — Form Factor: Compact Table Row).
 * Renders a 28px-friendly status pill with live countdown / overrun / pause / completion state.
 * Accepts optional `nowMs` from a parent table so 100 rows share 1 clock tick.
 */
export const SlaTimerPill = ({
  ticket,
  nowMs: externalNowMs = null,
  fetchedAtMs = null,
  showTooltip = true,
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

  const tooltip = showTooltip
    ? snap.resolutionDeadline
      ? `${meta.label} • Deadline: ${formatTimestampInTz(snap.resolutionDeadline, snap.timezone, {
          includeDate: true,
          includeZone: true,
        })}`
      : meta.label
    : undefined;

  return (
    <span
      title={tooltip}
      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full font-mono text-label-sm font-semibold whitespace-nowrap ${meta.pillBg} ${meta.pillText} ${className}`}
    >
      {meta.pulse ? (
        <span className="relative flex h-2 w-2 shrink-0">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-severity-critical opacity-75" />
          <span className="relative inline-flex rounded-full h-2 w-2 bg-severity-critical" />
        </span>
      ) : (
        <span className="material-symbols-outlined text-[14px] shrink-0">{meta.icon}</span>
      )}
      <span>{snap.displayText}</span>
    </span>
  );
};

export default SlaTimerPill;
