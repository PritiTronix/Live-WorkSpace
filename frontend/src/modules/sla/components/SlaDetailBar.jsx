import React from 'react';
import { Link } from 'react-router-dom';
import {
  getEffectiveSlaSnapshot,
  formatDurationSeconds,
  formatTargetMinutes,
  formatTimestampInTz,
  SLA_STATES,
} from '../utils/slaHelpers';
import { useSlaClock } from '../hooks/useSlaClock';
import { SlaTimerPill } from './SlaTimerPill';

/**
 * Expanded Dual-Milestone SLA Bar (Prompt 49 — Form Factor: Expanded Detailed).
 * Renders workspace schedule/timezone context, First Response SLA card,
 * Resolution SLA card, and 4-step milestone timeline from backend-authoritative fields.
 */
export const SlaDetailBar = ({
  ticket,
  fetchedAtMs = null,
  showOverviewLink = true,
  className = '',
}) => {
  const isTerminal = ['resolved', 'closed'].includes((ticket?.status || '').toLowerCase());
  const needsLiveTick = Boolean(
    ticket &&
      !isTerminal &&
      !(ticket.sla_summary?.is_paused) &&
      (ticket.sla_summary?.resolution_deadline || ticket.deadline)
  );
  const nowMs = useSlaClock(needsLiveTick, 1000);
  const snap = getEffectiveSlaSnapshot(ticket, nowMs, fetchedAtMs);

  const respTargetLabel = formatTargetMinutes(snap.responseTargetMinutes);
  const resTargetLabel = formatTargetMinutes(snap.resolutionTargetMinutes);

  // First response progress & status
  let respBadgeText = 'Not Configured';
  let respBadgeClass = 'bg-surface-container text-text-muted';
  let respBarColor = 'bg-surface-container-high';
  let respPct = 0;

  if (snap.responseCompleted) {
    const respDur = formatDurationSeconds(ticket?.sla_summary?.response_elapsed_seconds, { showSeconds: true });
    if (snap.responseMet === false) {
      respBadgeText = respDur ? `Breached (${respDur})` : 'Response Late';
      respBadgeClass = 'bg-severity-blocker/15 text-severity-blocker';
      respBarColor = 'bg-severity-blocker';
      respPct = 100;
    } else {
      respBadgeText = respDur ? `Achieved in ${respDur}` : 'Target Met';
      respBadgeClass = 'bg-status-resolved/15 text-status-resolved';
      respBarColor = 'bg-status-resolved';
      respPct = 100;
    }
  } else if (snap.responseStatus === SLA_STATES.BREACHED) {
    const ov = formatDurationSeconds(ticket?.sla_summary?.response_overrun_seconds);
    respBadgeText = ov ? `Breached (+${ov})` : 'Response Breached';
    respBadgeClass = 'bg-severity-blocker/15 text-severity-blocker';
    respBarColor = 'bg-severity-blocker';
    respPct = 100;
  } else if (snap.responseStatus === SLA_STATES.APPROACHING_BREACH) {
    const rem = formatDurationSeconds(ticket?.sla_summary?.response_remaining_seconds, { showSeconds: true });
    respBadgeText = rem ? `${rem} rem.` : 'Approaching';
    respBadgeClass = 'bg-severity-critical/15 text-severity-critical';
    respBarColor = 'bg-severity-critical';
    respPct = 80;
  } else if (snap.responseStatus === SLA_STATES.WITHIN_SLA) {
    const rem = formatDurationSeconds(ticket?.sla_summary?.response_remaining_seconds, { showSeconds: true });
    respBadgeText = rem ? `${rem} rem.` : 'Active';
    respBadgeClass = 'bg-status-resolved/15 text-status-resolved';
    respBarColor = 'bg-status-resolved';
    respPct = 40;
  }

  // Resolution progress
  const resBarPct =
    snap.isBreached
      ? 100
      : snap.elapsedPct !== null && snap.elapsedPct !== undefined
      ? Math.max(4, Math.min(100, snap.elapsedPct))
      : snap.isCompleted && snap.resolutionDeadline
      ? 100
      : 0;

  const elapsedFormatted = formatDurationSeconds(snap.elapsedSeconds, { showSeconds: false });
  const pausedFormatted = formatDurationSeconds(snap.totalPausedSeconds, { showSeconds: false });

  return (
    <div className={`bg-surface-card rounded-xl p-space-lg shadow-sm space-y-space-lg ${className}`}>
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border-subtle pb-space-sm">
        <div className="flex items-center gap-2">
          <span className="material-symbols-outlined text-primary text-xl">acute</span>
          <div>
            <h2 className="font-headline-sm text-headline-sm text-text-primary">
              Incident SLA Tracking &amp; Milestones
            </h2>
            <p className="font-body-sm text-body-sm text-text-muted">
              {snap.workingSchedule} • {snap.timezone}
              {snap.pauseOnHold ? ' • Pause on Hold Enabled' : ''}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2.5 flex-wrap">
          <SlaTimerPill ticket={ticket} nowMs={nowMs} fetchedAtMs={fetchedAtMs} />
          {showOverviewLink && (
            <Link
              to="/workspace/sla"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-canvas-lavender hover:bg-primary-fixed text-primary font-label-sm text-xs font-semibold transition-colors"
            >
              <span>SLA Overview</span>
              <span className="material-symbols-outlined text-xs">arrow_forward</span>
            </Link>
          )}
        </div>
      </div>

      {/* Dual Milestones: First Response & Resolution */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-space-md">
        {/* Milestone A: First Response SLA */}
        <div className="bg-surface-container-low rounded-xl p-space-md space-y-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className={`w-7 h-7 rounded-lg flex items-center justify-center ${respBadgeClass}`}>
                <span className="material-symbols-outlined text-[18px]">mark_email_read</span>
              </div>
              <div>
                <h3 className="font-label-md text-label-md font-bold text-text-primary">First Response SLA</h3>
                <p className="font-body-sm text-body-sm text-text-secondary">
                  {respTargetLabel ? `Policy Target: ≤ ${respTargetLabel}` : 'No response target configured'}
                </p>
              </div>
            </div>
            <span className={`px-2.5 py-1 rounded-full font-label-sm text-label-sm font-bold ${respBadgeClass}`}>
              {respBadgeText}
            </span>
          </div>

          <div className="w-full bg-surface-card rounded-full h-2 overflow-hidden">
            <div className={`h-full rounded-full transition-all duration-300 ${respBarColor}`} style={{ width: `${respPct}%` }} />
          </div>

          <div className="flex flex-wrap justify-between gap-2 font-mono text-[11px] text-text-muted">
            <span>
              Created: {formatTimestampInTz(ticket?.created_at, snap.timezone, { includeZone: true })}
            </span>
            <span>
              Target: {snap.responseDeadline ? formatTimestampInTz(snap.responseDeadline, snap.timezone, { includeZone: true }) : 'Not set'}
            </span>
          </div>
        </div>

        {/* Milestone B: Resolution SLA */}
        <div className="bg-surface-container-low rounded-xl p-space-md space-y-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className={`w-7 h-7 rounded-lg flex items-center justify-center ${snap.meta.pillBg} ${snap.meta.pillText}`}>
                <span className="material-symbols-outlined text-[18px]">{snap.meta.icon}</span>
              </div>
              <div>
                <h3 className="font-label-md text-label-md font-bold text-text-primary">Resolution SLA</h3>
                <p className="font-body-sm text-body-sm text-text-secondary">
                  {resTargetLabel
                    ? `Policy Target: ≤ ${resTargetLabel}`
                    : snap.resolutionDeadline
                    ? 'Deadline-tracked target'
                    : 'No resolution deadline set'}
                </p>
              </div>
            </div>
            <SlaTimerPill ticket={ticket} nowMs={nowMs} fetchedAtMs={fetchedAtMs} showTooltip={false} />
          </div>

          <div className="w-full bg-surface-card rounded-full h-2 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${snap.meta.barBg}`}
              style={{ width: `${resBarPct}%` }}
            />
          </div>

          <div className="flex flex-wrap justify-between gap-2 font-mono text-[11px] text-text-muted">
            <span>Elapsed: {elapsedFormatted || '—'}</span>
            {pausedFormatted && snap.totalPausedSeconds > 0 && (
              <span>Paused: {pausedFormatted}</span>
            )}
            <span>
              Deadline:{' '}
              {snap.resolutionDeadline
                ? formatTimestampInTz(snap.resolutionDeadline, snap.timezone, {
                    includeDate: true,
                    includeZone: true,
                  })
                : 'Not set'}
            </span>
          </div>
        </div>
      </div>

      {/* Independent Assignment Acknowledgment & Work-Start Clocks */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-space-md">
        <div className="bg-surface-container-low rounded-xl p-space-md flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="font-label-md text-label-md font-bold text-text-primary">
              Assignment Acknowledgment SLA
            </p>
            <p className="font-body-sm text-body-sm text-text-secondary">
              {snap.ackSlaConfigured && snap.ackTargetMinutes != null
                ? `Configured Target: ≤ ${formatTargetMinutes(snap.ackTargetMinutes)}`
                : 'Acknowledgment target: Unconfigured'}
            </p>
          </div>
          <span
            className={`px-2.5 py-1 rounded-full font-label-sm text-label-sm font-bold shrink-0 ${
              snap.ackSlaState === 'declined' || snap.ackSlaState === 'breached' || snap.ackSlaState === 'met_late'
                ? 'bg-severity-blocker/15 text-severity-blocker'
                : snap.ackSlaState === 'accepted' || snap.ackSlaState === 'met_on_time' || snap.ackStatus === 'accepted'
                ? 'bg-status-resolved/15 text-status-resolved'
                : snap.ackSlaState === 'pending' || snap.ackSlaState === 'active'
                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : 'bg-surface-container text-text-muted'
            }`}
          >
            {snap.ackStatus === 'declined'
              ? 'Declined'
              : snap.ackStatus === 'pending'
              ? 'Pending'
              : snap.ackAt
              ? `Accepted (${formatTimestampInTz(snap.ackAt, snap.timezone)})`
              : snap.ackSlaConfigured
              ? 'Accepted'
              : 'Unconfigured'}
          </span>
        </div>

        <div className="bg-surface-container-low rounded-xl p-space-md flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="font-label-md text-label-md font-bold text-text-primary">
              Work Start Tracking
            </p>
            <p className="font-body-sm text-body-sm text-text-secondary">
              {snap.workStartedAt
                ? 'Actual execution started (independent of First Response SLA)'
                : 'Work has not started yet'}
            </p>
          </div>
          <span
            className={`px-2.5 py-1 rounded-full font-mono text-label-sm font-semibold shrink-0 ${
              snap.workStartedAt
                ? 'bg-status-wip/15 text-status-wip'
                : 'bg-surface-container text-text-muted'
            }`}
          >
            {snap.workStartedAt ? formatTimestampInTz(snap.workStartedAt, snap.timezone) : 'Not Started'}
          </span>
        </div>
      </div>

      {/* 4-Step Milestone Timeline */}
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
        <div className="flex flex-col space-y-1.5 p-3 rounded-lg bg-canvas-lavender/80">
          <div className="flex items-center justify-between">
            <span className="w-6 h-6 rounded-full bg-status-resolved text-white flex items-center justify-center">
              <span className="material-symbols-outlined text-sm">check</span>
            </span>
            <span className="font-mono text-body-sm font-semibold text-text-primary">
              {formatTimestampInTz(ticket?.created_at, snap.timezone)}
            </span>
          </div>
          <p className="font-label-md text-label-md text-text-primary pt-1">Created</p>
          <p className="font-body-sm text-body-sm text-text-secondary">Incident ingested</p>
        </div>

        <div className={`flex flex-col space-y-1.5 p-3 rounded-lg ${snap.firstResponseAt ? 'bg-status-resolved/10' : 'bg-canvas-lavender/80'}`}>
          <div className="flex items-center justify-between">
            <span className={`w-6 h-6 rounded-full ${snap.firstResponseAt ? 'bg-status-resolved' : 'bg-outline'} text-white flex items-center justify-center`}>
              <span className="material-symbols-outlined text-sm">{snap.firstResponseAt ? 'task_alt' : 'hourglass_empty'}</span>
            </span>
            <span className={`font-mono text-body-sm font-semibold ${snap.firstResponseAt ? 'text-status-resolved' : 'text-text-secondary'}`}>
              {snap.firstResponseAt ? formatTimestampInTz(snap.firstResponseAt, snap.timezone) : 'Pending'}
            </span>
          </div>
          <p className="font-label-md text-label-md text-text-primary pt-1">First Response</p>
          <p className={`font-body-sm text-body-sm font-medium ${snap.firstResponseAt ? 'text-status-resolved' : 'text-text-secondary'}`}>
            {snap.firstResponseAt
              ? snap.responseMet === false
                ? 'Late Response'
                : 'Target Met'
              : 'Awaiting Triage'}
          </p>
        </div>

        <div className="flex flex-col space-y-1.5 p-3 rounded-lg bg-canvas-lavender/80">
          <div className="flex items-center justify-between">
            <span className={`w-6 h-6 rounded-full ${snap.isBreached ? 'bg-severity-blocker text-white' : 'bg-outline text-white'} flex items-center justify-center`}>
              <span className="material-symbols-outlined text-sm">{snap.isBreached ? 'alarm_off' : 'schedule'}</span>
            </span>
            <span className="font-mono text-body-sm font-semibold text-text-primary">
              {snap.resolutionDeadline ? formatTimestampInTz(snap.resolutionDeadline, snap.timezone) : 'Not set'}
            </span>
          </div>
          <p className="font-label-md text-label-md text-text-primary pt-1">Resolution Target</p>
          <p className="font-body-sm text-body-sm text-text-secondary">
            {snap.resolutionDeadline
              ? formatTimestampInTz(snap.resolutionDeadline, snap.timezone, { includeDate: true, includeZone: true })
              : 'No deadline set'}
          </p>
        </div>

        <div className={`flex flex-col space-y-1.5 p-3 rounded-lg ${snap.isCompleted ? 'bg-status-resolved/15' : snap.isBreached ? 'bg-severity-blocker/15' : snap.isPaused ? 'bg-status-closed/15' : 'bg-canvas-lavender'}`}>
          <div className="flex items-center justify-between">
            <span className={`w-6 h-6 rounded-full ${snap.isCompleted ? 'bg-status-resolved text-white' : snap.isBreached ? 'bg-severity-blocker text-white' : snap.isPaused ? 'bg-status-closed text-white' : 'bg-outline text-white'} flex items-center justify-center`}>
              <span className="material-symbols-outlined text-sm">
                {snap.isCompleted ? 'done_all' : snap.isBreached ? 'priority_high' : snap.isPaused ? 'pause' : 'sync'}
              </span>
            </span>
            <span className={`font-mono text-body-sm font-bold ${snap.isBreached ? 'text-severity-blocker' : 'text-text-primary'}`}>
              {snap.resolvedAt ? formatTimestampInTz(snap.resolvedAt, snap.timezone) : snap.meta.shortLabel}
            </span>
          </div>
          <p className={`font-label-md text-label-md pt-1 ${snap.isBreached ? 'text-severity-blocker font-bold' : 'text-text-primary'}`}>
            {snap.displayText}
          </p>
          <p className="font-body-sm text-body-sm text-text-secondary">
            {snap.isPaused ? 'Clock paused on hold' : snap.isCompleted ? 'Lifecycle closed' : 'Current SLA state'}
          </p>
        </div>
      </div>
    </div>
  );
};

export default SlaDetailBar;
