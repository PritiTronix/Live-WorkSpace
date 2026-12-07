import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTimelineGroups,
  calculateGroupProgress,
  calculateItemGeometry,
  computeTimelineWindow,
} from '../../frontend/src/modules/projects/utils/timelineHelpers.js';
import {
  computeProjectStorageSummary,
  getSafePreviewKind,
  isExternalLinkFile,
  validateExternalLinkUrl,
  validateSelectedFile,
} from '../../frontend/src/modules/projects/utils/fileHelpers.js';

test('timelineHelpers computes accurate window, geometry, progress, and missing dates honestly', () => {
  const now = new Date('2026-12-07T12:00:00Z');
  const project = {
    id: 'p1',
    start_date: '2026-12-01T00:00:00Z',
    target_date: '2026-12-31T00:00:00Z',
  };

  const tasks = [
    {
      id: 't1',
      task_number: 'P1-1',
      title: 'Scheduled Done Task',
      status: 'done',
      assignee_id: 'u1',
      created_at: '2026-12-02T00:00:00Z',
      due_date: '2026-12-06T00:00:00Z',
    },
    {
      id: 't2',
      task_number: 'P1-2',
      title: 'Unscheduled Task',
      status: 'todo',
      assignee_id: 'u2',
      created_at: '2026-12-04T00:00:00Z',
      due_date: null,
    },
    {
      id: 't3',
      task_number: 'P1-3',
      title: 'Overdue Task',
      status: 'in_progress',
      assignee_id: 'u1',
      created_at: '2026-12-01T00:00:00Z',
      due_date: '2026-12-05T00:00:00Z',
    },
  ];

  const milestones = [
    {
      id: 'm1',
      title: 'Release Gate',
      status: 'on_track',
      progress_pct: 50,
      due_date: '2026-12-15T00:00:00Z',
      owner_id: 'u1',
    },
  ];

  const tickets = [
    {
      id: 'tk1',
      ticket_number: 'TKT-1',
      title: 'Breached Ticket',
      status: 'wip',
      is_breached: true,
      assignee_id: 'u1',
      created_at: '2026-12-03T00:00:00Z',
      deadline: '2026-12-06T00:00:00Z',
    },
  ];

  const win = computeTimelineWindow({
    project,
    milestones,
    tasks,
    tickets,
    granularity: 'week',
    windowOffset: 0,
    now,
  });
  assert.equal(win.columns.length, 7);
  assert.ok(win.todayOffsetPct !== null && win.todayOffsetPct >= 0 && win.todayOffsetPct <= 100);

  // Shifted far away -> Today marker is not rendered
  const farFutureWin = computeTimelineWindow({
    project,
    granularity: 'week',
    windowOffset: 6,
    now,
  });
  assert.equal(farFutureWin.todayOffsetPct, null);

  // Scheduled task geometry
  const geoDone = calculateItemGeometry(tasks[0], 'task', win.windowStart, win.windowEnd, now);
  assert.equal(geoDone.hasTargetDate, true);
  assert.equal(geoDone.isDone, true);
  assert.equal(geoDone.isOverdue, false);
  assert.equal(geoDone.progressPct, 100);
  assert.equal(geoDone.durationLabel, '4d');
  assert.ok(geoDone.leftPct >= 0 && geoDone.widthPct >= 6);

  // Missing due_date task is honestly unscheduled
  const geoNoDate = calculateItemGeometry(tasks[1], 'task', win.windowStart, win.windowEnd, now);
  assert.equal(geoNoDate.hasTargetDate, false);
  assert.equal(geoNoDate.isUnscheduled, true);
  assert.equal(geoNoDate.leftPct, null);
  assert.equal(geoNoDate.durationLabel, 'No due date');

  // Overdue task & breached ticket
  const geoOverdue = calculateItemGeometry(tasks[2], 'task', win.windowStart, win.windowEnd, now);
  assert.equal(geoOverdue.isOverdue, true);
  const geoTicket = calculateItemGeometry(tickets[0], 'ticket', win.windowStart, win.windowEnd, now);
  assert.equal(geoTicket.isOverdue, true);

  // Group progress & filtering
  assert.equal(calculateGroupProgress(tasks, 'task'), 33);
  assert.equal(calculateGroupProgress(milestones, 'milestone'), 50);

  const overdueGroups = buildTimelineGroups({
    milestones,
    tasks,
    tickets,
    statusFilter: 'overdue',
    now,
  });
  assert.equal(overdueGroups.length, 2); // Overdue Task + Breached Ticket
});

test('fileHelpers distinguishes sources, calculates real storage without fake limits, and validates previews', () => {
  const uploadedPng = {
    id: 'f1',
    name: 'arch.png',
    file_type: 'media',
    size_bytes: 2048,
    file_url: '/api/v1/files/f1/download',
  };
  const uploadedSvg = {
    id: 'f2',
    name: 'diagram.svg',
    file_type: 'design',
    size_bytes: 1024,
    file_url: '/api/v1/files/f2/download',
  };
  const extLink = {
    id: 'f3',
    name: 'Figma Specs',
    file_type: 'design',
    size_bytes: 0,
    file_url: 'https://www.figma.com/file/xyz',
  };

  assert.equal(isExternalLinkFile(uploadedPng), false);
  assert.equal(isExternalLinkFile(extLink), true);

  const summary = computeProjectStorageSummary([uploadedPng, uploadedSvg, extLink]);
  assert.equal(summary.totalCount, 3);
  assert.equal(summary.totalBytes, 3072);
  assert.equal(summary.uploadedCount, 2);
  assert.equal(summary.externalLinkCount, 1);
  assert.equal(summary.totalFormatted, '3 KB');
  assert.equal('limitBytes' in summary, false);

  assert.equal(getSafePreviewKind(uploadedPng), 'image');
  assert.equal(getSafePreviewKind(uploadedSvg), 'unsupported'); // SVG blocked from unsafe inline preview
  assert.equal(getSafePreviewKind(extLink), 'external');
  assert.equal(getSafePreviewKind({ name: 'runbook.pdf', file_url: '/api/v1/files/x/download' }), 'pdf');
  assert.equal(getSafePreviewKind({ name: 'schema.yaml', file_url: '/api/v1/files/y/download' }), 'text');

  assert.equal(validateSelectedFile({ name: 'malware.exe', size: 100 }).valid, false);
  assert.equal(validateSelectedFile({ name: 'xss.html', size: 100 }).valid, false);
  assert.equal(validateSelectedFile({ name: 'huge.pdf', size: 51 * 1024 * 1024 }).valid, false);
  assert.equal(validateSelectedFile({ name: 'valid.log', size: 500 }).valid, true);

  assert.equal(validateExternalLinkUrl('javascript:alert(1)').valid, false);
  assert.equal(validateExternalLinkUrl('https://evil.com/api/v1/files/1/download').valid, false);
  assert.equal(validateExternalLinkUrl('https://docs.example.com/rfc').valid, true);
});
