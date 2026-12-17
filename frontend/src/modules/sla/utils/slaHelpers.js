/**
 * Shared SLA formatting and state-normalization helpers.
 * Consumes backend-authoritative `sla_summary` and persisted ticket timestamps.
 * Never fabricates deadlines, pause rules, or breach status on the client.
 */

export const SLA_STATES = {
  WITHIN_SLA: 'within_sla',
  APPROACHING_BREACH: 'approaching_breach',
  AT_RISK_URGENT: 'at_risk_urgent',
  BREACHED: 'breached',
  PAUSED: 'paused',
  RESPONSE_COMPLETED: 'response_completed',
  RESOLUTION_COMPLETED: 'resolution_completed',
  SLA_NOT_CONFIGURED: 'sla_not_configured',
  SLA_NOT_APPLICABLE: 'sla_not_applicable',
};

export const SLA_STATE_META = {
  within_sla: {
    key: 'within_sla',
    label: 'Within SLA',
    shortLabel: 'Healthy',
    icon: 'check_circle',
    pillBg: 'bg-status-resolved/15',
    pillText: 'text-status-resolved',
    dotBg: 'bg-status-resolved',
    barBg: 'bg-status-resolved',
    pulse: false,
  },
  approaching_breach: {
    key: 'approaching_breach',
    label: 'Approaching Breach',
    shortLabel: 'Warning',
    icon: 'hourglass_top',
    pillBg: 'bg-severity-critical/15',
    pillText: 'text-severity-critical',
    dotBg: 'bg-severity-critical',
    barBg: 'bg-severity-critical',
    pulse: false,
  },
  at_risk_urgent: {
    key: 'at_risk_urgent',
    label: 'At Risk (<15m)',
    shortLabel: 'At Risk',
    icon: 'farsight_digital',
    pillBg: 'bg-severity-critical/20',
    pillText: 'text-tertiary-container',
    dotBg: 'bg-severity-critical',
    barBg: 'bg-severity-critical',
    pulse: true,
  },
  breached: {
    key: 'breached',
    label: 'Breached',
    shortLabel: 'Breached',
    icon: 'warning',
    pillBg: 'bg-severity-blocker/15',
    pillText: 'text-severity-blocker',
    dotBg: 'bg-severity-blocker',
    barBg: 'bg-severity-blocker',
    pulse: false,
  },
  paused: {
    key: 'paused',
    label: 'Paused',
    shortLabel: 'Paused',
    icon: 'pause_circle',
    pillBg: 'bg-status-closed/15',
    pillText: 'text-text-secondary',
    dotBg: 'bg-status-closed',
    barBg: 'bg-text-muted',
    pulse: false,
  },
  response_completed: {
    key: 'response_completed',
    label: 'Response Met',
    shortLabel: 'Met',
    icon: 'mark_email_read',
    pillBg: 'bg-status-resolved/15',
    pillText: 'text-status-resolved',
    dotBg: 'bg-status-resolved',
    barBg: 'bg-status-resolved',
    pulse: false,
  },
  resolution_completed: {
    key: 'resolution_completed',
    label: 'Resolution Completed',
    shortLabel: 'Completed',
    icon: 'done_all',
    pillBg: 'bg-status-resolved/15',
    pillText: 'text-status-resolved',
    dotBg: 'bg-status-resolved',
    barBg: 'bg-status-resolved',
    pulse: false,
  },
  sla_not_configured: {
    key: 'sla_not_configured',
    label: 'SLA Not Configured',
    shortLabel: 'Unconfigured',
    icon: 'schedule',
    pillBg: 'bg-surface-container',
    pillText: 'text-text-muted',
    dotBg: 'bg-text-muted',
    barBg: 'bg-surface-container-high',
    pulse: false,
  },
  sla_not_applicable: {
    key: 'sla_not_applicable',
    label: 'SLA N/A',
    shortLabel: 'N/A',
    icon: 'remove_circle_outline',
    pillBg: 'bg-surface-container',
    pillText: 'text-text-muted',
    dotBg: 'bg-text-muted',
    barBg: 'bg-surface-container-high',
    pulse: false,
  },
};

/**
 * Clamp and format a non-negative duration in seconds safely.
 * Prevents negative-duration formatting artifacts.
 */
export function formatDurationSeconds(rawSeconds, { showSeconds = false, compact = true } = {}) {
  if (rawSeconds === null || rawSeconds === undefined || Number.isNaN(Number(rawSeconds))) {
    return null;
  }
  const total = Math.max(0, Math.floor(Number(rawSeconds)));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  const pad = (n) => String(n).padStart(2, '0');

  if (days > 0) {
    return hours > 0 ? `${days}d ${pad(hours)}h` : `${days}d`;
  }
  if (hours > 0) {
    if (showSeconds && !compact) {
      return `${pad(hours)}h ${pad(minutes)}m ${pad(secs)}s`;
    }
    return minutes > 0 || !compact ? `${pad(hours)}h ${pad(minutes)}m` : `${hours}h`;
  }
  if (minutes > 0) {
    if (showSeconds) {
      return `${pad(minutes)}m ${pad(secs)}s`;
    }
    return `${minutes}m`;
  }
  return `${secs}s`;
}

/**
 * Format target minutes (e.g. 15 -> '15m', 120 -> '2h', 1440 -> '1d').
 */
export function formatTargetMinutes(minutes) {
  if (minutes === null || minutes === undefined || Number.isNaN(Number(minutes)) || Number(minutes) <= 0) {
    return null;
  }
  return formatDurationSeconds(Number(minutes) * 60, { showSeconds: false, compact: true });
}

/**
 * Format a UTC ISO timestamp in the workspace's configured IANA timezone.
 */
export function formatTimestampInTz(isoString, tz = 'UTC', opts = {}) {
  if (!isoString) return 'Not set';
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return 'Invalid date';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'UTC',
      month: opts.includeDate ? 'short' : undefined,
      day: opts.includeDate ? 'numeric' : undefined,
      hour: '2-digit',
      minute: '2-digit',
      hour12: opts.hour12 ?? false,
      timeZoneName: opts.includeZone ? 'short' : undefined,
    }).format(dt);
  } catch {
    return dt.toLocaleString();
  }
}

/**
 * Derive a live, drift-free SLA snapshot for a ticket from backend `sla_summary`
 * (or persisted ticket fields when `sla_summary` is unavailable).
 *
 * Visual 1s countdowns interpolate strictly from backend-authoritative `wall_remaining_seconds`
 * / `overrun_seconds` / `resolution_deadline` without redefining policy rules.
 */
export function getEffectiveSlaSnapshot(ticket, nowMs = Date.now(), fetchedAtMs = null) {
  if (!ticket) {
    return {
      state: SLA_STATES.SLA_NOT_APPLICABLE,
      meta: SLA_STATE_META.sla_not_applicable,
      displayText: 'SLA N/A',
      isActive: false,
      isBreached: false,
      isPaused: false,
      isApproaching: false,
      isCompleted: false,
      remainingSeconds: null,
      overrunSeconds: null,
      elapsedSeconds: null,
      elapsedPct: null,
      responseCompleted: false,
      responseStatus: SLA_STATES.SLA_NOT_CONFIGURED,
      responseMet: null,
      resolutionMet: null,
      resolutionDeadline: null,
      responseDeadline: null,
      firstResponseAt: null,
      resolvedAt: null,
      pausedAt: null,
      totalPausedSeconds: 0,
      timezone: 'UTC',
      workingSchedule: '24x7 Continuous Tier-1 Operations',
      pauseOnHold: true,
    };
  }

  const s = ticket.sla_summary;
  const ticketStatus = (ticket.status || 'open').toLowerCase();
  const deltaSinceFetchSec = fetchedAtMs ? Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000)) : 0;

  if (s) {
    let state = s.state || SLA_STATES.SLA_NOT_CONFIGURED;
    let remainingSeconds = s.remaining_seconds ?? null;
    let overrunSeconds = s.overrun_seconds ?? null;
    let isBreached = Boolean(s.is_breached);
    let isPaused = Boolean(s.is_paused);
    let isApproaching = Boolean(s.is_approaching_breach);
    const isCompleted = Boolean(s.resolution_completed);

    // Visual live countdown for active unpaused tickets only
    if (!isCompleted && !isPaused) {
      if (isBreached) {
        if (overrunSeconds !== null) {
          overrunSeconds = Math.max(0, overrunSeconds + deltaSinceFetchSec);
        } else if (s.resolution_deadline) {
          const dlMs = new Date(s.resolution_deadline).getTime();
          if (!Number.isNaN(dlMs) && nowMs > dlMs) {
            overrunSeconds = Math.floor((nowMs - dlMs) / 1000);
          }
        }
      } else if (s.is_active && s.wall_remaining_seconds !== null && s.wall_remaining_seconds !== undefined) {
        const wallRem = Math.max(0, s.wall_remaining_seconds - deltaSinceFetchSec);
        // Only adjust working remainingSeconds proportionally if 24x7 or wall clock ticks down
        if (remainingSeconds !== null) {
          const isBusiness = (s.working_schedule || '').toLowerCase().includes('business');
          remainingSeconds = isBusiness ? remainingSeconds : wallRem;
        } else {
          remainingSeconds = wallRem;
        }
        if (wallRem === 0 && s.resolution_deadline && new Date(s.resolution_deadline).getTime() <= nowMs) {
          // Crossed deadline locally while awaiting next server sync
          isBreached = true;
          isApproaching = false;
          state = SLA_STATES.BREACHED;
          overrunSeconds = Math.max(0, Math.floor((nowMs - new Date(s.resolution_deadline).getTime()) / 1000));
          remainingSeconds = null;
        }
      }
    }

    let metaKey = state;
    if (
      state === SLA_STATES.APPROACHING_BREACH &&
      (s.is_at_risk_urgent || (s.elapsed_pct == null && remainingSeconds !== null && remainingSeconds <= 900))
    ) {
      metaKey = SLA_STATES.AT_RISK_URGENT;
    }
    if (state === SLA_STATES.RESOLUTION_COMPLETED && s.resolution_met === false) {
      metaKey = 'resolution_completed';
    }
    const meta = SLA_STATE_META[metaKey] || SLA_STATE_META.sla_not_configured;

    let displayText = meta.label;
    if (state === SLA_STATES.PAUSED) {
      const frozen = formatDurationSeconds(remainingSeconds, { showSeconds: false });
      displayText = frozen ? `Paused (${frozen} left)` : 'Paused (On Hold)';
    } else if (isBreached) {
      const ov = formatDurationSeconds(overrunSeconds, { showSeconds: false }) || s.overrun_duration || 'Overdue';
      displayText = `Breached +${ov}`;
    } else if (state === SLA_STATES.RESOLUTION_COMPLETED) {
      if (s.resolution_met === true) {
        displayText = 'Completed Within SLA';
      } else if (s.resolution_met === false) {
        const ov = formatDurationSeconds(overrunSeconds, { showSeconds: false });
        displayText = ov ? `Closed (Breached +${ov})` : 'Closed (Breached)';
      } else {
        displayText = 'Resolution Completed';
      }
    } else if (state === SLA_STATES.APPROACHING_BREACH || state === SLA_STATES.WITHIN_SLA) {
      const rem = formatDurationSeconds(remainingSeconds, { showSeconds: remainingSeconds !== null && remainingSeconds < 3600 });
      displayText = rem ? `${rem} rem.` : meta.label;
    }

    return {
      state,
      metaKey,
      meta,
      displayText,
      isActive: Boolean(s.is_active),
      isBreached,
      isPaused,
      isApproaching,
      isAtRiskUrgent: Boolean(
        s.is_at_risk_urgent ||
          (s.elapsed_pct == null && remainingSeconds !== null && remainingSeconds <= 900 && !isPaused && !isBreached && !isCompleted)
      ),
      isCompleted,
      remainingSeconds,
      overrunSeconds,
      elapsedSeconds: s.elapsed_seconds ?? null,
      elapsedPct: s.elapsed_pct ?? null,
      responseCompleted: Boolean(s.response_completed),
      responseStatus: s.response_status || SLA_STATES.SLA_NOT_CONFIGURED,
      responseMet: s.response_met ?? null,
      resolutionMet: s.resolution_met ?? null,
      responseTargetMinutes: s.response_target_minutes ?? null,
      resolutionTargetMinutes: s.resolution_target_minutes ?? null,
      resolutionDeadline: s.resolution_deadline || ticket.deadline || null,
      responseDeadline: s.response_deadline || null,
      firstResponseAt: s.first_response_at || ticket.first_response_at || null,
      resolvedAt: s.resolved_at || null,
      pausedAt: s.paused_at || null,
      totalPausedSeconds: s.total_paused_seconds || 0,
      timezone: s.timezone || 'UTC',
      workingSchedule: s.working_schedule || '24x7 Continuous Tier-1 Operations',
      pauseOnHold: s.pause_on_hold ?? true,
      ackTargetMinutes: s.ack_target_minutes ?? ticket.ack_limit_minutes ?? null,
      ackSlaConfigured: Boolean(s.ack_sla_configured ?? (s.ack_target_minutes != null || ticket.ack_limit_minutes != null)),
      ackSlaState: s.ack_sla_state || (ticket.ack_status ? String(ticket.ack_status).toLowerCase() : 'unconfigured'),
      ackStatus: s.ack_status || ticket.ack_status || null,
      ackAt: s.ack_at || ticket.ack_at || null,
      workStartedAt: s.work_started_at || ticket.work_started_at || null,
    };
  }

  const fallbackAckFields = {
    ackTargetMinutes: ticket.ack_limit_minutes ?? null,
    ackSlaConfigured: ticket.ack_limit_minutes != null,
    ackSlaState: ticket.ack_status ? String(ticket.ack_status).toLowerCase() : 'unconfigured',
    ackStatus: ticket.ack_status || null,
    ackAt: ticket.ack_at || null,
    workStartedAt: ticket.work_started_at || null,
  };

  // Fallback using persisted Ticket fields when sla_summary isn't attached
  const isTerminal = ['resolved', 'closed'].includes(ticketStatus);
  if (isTerminal) {
    return {
      state: ticket.deadline ? SLA_STATES.RESOLUTION_COMPLETED : SLA_STATES.SLA_NOT_APPLICABLE,
      metaKey: ticket.deadline ? 'resolution_completed' : 'sla_not_applicable',
      meta: ticket.deadline ? SLA_STATE_META.resolution_completed : SLA_STATE_META.sla_not_applicable,
      displayText: ticket.deadline ? 'Resolution Completed' : 'SLA N/A',
      isActive: false,
      isBreached: false,
      isPaused: false,
      isApproaching: false,
      isAtRiskUrgent: false,
      isCompleted: true,
      remainingSeconds: null,
      overrunSeconds: null,
      elapsedSeconds: null,
      elapsedPct: null,
      responseCompleted: Boolean(ticket.first_response_at),
      responseStatus: ticket.first_response_at ? SLA_STATES.RESPONSE_COMPLETED : SLA_STATES.SLA_NOT_CONFIGURED,
      responseMet: null,
      resolutionMet: null,
      resolutionDeadline: ticket.deadline || null,
      responseDeadline: null,
      firstResponseAt: ticket.first_response_at || null,
      resolvedAt: null,
      pausedAt: null,
      totalPausedSeconds: 0,
      timezone: 'UTC',
      workingSchedule: '24x7 Continuous Tier-1 Operations',
      pauseOnHold: true,
      ...fallbackAckFields,
    };
  }

  if (!ticket.deadline) {
    return {
      state: SLA_STATES.SLA_NOT_CONFIGURED,
      metaKey: 'sla_not_configured',
      meta: SLA_STATE_META.sla_not_configured,
      displayText: 'No SLA Target',
      isActive: false,
      isBreached: false,
      isPaused: false,
      isApproaching: false,
      isAtRiskUrgent: false,
      isCompleted: false,
      remainingSeconds: null,
      overrunSeconds: null,
      elapsedSeconds: null,
      elapsedPct: null,
      responseCompleted: Boolean(ticket.first_response_at),
      responseStatus: ticket.first_response_at ? SLA_STATES.RESPONSE_COMPLETED : SLA_STATES.SLA_NOT_CONFIGURED,
      responseMet: null,
      resolutionMet: null,
      resolutionDeadline: null,
      responseDeadline: null,
      firstResponseAt: ticket.first_response_at || null,
      resolvedAt: null,
      pausedAt: null,
      totalPausedSeconds: 0,
      timezone: 'UTC',
      workingSchedule: '24x7 Continuous Tier-1 Operations',
      pauseOnHold: true,
      ...fallbackAckFields,
    };
  }

  const dlMs = new Date(ticket.deadline).getTime();
  const diffSec = Math.floor((dlMs - nowMs) / 1000);
  if (ticket.is_breached || diffSec < 0) {
    const ovSec = Math.max(0, -diffSec);
    return {
      state: SLA_STATES.BREACHED,
      metaKey: 'breached',
      meta: SLA_STATE_META.breached,
      displayText: `Breached +${formatDurationSeconds(ovSec) || ticket.overrun_duration || 'Overdue'}`,
      isActive: true,
      isBreached: true,
      isPaused: false,
      isApproaching: false,
      isAtRiskUrgent: false,
      isCompleted: false,
      remainingSeconds: null,
      overrunSeconds: ovSec,
      elapsedSeconds: null,
      elapsedPct: 100,
      responseCompleted: Boolean(ticket.first_response_at),
      responseStatus: ticket.first_response_at ? SLA_STATES.RESPONSE_COMPLETED : SLA_STATES.SLA_NOT_CONFIGURED,
      responseMet: null,
      resolutionMet: false,
      resolutionDeadline: ticket.deadline,
      responseDeadline: null,
      firstResponseAt: ticket.first_response_at || null,
      resolvedAt: null,
      pausedAt: null,
      totalPausedSeconds: 0,
      timezone: 'UTC',
      workingSchedule: '24x7 Continuous Tier-1 Operations',
      pauseOnHold: true,
      ...fallbackAckFields,
    };
  }

  const approaching = diffSec < 3600;
  const urgent = diffSec <= 900;
  const state = approaching ? SLA_STATES.APPROACHING_BREACH : SLA_STATES.WITHIN_SLA;
  const metaKey = urgent ? 'at_risk_urgent' : state;
  return {
    state,
    metaKey,
    meta: SLA_STATE_META[metaKey],
    displayText: `${formatDurationSeconds(diffSec, { showSeconds: diffSec < 3600 }) || '0s'} rem.`,
    isActive: true,
    isBreached: false,
    isPaused: false,
    isApproaching: approaching,
    isAtRiskUrgent: urgent,
    isCompleted: false,
    remainingSeconds: diffSec,
    overrunSeconds: null,
    elapsedSeconds: null,
    elapsedPct: null,
    responseCompleted: Boolean(ticket.first_response_at),
    responseStatus: ticket.first_response_at ? SLA_STATES.RESPONSE_COMPLETED : SLA_STATES.SLA_NOT_CONFIGURED,
    responseMet: null,
    resolutionMet: null,
    resolutionDeadline: ticket.deadline,
    responseDeadline: null,
    firstResponseAt: ticket.first_response_at || null,
    resolvedAt: null,
    pausedAt: null,
    totalPausedSeconds: 0,
    timezone: 'UTC',
    workingSchedule: '24x7 Continuous Tier-1 Operations',
    pauseOnHold: true,
    ...fallbackAckFields,
  };
}
