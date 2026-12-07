/**
 * Pure Timeline Calculation & Grouping Helpers (Prompt 26)
 * All positions, progress percentages, and date ranges are computed strictly
 * from persisted project, sprint, milestone, task, and ticket records.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export function parseValidDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function startOfUtcDay(date) {
  const d = parseValidDate(date);
  if (!d) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function startOfUtcWeek(date) {
  const d = startOfUtcDay(date);
  if (!d) return null;
  const day = d.getUTCDay(); // 0 = Sun, 1 = Mon
  const diffToMon = day === 0 ? -6 : 1 - day;
  return new Date(d.getTime() + diffToMon * DAY_MS);
}

export function startOfUtcMonth(date) {
  const d = parseValidDate(date);
  if (!d) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

export function addUtcDays(date, days) {
  return new Date(date.getTime() + days * DAY_MS);
}

export function addUtcMonths(date, months) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1));
}

export function getIsoWeekNumber(date) {
  const d = startOfUtcDay(date);
  if (!d) return 1;
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - yearStart) / DAY_MS + 1) / 7);
}

export function formatShortDate(date) {
  const d = parseValidDate(date);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: '2-digit',
    timeZone: 'UTC',
  }).format(d);
}

export function formatFullDate(date) {
  const d = parseValidDate(date);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(d);
}

export function isWorkItemDone(item, kind) {
  if (!item) return false;
  const st = String(item.status || '').trim().toLowerCase();
  if (kind === 'milestone') {
    return st === 'completed' || Number(item.progress_pct || 0) >= 100;
  }
  if (kind === 'ticket') {
    return st === 'resolved' || st === 'closed';
  }
  return st === 'done' || st === 'completed' || st === 'resolved';
}

export function isWorkItemOverdue(item, kind, now = new Date()) {
  if (!item || isWorkItemDone(item, kind)) return false;
  const nowDate = parseValidDate(now) || new Date();
  const st = String(item.status || '').trim().toLowerCase();
  if (kind === 'milestone') {
    if (st === 'overdue') return true;
    const due = parseValidDate(item.due_date);
    return Boolean(due && due.getTime() < nowDate.getTime());
  }
  if (kind === 'ticket') {
    if (item.is_breached) return true;
    const deadline = parseValidDate(item.deadline) || parseValidDate(item.response_deadline);
    return Boolean(deadline && deadline.getTime() < nowDate.getTime());
  }
  if (st === 'cancelled') return false;
  const due = parseValidDate(item.due_date);
  return Boolean(due && due.getTime() < nowDate.getTime());
}

export function getItemProgressPct(item, kind) {
  if (!item) return 0;
  if (kind === 'milestone') {
    const pct = Number(item.progress_pct ?? 0);
    if (!Number.isFinite(pct)) return 0;
    return Math.max(0, Math.min(100, Math.round(pct)));
  }
  const st = String(item.status || '').trim().toLowerCase();
  if (kind === 'ticket') {
    if (st === 'closed' || st === 'resolved') return 100;
    if (st === 'wip') return 50;
    if (st === 'on_hold') return 35;
    return 0;
  }
  if (st === 'done' || st === 'completed' || st === 'resolved') return 100;
  if (st === 'in_review') return 80;
  if (st === 'in_progress') return 50;
  return 0;
}

export function calculateGroupProgress(items, kind) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  if (kind === 'milestone') {
    const sum = items.reduce((acc, m) => acc + getItemProgressPct(m, 'milestone'), 0);
    return Math.round(sum / items.length);
  }
  const doneCount = items.filter((item) => isWorkItemDone(item, kind)).length;
  return Math.round((doneCount / items.length) * 100);
}

/**
 * Resolve persisted start and end dates for a milestone, task, or ticket.
 * Never invents fake target dates when persisted due_date/deadline is missing.
 */
export function resolveItemDates(item, kind) {
  if (!item) {
    return { startDate: null, endDate: null, hasTargetDate: false };
  }
  if (kind === 'milestone') {
    const due = parseValidDate(item.due_date);
    return {
      startDate: due,
      endDate: due,
      hasTargetDate: Boolean(due),
    };
  }
  if (kind === 'ticket') {
    const start = parseValidDate(item.created_at);
    const end = parseValidDate(item.deadline) || parseValidDate(item.response_deadline);
    return {
      startDate: start,
      endDate: end,
      hasTargetDate: Boolean(end),
    };
  }
  // Task
  const start = parseValidDate(item.created_at);
  const end = parseValidDate(item.due_date);
  return {
    startDate: start,
    endDate: end,
    hasTargetDate: Boolean(end),
  };
}

export function formatDurationLabel(startDate, endDate, kind) {
  if (!endDate) {
    return 'No due date';
  }
  if (kind === 'milestone') {
    return formatShortDate(endDate);
  }
  if (!startDate) {
    return `Due ${formatShortDate(endDate)}`;
  }
  const diffDays = Math.max(1, Math.ceil((endDate.getTime() - startDate.getTime()) / DAY_MS));
  return `${diffDays}d`;
}

/**
 * Compute visible timeline window, axis columns, and Today marker position.
 */
export function computeTimelineWindow({
  project = null,
  sprints = [],
  milestones = [],
  tasks = [],
  tickets = [],
  granularity = 'week',
  windowOffset = 0,
  anchorToday = false,
  now = new Date(),
} = {}) {
  const nowDate = parseValidDate(now) || new Date();

  const candidateDates = [];
  const pushDate = (d) => {
    const parsed = parseValidDate(d);
    if (parsed) candidateDates.push(parsed);
  };

  pushDate(project?.start_date);
  pushDate(project?.target_date);
  sprints.forEach((s) => {
    pushDate(s.start_date);
    pushDate(s.end_date);
  });
  milestones.forEach((m) => pushDate(m.due_date));
  tasks.forEach((t) => {
    pushDate(t.due_date);
    if (t.due_date) pushDate(t.created_at);
  });
  tickets.forEach((tk) => {
    pushDate(tk.deadline || tk.response_deadline);
    if (tk.deadline || tk.response_deadline) pushDate(tk.created_at);
  });

  // Choose base date: anchorToday centers on now, otherwise project start / earliest scheduled date / now
  let baseDate = nowDate;
  if (!anchorToday) {
    const projStart = parseValidDate(project?.start_date);
    if (projStart) {
      baseDate = projStart;
    } else if (candidateDates.length > 0) {
      candidateDates.sort((a, b) => a.getTime() - b.getTime());
      baseDate = candidateDates[0];
    }
  }

  let windowStart;
  let windowEnd;
  const columns = [];

  if (granularity === 'day') {
    const stepDays = 7;
    const rawStart = startOfUtcDay(baseDate);
    windowStart = addUtcDays(rawStart, (anchorToday ? -4 : -1) + windowOffset * stepDays);
    windowEnd = addUtcDays(windowStart, 14);
    for (let i = 0; i < 14; i++) {
      const colStart = addUtcDays(windowStart, i);
      const colEnd = addUtcDays(colStart, 1);
      const isToday = nowDate.getTime() >= colStart.getTime() && nowDate.getTime() < colEnd.getTime();
      columns.push({
        key: colStart.toISOString(),
        label: new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(colStart),
        subLabel: formatShortDate(colStart),
        start: colStart,
        end: colEnd,
        isToday,
      });
    }
  } else if (granularity === 'month') {
    const rawMonth = startOfUtcMonth(baseDate);
    windowStart = addUtcMonths(rawMonth, (anchorToday ? -1 : 0) + windowOffset * 2);
    windowEnd = addUtcMonths(windowStart, 6);
    for (let i = 0; i < 6; i++) {
      const colStart = addUtcMonths(windowStart, i);
      const colEnd = addUtcMonths(colStart, 1);
      const isToday = nowDate.getTime() >= colStart.getTime() && nowDate.getTime() < colEnd.getTime();
      columns.push({
        key: colStart.toISOString(),
        label: new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(colStart),
        subLabel: String(colStart.getUTCFullYear()),
        start: colStart,
        end: colEnd,
        isToday,
      });
    }
  } else {
    // Default: 'week' (7 columns)
    const rawWeek = startOfUtcWeek(baseDate);
    windowStart = addUtcDays(rawWeek, (anchorToday ? -14 : 0) + windowOffset * 14);
    windowEnd = addUtcDays(windowStart, 49);
    for (let i = 0; i < 7; i++) {
      const colStart = addUtcDays(windowStart, i * 7);
      const colEnd = addUtcDays(colStart, 7);
      const isToday = nowDate.getTime() >= colStart.getTime() && nowDate.getTime() < colEnd.getTime();
      columns.push({
        key: colStart.toISOString(),
        label: formatShortDate(colStart),
        subLabel: `W${getIsoWeekNumber(colStart)}`,
        start: colStart,
        end: colEnd,
        isToday,
      });
    }
  }

  const totalSpanMs = Math.max(1, windowEnd.getTime() - windowStart.getTime());
  const nowMs = nowDate.getTime();
  const todayOffsetPct =
    nowMs >= windowStart.getTime() && nowMs <= windowEnd.getTime()
      ? ((nowMs - windowStart.getTime()) / totalSpanMs) * 100
      : null;

  const rangeLabel = `${formatFullDate(windowStart)} - ${formatFullDate(addUtcDays(windowEnd, -1))}`;

  return {
    windowStart,
    windowEnd,
    columns,
    todayOffsetPct,
    rangeLabel,
  };
}

/**
 * Calculate timeline bar / diamond geometry within [windowStart, windowEnd].
 */
export function calculateItemGeometry(item, kind, windowStart, windowEnd, now = new Date()) {
  const { startDate, endDate, hasTargetDate } = resolveItemDates(item, kind);
  const done = isWorkItemDone(item, kind);
  const overdue = isWorkItemOverdue(item, kind, now);
  const progressPct = getItemProgressPct(item, kind);
  const durationLabel = formatDurationLabel(startDate, endDate, kind);

  if (!hasTargetDate || !windowStart || !windowEnd) {
    return {
      hasTargetDate: false,
      isUnscheduled: true,
      isVisibleInWindow: false,
      startDate,
      endDate,
      leftPct: null,
      widthPct: null,
      clippedLeft: false,
      clippedRight: false,
      durationLabel,
      progressPct,
      isDone: done,
      isOverdue: overdue,
    };
  }

  const winStartMs = windowStart.getTime();
  const winEndMs = windowEnd.getTime();
  const totalMs = Math.max(1, winEndMs - winStartMs);

  const rawStartMs = (startDate || endDate).getTime();
  const rawEndMs = Math.max(rawStartMs + DAY_MS, endDate.getTime());

  if (kind === 'milestone') {
    const pointMs = endDate.getTime();
    const isVisibleInWindow = pointMs >= winStartMs && pointMs <= winEndMs;
    const leftPct = isVisibleInWindow ? Math.max(2, Math.min(94, ((pointMs - winStartMs) / totalMs) * 100)) : null;
    return {
      hasTargetDate: true,
      isUnscheduled: false,
      isVisibleInWindow,
      startDate,
      endDate,
      leftPct,
      widthPct: null,
      clippedLeft: pointMs < winStartMs,
      clippedRight: pointMs > winEndMs,
      durationLabel,
      progressPct,
      isDone: done,
      isOverdue: overdue,
    };
  }

  // Bar item (task / ticket)
  if (rawEndMs < winStartMs || rawStartMs > winEndMs) {
    return {
      hasTargetDate: true,
      isUnscheduled: false,
      isVisibleInWindow: false,
      startDate,
      endDate,
      leftPct: null,
      widthPct: null,
      clippedLeft: rawEndMs < winStartMs,
      clippedRight: rawStartMs > winEndMs,
      durationLabel,
      progressPct,
      isDone: done,
      isOverdue: overdue,
    };
  }

  const clampedStartMs = Math.max(winStartMs, rawStartMs);
  const clampedEndMs = Math.min(winEndMs, rawEndMs);
  const leftPct = ((clampedStartMs - winStartMs) / totalMs) * 100;
  const rawWidthPct = ((clampedEndMs - clampedStartMs) / totalMs) * 100;
  const widthPct = Math.max(6, Math.min(100 - leftPct, rawWidthPct));

  return {
    hasTargetDate: true,
    isUnscheduled: false,
    isVisibleInWindow: true,
    startDate,
    endDate,
    leftPct,
    widthPct,
    clippedLeft: rawStartMs < winStartMs,
    clippedRight: rawEndMs > winEndMs,
    durationLabel,
    progressPct,
    isDone: done,
    isOverdue: overdue,
  };
}

/**
 * Filter and group real milestones, tasks, and tickets for timeline display.
 */
export function buildTimelineGroups({
  milestones = [],
  tasks = [],
  tickets = [],
  statusFilter = 'all',
  assigneeFilter = 'all',
  typeFilter = 'all',
  search = '',
  now = new Date(),
} = {}) {
  const q = String(search || '').trim().toLowerCase();

  const matchesCommon = (item, kind) => {
    if (q) {
      const hay = [
        item.title,
        item.task_number,
        item.ticket_number,
        item.description,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }

    if (assigneeFilter && assigneeFilter !== 'all') {
      const personId = kind === 'milestone' ? item.owner_id : (item.assignee_id || item.assigned_to_id);
      if (assigneeFilter === 'unassigned') {
        if (personId) return false;
      } else if (personId !== assigneeFilter) {
        return false;
      }
    }

    if (statusFilter && statusFilter !== 'all') {
      const st = String(item.status || '').trim().toLowerCase();
      const done = isWorkItemDone(item, kind);
      const overdue = isWorkItemOverdue(item, kind, now);
      if (statusFilter === 'done' && !done) return false;
      if (statusFilter === 'overdue' && !overdue) return false;
      if (statusFilter === 'in_progress' && !['in_progress', 'in_review', 'wip', 'on_track', 'at_risk'].includes(st)) {
        return false;
      }
      if (statusFilter === 'todo' && !['todo', 'to_do', 'open', 'planned'].includes(st)) {
        return false;
      }
    }

    return true;
  };

  const groups = [];

  if (typeFilter === 'all' || typeFilter === 'milestone') {
    const filteredMilestones = milestones.filter((m) => matchesCommon(m, 'milestone'));
    if (filteredMilestones.length > 0 || (typeFilter === 'milestone')) {
      groups.push({
        id: 'group_milestones',
        kind: 'milestone',
        title: 'Project Milestones',
        icon: 'flag',
        progressPct: calculateGroupProgress(filteredMilestones, 'milestone'),
        items: filteredMilestones,
      });
    }
  }

  if (typeFilter === 'all' || typeFilter === 'task') {
    const filteredTasks = tasks.filter((t) => matchesCommon(t, 'task'));
    if (filteredTasks.length > 0 || (typeFilter === 'task')) {
      groups.push({
        id: 'group_tasks',
        kind: 'task',
        title: 'Project Tasks',
        icon: 'checklist',
        progressPct: calculateGroupProgress(filteredTasks, 'task'),
        items: filteredTasks,
      });
    }
  }

  if (typeFilter === 'all' || typeFilter === 'ticket') {
    const filteredTickets = tickets.filter((tk) => matchesCommon(tk, 'ticket'));
    if (filteredTickets.length > 0 || (typeFilter === 'ticket')) {
      groups.push({
        id: 'group_tickets',
        kind: 'ticket',
        title: 'Linked Tickets & SLA Deadlines',
        icon: 'confirmation_number',
        progressPct: calculateGroupProgress(filteredTickets, 'ticket'),
        items: filteredTickets,
      });
    }
  }

  return groups;
}
