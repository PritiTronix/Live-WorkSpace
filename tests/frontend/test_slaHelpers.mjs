import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SLA_STATES,
  SLA_STATE_META,
  formatDurationSeconds,
  formatTargetMinutes,
  formatTimestampInTz,
  getEffectiveSlaSnapshot,
} from '../../frontend/src/modules/sla/utils/slaHelpers.js';

test('formatDurationSeconds clamps negative durations and formats units accurately', () => {
  assert.equal(formatDurationSeconds(null), null);
  assert.equal(formatDurationSeconds(undefined), null);
  assert.equal(formatDurationSeconds(Number.NaN), null);
  assert.equal(formatDurationSeconds(-450), '0s');
  assert.equal(formatDurationSeconds(0), '0s');
  assert.equal(formatDurationSeconds(42), '42s');
  assert.equal(formatDurationSeconds(125), '2m');
  assert.equal(formatDurationSeconds(125, { showSeconds: true }), '02m 05s');
  assert.equal(formatDurationSeconds(3600), '1h');
  assert.equal(formatDurationSeconds(3665, { showSeconds: true, compact: false }), '01h 01m 05s');
  assert.equal(formatDurationSeconds(90000), '1d 01h');
  assert.equal(formatDurationSeconds(86400), '1d');
});

test('formatTargetMinutes formats SLA target thresholds accurately', () => {
  assert.equal(formatTargetMinutes(null), null);
  assert.equal(formatTargetMinutes(0), null);
  assert.equal(formatTargetMinutes(-10), null);
  assert.equal(formatTargetMinutes(15), '15m');
  assert.equal(formatTargetMinutes(120), '2h');
  assert.equal(formatTargetMinutes(1440), '1d');
});

test('formatTimestampInTz respects workspace IANA timezone and falls back safely', () => {
  assert.equal(formatTimestampInTz(null, 'UTC'), 'Not set');
  assert.equal(formatTimestampInTz('not-a-date', 'UTC'), 'Invalid date');
  const utcFormatted = formatTimestampInTz('2026-06-15T14:30:00Z', 'UTC', { includeZone: true });
  assert.ok(utcFormatted.includes('14:30'));
  const nyFormatted = formatTimestampInTz('2026-06-15T14:30:00Z', 'America/New_York', { includeZone: false });
  assert.ok(nyFormatted.includes('10:30'));
});

test('getEffectiveSlaSnapshot handles within_sla live countdown without drift', () => {
  const fetchedAtMs = Date.parse('2026-06-15T12:00:00Z');
  const ticket = {
    id: 't1',
    status: 'wip',
    deadline: '2026-06-15T14:00:00Z',
    sla_summary: {
      state: SLA_STATES.WITHIN_SLA,
      is_active: true,
      is_breached: false,
      is_paused: false,
      is_approaching_breach: false,
      resolution_completed: false,
      remaining_seconds: 7200,
      wall_remaining_seconds: 7200,
      resolution_deadline: '2026-06-15T14:00:00Z',
      working_schedule: '24x7 Continuous Tier-1 Operations',
      timezone: 'UTC',
    },
  };

  const snap = getEffectiveSlaSnapshot(ticket, fetchedAtMs + 30_000, fetchedAtMs);
  assert.equal(snap.state, SLA_STATES.WITHIN_SLA);
  assert.equal(snap.remainingSeconds, 7170);
  assert.equal(snap.isBreached, false);
  assert.equal(snap.meta.label, SLA_STATE_META.within_sla.label);
});

test('getEffectiveSlaSnapshot transitions zero-crossing active 24x7 SLA to breached cleanly without negative countdown', () => {
  const fetchedAtMs = Date.parse('2026-06-15T13:59:50Z');
  const ticket = {
    id: 't2',
    status: 'open',
    deadline: '2026-06-15T14:00:00Z',
    sla_summary: {
      state: SLA_STATES.APPROACHING_BREACH,
      is_active: true,
      is_breached: false,
      is_paused: false,
      is_approaching_breach: true,
      is_at_risk_urgent: true,
      resolution_completed: false,
      remaining_seconds: 10,
      wall_remaining_seconds: 10,
      resolution_deadline: '2026-06-15T14:00:00Z',
      working_schedule: '24x7 Continuous Tier-1 Operations',
      timezone: 'UTC',
    },
  };

  const snapWarn = getEffectiveSlaSnapshot(ticket, fetchedAtMs + 5_000, fetchedAtMs);
  assert.equal(snapWarn.state, SLA_STATES.APPROACHING_BREACH);
  assert.equal(snapWarn.metaKey, SLA_STATES.AT_RISK_URGENT);
  assert.equal(snapWarn.remainingSeconds, 5);

  const snapBreached = getEffectiveSlaSnapshot(ticket, fetchedAtMs + 25_000, fetchedAtMs);
  assert.equal(snapBreached.state, SLA_STATES.BREACHED);
  assert.equal(snapBreached.isBreached, true);
  assert.equal(snapBreached.remainingSeconds, null);
  assert.equal(snapBreached.overrunSeconds, 15);
  assert.ok(snapBreached.displayText.startsWith('Breached +'));
});

test('getEffectiveSlaSnapshot freezes paused countdown and preserves business-hours working remaining', () => {
  const fetchedAtMs = Date.parse('2026-06-15T12:00:00Z');
  const pausedTicket = {
    id: 't3',
    status: 'on_hold',
    sla_summary: {
      state: SLA_STATES.PAUSED,
      is_active: false,
      is_breached: false,
      is_paused: true,
      is_approaching_breach: false,
      resolution_completed: false,
      remaining_seconds: 5400,
      wall_remaining_seconds: 10800,
      resolution_deadline: '2026-06-15T15:00:00Z',
      working_schedule: 'Standard Business Hours',
      timezone: 'America/New_York',
    },
  };

  const snapPaused = getEffectiveSlaSnapshot(pausedTicket, fetchedAtMs + 600_000, fetchedAtMs);
  assert.equal(snapPaused.state, SLA_STATES.PAUSED);
  assert.equal(snapPaused.isPaused, true);
  assert.equal(snapPaused.remainingSeconds, 5400);
  assert.ok(snapPaused.displayText.includes('Paused'));

  const activeBusiness = {
    id: 't4',
    status: 'wip',
    sla_summary: {
      state: SLA_STATES.WITHIN_SLA,
      is_active: true,
      is_breached: false,
      is_paused: false,
      resolution_completed: false,
      remaining_seconds: 3600,
      wall_remaining_seconds: 50000,
      resolution_deadline: '2026-06-16T12:00:00Z',
      working_schedule: 'Standard Business Hours',
      timezone: 'America/New_York',
    },
  };
  const snapBiz = getEffectiveSlaSnapshot(activeBusiness, fetchedAtMs + 60_000, fetchedAtMs);
  assert.equal(snapBiz.remainingSeconds, 3600);
});

test('getEffectiveSlaSnapshot handles completed, response_completed, sla_not_configured, sla_not_applicable, and urgent threshold', () => {
  const nowMs = Date.parse('2026-06-15T12:00:00Z');

  const resMet = getEffectiveSlaSnapshot({
    id: 't5',
    status: 'closed',
    sla_summary: {
      state: SLA_STATES.RESOLUTION_COMPLETED,
      resolution_completed: true,
      resolution_met: true,
      response_completed: true,
      response_status: SLA_STATES.RESPONSE_COMPLETED,
      response_met: true,
    },
  }, nowMs);
  assert.equal(resMet.state, SLA_STATES.RESOLUTION_COMPLETED);
  assert.equal(resMet.isCompleted, true);
  assert.equal(resMet.displayText, 'Completed Within SLA');

  const resMissed = getEffectiveSlaSnapshot({
    id: 't6',
    status: 'closed',
    sla_summary: {
      state: SLA_STATES.RESOLUTION_COMPLETED,
      resolution_completed: true,
      resolution_met: false,
      overrun_seconds: 300,
    },
  }, nowMs);
  assert.equal(resMissed.displayText, 'Closed (Breached +5m)');

  const respCompleted = getEffectiveSlaSnapshot({
    id: 't7',
    status: 'wip',
    sla_summary: {
      state: SLA_STATES.RESPONSE_COMPLETED,
      response_completed: true,
      response_status: SLA_STATES.RESPONSE_COMPLETED,
      resolution_completed: false,
    },
  }, nowMs);
  assert.equal(respCompleted.state, SLA_STATES.RESPONSE_COMPLETED);
  assert.equal(respCompleted.responseCompleted, true);

  const notConfigured = getEffectiveSlaSnapshot({ id: 't8', status: 'open', deadline: null }, nowMs);
  assert.equal(notConfigured.state, SLA_STATES.SLA_NOT_CONFIGURED);

  const notApplicable = getEffectiveSlaSnapshot(null, nowMs);
  assert.equal(notApplicable.state, SLA_STATES.SLA_NOT_APPLICABLE);

  // Short 15m target at 10% consumed respects backend is_at_risk_urgent=false when elapsed_pct is known
  const shortNormal = getEffectiveSlaSnapshot({
    id: 't9',
    status: 'open',
    deadline: '2026-06-15T12:13:30Z',
    sla_summary: {
      state: SLA_STATES.WITHIN_SLA,
      is_active: true,
      is_approaching_breach: false,
      is_at_risk_urgent: false,
      elapsed_pct: 10.0,
      remaining_seconds: 810,
      wall_remaining_seconds: 810,
      urgent_consumed_pct: 90,
      resolution_deadline: '2026-06-15T12:13:30Z',
    },
  }, nowMs);
  assert.equal(shortNormal.state, SLA_STATES.WITHIN_SLA);
  assert.equal(shortNormal.isAtRiskUrgent, false);
});
